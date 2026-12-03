//! Render a retained DOCX baseline and present its exact derived PDF.

use std::path::PathBuf;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::State;

use super::JournalWorkbenchState;

pub(super) fn find_renderer() -> Option<PathBuf> {
    if let Some(selected) = std::env::var_os("OLEAFLY_LIBREOFFICE") {
        return Some(PathBuf::from(selected));
    }
    #[cfg(target_os = "macos")]
    {
        let installed = PathBuf::from("/Applications/LibreOffice.app/Contents/MacOS/soffice");
        if installed.is_file() {
            return Some(installed);
        }
    }
    #[cfg(windows)]
    for variable in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(root) = std::env::var_os(variable) {
            let installed = PathBuf::from(root).join("LibreOffice/program/soffice.exe");
            if installed.is_file() {
                return Some(installed);
            }
        }
    }
    crate::program_locator::locate_native("soffice").map(|located| located.path)
}

#[tauri::command]
pub async fn journal_docx_renderer() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        find_renderer().map(|path| path.to_string_lossy().into_owned())
    })
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn journal_docx_render(
    state: State<'_, JournalWorkbenchState>,
    project_id: String,
    baseline_id: String,
    executable: String,
    force: Option<bool>,
) -> Result<Value, String> {
    render_request(
        &state,
        "/api/render-baseline",
        json!({
            "project_id": project_id,
            "baseline_id": baseline_id,
            "libreoffice_executable": executable,
            "reason": "Render this saved DOCX working-copy version.",
            "force": force.unwrap_or(false),
        }),
    )
    .await
}

#[tauri::command]
pub async fn journal_docx_render_trial(
    state: State<'_, JournalWorkbenchState>,
    project_id: String,
    baseline_id: String,
    executable: String,
    content_base64: String,
) -> Result<Value, String> {
    render_request(
        &state,
        "/api/render-trial",
        json!({
            "project_id": project_id,
            "baseline_id": baseline_id,
            "libreoffice_executable": executable,
            "content_base64": content_base64,
        }),
    )
    .await
}

async fn render_request(
    state: &JournalWorkbenchState,
    route: &str,
    payload: Value,
) -> Result<Value, String> {
    // Rendering has its own deadline; ordinary Workbench requests retain the short timeout.
    let connection = state.connected_session().await?.connection.clone();
    let response = connection
        .request_with_timeout(route, Some(payload), Duration::from_secs(150))
        .await
        .map_err(|error| format!("DOCX rendering request failed: {error}"))?;
    super::response_body(response.status, response.body)
}

#[tauri::command]
pub async fn journal_docx_pdf(
    state: State<'_, JournalWorkbenchState>,
    project_id: String,
    baseline_id: String,
    bundle_id: String,
) -> Result<tauri::ipc::Response, String> {
    let session = state.connected_session().await?;
    let query = reqwest::Url::parse_with_params(
        "http://127.0.0.1/",
        &[
            ("project_id", project_id.as_str()),
            ("baseline_id", baseline_id.as_str()),
            ("bundle_id", bundle_id.as_str()),
            ("role", "pdf"),
            ("page_number", "none"),
        ],
    )
    .map_err(|error| error.to_string())?;
    let path = format!("/api/render?{}", query.query().expect("render query"));
    let (status, bytes) = session
        .connection
        .request_bytes(&path)
        .await
        .map_err(|error| format!("Could not read the retained DOCX PDF: {error}"))?;
    if !status.is_success() {
        let body: Value = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
        return Err(body["error"].as_str().unwrap_or(status.as_str()).to_owned());
    }
    Ok(tauri::ipc::Response::new(bytes))
}
