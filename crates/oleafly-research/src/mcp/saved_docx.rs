//! Saved DOCX tools for Oleafly's desktop MCP and headless stdio server.
//!
//! Workbench owns the manuscript, check and export records. Each caller grants
//! a scope before this adapter prepares a request to its verified connection.

use std::future::{self, Future};

use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{StatusCode, Url};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::protocol::{rpc_result, tool_result, ToolAnnotations, ToolMeta};
use crate::workbench::{WorkbenchConnection, WorkbenchResponse};

const LIST: &str = "list_docx_manuscripts";
const READ: &str = "read_saved_docx";
const VERSIONS: &str = "list_docx_versions";
const READ_CHECK: &str = "read_docx_check";
const RUN_CHECK: &str = "run_docx_check";
pub const SUBMIT: &str = "submit_saved_docx";
const EXPORT: &str = "export_saved_docx";
// Keep a single Base64 chunk comfortably within the desktop MCP client's 2 MiB frame.
const EXPORT_CHUNK_BYTES: usize = 1024 * 1024;

pub fn handles(name: &str) -> bool {
    matches!(
        name,
        LIST | READ | VERSIONS | READ_CHECK | RUN_CHECK | SUBMIT | EXPORT
    )
}

pub fn is_mutating(name: &str) -> bool {
    matches!(name, RUN_CHECK | SUBMIT)
}

fn tool(name: &str, title: &str, description: &str, schema: Value) -> ToolMeta {
    let mut meta = ToolMeta::new(name, description, schema);
    meta.title = Some(title.into());
    meta.annotations = Some(ToolAnnotations {
        read_only_hint: Some(!is_mutating(name)),
        destructive_hint: Some(false),
        idempotent_hint: Some(name != RUN_CHECK),
        open_world_hint: Some(false),
        ..Default::default()
    });
    meta
}

fn schema(properties: Value, required: &[&str]) -> Value {
    json!({
        "type": "object",
        "properties": properties,
        "required": required,
        "additionalProperties": false,
    })
}

pub fn tool_definitions(read_only: bool) -> Vec<ToolMeta> {
    let text = json!({"type": "string", "minLength": 1});
    let project = json!({
        "type": "string", "minLength": 1,
        "description": "Workbench manuscript project_id from list_docx_manuscripts."
    });
    let baseline = json!({
        "type": "string", "minLength": 1,
        "description": "An exact saved baseline ID from list_docx_versions."
    });
    let mut export_schema = schema(
        json!({
            "project_id": project, "baseline_id": baseline,
            "format": {"enum": ["docx", "pdf"], "default": "docx"},
            "render_bundle_id": text,
            "offset": {"type": "integer", "minimum": 0, "default": 0, "description": "Start at 0. For the same saved file, pass the previous result's next_offset to continue."},
        }),
        &["project_id", "baseline_id"],
    );
    export_schema["allOf"] = json!([{
        "if": {"required": ["format"], "properties": {"format": {"const": "pdf"}}},
        "then": {"required": ["render_bundle_id"]},
        "else": {"not": {"required": ["render_bundle_id"]}},
    }]);
    let mut tools = vec![
        tool(LIST, "List saved Word manuscripts", "List retained Workbench manuscripts in the granted scope, with their current baselines and journal bindings.", schema(json!({}), &[])),
        tool(READ, "Read a saved Word manuscript", "Read a saved manuscript's baseline, object catalog, evidence and render bundle references. Omit baseline_id to select the current saved version.", schema(json!({"project_id": project, "baseline_id": baseline}), &["project_id"])),
        tool(VERSIONS, "List saved Word versions", "List immutable versions of a retained manuscript in commit order.", schema(json!({"project_id": project}), &["project_id"])),
        tool(READ_CHECK, "Read saved Word checks", "Read a retained check and its current applicability. Omit check_id to list saved checks for the manuscript in commit order.", schema(json!({"project_id": project, "check_id": text}), &["project_id"])),
        tool(EXPORT, "Export a saved Word version", "Get file bytes from structuredContent for an exact saved version. Decode content_base64 for a complete file, or decode and append each chunk_base64 in offset order until next_offset is null. PDF requires a retained render_bundle_id for this version.", export_schema),
    ];
    if !read_only {
        let mut check_schema = schema(
            json!({
                "project_id": project, "expected_baseline_id": baseline,
                "mode": {"enum": ["rules", "template"]},
                "world_version_id": text, "request_id": text,
                "expected_binding_id": {"type": ["string", "null"], "minLength": 1},
                "snapshot_reference": schema(
                    json!({
                        "baseline_id": baseline, "source_sha256": text,
                        "snapshot_artifact_version_id": text, "method_version": text,
                    }),
                    &["baseline_id", "source_sha256", "snapshot_artifact_version_id", "method_version"],
                ),
            }),
            &["project_id", "expected_baseline_id", "mode"],
        );
        check_schema["allOf"] = json!([{
            "if": {"properties": {"mode": {"const": "template"}}},
            "then": {"required": ["world_version_id", "request_id", "expected_binding_id"]},
            "else": {"not": {"anyOf": [
                {"required": ["world_version_id"]}, {"required": ["request_id"]},
                {"required": ["expected_binding_id"]}, {"required": ["snapshot_reference"]},
            ]}},
        }]);
        tools.extend([
            tool(RUN_CHECK, "Run a saved Word check", "Save a check for the expected current baseline. Rules use the manuscript's bound rule world. Template mode compares the explicitly selected retained template and retained core format facts for the manuscript and updates its binding through Workbench.", check_schema),
            tool(SUBMIT, "Submit a new saved Word version", "Submit a complete DOCX package with the expected current baseline and a stable kebab-case request ID. Retry the same submission with the same request ID. Set source_upload only for an explicitly selected source file that should go through Word source normalization.", schema(
                json!({
                    "project_id": project, "expected_baseline_id": baseline,
                    "request_id": text, "filename": text, "reason": text,
                    "content_base64": {"type": "string", "minLength": 1, "contentEncoding": "base64"},
                    "source_upload": {"type": "boolean", "default": false},
                }),
                &["project_id", "expected_baseline_id", "request_id", "filename", "content_base64", "reason"],
            )),
        ]);
    }
    tools
}

#[derive(Clone, Copy)]
pub enum Scope<'a> {
    Library,
    Projects(&'a [String]),
}

#[derive(Debug)]
pub struct CallError {
    message: String,
    response: Option<(StatusCode, Value)>,
}

impl From<String> for CallError {
    fn from(message: String) -> Self {
        Self {
            message,
            response: None,
        }
    }
}

impl From<&str> for CallError {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}

impl CallError {
    fn workbench(status: StatusCode, body: Value) -> Self {
        let message = body["error"].as_str().map_or_else(
            || format!("Workbench returned HTTP {}.", status.as_u16()),
            str::to_owned,
        );
        Self {
            message,
            response: Some((status, body)),
        }
    }

    pub fn tool_result(self) -> Value {
        let (structured, text) = match self.response {
            Some((status, body)) => {
                let structured = json!({"http_status": status.as_u16(), "workbench": body});
                let text = structured.to_string();
                (Some(structured), text)
            }
            None => (None, self.message),
        };
        let mut result = json!({"isError": true, "content": [{"type": "text", "text": text}]});
        if let Some(structured) = structured {
            result["structuredContent"] = structured;
        }
        result
    }

    pub fn rpc_result(self, id: Value) -> Value {
        rpc_result(id, self.tool_result())
    }
}

pub struct CallOutcome {
    pub value: Value,
    pub journal_committed: bool,
}

pub fn success_rpc_result(id: Value, name: &str, value: Value) -> Value {
    if name != EXPORT {
        return tool_result(id, value);
    }
    let text = if let Some(next) = value["next_offset"].as_u64() {
        format!(
            "Decode structuredContent.chunk_base64 and continue this export with offset {next}."
        )
    } else if value.get("chunk_base64").is_some() {
        "Decode structuredContent.chunk_base64 and append it to finish this export.".into()
    } else {
        "Decode structuredContent.content_base64 to retrieve the exported file.".into()
    };
    rpc_result(
        id,
        json!({
            "content": [{"type": "text", "text": text}],
            "structuredContent": value,
        }),
    )
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct NoArgs {}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProjectArgs {
    project_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadArgs {
    project_id: String,
    baseline_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckArgs {
    project_id: String,
    check_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
enum RunArgs {
    Rules {
        project_id: String,
        expected_baseline_id: String,
    },
    Template {
        project_id: String,
        expected_baseline_id: String,
        world_version_id: String,
        expected_binding_id: Value,
        request_id: String,
        snapshot_reference: Option<SnapshotReference>,
    },
}

#[derive(Debug, Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct SnapshotReference {
    baseline_id: String,
    source_sha256: String,
    snapshot_artifact_version_id: String,
    method_version: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SubmitArgs {
    project_id: String,
    expected_baseline_id: String,
    request_id: String,
    filename: String,
    content_base64: String,
    reason: String,
    #[serde(default)]
    source_upload: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ExportFormat {
    #[default]
    Docx,
    Pdf,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ExportArgs {
    project_id: String,
    baseline_id: String,
    #[serde(default)]
    format: ExportFormat,
    render_bundle_id: Option<String>,
    #[serde(default)]
    offset: usize,
}

enum Operation {
    List(Option<Vec<String>>),
    Read(ReadArgs),
    Versions(ProjectArgs),
    Check(CheckArgs),
    Post { path: &'static str, payload: Value },
    Export(ExportArgs),
}

pub struct Invocation(Operation);

fn parse<T: DeserializeOwned>(value: Value) -> Result<T, CallError> {
    serde_json::from_value(value)
        .map_err(|error| format!("Invalid saved Word tool arguments: {error}").into())
}

fn nonblank(value: &str, field: &str) -> Result<(), CallError> {
    if value.trim().is_empty() {
        return Err(format!("Provide a nonblank {field}.").into());
    }
    Ok(())
}

fn explicit_baseline(value: &str, field: &str) -> Result<(), CallError> {
    nonblank(value, field)?;
    if value == "current" {
        return Err(format!("Provide an exact saved baseline ID for {field}.").into());
    }
    Ok(())
}

impl Scope<'_> {
    fn require(self, project_id: &str) -> Result<(), CallError> {
        nonblank(project_id, "project_id")?;
        if let Self::Projects(allowed) = self {
            if !allowed.iter().any(|id| id == project_id) {
                return Err("The Word manuscript is outside the granted project scope.".into());
            }
        }
        Ok(())
    }
}

pub fn prepare(
    name: &str,
    arguments: Value,
    scope: Scope<'_>,
    read_only: bool,
) -> Result<Invocation, CallError> {
    if read_only && is_mutating(name) {
        return Err("The saved Word tool is disabled in read-only mode.".into());
    }
    if !arguments.is_object() {
        return Err("Saved Word tool arguments must be a JSON object.".into());
    }
    let op = match name {
        LIST => {
            let NoArgs {} = parse(arguments)?;
            Operation::List(match scope {
                Scope::Library => None,
                Scope::Projects(projects) => Some(projects.to_vec()),
            })
        }
        READ => {
            let args: ReadArgs = parse(arguments)?;
            scope.require(&args.project_id)?;
            if let Some(id) = &args.baseline_id {
                nonblank(id, "baseline_id")?;
            }
            Operation::Read(args)
        }
        VERSIONS => {
            let args: ProjectArgs = parse(arguments)?;
            scope.require(&args.project_id)?;
            Operation::Versions(args)
        }
        READ_CHECK => {
            let args: CheckArgs = parse(arguments)?;
            scope.require(&args.project_id)?;
            if let Some(id) = &args.check_id {
                nonblank(id, "check_id")?;
            }
            Operation::Check(args)
        }
        RUN_CHECK => match parse(arguments)? {
            RunArgs::Rules {
                project_id,
                expected_baseline_id,
            } => {
                scope.require(&project_id)?;
                explicit_baseline(&expected_baseline_id, "expected_baseline_id")?;
                Operation::Post {
                    path: "/api/check",
                    payload: json!({"project_id": project_id, "expected_baseline_id": expected_baseline_id}),
                }
            }
            RunArgs::Template {
                project_id,
                expected_baseline_id,
                world_version_id,
                expected_binding_id,
                request_id,
                snapshot_reference,
            } => {
                scope.require(&project_id)?;
                explicit_baseline(&expected_baseline_id, "expected_baseline_id")?;
                nonblank(&world_version_id, "world_version_id")?;
                nonblank(&request_id, "request_id")?;
                match &expected_binding_id {
                    Value::Null => {}
                    Value::String(value) => nonblank(value, "expected_binding_id")?,
                    _ => {
                        return Err("expected_binding_id must be a nonblank string or null.".into())
                    }
                }
                let mut payload = json!({
                    "project_id": project_id, "expected_baseline_id": expected_baseline_id,
                    "world_version_id": world_version_id, "expected_binding_id": expected_binding_id,
                    "request_id": request_id, "origin": {"surface": "agent"}, "response": "summary",
                });
                if let Some(reference) = snapshot_reference {
                    payload["snapshot_reference"] = json!(reference);
                }
                Operation::Post {
                    path: "/api/template-check",
                    payload,
                }
            }
        },
        SUBMIT => {
            let args: SubmitArgs = parse(arguments)?;
            scope.require(&args.project_id)?;
            explicit_baseline(&args.expected_baseline_id, "expected_baseline_id")?;
            for (field, value) in [
                ("request_id", &args.request_id),
                ("filename", &args.filename),
                ("content_base64", &args.content_base64),
                ("reason", &args.reason),
            ] {
                nonblank(value, field)?;
            }
            Operation::Post {
                path: "/api/baseline",
                payload: json!({
                    "project_id": args.project_id, "expected_baseline_id": args.expected_baseline_id,
                    "request_id": args.request_id, "filename": args.filename, "reason": args.reason,
                    "content_base64": args.content_base64, "source_upload": args.source_upload,
                }),
            }
        }
        EXPORT => {
            let args: ExportArgs = parse(arguments)?;
            scope.require(&args.project_id)?;
            explicit_baseline(&args.baseline_id, "baseline_id")?;
            match (&args.format, &args.render_bundle_id) {
                (ExportFormat::Pdf, Some(id)) => nonblank(id, "render_bundle_id")?,
                (ExportFormat::Pdf, None) => {
                    return Err("PDF export requires an explicit retained render_bundle_id.".into())
                }
                (ExportFormat::Docx, Some(_)) => {
                    return Err("render_bundle_id is available for PDF export.".into())
                }
                (ExportFormat::Docx, None) => {}
            }
            Operation::Export(args)
        }
        _ => return Err("Unknown saved Word tool.".into()),
    };
    Ok(Invocation(op))
}

fn query(path: &str, fields: &[(&str, &str)]) -> String {
    let url = Url::parse_with_params("http://127.0.0.1/", fields)
        .expect("the Workbench query encoder uses a static valid URL");
    format!("{path}?{}", url.query().unwrap_or_default())
}

fn manuscript_query(project_id: &str, baseline_id: &str) -> String {
    query(
        "/api/manuscript",
        &[("project_id", project_id), ("baseline_id", baseline_id)],
    )
}

async fn request(
    connection: &WorkbenchConnection,
    path: &str,
    payload: Option<Value>,
) -> Result<CallOutcome, CallError> {
    let WorkbenchResponse {
        status,
        body,
        journal_committed,
    } = connection.request(path, payload).await?;
    if !status.is_success() {
        return Err(CallError::workbench(status, body));
    }
    Ok(CallOutcome {
        value: body,
        journal_committed,
    })
}

async fn project(connection: &WorkbenchConnection, project_id: &str) -> Result<Value, CallError> {
    Ok(request(
        connection,
        &query("/api/project", &[("project_id", project_id)]),
        None,
    )
    .await?
    .value)
}

pub async fn manuscript_project(
    connection: &WorkbenchConnection,
    project_id: &str,
) -> Result<Value, CallError> {
    let project = project(connection, project_id).await?;
    if project["role"] != "manuscript" {
        return Err("The selected Workbench project is not a saved manuscript.".into());
    }
    Ok(project)
}

impl Operation {
    fn project_id(&self) -> Option<&str> {
        match self {
            Self::List(_) => None,
            Self::Read(args) => Some(args.project_id.as_str()),
            Self::Versions(args) => Some(args.project_id.as_str()),
            Self::Check(args) => Some(args.project_id.as_str()),
            Self::Post { payload, .. } => payload["project_id"].as_str(),
            Self::Export(args) => Some(args.project_id.as_str()),
        }
    }
}

impl Invocation {
    pub async fn execute(self, connection: &WorkbenchConnection) -> Result<CallOutcome, CallError> {
        self.execute_guarded(connection, future::ready(Ok(())))
            .await
    }

    /// Ask the host to revalidate write authority immediately before a mutating request.
    pub async fn execute_guarded(
        self,
        connection: &WorkbenchConnection,
        before_post: impl Future<Output = Result<(), String>>,
    ) -> Result<CallOutcome, CallError> {
        if let Some(id) = self.0.project_id() {
            manuscript_project(connection, id).await?;
        }
        let result = match self.0 {
            Operation::List(Some(ids)) => {
                let mut projects = Vec::new();
                for id in ids {
                    let project = project(connection, &id).await?;
                    if project["role"] == "manuscript" {
                        projects.push(project);
                    }
                }
                json!({"projects": projects})
            }
            Operation::List(None) => {
                let state = request(connection, "/api/state", None).await?.value;
                json!({"projects": state["projects"]})
            }
            Operation::Read(args) => {
                return request(
                    connection,
                    &manuscript_query(
                        &args.project_id,
                        args.baseline_id.as_deref().unwrap_or("current"),
                    ),
                    None,
                )
                .await;
            }
            Operation::Versions(args) => {
                let path = query(
                    "/api/manuscript",
                    &[
                        ("project_id", &args.project_id),
                        ("baseline_id", "current"),
                        ("detail", "versions"),
                    ],
                );
                let manuscript = request(connection, &path, None).await?.value;
                json!({"project_id": args.project_id, "current_baseline_id": manuscript["baseline"]["baseline_id"], "baselines": manuscript["baselines"]})
            }
            Operation::Check(CheckArgs {
                project_id,
                check_id: Some(check_id),
            }) => {
                return request(
                    connection,
                    &query(
                        "/api/check",
                        &[("project_id", &project_id), ("check_id", &check_id)],
                    ),
                    None,
                )
                .await;
            }
            Operation::Check(CheckArgs {
                project_id,
                check_id: None,
            }) => {
                let history = request(
                    connection,
                    &query("/api/history", &[("project_id", &project_id)]),
                    None,
                )
                .await?
                .value;
                json!({"project_id": project_id, "checks": history["checks"]})
            }
            Operation::Post { path, payload } => {
                before_post.await?;
                return request(connection, path, Some(payload)).await;
            }
            Operation::Export(args) => match args.format {
                ExportFormat::Docx => export_docx(connection, args).await?,
                ExportFormat::Pdf => export_pdf(connection, args).await?,
            },
        };
        Ok(CallOutcome {
            value: result,
            journal_committed: false,
        })
    }
}

async fn export_docx(
    connection: &WorkbenchConnection,
    args: ExportArgs,
) -> Result<Value, CallError> {
    let path = query(
        "/api/manuscript-source",
        &[
            ("project_id", &args.project_id),
            ("baseline_id", &args.baseline_id),
        ],
    );
    let mut metadata = request(connection, &path, None).await?.value;
    let encoded = metadata
        .as_object_mut()
        .and_then(|object| object.remove("content_base64"));
    let bytes = STANDARD
        .decode(
            encoded
                .as_ref()
                .and_then(Value::as_str)
                .ok_or("Workbench did not return the saved DOCX bytes.")?,
        )
        .map_err(|_| "Workbench returned invalid saved DOCX bytes.")?;
    export_chunk(metadata, &bytes, args.offset)
}

async fn export_pdf(
    connection: &WorkbenchConnection,
    args: ExportArgs,
) -> Result<Value, CallError> {
    let bundle_id = args
        .render_bundle_id
        .expect("PDF export requires a render bundle");
    let path = query(
        "/api/render",
        &[
            ("project_id", &args.project_id),
            ("baseline_id", &args.baseline_id),
            ("bundle_id", &bundle_id),
            ("role", "pdf"),
            ("page_number", "none"),
        ],
    );
    let (status, bytes) = connection.request_bytes(&path).await?;
    if !status.is_success() {
        let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        return Err(CallError::workbench(status, body));
    }
    export_chunk(
        json!({
            "project_id": args.project_id,
            "baseline_id": args.baseline_id,
            "render_bundle_id": bundle_id,
            "sha256": format!("{:x}", Sha256::digest(&bytes)),
        }),
        &bytes,
        args.offset,
    )
}

fn export_chunk(mut metadata: Value, bytes: &[u8], offset: usize) -> Result<Value, CallError> {
    if offset >= bytes.len() {
        return Err("The export offset is outside the saved file.".into());
    }
    let end = (offset + EXPORT_CHUNK_BYTES).min(bytes.len());
    let field = if offset == 0 && end == bytes.len() {
        "content_base64"
    } else {
        "chunk_base64"
    };
    metadata["offset"] = json!(offset);
    metadata["next_offset"] = json!((end < bytes.len()).then_some(end));
    metadata["total_bytes"] = json!(bytes.len());
    metadata[field] = json!(STANDARD.encode(&bytes[offset..end]));
    Ok(metadata)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_only_removes_and_rejects_all_saved_manuscript_writes() {
        let tools = tool_definitions(true);
        assert!(tools.iter().any(|tool| tool.name == EXPORT));
        assert!(!tools.iter().any(|tool| is_mutating(&tool.name)));
        for name in [RUN_CHECK, SUBMIT] {
            assert!(matches!(
                prepare(name, json!({}), Scope::Library, true),
                Err(error) if error.message.contains("read-only")
            ));
        }
    }

    #[test]
    fn versioned_calls_require_granted_projects_and_explicit_export_baselines() {
        let allowed = ["project-local".to_owned()];
        let scope = Scope::Projects(&allowed);
        assert!(matches!(
            prepare(READ_CHECK, json!({"project_id": "project-other", "check_id": "check-one"}), scope, false),
            Err(error) if error.message.contains("outside the granted project scope")
        ));
        assert!(prepare(READ, json!({"project_id": "project-local"}), scope, true).is_ok());
        for selector in [
            json!({"project_id": "project-local"}),
            json!({"project_id": "project-local", "baseline_id": "current"}),
            json!({"project_id": "project-local", "baseline_id": "baseline-one", "format": "pdf"}),
        ] {
            assert!(prepare(EXPORT, selector, scope, true).is_err());
        }
    }

    #[test]
    fn template_mode_requires_an_explicit_binding_and_passes_through_snapshot_identity() {
        let mut args = json!({
            "project_id": "project-one", "expected_baseline_id": "baseline-one",
            "world_version_id": "world-one", "request_id": "check-one", "mode": "template",
            "snapshot_reference": {"baseline_id": "baseline-one", "source_sha256": "exact-source",
                "snapshot_artifact_version_id": "artifact-version-one", "method_version": "reader-one"},
        });
        assert!(prepare(RUN_CHECK, args.clone(), Scope::Library, false).is_err());
        args["expected_binding_id"] = Value::Null;
        let Invocation(Operation::Post { path, payload }) =
            prepare(RUN_CHECK, args.clone(), Scope::Library, false).unwrap()
        else {
            panic!("expected a Workbench POST");
        };
        assert_eq!(path, "/api/template-check");
        assert_eq!(payload["snapshot_reference"], args["snapshot_reference"]);
        assert_eq!(payload["expected_binding_id"], Value::Null);
        assert_eq!(payload["origin"]["surface"], "agent");
    }

    #[test]
    fn workbench_conflicts_keep_the_http_status_and_every_result_field() {
        let body = json!({
            "error": "Baseline changed", "status": "BASELINE_CONFLICT",
            "request_id": "attempt-one", "request_digest": "digest",
            "previous_baseline_id": "baseline-other", "result_baseline_id": null,
        });
        let response =
            CallError::workbench(StatusCode::CONFLICT, body.clone()).rpc_result(json!(9));
        assert_eq!(response["id"], 9);
        assert_eq!(response["result"]["isError"], true);
        let structured = &response["result"]["structuredContent"];
        assert_eq!(structured["http_status"], 409);
        assert_eq!(structured["workbench"], body);
        assert_eq!(
            response["result"]["content"][0]["text"],
            structured.to_string()
        );
    }
}
