mod files;
pub mod protocol;
pub mod saved_docx;
mod stdio;
mod tools;
mod transport;

use std::path::PathBuf;
use std::sync::{atomic::AtomicBool, Arc};
use std::time::Duration;

use serde_json::Value;
use tokio::sync::{watch, Mutex, Semaphore};
use zeroize::Zeroizing;

use crate::builtin::TaskBridge;
use crate::host::ConnectorSecrets;
use crate::scheduler::TaskRuntimeFuture;
use crate::task_tools::extra::TaskBinding;

pub use stdio::{serve_stdio_bridge, stdio_bridge_requested, stdio_server, STDIO_FLAG};
pub use tools::tool_definitions;
pub use tools::{
    application_json_content, application_multimodal_content, ApplicationImage,
    MAX_APPLICATION_IMAGES, MAX_APPLICATION_IMAGE_BYTES, MAX_APPLICATION_IMAGE_DATA_BYTES,
    MAX_APPLICATION_TEXT_CHARS,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkedRootInfo {
    pub id: String,
    pub label: String,
    pub role: String,
    pub canonical_path: String,
}

pub trait SkillSource: Send + Sync {
    fn list(&self, project_id: &str) -> Result<Vec<Value>, String>;
    fn load(&self, project_id: &str, id: &str) -> Result<Value, String>;
    fn read_file(&self, project_id: &str, id: &str, path: &str) -> Result<Value, String>;
}

pub trait LinkedRoots: Send + Sync {
    fn resolve(&self, project_id: &str, root_id: &str) -> Result<PathBuf, String>;
}

pub trait ApplicationTools: Send + Sync {
    fn definitions(&self) -> Vec<protocol::ToolMeta>;
    fn call(&self, name: String, args: Value) -> TaskRuntimeFuture<Value>;
    /// Tool calls become MCP content only at this explicit boundary. The default
    /// preserves the existing JSON text result; multimodal applications override
    /// this method with validated text and image parts.
    fn call_content(&self, name: String, args: Value) -> TaskRuntimeFuture<Value> {
        let result = self.call(name, args);
        Box::pin(async move { tools::application_json_content(result.await?) })
    }
    fn call_timeout(&self, _name: &str) -> Duration {
        Duration::from_secs(30)
    }
}

#[derive(Clone)]
pub struct BridgeServices {
    pub skills: Arc<dyn SkillSource>,
    pub linked: Arc<dyn LinkedRoots>,
    pub secrets: Arc<dyn ConnectorSecrets>,
    pub application: Option<Arc<dyn ApplicationTools>>,
}

pub struct McpStart {
    pub project_id: String,
    pub root: PathBuf,
    pub allowed: Option<Vec<String>>,
    pub linked_roots: Vec<LinkedRootInfo>,
    pub services: BridgeServices,
    pub task: Option<TaskBinding>,
}

pub async fn serve(start: McpStart) -> Result<ScopedResearchMcp, String> {
    let files = files::FileScope::open(&start.root, start.allowed)?;
    transport::serve(
        start.project_id,
        files,
        start.linked_roots,
        start.services,
        start.task,
    )
    .await
}

pub struct ScopedResearchMcp {
    context: Arc<Context>,
    url: String,
    shutdown: watch::Sender<bool>,
    server: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

struct Context {
    project_id: String,
    files: files::FileScope,
    linked_roots: Vec<LinkedRootInfo>,
    services: BridgeServices,
    task: Option<TaskBinding>,
    token: Zeroizing<String>,
    authority: String,
    closed: Arc<AtomicBool>,
    shutdown: watch::Receiver<bool>,
    slots: Semaphore,
    requests: Semaphore,
}

impl ScopedResearchMcp {
    pub fn mcp_server(&self) -> Value {
        serde_json::json!({
            "type": "http",
            "name": "oleafly-research",
            "url": self.url,
            "headers": [{
                "name": "Authorization",
                "value": format!("Bearer {}", self.context.token.as_str()),
            }],
        })
    }

    pub async fn call_tool(&self, name: &str, arguments: &Value) -> Result<Value, String> {
        transport::call(&self.context, name, arguments).await
    }

    pub async fn shutdown(&self) {
        self.close();
        if let Some(mut server) = self.server.lock().await.take() {
            if tokio::time::timeout(std::time::Duration::from_secs(2), &mut server)
                .await
                .is_err()
            {
                server.abort();
                let _ = server.await;
            }
        }
    }

    fn close(&self) {
        self.context
            .closed
            .store(true, std::sync::atomic::Ordering::Release);
        self.context.slots.close();
        self.context.requests.close();
        let _ = self.shutdown.send(true);
    }
}

impl Drop for ScopedResearchMcp {
    fn drop(&mut self) {
        self.close();
    }
}

impl TaskBridge for ScopedResearchMcp {
    fn tool_definitions(&self) -> Vec<protocol::ToolMeta> {
        tools::session_tools(&self.context)
    }
    fn mcp_server(&self) -> Value {
        ScopedResearchMcp::mcp_server(self)
    }

    fn call_tool(self: Arc<Self>, name: String, args: Value) -> TaskRuntimeFuture<Value> {
        Box::pin(async move { ScopedResearchMcp::call_tool(&self, &name, &args).await })
    }

    fn shutdown(
        self: Arc<Self>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
        Box::pin(async move { ScopedResearchMcp::shutdown(&self).await })
    }
}

#[cfg(test)]
mod tests;
