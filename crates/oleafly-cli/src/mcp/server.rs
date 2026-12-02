//! `oleafly mcp` without the app: MCP over stdio, one JSON-RPC message per
//! line. stdout carries only protocol messages; anything for people goes to
//! stderr.
use std::collections::HashMap;
use std::sync::Arc;

use oleafly_research::mcp::protocol::{
    dispatch_with, rpc_error, rpc_tool_error, tool_result, RpcOutcome, ServerInfo,
};
use oleafly_research::mcp::saved_docx::{self, Scope};
use oleafly_research::workbench::WorkbenchConnection;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{Mutex, Semaphore};

use super::tools::{all_tools, call_tool, ToolContext};
use crate::contract::CliError;

pub(crate) const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;
const MAX_SAVED_DOCX_LINE_BYTES: usize = 20 * 1024 * 1024;
const MAX_CONCURRENT_CALLS: usize = 4;

pub(crate) enum Line {
    Message(Value),
    Reply(Value),
}

pub(crate) struct StdinLines {
    reader: BufReader<tokio::io::Stdin>,
    max_bytes: usize,
}

impl StdinLines {
    pub fn with_saved_docx() -> Self {
        Self::new(MAX_SAVED_DOCX_LINE_BYTES)
    }

    fn new(max_bytes: usize) -> Self {
        Self {
            reader: BufReader::new(tokio::io::stdin()),
            max_bytes,
        }
    }

    pub async fn next(&mut self) -> Option<Line> {
        loop {
            let (line, oversized) = self.read_raw_line().await?;
            if oversized {
                return Some(oversized_line(self.max_bytes));
            }
            let text = String::from_utf8_lossy(&line);
            if line.len() > MAX_LINE_BYTES {
                return Some(classify_large_line(&text));
            }
            if text.trim().is_empty() {
                continue;
            }
            return Some(classify(&text));
        }
    }

    async fn read_raw_line(&mut self) -> Option<(Vec<u8>, bool)> {
        let mut line: Vec<u8> = Vec::new();
        let mut oversized = false;
        loop {
            let buffer = match self.reader.fill_buf().await {
                Ok(buffer) => buffer,
                Err(_) => return None,
            };
            if buffer.is_empty() {
                if line.is_empty() && !oversized {
                    return None;
                }
                break;
            }
            match buffer.iter().position(|byte| *byte == b'\n') {
                Some(newline) => {
                    if !oversized && line.len() + newline <= self.max_bytes {
                        line.extend_from_slice(&buffer[..newline]);
                    } else {
                        oversized = true;
                    }
                    self.reader.consume(newline + 1);
                    break;
                }
                None => {
                    let length = buffer.len();
                    if !oversized && line.len() + length <= self.max_bytes {
                        line.extend_from_slice(buffer);
                    } else {
                        oversized = true;
                        line.clear();
                    }
                    self.reader.consume(length);
                }
            }
        }
        Some((line, oversized))
    }
}

fn oversized_line(limit: usize) -> Line {
    Line::Reply(rpc_error(
        Value::Null,
        -32600,
        &format!("The message is larger than {} MiB.", limit >> 20),
    ))
}

fn classify_large_line(text: &str) -> Line {
    match classify(text) {
        Line::Message(message)
            if message["method"] == "tools/call"
                && message.pointer("/params/name").and_then(Value::as_str)
                    == Some(saved_docx::SUBMIT) =>
        {
            Line::Message(message)
        }
        _ => oversized_line(MAX_LINE_BYTES),
    }
}

pub(crate) fn classify(text: &str) -> Line {
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Array(_)) => {
            Line::Reply(rpc_error(Value::Null, -32600, "Batches aren't supported."))
        }
        Ok(value @ Value::Object(_)) => Line::Message(value),
        Ok(_) => Line::Reply(rpc_error(
            Value::Null,
            -32600,
            "A message must be a JSON object.",
        )),
        Err(_) => Line::Reply(rpc_error(
            Value::Null,
            -32700,
            "The message isn't valid JSON.",
        )),
    }
}

pub(crate) fn instructions(root: &std::path::Path) -> String {
    format!(
        "Oleafly's command-line server for the LaTeX, Typst or Markdown project in {}. Start with get_status or project_map. compile builds the PDF and returns errors with file and line. Edit files with your own tools; this server reads files and builds.",
        root.display()
    )
}

async fn write_line(stdout: &Mutex<tokio::io::Stdout>, value: &Value) {
    let mut stdout = stdout.lock().await;
    let _ = stdout.write_all(value.to_string().as_bytes()).await;
    let _ = stdout.write_all(b"\n").await;
    let _ = stdout.flush().await;
}

fn id_key(id: &Value) -> String {
    id.to_string()
}

pub(crate) struct SavedDocxContext {
    connection: Mutex<WorkbenchConnection>,
    projects: Option<Vec<String>>,
    read_only: bool,
}

impl SavedDocxContext {
    pub(crate) fn new(
        connection: WorkbenchConnection,
        projects: Option<Vec<String>>,
        read_only: bool,
    ) -> Self {
        Self {
            connection: Mutex::new(connection),
            projects,
            read_only,
        }
    }

    async fn connection(&self) -> Result<WorkbenchConnection, String> {
        let mut current = self.connection.lock().await;
        let refreshed = current.rediscover_independent().await?.ok_or(
            "Workbench is stopped for this library. Start it with oleafly workbench start and try again.",
        )?;
        *current = refreshed.clone();
        Ok(refreshed)
    }

    async fn call(&self, id: Value, name: &str, arguments: Value) -> Value {
        let scope = self
            .projects
            .as_deref()
            .map_or(Scope::Library, Scope::Projects);
        let invocation = match saved_docx::prepare(name, arguments, scope, self.read_only) {
            Ok(invocation) => invocation,
            Err(error) => return error.rpc_result(id),
        };
        let connection = match self.connection().await {
            Ok(connection) => connection,
            Err(error) => return rpc_tool_error(id, &error),
        };
        match invocation.execute(&connection).await {
            Ok(outcome) => saved_docx::success_rpc_result(id, name, outcome.value),
            Err(error) => error.rpc_result(id),
        }
    }
}

pub(crate) async fn serve_headless(
    context: Option<ToolContext>,
    saved_docx: Option<SavedDocxContext>,
) -> Result<(), CliError> {
    let mut tools = context.as_ref().map_or_else(Vec::new, |_| all_tools());
    let mut instructions = context
        .as_ref()
        .map_or_else(String::new, |ctx| instructions(&ctx.root));
    let mut lines = if let Some(saved) = &saved_docx {
        if saved.read_only {
            tools.retain(|tool| {
                tool.annotations
                    .as_ref()
                    .and_then(|hints| hints.read_only_hint)
                    == Some(true)
            });
        }
        tools.extend(saved_docx::tool_definitions(saved.read_only));
        if !instructions.is_empty() {
            instructions.push('\n');
        }
        instructions.push_str("Saved Word tools work on the selected Workbench library. Start with list_docx_manuscripts.");
        StdinLines::with_saved_docx()
    } else {
        StdinLines::new(MAX_LINE_BYTES)
    };
    let server = ServerInfo {
        name: "oleafly",
        title: "Oleafly",
        version: crate::version::APP_VERSION,
    };
    let stdout = Arc::new(Mutex::new(tokio::io::stdout()));
    let context = Arc::new(context);
    let saved_docx = Arc::new(saved_docx);
    let slots = Arc::new(Semaphore::new(MAX_CONCURRENT_CALLS));
    let in_flight: Arc<Mutex<HashMap<String, tokio::task::AbortHandle>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let mut tasks = tokio::task::JoinSet::new();
    let mut stop = std::pin::pin!(crate::daemon::serve::termination());
    let mut signalled = false;
    loop {
        let next = tokio::select! {
            line = lines.next() => line,
            () = &mut stop => {
                signalled = true;
                None
            }
        };
        let Some(line) = next else { break };
        let message = match line {
            Line::Message(message) => message,
            Line::Reply(reply) => {
                write_line(&stdout, &reply).await;
                continue;
            }
        };
        if message.get("method").and_then(Value::as_str) == Some("notifications/cancelled") {
            if let Some(request) = message.pointer("/params/requestId") {
                if let Some(handle) = in_flight.lock().await.remove(&id_key(request)) {
                    handle.abort();
                }
            }
            continue;
        }
        match dispatch_with(&message, &tools, &instructions, &server) {
            RpcOutcome::Reply(reply) => write_line(&stdout, &reply).await,
            RpcOutcome::Accepted => {}
            RpcOutcome::ForwardCall {
                id,
                name,
                arguments,
            } => {
                let stdout = stdout.clone();
                let context = context.clone();
                let saved = saved_docx.clone();
                let slots = slots.clone();
                let in_flight_for_task = in_flight.clone();
                let key = id_key(&id);
                let task_key = key.clone();
                let mut tracked = in_flight.lock().await;
                let handle = tasks.spawn(async move {
                    let Ok(_permit) = slots.acquire_owned().await else {
                        return;
                    };
                    // The dispatch list already rejected disabled and unknown tools.
                    let reply = if saved_docx::handles(&name) {
                        saved
                            .as_ref()
                            .as_ref()
                            .expect("dispatched saved Word tool")
                            .call(id, &name, arguments)
                            .await
                    } else {
                        let context = context.as_ref().as_ref().expect("dispatched project tool");
                        match call_tool(&name, &arguments, context).await {
                            Ok(structured) => tool_result(id, structured),
                            Err(error) => rpc_tool_error(id, &error.0),
                        }
                    };
                    if in_flight_for_task.lock().await.remove(&task_key).is_some() {
                        write_line(&stdout, &reply).await;
                    }
                });
                tracked.insert(key, handle);
                drop(tracked);
            }
        }
        while tasks.try_join_next().is_some() {}
    }
    tasks.abort_all();
    while tasks.join_next().await.is_some() {}
    if signalled {
        // Standard input is read on a thread tokio can't stop, so ending
        // the runtime would wait for the client to close it; the default
        // signal actions are gone too (`termination` took them), so a
        // stopped server would linger. The work is done: exit now.
        let _ = stdout.lock().await.flush().await;
        std::process::exit(0);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_batch_or_garbage_line_gets_a_protocol_error_not_a_crash() {
        let Line::Reply(batch) = classify("[{\"jsonrpc\":\"2.0\"}]") else {
            panic!("expected a reply")
        };
        assert_eq!(batch["error"]["code"], -32600);
        assert_eq!(batch["id"], Value::Null);
        let Line::Reply(garbage) = classify("{not json") else {
            panic!("expected a reply")
        };
        assert_eq!(garbage["error"]["code"], -32700);
        assert!(matches!(
            classify("{\"jsonrpc\":\"2.0\",\"method\":\"ping\",\"id\":1}"),
            Line::Message(_)
        ));
    }

    #[test]
    fn instructions_name_the_project() {
        assert!(instructions(std::path::Path::new("/p/thesis")).contains("/p/thesis"));
    }

    #[test]
    fn only_a_saved_docx_submission_uses_the_larger_frame() {
        let call =
            |method, name| serde_json::json!({"method":method, "params":{"name":name}}).to_string();
        assert!(matches!(
            classify_large_line(&call("tools/call", saved_docx::SUBMIT)),
            Line::Message(_)
        ));
        for (method, name) in [("tools/call", "write_file"), ("ping", saved_docx::SUBMIT)] {
            let Line::Reply(reply) = classify_large_line(&call(method, name)) else {
                panic!("expected a refusal for the ordinary MCP frame");
            };
            assert_eq!(
                reply["error"]["message"],
                "The message is larger than 4 MiB."
            );
        }
    }
}
