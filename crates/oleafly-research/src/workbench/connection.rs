//! Connect only to a Workbench instance explicitly selected by library or child handle.

use std::io;
#[cfg(unix)]
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::prelude::{Engine as _, BASE64_URL_SAFE_NO_PAD};
use reqwest::header::HeaderValue;
use reqwest::{Client, Response, StatusCode, Url};
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const HTTP_CONTRACT_VERSION: &str = "journal-http-1.21.0";
pub const JOURNAL_COMMIT_HEADER: &str = "X-RFW-Journal-Commit";
pub const WORKBENCH_PYTHON_MODULE: &str = "research_file_workbench.workbench.launcher";
const INSTANCE_PROTOCOL: &str = "oleafly-workbench-instance-1";
const TOKEN_HEADER: &str = "X-RFW-Token";
const INSTANCE_PATH: &str = "/api/instance";
const STOP_PATH: &str = "/api/instance/stop";
const INSTANCE_DIRECTORY: &str = ".oleafly-workbench";
const INSTANCE_DESCRIPTOR: &str = "instance.json";
const LAUNCHER_LOCK: &str = "launcher.lock";
const MAX_DESCRIPTOR_BYTES: u64 = 16 * 1024;
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(25);

/// A successful authenticated request can still return a structured domain refusal.
pub struct WorkbenchResponse {
    pub status: StatusCode,
    pub body: Value,
    pub journal_committed: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WorkbenchInstance {
    protocol_version: String,
    contract_version: String,
    owner: WorkbenchOwner,
    address: String,
    library_root: PathBuf,
    library_device: u64,
    library_inode: u64,
    pub pid: u32,
    instance_id: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum WorkbenchOwner {
    Desktop,
    Independent,
}

impl WorkbenchOwner {
    fn marker(self) -> &'static str {
        match self {
            Self::Desktop => "desktop",
            Self::Independent => "independent",
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkbenchDescriptor {
    instance: WorkbenchInstance,
    token: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InstanceProof {
    instance: WorkbenchInstance,
    proof: String,
}

#[derive(Clone)]
pub struct WorkbenchConnection {
    instance: WorkbenchInstance,
    address: Url,
    token: HeaderValue,
    client: Client,
}

impl WorkbenchConnection {
    #[cfg(feature = "test-support")]
    pub fn test_connection(address: &str) -> Self {
        Self {
            address: Url::parse(address).unwrap(),
            instance: WorkbenchInstance {
                protocol_version: INSTANCE_PROTOCOL.into(),
                contract_version: HTTP_CONTRACT_VERSION.into(),
                owner: WorkbenchOwner::Desktop,
                address: address.into(),
                library_root: PathBuf::new(),
                library_device: 0,
                library_inode: 0,
                pid: std::process::id(),
                instance_id: String::new(),
            },
            token: HeaderValue::from_static("test-token"),
            client: Client::builder().no_proxy().build().unwrap(),
        }
    }

    pub fn library_root(&self) -> &Path {
        &self.instance.library_root
    }

    pub fn instance(&self) -> &WorkbenchInstance {
        &self.instance
    }

    pub fn externally_managed(&self) -> bool {
        self.instance.owner == WorkbenchOwner::Independent
    }

    /// Resolve the instance for a new operation in the originally selected library.
    pub async fn rediscover_independent(&self) -> Result<Option<Self>, String> {
        if !self.externally_managed() {
            return Err("This Workbench is owned by the desktop.".into());
        }
        let Some((root, descriptor)) =
            discover_descriptor(self.library_root(), Some(self.instance.clone())).await?
        else {
            return Ok(None);
        };
        if descriptor.instance == self.instance
            && descriptor.token.as_bytes() == self.token.as_bytes()
        {
            require_live_process(self.instance.pid)?;
            return Ok(Some(self.clone()));
        }
        connect_discovered(&root, descriptor).await.map(Some)
    }

    pub async fn request(
        &self,
        path: &str,
        payload: Option<Value>,
    ) -> Result<WorkbenchResponse, String> {
        self.request_with_timeout(path, payload, REQUEST_TIMEOUT)
            .await
    }

    pub async fn request_with_timeout(
        &self,
        path: &str,
        payload: Option<Value>,
        timeout: Duration,
    ) -> Result<WorkbenchResponse, String> {
        let response = self.domain_request(path, payload, timeout).await?;
        let status = response.status();
        let journal_committed = response
            .headers()
            .get(JOURNAL_COMMIT_HEADER)
            .is_some_and(|value| value == "1");
        let body = response
            .json()
            .await
            .map_err(|error| format!("Invalid Workbench response: {}", error.without_url()))?;
        Ok(WorkbenchResponse {
            status,
            body,
            journal_committed,
        })
    }

    pub async fn request_bytes(&self, path: &str) -> Result<(StatusCode, Vec<u8>), String> {
        let response = self.domain_request(path, None, REQUEST_TIMEOUT).await?;
        let status = response.status();
        let body = response.bytes().await.map_err(|error| {
            format!("Could not read Workbench response: {}", error.without_url())
        })?;
        Ok((status, body.to_vec()))
    }

    async fn domain_request(
        &self,
        path: &str,
        payload: Option<Value>,
        timeout: Duration,
    ) -> Result<Response, String> {
        if !path.starts_with("/api/") {
            return Err("Choose a Workbench API operation.".into());
        }
        let url = self.address.join(path).map_err(|error| error.to_string())?;
        if !url.path().strip_prefix("/api/").is_some_and(|route| {
            !route.is_empty()
                && !matches!(route, "session" | "instance")
                && route
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        }) || url.fragment().is_some()
        {
            return Err("Choose a Workbench API operation.".into());
        }
        self.send(url, payload, timeout).await
    }

    async fn send(
        &self,
        url: Url,
        payload: Option<Value>,
        timeout: Duration,
    ) -> Result<Response, String> {
        if self.externally_managed() {
            require_live_process(self.instance.pid)?;
        }
        let request = match payload {
            Some(payload) => self.client.post(url).json(&payload),
            None => self.client.get(url),
        };
        request
            .timeout(timeout)
            .header(TOKEN_HEADER, self.token.clone())
            .send()
            .await
            .map_err(|error| format!("Workbench request failed: {}", error.without_url()))
    }

    pub async fn request_stop(&self) -> Result<(), String> {
        if !self.externally_managed() {
            return Err("Only an independent Workbench can be stopped through discovery.".into());
        }
        let response = self
            .send(
                self.address.join(STOP_PATH).expect("fixed lifecycle route"),
                Some(json!({"instance_id": self.instance.instance_id})),
                PROBE_TIMEOUT,
            )
            .await?;
        if response.status() != StatusCode::OK {
            return Err(format!(
                "Workbench refused to stop ({}).",
                response.status()
            ));
        }
        let path = self
            .library_root()
            .join(INSTANCE_DIRECTORY)
            .join(INSTANCE_DESCRIPTOR);
        tokio::time::timeout(PROBE_TIMEOUT, async {
            loop {
                match tokio::fs::symlink_metadata(&path).await {
                    Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
                    Err(error) => {
                        return Err(format!("Could not confirm Workbench shutdown: {error}"))
                    }
                    Ok(_) => tokio::time::sleep(Duration::from_millis(50)).await,
                }
            }
        })
        .await
        .map_err(|_| "Workbench acknowledged stop but did not release its descriptor.".to_owned())?
    }
}

/// A missing descriptor is returned as `None`. A descriptor which cannot prove
/// its identity is refused, so the caller cannot mistake it for an unused library.
pub async fn discover(library_root: &Path) -> Result<Option<WorkbenchConnection>, String> {
    let Some((root, descriptor)) = discover_descriptor(library_root, None).await? else {
        return Ok(None);
    };
    connect_discovered(&root, descriptor).await.map(Some)
}

async fn discover_descriptor(
    library_root: &Path,
    previous: Option<WorkbenchInstance>,
) -> Result<Option<(PathBuf, WorkbenchDescriptor)>, String> {
    let path = library_root.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let root = match dunce::canonicalize(&path) {
            Ok(root) => root,
            Err(error) if error.kind() == io::ErrorKind::NotFound && previous.is_none() => {
                return Ok(None)
            }
            Err(error) => {
                return Err(format!(
                    "Cannot open Workbench library {}: {error}",
                    path.display()
                ))
            }
        };
        #[cfg(unix)]
        if let Some(previous) = &previous {
            let metadata = std::fs::metadata(&root).map_err(|error| error.to_string())?;
            if root != previous.library_root || !library_matches(previous, &metadata) {
                return Err("The selected Workbench library directory has changed.".into());
            }
        }
        let descriptor = read_descriptor(&root)?;
        #[cfg(unix)]
        if let (Some(previous), Some(descriptor)) = (&previous, &descriptor) {
            let instance = &descriptor.instance;
            if instance.library_root != previous.library_root
                || instance.library_device != previous.library_device
                || instance.library_inode != previous.library_inode
            {
                return Err("The descriptor belongs to a different Workbench library.".into());
            }
        }
        Ok(descriptor.map(|descriptor| (root, descriptor)))
    })
    .await
    .map_err(|error| format!("Could not read Workbench discovery: {error}"))?
}

async fn connect_discovered(
    root: &Path,
    descriptor: WorkbenchDescriptor,
) -> Result<WorkbenchConnection, String> {
    connect(descriptor, root, WorkbenchOwner::Independent, None)
        .await
        .map_err(|error| {
            let descriptor = root.join(INSTANCE_DIRECTORY).join(INSTANCE_DESCRIPTOR);
            format!(
                "Refused Workbench descriptor {}. {error}",
                descriptor.display()
            )
        })
}

#[cfg(unix)]
fn library_matches(instance: &WorkbenchInstance, metadata: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    (instance.library_device, instance.library_inode) == (metadata.dev(), metadata.ino())
}

#[cfg(unix)]
fn read_descriptor(root: &Path) -> Result<Option<WorkbenchDescriptor>, String> {
    let path = root.join(INSTANCE_DIRECTORY).join(INSTANCE_DESCRIPTOR);
    let result = (|| -> Result<Option<_>, String> {
        let Some(file) = open_private_runtime_file(&path)? else {
            return Ok(None);
        };
        let mut bytes = Vec::new();
        file.take(MAX_DESCRIPTOR_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| error.to_string())?;
        parse_descriptor(&bytes).map(Some)
    })();
    result.map_err(|error| format!("Refused Workbench descriptor {}. {error}", path.display()))
}

#[cfg(not(unix))]
fn read_descriptor(_root: &Path) -> Result<Option<WorkbenchDescriptor>, String> {
    Err("Independent Workbench discovery needs private POSIX library storage.".into())
}

#[cfg(unix)]
fn open_private_runtime_file(path: &Path) -> Result<Option<std::fs::File>, String> {
    use std::fs::{self, OpenOptions};
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    let directory = path.parent().expect("instance directory");
    let metadata = match fs::symlink_metadata(directory) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    // Both the runtime directory and its files belong to this login account.
    let uid = unsafe { libc::geteuid() };
    if !metadata.is_dir() || metadata.uid() != uid || metadata.mode() & 0o077 != 0 {
        return Err("The Workbench instance directory is not private.".into());
    }
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.uid() != uid || metadata.mode() & 0o077 != 0 {
        return Err("The Workbench runtime file is not private.".into());
    }
    Ok(Some(file))
}

/// Observe ownership when there is no independent descriptor. A private
/// desktop child keeps the launch lock without advertising a credential.
pub fn launcher_in_use(library_root: &Path) -> Result<bool, String> {
    #[cfg(unix)]
    {
        let path = library_root.join(INSTANCE_DIRECTORY).join(LAUNCHER_LOCK);
        let Some(file) = open_private_runtime_file(&path)? else {
            return Ok(false);
        };
        return match fs4::FileExt::try_lock_shared(&file) {
            Ok(()) => Ok(false),
            Err(fs4::TryLockError::WouldBlock) => Ok(true),
            Err(fs4::TryLockError::Error(error)) => Err(error.to_string()),
        };
    }
    #[cfg(not(unix))]
    {
        let _ = library_root;
        Ok(false)
    }
}

fn parse_descriptor(bytes: &[u8]) -> Result<WorkbenchDescriptor, String> {
    if bytes.len() as u64 > MAX_DESCRIPTOR_BYTES {
        return Err("The Workbench instance descriptor exceeds its size limit.".into());
    }
    serde_json::from_slice(bytes)
        .map_err(|_| "The Workbench instance descriptor is invalid.".into())
}

pub async fn connect_child(
    library_root: &Path,
    pid: u32,
    ready: &[u8],
) -> Result<WorkbenchConnection, String> {
    connect(
        parse_descriptor(ready)?,
        library_root,
        WorkbenchOwner::Desktop,
        Some(pid),
    )
    .await
}

async fn connect(
    descriptor: WorkbenchDescriptor,
    root: &Path,
    owner: WorkbenchOwner,
    pid: Option<u32>,
) -> Result<WorkbenchConnection, String> {
    let WorkbenchDescriptor { instance, token } = descriptor;
    if instance.protocol_version != INSTANCE_PROTOCOL
        || instance.contract_version != HTTP_CONTRACT_VERSION
    {
        return Err("This Workbench instance or HTTP protocol version is unsupported.".into());
    }
    if instance.library_root != root {
        return Err("The instance belongs to a different Workbench library.".into());
    }
    #[cfg(unix)]
    {
        let metadata = tokio::fs::metadata(root)
            .await
            .map_err(|error| error.to_string())?;
        if !library_matches(&instance, &metadata) {
            return Err("The Workbench library directory has changed since startup.".into());
        }
    }
    if instance.owner != owner || pid.is_some_and(|pid| pid != instance.pid) {
        return Err("The Workbench process ownership does not match.".into());
    }
    if owner == WorkbenchOwner::Independent {
        require_live_process(instance.pid)?;
    }
    if !valid_opaque_id(&instance.instance_id)
        || token.len() != 43
        || !BASE64_URL_SAFE_NO_PAD
            .decode(&token)
            .is_ok_and(|value| value.len() == 32)
    {
        return Err("The Workbench instance identifier or session credential is invalid.".into());
    }
    let address = loopback_url(&instance.address)?;
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|error| error.to_string())?;
    let mut url = address.join(INSTANCE_PATH).expect("fixed lifecycle route");
    let challenge = format!("{:032x}", rand::random::<u128>());
    url.query_pairs_mut().append_pair("challenge", &challenge);
    let response = client
        .get(url)
        .timeout(PROBE_TIMEOUT)
        .send()
        .await
        .map_err(|_| {
            "The Workbench instance did not respond. Its descriptor may be stale.".to_owned()
        })?;
    if response.status() != StatusCode::OK {
        return Err("The endpoint refused the Workbench instance identity check.".into());
    }
    let response: InstanceProof = response
        .json()
        .await
        .map_err(|_| "The endpoint did not return a Workbench instance proof.".to_owned())?;
    let proof = BASE64_URL_SAFE_NO_PAD
        .decode(response.proof)
        .unwrap_or_default();
    let library_root = instance
        .library_root
        .to_str()
        .ok_or("Workbench library paths must use UTF-8.")?;
    let message = [
        &instance.protocol_version,
        &instance.contract_version,
        instance.owner.marker(),
        &instance.address,
        library_root,
        &instance.library_device.to_string(),
        &instance.library_inode.to_string(),
        &instance.pid.to_string(),
        &instance.instance_id,
        &challenge,
    ]
    .join("\0");
    if response.instance != instance
        || hmac::verify(
            &hmac::Key::new(hmac::HMAC_SHA256, token.as_bytes()),
            message.as_bytes(),
            &proof,
        )
        .is_err()
    {
        return Err(
            "The live Workbench instance or session credential does not match the descriptor."
                .into(),
        );
    }
    let mut token: HeaderValue = token.parse().map_err(|_| "Invalid Workbench credential.")?;
    token.set_sensitive(true);
    Ok(WorkbenchConnection {
        instance,
        address,
        token,
        client,
    })
}

fn loopback_url(address: &str) -> Result<Url, String> {
    let url = Url::parse(address).map_err(|_| "Invalid Workbench loopback address.")?;
    if !url
        .port()
        .is_some_and(|port| port != 0 && address == format!("http://127.0.0.1:{port}/"))
    {
        return Err("Workbench must use a bound numeric IPv4 loopback address.".into());
    }
    Ok(url)
}

fn valid_opaque_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

#[cfg(unix)]
fn require_live_process(pid: u32) -> Result<(), String> {
    if i32::try_from(pid).is_ok_and(|pid| pid > 0 && unsafe { libc::kill(pid, 0) } == 0) {
        Ok(())
    } else {
        Err("The Workbench process is no longer live. Its descriptor may be stale.".into())
    }
}

#[cfg(not(unix))]
fn require_live_process(_pid: u32) -> Result<(), String> {
    Err("Independent Workbench verification needs POSIX process identity.".into())
}

#[derive(Clone, Copy, Debug)]
pub enum BundledEngineIssue {
    UnsupportedPlatform,
    OmittedFromPublicRelease,
    Damaged,
}

pub fn local_workbench_build() -> bool {
    matches!(
        option_env!("OLEAFLY_WORKBENCH_BUNDLE_POLICY").map(str::trim),
        None | Some("" | "local")
    )
}

pub fn resolve_bundled_executable(resources: &Path) -> Result<PathBuf, BundledEngineIssue> {
    use BundledEngineIssue::{Damaged, OmittedFromPublicRelease, UnsupportedPlatform};
    if !cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        return Err(UnsupportedPlatform);
    }
    if !local_workbench_build() {
        return Err(OmittedFromPublicRelease);
    }
    let resources = resources.canonicalize().map_err(|_| Damaged)?;
    let engine_root = resources.join("resources/research-workbench");
    match engine_root.symlink_metadata() {
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Err(OmittedFromPublicRelease)
        }
        Err(_) => return Err(Damaged),
        Ok(_) => {}
    }
    let engine_root = engine_root.canonicalize().map_err(|_| Damaged)?;
    if !engine_root.starts_with(&resources) || !engine_root.is_dir() {
        return Err(Damaged);
    }
    let has_payload = std::fs::read_dir(&engine_root)
        .map_err(|_| Damaged)?
        .any(|entry| {
            entry.is_ok_and(|entry| entry.file_name() != std::ffi::OsStr::new(".gitkeep"))
        });
    if !has_payload {
        return Err(OmittedFromPublicRelease);
    }
    let executable = engine_root
        .join("rfw-workbench")
        .canonicalize()
        .map_err(|_| Damaged)?;
    if !executable.starts_with(&engine_root) || !executable.is_file() {
        return Err(Damaged);
    }
    Ok(executable)
}
