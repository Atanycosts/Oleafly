use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use clap::{Args, Subcommand};
use oleafly_research::workbench::{
    discover, launcher_in_use, local_workbench_build, resolve_bundled_executable,
    WorkbenchConnection, WORKBENCH_PYTHON_MODULE,
};
use serde_json::json;

use super::CommandModule;
use crate::contract::{path_arg, CliError, Context, ErrorKind, Outcome};

#[derive(Debug, Subcommand)]
pub enum Commands {
    /// Manage a local Workbench for one explicitly selected library (development and internal builds)
    Workbench(WorkbenchArgs),
}

#[derive(Debug, Args)]
pub struct WorkbenchArgs {
    #[command(subcommand)]
    action: Action,
}

#[derive(Debug, Subcommand)]
enum Action {
    /// Start an independent local Workbench and wait for verified readiness
    Start(LibraryArgs),
    /// Inspect the independent instance for this library
    Status(LibraryArgs),
    /// Stop the verified independent instance for this library
    Stop(LibraryArgs),
}

#[derive(Debug, Args)]
struct LibraryArgs {
    #[arg(long, value_name = "PATH", value_parser = path_arg)]
    library_root: PathBuf,
}

impl CommandModule for Commands {
    fn name(&self) -> &'static str {
        let Self::Workbench(WorkbenchArgs { action }) = self;
        match action {
            Action::Start(_) => "workbench start",
            Action::Status(_) => "workbench status",
            Action::Stop(_) => "workbench stop",
        }
    }

    async fn run(self, ctx: &Context) -> Result<Outcome, CliError> {
        let Self::Workbench(WorkbenchArgs { action }) = self;
        require_independent_support()?;
        let library = match &action {
            Action::Start(library) | Action::Status(library) | Action::Stop(library) => library,
        };
        let path = std::path::absolute(&library.library_root).map_err(CliError::from)?;
        let existing = discover(&path).await.map_err(refused)?;
        match (action, existing) {
            (Action::Start(_), None) => {
                let connection = start(ctx, &path).await?;
                Ok(running(ctx, &connection))
            }
            (Action::Start(_) | Action::Status(_), Some(connection)) => {
                Ok(running(ctx, &connection))
            }
            (Action::Stop(_), Some(connection)) => {
                connection.request_stop().await.map_err(refused)?;
                Ok(stopped(ctx, connection.library_root()))
            }
            (action, None) => {
                let path = dunce::canonicalize(&path).unwrap_or(path);
                if launcher_in_use(&path).map_err(refused)? {
                    let message = format!(
                        "A Workbench launcher holds {} with no independent instance available.",
                        path.display()
                    );
                    if matches!(action, Action::Stop(_)) {
                        return Err(refused(message));
                    }
                    ctx.say(message);
                    return Ok(Outcome::success(
                        json!({"state": "in_use", "library_root": path}),
                    ));
                }
                Ok(stopped(ctx, &path))
            }
        }
    }
}

pub(crate) fn require_independent_support() -> Result<(), CliError> {
    if cfg!(unix) && local_workbench_build() && (cfg!(debug_assertions) || bundled().is_some()) {
        return Ok(());
    }
    Err(CliError::new(
        ErrorKind::MissingTool,
        "workbench.unavailable",
        "Independent Workbench is available on macOS and Linux development builds and internal Apple Silicon app bundles.",
    ))
}

fn bundled() -> Option<PathBuf> {
    let exe = crate::app_paths::own_executable()?;
    let macos = exe.parent()?;
    if !macos.ends_with("Contents/MacOS") || macos.parent()?.parent()?.extension()? != "app" {
        return None;
    }
    resolve_bundled_executable(&macos.parent()?.join("Resources")).ok()
}

fn start_command() -> Result<Command, CliError> {
    if let Some(executable) = bundled() {
        return Ok(Command::new(executable));
    }
    if cfg!(debug_assertions) {
        if let Some(python) = std::env::var_os("OLEAFLY_WORKBENCH_PYTHON").filter(|p| !p.is_empty())
        {
            let mut command = Command::new(python);
            command.args(["-I", "-B", "-u", "-m", WORKBENCH_PYTHON_MODULE]);
            return Ok(command);
        }
    }
    Err(CliError::new(
        ErrorKind::MissingTool,
        "workbench.runtime_unavailable",
        "Run `pnpm workbench:setup` and set OLEAFLY_WORKBENCH_PYTHON to the Workbench environment's Python.",
    ))
}

fn refused(error: impl Into<String>) -> CliError {
    CliError::new(ErrorKind::Conflict, "workbench.instance_refused", error)
}

fn running(ctx: &Context, connection: &WorkbenchConnection) -> Outcome {
    ctx.say(format!(
        "Independent Workbench is running for {} (PID {}).",
        connection.library_root().display(),
        connection.instance().pid,
    ));
    Outcome::success(json!({
        "state": "running",
        "library_root": connection.library_root(),
        "instance": connection.instance(),
    }))
}

fn stopped(ctx: &Context, library_root: &Path) -> Outcome {
    ctx.say(format!(
        "Independent Workbench is stopped for {}.",
        library_root.display()
    ));
    Outcome::success(json!({"state": "stopped", "library_root": library_root}))
}

/// A failed or interrupted start may terminate only the child it created.
struct StartingChild(Option<Child>);

impl Drop for StartingChild {
    fn drop(&mut self) {
        if let Some(child) = self.0.as_mut() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

async fn start(ctx: &Context, library_root: &Path) -> Result<WorkbenchConnection, CliError> {
    let mut command = start_command()?;
    command
        .arg("--library-root")
        .arg(library_root)
        .arg("--independent")
        .env_remove("PYTHONPATH")
        .env_remove("PYTHONHOME")
        .env_remove("OLEAFLY_WORKBENCH_PYTHON")
        .env_remove("OLEAFLY_FONT_DIRS")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    if let Some(data_root) = ctx.data_root() {
        let assets = std::path::absolute(data_root)
            .map_err(CliError::from)?
            .join("assets");
        let fonts = std::env::join_paths([
            assets.join("fonts"),
            assets.join(oleafly_core::typst_toolchain::TYPST_FONT_PACKS_DIR),
            assets.join("resolved-fonts"),
        ])
        .map_err(|error| CliError::usage(error.to_string()))?;
        command.env("OLEAFLY_FONT_DIRS", fonts);
    }
    crate::process::detach(&mut command);
    let mut child = StartingChild(Some(command.spawn().map_err(CliError::from)?));
    let process = child.0.as_mut().expect("own starting Workbench");
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(connection) = discover(library_root).await.map_err(refused)? {
            if connection.instance().pid == process.id() {
                child.0 = None;
            }
            return Ok(connection);
        }
        if let Some(status) = process.try_wait().map_err(CliError::from)? {
            // stderr is only read after the child exits. The launcher never writes credentials here.
            let mut stderr = String::new();
            if let Some(output) = process.stderr.take() {
                use std::io::Read;
                output
                    .take(8192)
                    .read_to_string(&mut stderr)
                    .map_err(CliError::from)?;
            }
            return Err(CliError::new(
                ErrorKind::System,
                "workbench.start_failed",
                format!(
                    "Workbench exited before readiness ({status}). {}",
                    stderr.trim()
                ),
            ));
        }
        if Instant::now() >= deadline {
            return Err(CliError::new(
                ErrorKind::System,
                "workbench.start_timeout",
                "Workbench startup timed out.",
            ));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}
