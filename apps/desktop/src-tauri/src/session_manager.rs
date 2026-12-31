use crate::logging::best_effort;
use crate::unanswered_upload::{
  NotKept, UnansweredUpload, UploadCopy, UploadsInFlight,
};
use futures_util::{StreamExt, future::join_all};
use notify::{
  Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher,
  event::{AccessKind, AccessMode},
};
use reqwest::header::{CONTENT_LENGTH, CONTENT_TYPE};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::{Cursor, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

use crate::config;
pub use crate::config::normalize_api_base_url;
use crate::diagnostics::{
  DiagnosticNotificationPreferences, DiagnosticSession, DiagnosticStoreLoadIssue,
  DiagnosticUpdate, DiagnosticsInput, render_diagnostics,
};
use crate::document_sessions::{
  self, AccountOwner, CheckpointLanding, CopyRetirement, EditorState, KeptNotice,
  RetiredSession,
};
use crate::http_client::DesktopHttpClient;
use crate::remote_refusal::{RemoteEnd, RemoteRefusal, read_refusal};
use crate::session_store::{self, PersistedDesktopSession, StoreLoadIssue};
use crate::types::*;
use zip::ZipArchive;

mod phase;

use phase::SessionPhase;

/// Per-dialog response senders, keyed by dialog label to avoid race conditions
/// when multiple takeover requests arrive for different sessions.
static TAKEOVER_SENDERS: std::sync::Mutex<
  Option<HashMap<String, tokio::sync::oneshot::Sender<bool>>>,
> = std::sync::Mutex::new(None);

fn init_takeover_senders() {
  let mut guard = TAKEOVER_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
  if guard.is_none() {
    *guard = Some(HashMap::new());
  }
}

/// Register a oneshot sender for a dialog label, returning the receiver.
fn register_takeover_dialog(label: &str) -> tokio::sync::oneshot::Receiver<bool> {
  init_takeover_senders();
  let (tx, rx) = tokio::sync::oneshot::channel();
  let mut guard = TAKEOVER_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
  if let Some(ref mut map) = *guard {
    map.insert(label.to_string(), tx);
  }
  drop(guard);
  rx
}

/// Called by the takeover dialog's Allow/Deny buttons via invoke.
pub fn set_takeover_response(label: &str, approved: bool) {
  let mut guard = TAKEOVER_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
  if let Some(ref mut map) = *guard
    && let Some(tx) = map.remove(label)
    && tx.send(approved).is_err()
  {
    tracing::debug!("takeover answer had no waiter");
  }
}

const CHECKPOINT_DEBOUNCE: Duration = Duration::from_millis(1200);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(20);
const REMOTE_SAVE_TIMEOUT: Duration = Duration::from_secs(60);
const RETRY_INTERVAL: Duration = Duration::from_secs(15);
const KEYCHAIN_RESTORE_TIMEOUT: Duration = Duration::from_secs(10);
const OPEN_PROBE_INTERVAL: Duration = Duration::from_secs(1);
const OPEN_PROBE_IDLE_INTERVAL: Duration = Duration::from_secs(15);
const CLOSED_RECHECK_COUNT: u8 = 5;
const LIBRE_OFFICE_LOCK_PREFIX: &str = ".~lock.";
const LIBRE_OFFICE_LOCK_SUFFIX: &str = "#";
const MICROSOFT_OFFICE_LOCK_PREFIX: &str = "~$";
const SUPPORT_EMAIL: &str = "hello@stll.app";
const CONTENT_TYPES_ENTRY: &str = "[Content_Types].xml";
/// The API contract's `MULTIPART_DOCUMENT_MAX_BYTES`, which `build.rs` derives
/// from the contract's source. Each checkpoint goes back as one multipart form,
/// so a larger file could be opened but never saved: it is refused before the
/// user edits it.
const MAX_OFFICE_DOWNLOAD_BYTES: u64 =
  match u64::from_str_radix(env!("STELLA_EDITABLE_DOCUMENT_MAX_BYTES"), 10) {
    Ok(bytes) => bytes,
    Err(_) => panic!("build.rs emits the document limit as a decimal integer"),
  };
const ZIP_LOCAL_FILE_HEADER_MAGIC: &[u8] = b"PK\x03\x04";
const GENERIC_OFFICE_DOWNLOAD_MIME_TYPES: &[&str] =
  &["application/octet-stream", "binary/octet-stream"];

// Internal session with runtime-only fields
struct DesktopSession {
  editor_state: EditorState,
  account_owner: AccountOwner,
  download_sha: Option<String>,
  // Persisted fields
  api_base_url: String,
  base_version_number: i64,
  entity_id: String,
  file_type: DesktopEditFileType,
  file_name: String,
  file_path: String,
  id: String,
  key: String,
  last_checkpoint_at: Option<String>,
  last_checkpoint_sha: Option<String>,
  last_error: Option<String>,
  last_local_sha: String,
  phase: SessionPhase,
  property_id: String,
  session_token: String,
  workspace_id: String,
  // Runtime-only
  generation: uuid::Uuid,
  last_observed_file: Option<FileFingerprint>,
  upload_copy: Option<UploadCopy>,
  pending_remote_close: Option<(uuid::Uuid, RemoteEnd)>,
  local_open_seen: bool,
  closed_recheck_count: u8,
  retry_notice_shown: bool,
  watcher: Option<RecommendedWatcher>,
  checkpoint_timer: Option<JoinHandle<()>>,
  open_probe_timer: Option<JoinHandle<()>>,
  sse_listener: Option<JoinHandle<()>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileFingerprint {
  size: u64,
  modified: std::time::SystemTime,
  identity: u64,
}

trait SessionFileSystem: Send + Sync {
  fn fingerprint(&self, path: &Path) -> std::io::Result<FileFingerprint>;
  fn read<'a>(
    &'a self,
    path: &'a Path,
  ) -> futures_util::future::BoxFuture<'a, std::io::Result<Vec<u8>>>;
}

struct LocalSessionFileSystem;

impl SessionFileSystem for LocalSessionFileSystem {
  fn fingerprint(&self, path: &Path) -> std::io::Result<FileFingerprint> {
    let metadata = std::fs::metadata(path)?;
    #[cfg(unix)]
    let identity = {
      use std::os::unix::fs::MetadataExt;
      metadata.ino()
    };
    #[cfg(not(unix))]
    let identity = 0;
    Ok(FileFingerprint {
      size: metadata.len(),
      modified: metadata.modified()?,
      identity,
    })
  }

  fn read<'a>(
    &'a self,
    path: &'a Path,
  ) -> futures_util::future::BoxFuture<'a, std::io::Result<Vec<u8>>> {
    Box::pin(tokio::fs::read(path))
  }
}

#[cfg(test)]
#[derive(Default)]
struct SessionCosts {
  writes: std::sync::atomic::AtomicUsize,
  emits: std::sync::atomic::AtomicUsize,
  /// The store refuses this write and every later one, as on a full disk.
  refused_from: std::sync::OnceLock<usize>,
}

struct SyncCheckpointInput {
  generation: uuid::Uuid,
  session_id: String,
  file_type: DesktopEditFileType,
  file_path: String,
  api_base_url: String,
  session_token: String,
  file_name: String,
  last_checkpoint_sha: Option<String>,
  fingerprint: FileFingerprint,
  last_local_sha: String,
  pending_finalize: bool,
  upload: UnansweredUpload,
}

impl DesktopSession {
  /// Whether the last checkpoint holds the document as it was last read.
  fn is_checkpointed(&self) -> bool {
    self.last_checkpoint_sha.as_deref() == Some(self.last_local_sha.as_str())
  }

  /// The save under the current token whose answer has not arrived, if any.
  fn unanswered_upload(&mut self, uploads: &mut UploadsInFlight) -> UnansweredUpload {
    self
      .upload_copy
      .get_or_insert_with(|| uploads.track(Path::new(&self.file_path)))
      .under(&self.session_token)
  }

  fn restored(
    persisted: PersistedDesktopSession,
    account_owner: AccountOwner,
    session_token: String,
  ) -> Self {
    Self {
      phase: SessionPhase::restored(&persisted),
      editor_state: EditorState::Unknown,
      account_owner,
      download_sha: persisted.download_sha,
      api_base_url: persisted.api_base_url,
      base_version_number: persisted.base_version_number,
      entity_id: persisted.entity_id,
      file_type: persisted.file_type,
      file_name: persisted.file_name,
      file_path: persisted.file_path,
      id: persisted.id,
      key: persisted.key,
      last_checkpoint_at: persisted.last_checkpoint_at,
      last_checkpoint_sha: persisted.last_checkpoint_sha,
      last_error: persisted.last_error,
      last_local_sha: persisted.last_local_sha,
      property_id: persisted.property_id,
      session_token,
      workspace_id: persisted.workspace_id,
      generation: uuid::Uuid::new_v4(),
      last_observed_file: None,
      upload_copy: None,
      pending_remote_close: None,
      local_open_seen: false,
      closed_recheck_count: 0,
      retry_notice_shown: false,
      watcher: None,
      checkpoint_timer: None,
      open_probe_timer: None,
      sse_listener: None,
    }
  }

  /// Starts over on the same copy with what the server says of the session;
  /// answers to requests sent before no longer count.
  fn reopen(&mut self, remote: &OpenFileRemoteSession) {
    self.generation = uuid::Uuid::new_v4();
    self.phase = SessionPhase::ready();
    self.pending_remote_close = None;
    self.base_version_number = remote.base_version_number;
    self.file_type = remote.file_type;
    self.upload_copy = None;
    self.last_checkpoint_at = remote.last_checkpoint_at.clone();
    self.last_error = None;
    self.editor_state = EditorState::Unknown;
    self.local_open_seen = false;
    self.closed_recheck_count = 0;
    self.retry_notice_shown = false;
    self.session_token = remote.session_token.clone();
  }

  fn to_persisted(&self) -> PersistedDesktopSession {
    PersistedDesktopSession {
      editor_state: self.editor_state,
      account_owner: Some(self.account_owner.clone()),
      download_sha: self.download_sha.clone(),
      api_base_url: self.api_base_url.clone(),
      base_version_number: self.base_version_number,
      entity_id: self.entity_id.clone(),
      file_type: self.file_type,
      file_name: self.file_name.clone(),
      file_path: self.file_path.clone(),
      id: self.id.clone(),
      key: self.key.clone(),
      last_checkpoint_at: self.last_checkpoint_at.clone(),
      last_checkpoint_sha: self.last_checkpoint_sha.clone(),
      last_error: self.last_error.clone(),
      last_local_sha: self.last_local_sha.clone(),
      pending_finalize: self.phase.pending_finalize(),
      property_id: self.property_id.clone(),
      status: self.phase.status(),
      takeover_detected: self.phase.taken_over(),
      workspace_id: self.workspace_id.clone(),
    }
  }

  fn to_snapshot(&self) -> SessionSnapshot {
    SessionSnapshot {
      base_version_number: self.base_version_number,
      entity_id: self.entity_id.clone(),
      file_type: self.file_type,
      file_name: self.file_name.clone(),
      file_path: self.file_path.clone(),
      id: self.id.clone(),
      last_error: self.last_error.clone(),
      last_checkpoint_at: self.last_checkpoint_at.clone(),
      pending_finalize: self.phase.pending_finalize(),
      property_id: self.property_id.clone(),
      status: self.phase.status(),
      takeover_detected: self.phase.taken_over(),
      workspace_id: self.workspace_id.clone(),
    }
  }

  /// The task that ends the session may be one of these. It goes on, or what it
  /// is about to store would be cut off, and stops by itself afterwards.
  fn cancel_timers(&mut self) {
    let current = tokio::task::try_id();
    for handle in [
      self.checkpoint_timer.take(),
      self.open_probe_timer.take(),
      self.sse_listener.take(),
    ]
    .into_iter()
    .flatten()
    {
      if current != Some(handle.id()) {
        handle.abort();
      }
    }
  }
}

pub struct OpenDocument<'a> {
  pub account: &'a crate::account::LinkedAccount,
  pub request: OpenFileRequest,
  pub prefetched_buffer: Vec<u8>,
}

#[derive(PartialEq, Eq)]
enum SessionStoreAccess {
  Pending,
  Ready,
  Unavailable,
}

#[derive(PartialEq, Eq)]
enum RetirementPass {
  Pending,
  ObserveEditors,
}

struct RetiredEditorProbeTarget {
  id: String,
  original: PathBuf,
  current: PathBuf,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RemoteClose {
  Closed,
  AwaitingFinalize,
  Outdated,
}

pub struct SessionManager {
  store_access: SessionStoreAccess,
  account_owner: Option<AccountOwner>,
  retired_sessions: Vec<RetiredSession>,
  uploads_in_flight: UploadsInFlight,
  file_system: Arc<dyn SessionFileSystem>,
  open_file_probe: Arc<dyn OpenFileProbe>,
  #[cfg(test)]
  costs: Arc<SessionCosts>,
  #[cfg(test)]
  notices: std::sync::Mutex<Vec<(String, String)>>,
  sessions: HashMap<String, DesktopSession>,
  session_ids_by_key: HashMap<String, String>,
  unconfirmed_sessions: HashMap<String, PersistedDesktopSession>,
  cleanup_paths: HashSet<String>,
  linked_account: Option<LinkedAccountSnapshot>,
  linked_account_web_origin: Option<String>,
  selected_self_host_connection: Option<TrustedSelfHostConnection>,
  notification_preferences: DesktopNotificationPreferences,
  trusted_self_host_connections: Vec<TrustedSelfHostConnection>,
  update: DesktopUpdateSnapshot,
  running_since: String,
  bridge_port: u16,
  store_path: PathBuf,
  edit_root: PathBuf,
  support_root: PathBuf,
  store_load_issue: Option<StoreLoadIssue>,
  http_client: DesktopHttpClient,
  app_handle: Option<AppHandle>,
}

fn session_key(workspace_id: &str, entity_id: &str, property_id: &str) -> String {
  format!("{workspace_id}:{entity_id}:{property_id}")
}

fn has_file_type_extension(name: &str, file_type: DesktopEditFileType) -> bool {
  Path::new(name)
    .extension()
    .and_then(|extension| extension.to_str())
    .is_some_and(|extension| {
      extension.eq_ignore_ascii_case(file_type.extension().trim_start_matches('.'))
    })
}

fn sanitize_file_name(name: &str, file_type: DesktopEditFileType) -> String {
  let base = Path::new(name)
    .file_name()
    .and_then(|n| n.to_str())
    .unwrap_or(name);

  let sanitized = base
    .replace(
      [
        '/', '"', '\\', '<', '>', '\r', '\n', '\0', '|', '*', '?', ':',
      ],
      "_",
    )
    .replace("..", "__");

  let trimmed = sanitized.trim_matches('.');
  if trimmed.is_empty() {
    return file_type.default_file_name().to_string();
  }

  if has_file_type_extension(trimmed, file_type) {
    trimmed.to_string()
  } else {
    format!("{trimmed}{}", file_type.extension())
  }
}

fn oversized_office_download_error() -> String {
  "stella desktop refused an oversized Office file download.".to_string()
}

fn oversized_office_download(overflow: std::num::TryFromIntError) -> String {
  crate::logging::log_cause(&overflow, "Office download size does not fit");
  oversized_office_download_error()
}

fn non_office_download_body_error(file_type: DesktopEditFileType) -> String {
  format!(
    "stella desktop refused a non-{} download body.",
    file_type.extension().trim_start_matches('.')
  )
}

fn is_allowed_download_content_type(
  file_type: DesktopEditFileType,
  content_type: &str,
) -> bool {
  let media_type = content_type.split(';').next().unwrap_or_default().trim();

  media_type.eq_ignore_ascii_case(file_type.mime_type())
    || GENERIC_OFFICE_DOWNLOAD_MIME_TYPES
      .iter()
      .any(|generic| media_type.eq_ignore_ascii_case(generic))
}

fn validate_office_download_response(
  file_type: DesktopEditFileType,
  response: &reqwest::Response,
) -> Result<(), String> {
  if let Some(content_length) = response.headers().get(CONTENT_LENGTH) {
    let size = content_length
      .to_str()
      .ok()
      .and_then(|value| value.parse::<u64>().ok())
      .ok_or_else(|| {
        "stella desktop received an invalid Office file download size.".to_string()
      })?;

    if size > MAX_OFFICE_DOWNLOAD_BYTES {
      return Err(oversized_office_download_error());
    }
  }

  let Some(content_type) = response.headers().get(CONTENT_TYPE) else {
    return Ok(());
  };

  let content_type =
    content_type
      .to_str()
      .map_err(crate::logging::with_cause_logged(
        "stella desktop received an invalid Office file content type.",
      ))?;

  if is_allowed_download_content_type(file_type, content_type) {
    return Ok(());
  }

  Err("stella desktop refused a non-Office file download response.".to_string())
}

async fn read_office_download_bytes(
  response: reqwest::Response,
) -> Result<Vec<u8>, String> {
  let mut bytes = Vec::new();
  let mut stream = response.bytes_stream();

  while let Some(chunk) = stream.next().await {
    let chunk = chunk.map_err(|e| {
      format!("stella desktop could not read the Office file download: {e}")
    })?;
    let current_size = u64::try_from(bytes.len()).map_err(oversized_office_download)?;
    let chunk_size = u64::try_from(chunk.len()).map_err(oversized_office_download)?;
    let next_size = current_size
      .checked_add(chunk_size)
      .ok_or_else(oversized_office_download_error)?;

    if next_size > MAX_OFFICE_DOWNLOAD_BYTES {
      return Err(oversized_office_download_error());
    }

    bytes.extend_from_slice(&chunk);
  }

  Ok(bytes)
}

fn validate_office_download_bytes(
  file_type: DesktopEditFileType,
  bytes: &[u8],
) -> Result<(), String> {
  let size = u64::try_from(bytes.len()).map_err(oversized_office_download)?;
  if size > MAX_OFFICE_DOWNLOAD_BYTES {
    return Err(oversized_office_download_error());
  }

  if !bytes.starts_with(ZIP_LOCAL_FILE_HEADER_MAGIC) {
    return Err(non_office_download_body_error(file_type));
  }

  let archive = ZipArchive::new(Cursor::new(bytes)).map_err(|error| {
    crate::logging::log_cause(&error, "Office download is not a zip archive");
    non_office_download_body_error(file_type)
  })?;
  let has_content_types = archive.index_for_name(CONTENT_TYPES_ENTRY).is_some();
  let required_entry = file_type.main_part_path();

  if has_content_types && archive.index_for_name(required_entry).is_some() {
    return Ok(());
  }

  Err(non_office_download_body_error(file_type))
}

fn hash_bytes(data: &[u8]) -> String {
  hex::encode(Sha256::digest(data))
}

fn newer_version_note(remote: &OpenFileRemoteSession) -> Option<String> {
  let newer = remote.newer_version_number?;
  Some(crate::i18n::t_fmt(
    "notification.openedNewerVersion",
    &[
      ("baseVersion", &remote.base_version_number.to_string()),
      ("currentVersion", &newer.to_string()),
    ],
  ))
}

/// Whether the copy is still the version it was opened with.
fn is_unedited(session: &DesktopSession, observed_local_sha: Option<&str>) -> bool {
  session.last_checkpoint_sha.is_none()
    && observed_local_sha.is_some()
    && observed_local_sha == session.download_sha.as_deref()
}

/// An unedited copy is not kept, so its notice names only the file.
fn closed_session_body(
  session: &DesktopSession,
  observed_local_sha: Option<&str>,
  end: RemoteEnd,
) -> String {
  if is_unedited(session, observed_local_sha) {
    return session.file_name.clone();
  }
  let key = match (session.last_checkpoint_sha.as_deref(), observed_local_sha) {
    // Only a document the person still reaches takes a new version.
    _ if !end.leaves_the_document() => "notification.sessionClosedSaved",
    (Some(checkpoint), Some(local)) if local == checkpoint => {
      "notification.sessionClosedSaved"
    }
    _ => "notification.sessionClosedUnsaved",
  };
  crate::i18n::t_fmt(key, &[("fileName", &session.file_name)])
}

fn did_remote_checkpoint_advance(
  local_checkpoint_at: &Option<String>,
  remote_checkpoint_at: &Option<String>,
) -> bool {
  let Some(remote) = remote_checkpoint_at else {
    return false;
  };
  let Some(local) = local_checkpoint_at else {
    return true;
  };
  remote > local
}

/// Whether the edit stella sent goes on in this copy.
fn goes_on_with(
  copy: &PersistedDesktopSession,
  remote: &OpenFileRemoteSession,
) -> bool {
  copy.id == remote.session_id
    && copy.file_type == remote.file_type
    && Path::new(&copy.file_path).exists()
    && !did_remote_checkpoint_advance(
      &copy.last_checkpoint_at,
      &remote.last_checkpoint_at,
    )
}

fn is_microsoft_office_lock_file_for(candidate: &str, file_name: &str) -> bool {
  let Some(candidate_suffix) = candidate.strip_prefix(MICROSOFT_OFFICE_LOCK_PREFIX)
  else {
    return false;
  };

  if candidate_suffix == file_name {
    return true;
  }

  if file_name.starts_with(MICROSOFT_OFFICE_LOCK_PREFIX) {
    return false;
  }

  let mut file_name_chars = file_name.chars();
  file_name_chars.next();
  file_name_chars.next();

  candidate_suffix == file_name_chars.as_str()
}

fn is_libre_office_lock_file_for(candidate: &str, file_name: &str) -> bool {
  candidate
    .strip_prefix(LIBRE_OFFICE_LOCK_PREFIX)
    .and_then(|name| name.strip_suffix(LIBRE_OFFICE_LOCK_SUFFIX))
    .is_some_and(|name| name == file_name)
}

fn is_temporary_lock_file_for(candidate: &str, file_name: &str) -> bool {
  is_microsoft_office_lock_file_for(candidate, file_name)
    || is_libre_office_lock_file_for(candidate, file_name)
}

async fn has_temporary_lock_file(dir: &Path, file_name: &str) -> std::io::Result<bool> {
  let mut entries = match tokio::fs::read_dir(dir).await {
    Ok(entries) => entries,
    Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
    Err(error) => return Err(error),
  };
  while let Some(entry) = entries.next_entry().await? {
    if is_temporary_lock_file_for(&entry.file_name().to_string_lossy(), file_name) {
      return Ok(true);
    }
  }
  Ok(false)
}

async fn observe_editor(
  open_files: &dyn OpenFileProbe,
  original: &Path,
  current: &Path,
) -> EditorState {
  let Some(file_name) = original.file_name() else {
    return EditorState::Unknown;
  };
  for directory in [original.parent(), current.parent()].into_iter().flatten() {
    match has_temporary_lock_file(directory, &file_name.to_string_lossy()).await {
      Ok(true) => return EditorState::Attached,
      Ok(false) => {}
      Err(error) => {
        tracing::warn!(error = %error, "document editor observation is unavailable");
        return EditorState::Unknown;
      }
    }
  }
  match tokio::fs::symlink_metadata(current).await {
    Ok(metadata) if metadata.is_file() => {}
    Ok(_) => return EditorState::Unknown,
    Err(error) if error.kind() == ErrorKind::NotFound => {
      return match tokio::fs::symlink_metadata(original).await {
        Err(error) if error.kind() == ErrorKind::NotFound => EditorState::Missing,
        Ok(_) => EditorState::Unknown,
        Err(error) => {
          tracing::warn!(error = %error, "document editor observation is unavailable");
          EditorState::Unknown
        }
      };
    }
    Err(error) => {
      tracing::warn!(error = %error, "document editor observation is unavailable");
      return EditorState::Unknown;
    }
  }
  open_files.observe(current).await
}

/// Answers whether another process holds a document open. Lock hints and path
/// existence stay in `observe_editor`; only the OS handle query sits behind
/// this seam.
trait OpenFileProbe: Send + Sync {
  fn observe<'a>(
    &'a self,
    path: &'a Path,
  ) -> futures_util::future::BoxFuture<'a, EditorState>;
}

fn default_open_file_probe() -> Arc<dyn OpenFileProbe> {
  // Test builds never query OS handles: the probe's latency on a loaded
  // runner is not the behavior under test.
  #[cfg(test)]
  {
    Arc::new(FixedOpenFileProbe(EditorState::Closed))
  }
  #[cfg(not(test))]
  {
    Arc::new(NativeOpenFileProbe)
  }
}

#[cfg(test)]
struct FixedOpenFileProbe(EditorState);

#[cfg(test)]
impl OpenFileProbe for FixedOpenFileProbe {
  fn observe<'a>(
    &'a self,
    _path: &'a Path,
  ) -> futures_util::future::BoxFuture<'a, EditorState> {
    Box::pin(std::future::ready(self.0))
  }
}

#[cfg(not(test))]
struct NativeOpenFileProbe;

#[cfg(not(test))]
impl OpenFileProbe for NativeOpenFileProbe {
  fn observe<'a>(
    &'a self,
    path: &'a Path,
  ) -> futures_util::future::BoxFuture<'a, EditorState> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
      Box::pin(observe_open_handles(path))
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
      Box::pin(std::future::ready(observe_open_handles(path)))
    }
  }
}

#[cfg(all(not(test), any(target_os = "macos", target_os = "linux")))]
async fn observe_open_handles(path: &Path) -> EditorState {
  const EDITOR_PROBE_TIMEOUT: Duration = Duration::from_secs(3);
  match tokio::time::timeout(
    EDITOR_PROBE_TIMEOUT,
    tokio::process::Command::new("lsof")
      .kill_on_drop(true)
      .arg("-t")
      .arg("-w")
      .arg("--")
      .arg(path)
      .output(),
  )
  .await
  {
    Ok(Ok(output)) if !output.stdout.is_empty() => EditorState::Attached,
    Ok(Ok(output)) if output.status.code() == Some(1) && output.stderr.is_empty() => {
      EditorState::Closed
    }
    _ => EditorState::Unknown,
  }
}

#[cfg(all(not(test), windows))]
fn observe_open_handles(path: &Path) -> EditorState {
  match crate::local_store::open_private(
    crate::local_store::OpenMode::ExclusiveRead,
    path,
  ) {
    Ok(_) => EditorState::Closed,
    Err(error)
      if matches!(
        error.kind(),
        ErrorKind::PermissionDenied | ErrorKind::WouldBlock
      ) =>
    {
      EditorState::Attached
    }
    Err(error) => {
      tracing::warn!(error = %error, "document editor observation is unavailable");
      EditorState::Unknown
    }
  }
}

#[cfg(all(not(test), not(any(target_os = "macos", target_os = "linux", windows))))]
const fn observe_open_handles(_path: &Path) -> EditorState {
  EditorState::Unknown
}

impl SessionManager {
  pub fn new() -> Result<Self, String> {
    Self::with_data_dir(crate::app_data::system_data_dir())
  }

  fn with_data_dir(data_dir: Option<PathBuf>) -> Result<Self, String> {
    let data_dir = data_dir
      .ok_or("desktop data directory is unavailable")?
      .join(config::APP_DATA_DIR_NAME);

    let bridge_port = config::resolve_bridge_port();

    Ok(Self {
      store_access: SessionStoreAccess::Pending,
      account_owner: None,
      retired_sessions: Vec::new(),
      uploads_in_flight: UploadsInFlight::default(),
      file_system: Arc::new(LocalSessionFileSystem),
      open_file_probe: default_open_file_probe(),
      #[cfg(test)]
      costs: Arc::new(SessionCosts::default()),
      #[cfg(test)]
      notices: std::sync::Mutex::default(),
      sessions: HashMap::new(),
      session_ids_by_key: HashMap::new(),
      unconfirmed_sessions: HashMap::new(),
      cleanup_paths: HashSet::new(),
      linked_account: None,
      linked_account_web_origin: None,
      selected_self_host_connection: None,
      notification_preferences: DesktopNotificationPreferences::default(),
      trusted_self_host_connections: Vec::new(),
      update: DesktopUpdateSnapshot::default(),
      running_since: chrono_now(),
      bridge_port,
      store_path: data_dir.join("desktop-edit-sessions.json"),
      edit_root: data_dir.join("editing"),
      support_root: data_dir.clone(),
      store_load_issue: None,
      http_client: DesktopHttpClient::new(Default::default())
        .expect("desktop HTTP client initialization failed"),
      app_handle: None,
    })
  }

  pub fn set_app_handle(&mut self, handle: AppHandle) {
    self.app_handle = Some(handle);
  }

  fn quarantine_root(&self) -> PathBuf {
    self
      .store_path
      .parent()
      .expect("session store has a data directory")
      .join("document-recovery")
  }

  pub fn is_account_owner(&self, owner: Option<&AccountOwner>) -> bool {
    self.account_owner.as_ref() == owner
  }

  pub async fn set_account_owner(
    &mut self,
    owner: Option<AccountOwner>,
  ) -> Result<(), String> {
    match self.store_access {
      SessionStoreAccess::Pending => {
        if let Err(error) = self.initialize(owner).await
          && self.store_access != SessionStoreAccess::Unavailable
        {
          return Err(error);
        }
        return Ok(());
      }
      SessionStoreAccess::Unavailable => {
        self.account_owner = owner;
        return Ok(());
      }
      SessionStoreAccess::Ready => {}
    }
    if self.account_owner == owner {
      return self.retry_retired_sessions(RetirementPass::Pending).await;
    }
    let mut persisted: Vec<_> = self
      .sessions
      .values()
      .map(DesktopSession::to_persisted)
      .collect();
    persisted.extend(
      self
        .unconfirmed_sessions
        .values()
        .filter(|session| !self.sessions.contains_key(&session.id))
        .cloned(),
    );
    let quarantine = self.quarantine_root();
    let plans = persisted
      .into_iter()
      .map(|session| {
        RetiredSession::plan(session, CheckpointLanding::Unconfirmed, &quarantine)
      })
      .collect::<Result<Vec<_>, _>>()?;
    for session in self.sessions.values_mut() {
      session.cancel_timers();
    }
    self.retired_sessions.extend(plans);
    self.sessions.clear();
    self.session_ids_by_key.clear();
    self.unconfirmed_sessions.clear();
    self.account_owner = owner;
    self.persist_sessions_result().await?;
    self.retry_retired_sessions(RetirementPass::Pending).await?;
    self.emit_state_change();
    Ok(())
  }

  fn retired_editor_probe_targets(
    &self,
  ) -> (Arc<dyn OpenFileProbe>, Vec<RetiredEditorProbeTarget>) {
    let targets = self
      .retired_sessions
      .iter()
      .filter(|record| !record.finished() || record.needs_editor_check())
      .filter_map(|record| {
        let paths = match &record.copy {
          CopyRetirement::Pending {
            source,
            destination,
            ..
          } => Some((
            source.clone(),
            if source.exists() {
              source.clone()
            } else {
              destination.clone()
            },
          )),
          CopyRetirement::Quarantined { source, path, .. }
            if record.editor_state == EditorState::Closed
              || record.needs_editor_check() =>
          {
            Some((source.clone(), path.clone()))
          }
          _ => None,
        };
        paths.map(|(original, current)| RetiredEditorProbeTarget {
          id: record.id.clone(),
          original,
          current,
        })
      })
      .collect();
    (Arc::clone(&self.open_file_probe), targets)
  }

  async fn retry_retired_sessions(
    &mut self,
    pass: RetirementPass,
  ) -> Result<(), String> {
    self
      .retry_retired_sessions_with_observations(pass, None)
      .await
  }

  async fn retry_retired_sessions_with_observations(
    &mut self,
    pass: RetirementPass,
    pre_observed: Option<&HashMap<String, EditorState>>,
  ) -> Result<(), String> {
    if self.store_access != SessionStoreAccess::Ready {
      return Err(crate::i18n::t("settings.errorReadState").into());
    }
    let indices: Vec<_> = self
      .retired_sessions
      .iter()
      .enumerate()
      .filter(|(_, record)| {
        !record.finished()
          || (pass == RetirementPass::ObserveEditors && record.needs_editor_check())
      })
      .map(|(index, _)| index)
      .collect();
    if indices.is_empty() {
      return Ok(());
    }
    // Cleanup starts only after its destination and credential state are durable.
    self.persist_sessions_result().await?;
    let mut changed = false;
    let mut set_aside = false;
    let mut recovery_changed = false;
    for index in indices {
      let mut record = self.retired_sessions[index].clone();
      let paths = match &record.copy {
        CopyRetirement::Pending {
          source,
          destination,
          ..
        } if record.editor_state == EditorState::Closed
          || pass == RetirementPass::ObserveEditors =>
        {
          Some((
            source.clone(),
            if source.exists() {
              source.clone()
            } else {
              destination.clone()
            },
          ))
        }
        CopyRetirement::Quarantined { source, path, .. }
          if record.editor_state == EditorState::Closed
            || (pass == RetirementPass::ObserveEditors
              && record.needs_editor_check()) =>
        {
          Some((source.clone(), path.clone()))
        }
        _ => None,
      };
      if let Some((original, current)) = paths {
        let observed = match pre_observed {
          Some(observations) => observations.get(&record.id).copied(),
          None => Some(
            observe_editor(self.open_file_probe.as_ref(), &original, &current).await,
          ),
        };
        if let Some(observed) = observed {
          // A rename-save may briefly hide both paths. Only consecutive durable
          // missing observations can authorize the existing NotFound retirement.
          record.editor_state = match (record.editor_state, observed, &record.copy) {
            (
              EditorState::Missing,
              EditorState::Missing,
              CopyRetirement::Pending { .. } | CopyRetirement::Quarantined { .. },
            ) => EditorState::Closed,
            (_, observed, _) => observed,
          };
        }
      }
      if record.finished() && record.editor_state != EditorState::Closed {
        self.retired_sessions[index] = record;
        changed = true;
        continue;
      }
      let root = self.edit_root.clone();
      let uploads = self.uploads_in_flight.clone();
      let result = tokio::task::spawn_blocking(move || {
        let result = document_sessions::retire_session(
          &mut record,
          &root,
          &uploads,
          &document_sessions::NativeRetirementIo,
        );
        (record, result)
      })
      .await
      .map_err(|error| format!("document retirement task failed: {error}"))?;
      let (mut record, result) = result;
      if let Err(error) = result {
        tracing::warn!(error = %error, "document retirement remains pending");
      }
      if matches!(
        self.retired_sessions[index].copy,
        CopyRetirement::Pending { .. }
      ) && matches!(record.copy, CopyRetirement::Quarantined { .. })
        && record.notice == KeptNotice::Due
      {
        record.notice = KeptNotice::Given;
        set_aside = true;
      }
      recovery_changed |= self.retired_sessions[index].copy != record.copy
        || self.retired_sessions[index].token != record.token;
      self.retired_sessions[index] = record;
      changed = true;
    }
    self.retired_sessions.retain(|record| {
      !(record.finished() && matches!(record.copy, CopyRetirement::Removed { .. }))
    });
    // The copy is in its new place already, whether or not the store takes it.
    if set_aside {
      self.show_notification(
        NotifType::SyncIssues,
        crate::i18n::t("notification.editsSetAsideTitle"),
        Some(crate::i18n::t("notification.editsSetAsideBody")),
      );
    }
    if changed {
      self.persist_sessions_result().await?;
    }
    if recovery_changed {
      self.emit_state_change();
    }
    Ok(())
  }

  fn recovery_snapshot(&self) -> DocumentRecoverySnapshot {
    let recoverable =
      |record: &&RetiredSession| !matches!(record.copy, CopyRetirement::Removed { .. });
    let edits = self
      .retired_sessions
      .iter()
      .filter(recoverable)
      .filter(|record| {
        record.account_owner.is_some() && record.account_owner == self.account_owner
      })
      .take(document_sessions::RECOVERY_LIST_LIMIT)
      .map(|record| RecoveryEdit {
        id: record.id.clone(),
        file_name: record.file_name.clone(),
        status: match record.copy {
          CopyRetirement::Pending { .. } => RecoveryStatus::Pending,
          CopyRetirement::Quarantined { .. } => RecoveryStatus::Available,
          CopyRetirement::Removed { .. } => {
            unreachable!("removed copies are not recovery entries")
          }
        },
      })
      .collect();
    let unassigned = self
      .retired_sessions
      .iter()
      .filter(recoverable)
      .any(|record| record.account_owner.is_none());
    let access = if self
      .retired_sessions
      .iter()
      .filter(recoverable)
      .any(|record| {
        record.account_owner.is_some() && record.account_owner != self.account_owner
      }) {
      RecoveryAccess::SignInRequired
    } else {
      RecoveryAccess::Available
    };
    DocumentRecoverySnapshot {
      edits,
      unassigned,
      pending: self
        .retired_sessions
        .iter()
        .any(|record| !record.finished()),
      access,
    }
  }

  pub fn open_recovery_folder(&self, target: RecoveryTarget) -> Result<(), String> {
    let namespace = match target {
      RecoveryTarget::Account => self
        .account_owner
        .as_ref()
        .ok_or("Connect your account to open document recovery")?
        .as_str(),
      RecoveryTarget::Unassigned => "unassigned",
    };
    let directory = self.quarantine_root().join(namespace);
    crate::local_store::create_private_dir(&directory)
      .map_err(|error| error.to_string())?;
    open_path_native(directory.to_string_lossy().as_ref())
  }

  pub async fn initialize(
    &mut self,
    account_owner: Option<AccountOwner>,
  ) -> Result<(), String> {
    self
      .initialize_with_tokens(account_owner, |id| async move {
        crate::keychain::get_token_with_timeout(&id, KEYCHAIN_RESTORE_TIMEOUT).await
      })
      .await
  }

  async fn initialize_with_tokens<F, Fut>(
    &mut self,
    account_owner: Option<AccountOwner>,
    lookup: F,
  ) -> Result<(), String>
  where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<
        Output = Result<Option<String>, crate::keychain::KeychainReadUnavailable>,
      >,
  {
    self.account_owner = account_owner;
    let mut store = session_store::load_session_store(&self.store_path).await;
    // Editor observations are confirmed again after each launch.
    for session in &mut store.sessions {
      session.editor_state = EditorState::Unknown;
    }
    for record in &mut store.retired_sessions {
      record.editor_state = EditorState::Unknown;
    }

    // Older stores record only the remembered web origin. Restore its pair
    // only when unique; an ambiguous API selection needs explicit reconnection.
    self.selected_self_host_connection =
      store.selected_self_host_connection.or_else(|| {
        let origin = store.linked_account_web_origin.as_deref()?;
        let mut matches = store
          .trusted_self_host_connections
          .iter()
          .filter(|connection| connection.web_origin == origin);
        let selected = matches.next()?;
        if matches.next().is_some() {
          return None;
        }
        Some(selected.clone())
      });
    self.linked_account = store.linked_account;
    self.linked_account_web_origin = store.linked_account_web_origin;
    if let Some(prefs) = store.notification_preferences {
      self.notification_preferences = prefs;
    }
    self.trusted_self_host_connections = store.trusted_self_host_connections;
    self.store_load_issue = store.load_issue;

    if self.store_load_issue.is_some() {
      self.store_access = SessionStoreAccess::Unavailable;
      self.show_notification(
        NotifType::SyncIssues,
        crate::i18n::t("settings.stellaDesktop"),
        Some(crate::i18n::t("settings.errorReadState")),
      );
      return Err(crate::i18n::t("settings.errorReadState").into());
    }

    self.retired_sessions = store.retired_sessions;
    for path in store.cleanup_paths {
      self.cleanup_paths.insert(path);
    }

    self.unconfirmed_sessions.clear();

    let partition = document_sessions::partition_sessions(
      store.sessions,
      self.account_owner.as_ref(),
    );
    for retired in partition.retired {
      self.retired_sessions.push(RetiredSession::plan(
        retired,
        CheckpointLanding::Unconfirmed,
        &self.quarantine_root(),
      )?);
    }
    let persisted_sessions = partition.active;
    for owned in &persisted_sessions {
      let mut persisted = owned.session.clone();
      persisted.account_owner = Some(owned.owner.clone());
      self
        .unconfirmed_sessions
        .insert(persisted.id.clone(), persisted);
    }
    let restored_tokens = join_all(
      persisted_sessions
        .iter()
        .map(|owned| lookup(owned.session.id.clone())),
    )
    .await;
    let mut token_restore_unavailable = false;

    for (owned, restored_token) in persisted_sessions.into_iter().zip(restored_tokens) {
      let mut persisted = owned.session;
      persisted.account_owner = Some(owned.owner.clone());
      // Token lives in OS keychain. A confirmed missing token prunes the
      // session, but an inconclusive keychain read must retain the persisted
      // metadata for a later retry.
      let session_token = match restored_token {
        Ok(Some(token)) => token,
        Ok(None) => {
          self.unconfirmed_sessions.remove(&persisted.id);
          self.retired_sessions.push(RetiredSession::plan(
            persisted,
            CheckpointLanding::Unconfirmed,
            &self.quarantine_root(),
          )?);
          continue;
        }
        Err(crate::keychain::KeychainReadUnavailable) => {
          token_restore_unavailable = true;
          continue;
        }
      };

      let session = DesktopSession::restored(persisted, owned.owner, session_token);

      let key = session.key.clone();
      let id = session.id.clone();
      self.unconfirmed_sessions.remove(&id);
      self.sessions.insert(id.clone(), session);
      self.session_ids_by_key.insert(key, id);
    }

    if token_restore_unavailable {
      tracing::warn!("document session credentials will be checked on a later restore");
    }
    self.store_access = SessionStoreAccess::Ready;
    self.persist_sessions_result().await?;
    self.retry_retired_sessions(RetirementPass::Pending).await?;
    self.retry_pending_cleanup().await;
    self.persist_sessions_result().await
  }

  /// Returns session IDs that need watchers attached (called after initialize).
  pub fn session_ids_needing_watchers(&self) -> Vec<String> {
    self
      .sessions
      .values()
      .filter(|s| !s.phase.taken_over() && s.watcher.is_none())
      .map(|s| s.id.clone())
      .collect()
  }

  pub fn get_snapshot(&self) -> AppSnapshot {
    let mut sessions: Vec<SessionSnapshot> =
      self.sessions.values().map(|s| s.to_snapshot()).collect();
    sessions.sort_by(|a, b| a.file_name.cmp(&b.file_name));

    AppSnapshot {
      document_recovery: self.recovery_snapshot(),
      bridge_port: self.bridge_port,
      bridge_version: crate::types::BRIDGE_VERSION,
      capabilities: crate::types::BRIDGE_CAPABILITIES
        .iter()
        .map(|s| (*s).to_string())
        .collect(),
      notification_preferences: self.notification_preferences.clone(),
      running_since: self.running_since.clone(),
      sessions,
      trusted_self_host_connections: self.trusted_self_host_connections.clone(),
      update: self.update.clone(),
    }
  }

  /// Resolve an exact local edit path. The activity matcher accepts its opaque
  /// matter ID only when it belongs to the current caller's candidate set.
  pub(crate) fn activity_matter_for_document(&self, document: &str) -> Option<String> {
    let session = self.sessions.values().find(|session| {
      // Recorded documents are kept scrubbed.
      session.file_path == document
        || crate::activity_scrub::kept_document(&session.file_path).as_deref()
          == Some(document)
    })?;
    self.linked_account.as_ref()?;
    Some(session.workspace_id.clone())
  }

  /// Expose the HTTP client so callers can download outside the lock.
  pub fn http_client(&self) -> &DesktopHttpClient {
    &self.http_client
  }

  pub fn remote_status_probe_details(
    &self,
    session_id: &str,
  ) -> Option<(DesktopHttpClient, String, String)> {
    self.sessions.get(session_id).map(|session| {
      (
        self.http_client.clone(),
        session.api_base_url.clone(),
        session.session_token.clone(),
      )
    })
  }

  /// While the keychain cannot be read, an earlier copy waits without a
  /// session. Opening its document makes it one again: `reopened` is the edit
  /// stella has just sent the token of, to go on with. Without it, these are
  /// the document's other edits, which are only set aside.
  fn settle_unconfirmed(
    &mut self,
    key: &str,
    reopened: Option<&OpenFileRemoteSession>,
    owner: &AccountOwner,
  ) -> Result<(), String> {
    let earlier: Vec<String> = self
      .unconfirmed_sessions
      .values()
      .filter(|session| match reopened {
        // With the token, a copy behind the edit's last save would replace it.
        Some(remote) => goes_on_with(session, remote),
        None => session.key == key,
      })
      .map(|session| session.id.clone())
      .collect();
    for id in earlier {
      let persisted = self.unconfirmed_sessions[&id].clone();
      if self.sessions.contains_key(&id) {
        self.unconfirmed_sessions.remove(&id);
      } else if self.session_ids_by_key.contains_key(key) {
        let record = RetiredSession::plan(
          persisted,
          CheckpointLanding::Unconfirmed,
          &self.quarantine_root(),
        )?;
        self.retired_sessions.push(record);
        self.unconfirmed_sessions.remove(&id);
      } else {
        let token =
          reopened.map_or_else(String::new, |remote| remote.session_token.clone());
        let session = DesktopSession::restored(persisted, owner.clone(), token);
        self.sessions.insert(id.clone(), session);
        self.session_ids_by_key.insert(key.to_string(), id.clone());
        self.unconfirmed_sessions.remove(&id);
      }
    }
    Ok(())
  }

  pub async fn open_file(
    &mut self,
    OpenDocument {
      account,
      request,
      prefetched_buffer,
    }: OpenDocument<'_>,
  ) -> Result<OpenFileResponse, String> {
    self
      .set_account_owner(Some(AccountOwner::for_account(account)))
      .await?;
    self.persist_sessions_result().await?;
    let key = session_key(
      &request.workspace_id,
      &request.entity_id,
      &request.property_id,
    );
    self
      .sync_linked_account(request.linked_account.as_ref())
      .await?;

    let remote = &request.remote_session;
    let owner = AccountOwner::for_account(account);
    self.settle_unconfirmed(&key, Some(remote), &owner)?;
    let file_type = remote.file_type;
    let managed_file_name = sanitize_file_name(&remote.file_name, file_type);

    // Check for reusable existing session
    let existing_id = self.session_ids_by_key.get(&key).cloned();
    let can_reuse = existing_id
      .as_ref()
      .and_then(|eid| self.sessions.get(eid))
      .is_some_and(|existing| goes_on_with(&existing.to_persisted(), remote));

    if can_reuse {
      let eid = existing_id.unwrap();
      self.settle_unconfirmed(&key, None, &owner)?;

      // Update keychain with the (potentially refreshed) token
      if let Err(e) = crate::keychain::store_token(&eid, &remote.session_token) {
        tracing::error!(error = %e, "failed to update session token in keychain");
      }

      // Update session fields, then extract what we need before dropping the
      // borrow. The copy keeps its name even when the document has a new one:
      // an editor may have it open and save to that path at any time.
      let (file_path, session_id, file_name) = {
        let session = self.sessions.get_mut(&eid).unwrap();
        session.api_base_url = normalize_api_base_url(&request.api_base_url);
        session.reopen(remote);
        (
          session.file_path.clone(),
          session.id.clone(),
          session.file_name.clone(),
        )
      };

      if let Err(error) = self.persist_sessions_result().await {
        self.emit_state_change();
        return Err(error);
      }
      self.emit_state_change();

      open_path_native(&file_path)?;

      match newer_version_note(remote) {
        Some(note) => self.show_opened(&file_name, &note),
        None => self.show_notification(
          NotifType::DocumentReady,
          crate::i18n::t("settings.stellaDesktop"),
          Some(&file_name),
        ),
      }

      return Ok(OpenFileResponse {
        already_open: true,
        file_path,
        session_id,
      });
    }

    // Use prefetched buffer (downloaded outside the lock) or download now
    let buffer = prefetched_buffer;
    let local_sha = hash_bytes(&buffer);

    // Write to local disk
    let file_path = self.write_managed_copy(&managed_file_name, &buffer).await?;

    // Clean up existing session if any. Nothing may fail between the two steps:
    // an edit whose token is unknown must not stay among the open ones.
    self.settle_unconfirmed(&key, None, &owner)?;
    if let Some(eid) = self.session_ids_by_key.get(&key).cloned() {
      let edited_file = self.unsaved_file_name(&eid).await;
      let edited_path = self
        .sessions
        .get(&eid)
        .map(|session| PathBuf::from(&session.file_path));
      self
        .cleanup_session_internal(&eid, CheckpointLanding::Unconfirmed)
        .await?;
      // A copy set aside at once has its own notice. One that waits for its
      // editor to close would otherwise give way to the new copy unannounced.
      // One edit can leave several copies, so the file tells them apart.
      let waiting = self.retired_sessions.iter_mut().find(|record| {
        record.notice == KeptNotice::Due
          && matches!(
            &record.copy,
            CopyRetirement::Pending { source, .. } if Some(source) == edited_path.as_ref()
          )
      });
      if let (Some(file_name), Some(record)) = (edited_file, waiting) {
        record.notice = KeptNotice::Given;
        self.show_notification(
          NotifType::SyncIssues,
          crate::i18n::t("notification.earlierEditsKeptTitle"),
          Some(&crate::i18n::t_fmt(
            "notification.earlierEditsKeptBody",
            &[("fileName", &file_name)],
          )),
        );
      }
    }

    if self.retired_sessions.iter().any(|record| {
      record.session_id == remote.session_id
        && record.token == document_sessions::TokenRetirement::Pending
    }) {
      return Err(crate::i18n::t("settings.recoveryPending").into());
    }

    // Create new session
    let session = DesktopSession {
      editor_state: EditorState::Unknown,
      account_owner: AccountOwner::for_account(account),
      download_sha: Some(local_sha.clone()),
      api_base_url: normalize_api_base_url(&request.api_base_url),
      base_version_number: remote.base_version_number,
      entity_id: request.entity_id,
      file_type,
      file_name: managed_file_name,
      generation: uuid::Uuid::new_v4(),
      last_observed_file: self.file_system.fingerprint(Path::new(&file_path)).ok(),
      file_path: file_path.clone(),
      id: remote.session_id.clone(),
      key: key.clone(),
      last_checkpoint_at: remote.last_checkpoint_at.clone(),
      last_checkpoint_sha: if remote.resumed_from_checkpoint {
        Some(local_sha.clone())
      } else {
        None
      },
      last_error: None,
      last_local_sha: local_sha,
      phase: SessionPhase::opening(),
      property_id: request.property_id,
      session_token: remote.session_token.clone(),
      workspace_id: request.workspace_id,
      upload_copy: None,
      pending_remote_close: None,
      local_open_seen: false,
      closed_recheck_count: 0,
      retry_notice_shown: false,
      watcher: None,
      checkpoint_timer: None,
      open_probe_timer: None,
      sse_listener: None,
    };

    let session_id = session.id.clone();

    // Store token in OS keychain (not on disk)
    if let Err(e) = crate::keychain::store_token(&session_id, &remote.session_token) {
      tracing::error!(error = %e, "failed to store session token in keychain");
      return Err(
        "stella desktop could not securely store the session token.".to_string(),
      );
    }

    self.unconfirmed_sessions.remove(&session_id);
    self.sessions.insert(session_id.clone(), session);
    self.session_ids_by_key.insert(key, session_id.clone());
    // No editor opens a copy that a restart would not know about.
    let recorded = self.persist_sessions_result().await;
    self.emit_state_change();

    // Open in default app
    if let Err(e) = recorded.and_then(|()| open_path_native(&file_path)) {
      if let Err(error) = self
        .cleanup_session_internal(&session_id, CheckpointLanding::Unconfirmed)
        .await
      {
        tracing::warn!(error = %error, "document cleanup remains pending");
      }
      return Err(e);
    }

    let session = self.sessions.get_mut(&session_id).unwrap();
    session.phase = SessionPhase::ready();
    let file_name = session.file_name.clone();
    self.persist_sessions().await;
    self.emit_state_change();

    let subtitle = newer_version_note(remote).unwrap_or_else(|| {
      crate::i18n::t(if remote.took_over_existing_session {
        "notification.openedResumed"
      } else if remote.resumed_from_checkpoint {
        "notification.openedRecovered"
      } else {
        "notification.openedSaveNormally"
      })
      .to_string()
    });
    self.show_opened(&file_name, &subtitle);

    Ok(OpenFileResponse {
      already_open: false,
      file_path,
      session_id,
    })
  }

  fn show_opened(&self, file_name: &str, subtitle: &str) {
    self.show_notification(
      NotifType::DocumentReady,
      crate::i18n::t("notification.openedTitle"),
      Some(&crate::i18n::t_fmt(
        "notification.openedBody",
        &[("fileName", file_name), ("subtitle", subtitle)],
      )),
    );
  }

  /// The file name of an edit whose local copy stella does not hold.
  async fn unsaved_file_name(&self, session_id: &str) -> Option<String> {
    let session = self.sessions.get(session_id)?;
    let local = hash_bytes(&tokio::fs::read(&session.file_path).await.ok()?);
    let saved = session
      .last_checkpoint_sha
      .as_ref()
      .or(session.download_sha.as_ref());
    (saved != Some(&local)).then(|| session.file_name.clone())
  }

  pub fn open_session_file(&mut self, session_id: &str) -> bool {
    let Some(session) = self.sessions.get_mut(session_id) else {
      return false;
    };
    session.editor_state = EditorState::Unknown;
    session.local_open_seen = false;
    session.closed_recheck_count = 0;
    open_path_native(&session.file_path).is_ok()
  }

  pub fn reveal_session(&self, session_id: &str) -> bool {
    if let Some(session) = self.sessions.get(session_id) {
      reveal_in_folder(&session.file_path);
      true
    } else {
      false
    }
  }

  pub fn finish_session(&mut self, session_id: &str) -> bool {
    let session = match self.sessions.get_mut(session_id) {
      Some(s) if !s.phase.taken_over() => s,
      _ => return false,
    };

    session.last_error = None;
    session.phase.ask_to_finish(session.is_checkpointed());

    self.emit_state_change();
    true
  }

  fn finish_confirmed_closed_session(&mut self, session_id: &str) -> bool {
    let confirmed = self.sessions.get(session_id).is_some_and(|session| {
      session.local_open_seen
        && session.closed_recheck_count >= CLOSED_RECHECK_COUNT
        && !session.phase.pending_finalize()
        && session.phase.can_send()
    });
    confirmed && self.finish_session(session_id)
  }

  pub fn retry_session_now(&mut self, session_id: &str) -> bool {
    let session = match self.sessions.get_mut(session_id) {
      Some(s) if !s.phase.taken_over() => s,
      _ => return false,
    };

    session.last_error = None;
    session.retry_notice_shown = false;
    session.phase.retry(session.is_checkpointed());

    self.emit_state_change();
    true
  }

  pub async fn update_notification_preferences(
    &mut self,
    prefs: DesktopNotificationPreferences,
  ) -> AppSnapshot {
    self.notification_preferences = prefs;
    self.persist_sessions().await;
    self.emit_state_change();
    self.get_snapshot()
  }

  pub async fn link_account(
    &mut self,
    linked_account: LinkedAccountSnapshot,
    web_origin: Option<String>,
  ) -> Result<(), String> {
    let previous_account = self.linked_account.replace(linked_account);
    let previous_web_origin =
      std::mem::replace(&mut self.linked_account_web_origin, web_origin);
    if let Err(error) = self.persist_sessions_result().await {
      self.linked_account = previous_account;
      self.linked_account_web_origin = previous_web_origin;
      return Err(error);
    }
    self.emit_state_change();
    Ok(())
  }

  async fn sync_linked_account(
    &mut self,
    linked_account: Option<&LinkedAccountSnapshot>,
  ) -> Result<(), String> {
    let Some(linked_account) = linked_account else {
      return Ok(());
    };
    let changed = self.linked_account.as_ref().is_none_or(|current| {
      current.email != linked_account.email
        || current.name != linked_account.name
        || current.verified_at != linked_account.verified_at
    });
    if !changed {
      return Ok(());
    }

    self
      .link_account(
        linked_account.clone(),
        self.linked_account_web_origin.clone(),
      )
      .await
  }

  pub fn linked_self_host_origin(&self) -> Option<&str> {
    self.linked_account.as_ref()?;
    let web_origin = self.linked_account_web_origin.as_deref()?;
    self
      .is_trusted_self_host_origin(web_origin)
      .then_some(web_origin)
  }

  pub fn selected_self_host_connection(&self) -> Option<&TrustedSelfHostConnection> {
    let selected = self.selected_self_host_connection.as_ref()?;
    self
      .is_trusted_self_host_connection(&selected.web_origin, &selected.api_base_url)
      .then_some(selected)
  }

  pub fn is_trusted_self_host_origin(&self, origin: &str) -> bool {
    self
      .trusted_self_host_connections
      .iter()
      .any(|connection| connection.web_origin == origin)
  }

  pub fn is_trusted_self_host_api_base_url(&self, api_base_url: &str) -> bool {
    // Approval stores the API via the full self-host normalizer, so the lookup
    // must canonicalize the same way (default ports, host case) or a valid
    // connection reads back as untrusted.
    let Ok(normalized_api_base_url) =
      config::normalize_self_host_api_base_url(api_base_url)
    else {
      return false;
    };
    self
      .trusted_self_host_connections
      .iter()
      .any(|connection| connection.api_base_url == normalized_api_base_url)
  }

  pub fn trusted_self_host_web_origin(&self, api_base_url: &str) -> Option<String> {
    let normalized_api_base_url =
      config::normalize_self_host_api_base_url(api_base_url).ok()?;
    self
      .trusted_self_host_connections
      .iter()
      .find(|connection| connection.api_base_url == normalized_api_base_url)
      .map(|connection| connection.web_origin.clone())
  }

  pub fn is_trusted_self_host_connection(
    &self,
    web_origin: &str,
    api_base_url: &str,
  ) -> bool {
    let Ok(normalized_api_base_url) =
      config::normalize_self_host_api_base_url(api_base_url)
    else {
      return false;
    };
    self.trusted_self_host_connections.iter().any(|connection| {
      connection.web_origin == web_origin
        && connection.api_base_url == normalized_api_base_url
    })
  }

  pub async fn trust_self_host_connection(
    &mut self,
    web_origin: String,
    api_base_url: String,
  ) -> AppSnapshot {
    self.upsert_trusted_self_host_connection(web_origin, api_base_url, chrono_now());
    self.persist_sessions().await;
    self.emit_state_change();
    self.get_snapshot()
  }

  #[cfg(test)]
  pub fn trust_self_host_connection_for_test(
    &mut self,
    web_origin: String,
    api_base_url: String,
  ) {
    self.upsert_trusted_self_host_connection(
      web_origin,
      api_base_url,
      "2026-01-01T00:00:00Z".to_string(),
    );
  }

  fn upsert_trusted_self_host_connection(
    &mut self,
    web_origin: String,
    api_base_url: String,
    trusted_at: String,
  ) {
    let normalized_api_base_url = normalize_api_base_url(&api_base_url);
    self.selected_self_host_connection = Some(TrustedSelfHostConnection {
      web_origin: web_origin.clone(),
      api_base_url: normalized_api_base_url.clone(),
      trusted_at: trusted_at.clone(),
    });
    if let Some(connection) =
      self
        .trusted_self_host_connections
        .iter_mut()
        .find(|connection| {
          connection.web_origin == web_origin
            && connection.api_base_url == normalized_api_base_url
        })
    {
      connection.trusted_at = trusted_at;
      return;
    }

    self
      .trusted_self_host_connections
      .push(TrustedSelfHostConnection {
        api_base_url: normalized_api_base_url,
        trusted_at,
        web_origin,
      });
    self
      .trusted_self_host_connections
      .sort_by(|a, b| a.web_origin.cmp(&b.web_origin));
  }

  pub async fn persist_sessions_public(&self) {
    self.persist_sessions().await;
  }

  pub fn session_exists(&self, session_id: &str) -> bool {
    self.sessions.contains_key(session_id)
  }

  pub fn has_active_edit_sessions(&self) -> bool {
    self
      .sessions
      .values()
      .any(|session| !session.phase.taken_over())
  }

  pub async fn mark_session_taken_over_public(
    &mut self,
    session_id: &str,
    message: &str,
  ) {
    self.mark_session_taken_over(session_id, message).await;
  }

  /// A status answer that names another holder also describes this device's
  /// own save when its reply is still missing, or a token replaced since the
  /// question was asked. The save's own answer decides then. Returns whether
  /// the session was given up.
  pub async fn accept_probed_takeover(
    &mut self,
    session_id: &str,
    probed_token: &str,
    message: &str,
  ) -> bool {
    if let Some(session) = self.sessions.get_mut(session_id)
      && (session.session_token != probed_token
        || session.phase.checkpoint_in_flight()
        || session
          .unanswered_upload(&mut self.uploads_in_flight)
          .is_waiting()
          .await)
    {
      return false;
    }
    self.mark_session_taken_over(session_id, message).await;
    true
  }

  /// The answer to a status request sent with `probed_token`. The document may
  /// have been opened again since, which the answer says nothing about.
  pub async fn accept_probed_end(
    &mut self,
    session_id: &str,
    probed_token: &str,
    end: RemoteEnd,
  ) -> RemoteClose {
    if self
      .sessions
      .get(session_id)
      .is_some_and(|session| session.session_token != probed_token)
    {
      return RemoteClose::Outdated;
    }
    self.close_remote_session_public(session_id, end).await
  }

  /// A finalize in flight closes the remote session itself, and only its
  /// answer says whether the edit became a version.
  pub async fn close_remote_session_public(
    &mut self,
    session_id: &str,
    end: RemoteEnd,
  ) -> RemoteClose {
    if let Some(session) = self
      .sessions
      .get_mut(session_id)
      .filter(|session| session.phase.finalize_in_flight())
    {
      session.pending_remote_close = Some((session.generation, end));
      return RemoteClose::AwaitingFinalize;
    }
    self.close_remote_session(session_id, end).await;
    RemoteClose::Closed
  }

  /// Show a takeover request notification and add tray actions.
  /// Show a takeover request as a native macOS dialog with Allow/Deny buttons.
  /// The response is sent back to the API automatically.
  pub fn show_takeover_request(&self, session_id: &str, requested_by: &str) {
    let Some(session) = self.sessions.get(session_id) else {
      return;
    };

    let file_name = session.file_name.clone();
    let sid = session_id.to_string();
    let api_base_url = session.api_base_url.clone();
    let session_token = session.session_token.clone();
    let http_client = self.http_client.clone();
    let requested_by = requested_by.to_string();

    // Show a takeover dialog as a small Tauri webview window.
    let app_handle = self.app_handle.clone();

    tokio::spawn(async move {
      let approved = if let Some(handle) = app_handle {
        show_takeover_dialog(&handle, &requested_by, &file_name).await
      } else {
        false
      };

      // Send response to API
      let url =
        format!("{api_base_url}/v1/desktop-edit-sessions/{sid}/respond-takeover");
      let body = serde_json::json!({
        "sessionToken": session_token,
        "approved": approved,
      });

      match http_client
        .post(&url)
        .json(&body)
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
      {
        Ok(r) if r.status().is_success() => {
          tracing::info!(
            session_id = %sid,
            approved,
            "takeover response sent"
          );
        }
        Ok(r) => {
          tracing::warn!(
            session_id = %sid,
            status = r.status().as_u16(),
            "takeover response failed"
          );
        }
        Err(e) => {
          tracing::warn!(
            session_id = %sid,
            error = %e,
            "takeover response network error"
          );
        }
      }
    });
  }

  fn prepare_takeover_response(
    &self,
    session_id: &str,
    approved: bool,
  ) -> Option<reqwest::RequestBuilder> {
    let session = self.sessions.get(session_id)?;
    let url = format!(
      "{}/v1/desktop-edit-sessions/{session_id}/respond-takeover",
      session.api_base_url
    );
    Some(
      self
        .http_client
        .post(url)
        .json(&serde_json::json!({
          "sessionToken": session.session_token, "approved": approved,
        }))
        .timeout(Duration::from_secs(10)),
    )
  }

  pub async fn open_edit_root(&self) -> bool {
    let Some(owner) = &self.account_owner else {
      return false;
    };
    let root = self.edit_root.join(owner.as_str());
    let opened_root = root.clone();
    if !matches!(
      tokio::task::spawn_blocking(move || crate::local_store::create_private_dir(
        &root
      ))
      .await,
      Ok(Ok(()))
    ) {
      return false;
    }
    open_path_native(opened_root.to_string_lossy().as_ref()).is_ok()
  }

  pub fn reveal_support_root(&self) -> bool {
    open_path_native(self.support_root.to_string_lossy().as_ref()).is_ok()
  }

  pub fn email_support() -> bool {
    let subject = urlencode("stella desktop support");
    open_url(&format!("mailto:{SUPPORT_EMAIL}?subject={subject}"))
  }

  pub fn copy_diagnostics(&self) -> bool {
    if self.app_handle.is_some() {
      let text = self.get_diagnostics_text();
      if crate::clipboard::write_plain_text(text).is_ok() {
        self.show_notification(
          NotifType::SyncIssues,
          crate::i18n::t("notification.diagnosticsCopiedTitle"),
          Some(crate::i18n::t("notification.diagnosticsCopiedBody")),
        );
        return true;
      }
    }
    false
  }

  // --- Checkpoint sync ---

  async fn prepare_checkpoint(
    &mut self,
    session_id: &str,
  ) -> Option<SyncCheckpointInput> {
    let session = self.sessions.get_mut(session_id)?;
    if !session.phase.can_send() {
      return None;
    }
    let fingerprint = match self.file_system.fingerprint(Path::new(&session.file_path))
    {
      Ok(fingerprint) => fingerprint,
      Err(error) => {
        let message = format!("Failed to read file: {error}");
        if session.last_error.as_ref() != Some(&message) {
          session.last_error = Some(message);
          session.phase.failed();
          self.persist_sessions().await;
          self.emit_state_change();
        }
        return None;
      }
    };
    if session.last_observed_file.as_ref() == Some(&fingerprint)
      && session.last_error.is_none()
      && session.phase.is_settled()
      && (session.is_checkpointed()
        || (session.last_checkpoint_sha.is_none() && !session.phase.pending_finalize()))
      && !session
        .unanswered_upload(&mut self.uploads_in_flight)
        .is_waiting()
        .await
    {
      return None;
    }
    session.phase.begin_checkpoint();
    Some(SyncCheckpointInput {
      generation: session.generation,
      session_id: session.id.clone(),
      file_type: session.file_type,
      file_path: session.file_path.clone(),
      api_base_url: session.api_base_url.clone(),
      session_token: session.session_token.clone(),
      file_name: session.file_name.clone(),
      last_checkpoint_sha: session.last_checkpoint_sha.clone(),
      fingerprint,
      last_local_sha: session.last_local_sha.clone(),
      pending_finalize: session.phase.pending_finalize(),
      upload: session.unanswered_upload(&mut self.uploads_in_flight),
    })
  }

  async fn apply_checkpoint(
    &mut self,
    session_id: &str,
    fingerprint: FileFingerprint,
    generation: uuid::Uuid,
    result: CheckpointResult,
  ) -> bool {
    let Some(session) = self.sessions.get_mut(session_id) else {
      return false;
    };
    if session.generation != generation || session.phase.taken_over() {
      return false;
    }
    let changed_during_save = session.phase.end_save();

    // Later edits may replace it. Only the current generation gets here, so an
    // earlier attempt never removes a newer one's copy.
    if matches!(result, CheckpointResult::Refused(_)) {
      session
        .unanswered_upload(&mut self.uploads_in_flight)
        .discard()
        .await;
    }

    match result {
      CheckpointResult::Unchanged { sha } => {
        if changed_during_save {
          session.last_observed_file = None;
          return false;
        }
        session.last_observed_file = Some(fingerprint);
        let status_changed = session.phase.settle();
        let state_changed = session.last_error.take().is_some()
          || session.last_local_sha != sha
          || status_changed;
        session.last_local_sha = sha;
        if state_changed {
          self.persist_sessions().await;
          self.emit_state_change();
        }
        true
      }
      CheckpointResult::Uploaded {
        next_sha,
        current_sha,
        checkpointed_at,
        rotated_token,
      } => {
        let changed_during_upload = changed_during_save || current_sha != next_sha;

        session.last_observed_file = if changed_during_upload {
          None
        } else {
          Some(fingerprint)
        };

        // Apply rotated token from server
        let answered = session.unanswered_upload(&mut self.uploads_in_flight);
        let token_stored = match rotated_token {
          Some(ref new_token) => {
            session.session_token = new_token.clone();
            match crate::keychain::store_token(&session.id, new_token) {
              Ok(()) => true,
              Err(e) => {
                tracing::warn!(error = %e, "failed to store rotated token in keychain");
                false
              }
            }
          }
          None => true,
        };
        // After a restart with the earlier token, the copy still leads to the
        // current one.
        if token_stored {
          answered.discard().await;
        }

        session.last_checkpoint_sha = Some(next_sha.clone());
        session.last_local_sha = current_sha;
        session.last_checkpoint_at = Some(checkpointed_at);
        session.last_error = None;
        session.retry_notice_shown = false;
        session.phase.uploaded(changed_during_upload);

        self.persist_sessions().await;
        self.emit_state_change();

        !changed_during_upload
      }
      CheckpointResult::TakenOver(message) => {
        self.mark_session_taken_over(session_id, &message).await;
        false
      }
      CheckpointResult::SessionClosed(end) => {
        self.close_remote_session(session_id, end).await;
        false
      }
      CheckpointResult::Refused(message)
      | CheckpointResult::Unexplained(message)
      | CheckpointResult::Error(message) => {
        let session = self.sessions.get_mut(session_id).unwrap();
        session.last_error = Some(message);
        session.phase.failed();
        let file_name = session.file_name.clone();
        let show_notice = !session.retry_notice_shown;
        session.retry_notice_shown = true;
        self.persist_sessions().await;
        self.emit_state_change();

        if show_notice {
          self.show_notification(
            NotifType::SyncIssues,
            crate::i18n::t("notification.checkpointDelayedTitle"),
            Some(&crate::i18n::t_fmt(
              "notification.checkpointDelayedBody",
              &[("fileName", &file_name)],
            )),
          );
        }
        false
      }
    }
  }

  async fn do_sync_checkpoint(
    client: &DesktopHttpClient,
    file_system: &dyn SessionFileSystem,
    input: &SyncCheckpointInput,
  ) -> CheckpointResult {
    let resent = match input.upload.read().await {
      Ok(bytes) => bytes,
      Err(e) => {
        return CheckpointResult::Error(format!("Failed to read the last upload: {e}"));
      }
    };
    let resends = resent.is_some();
    let mut file_bytes = match resent {
      Some(bytes) => bytes,
      None => match file_system.read(Path::new(&input.file_path)).await {
        Ok(bytes) => bytes,
        Err(e) => return CheckpointResult::Error(format!("Failed to read file: {e}")),
      },
    };

    let next_sha = hash_bytes(&file_bytes);

    if !resends {
      if Some(next_sha.as_str()) == input.last_checkpoint_sha.as_deref()
        || (input.last_checkpoint_sha.is_none()
          && !input.pending_finalize
          && next_sha == input.last_local_sha)
      {
        return CheckpointResult::Unchanged { sha: next_sha };
      }
      // Without the copy the save still goes ahead; only a lost reply would
      // then need the document to stay as it was sent.
      file_bytes = match input.upload.keep(file_bytes).await {
        Ok(bytes) => bytes,
        Err(NotKept {
          bytes: Some(bytes),
          message,
        }) => {
          tracing::warn!(error = %message, "failed to keep a copy of the upload");
          bytes
        }
        Err(NotKept {
          bytes: None,
          message,
        }) => {
          return CheckpointResult::Error(format!(
            "Failed to keep the upload: {message}"
          ));
        }
      };
    }

    let form = reqwest::multipart::Form::new()
      .part(
        "file",
        reqwest::multipart::Part::bytes(file_bytes)
          .file_name(input.file_name.clone())
          .mime_str(input.file_type.mime_type())
          .unwrap(),
      )
      .text("sessionToken", input.session_token.clone());

    let url = format!(
      "{}/v1/desktop-edit-sessions/{}/checkpoint",
      input.api_base_url, input.session_id
    );

    let response = match client
      .post(&url)
      .multipart(form)
      .timeout(REMOTE_SAVE_TIMEOUT)
      .send()
      .await
    {
      Ok(r) => r,
      Err(e) => {
        return CheckpointResult::Error(format!(
          "stella desktop could not save the latest checkpoint: {e}"
        ));
      }
    };

    if !response.status().is_success() {
      let status = response.status();
      let error_body: Option<ErrorResponse> = response.json().await.ok();

      let refusal = read_refusal(status.as_u16(), error_body.as_ref());
      let message = error_body.and_then(|e| e.message);
      match refusal {
        RemoteRefusal::TakenOver => {
          return CheckpointResult::TakenOver(message.unwrap_or_else(|| {
            crate::i18n::t("notification.takenOverLocalError").to_string()
          }));
        }
        RemoteRefusal::Ended(end) => return CheckpointResult::SessionClosed(end),
        RemoteRefusal::Unexplained | RemoteRefusal::Other => {}
      }

      let message = message.unwrap_or_else(|| {
        "stella desktop could not save the latest checkpoint.".to_string()
      });
      return if refusal == RemoteRefusal::Unexplained {
        CheckpointResult::Unexplained(message)
      } else if matches!(status.as_u16(), 400 | 413 | 422) {
        CheckpointResult::Refused(message)
      } else {
        CheckpointResult::Error(message)
      };
    }

    match response.json::<CheckpointResponse>().await {
      Ok(cp) => {
        let current_sha = if !resends
          && file_system
            .fingerprint(Path::new(&input.file_path))
            .ok()
            .as_ref()
            == Some(&input.fingerprint)
        {
          next_sha.clone()
        } else {
          match file_system.read(Path::new(&input.file_path)).await {
            Ok(bytes) => hash_bytes(&bytes),
            Err(e) => {
              return CheckpointResult::Error(format!(
                "Failed to re-read file after checkpoint upload: {e}"
              ));
            }
          }
        };

        CheckpointResult::Uploaded {
          next_sha,
          current_sha,
          checkpointed_at: cp.checkpointed_at,
          rotated_token: cp.rotated_session_token,
        }
      }
      Err(e) => CheckpointResult::Error(format!(
        "stella desktop received an invalid checkpoint response: {e}"
      )),
    }
  }

  // --- Finalize ---

  async fn prepare_finalize(&mut self, session_id: &str) -> Option<FinalizeInput> {
    let (file_path, checkpoint_sha, unanswered) = {
      let session = match self.sessions.get_mut(session_id) {
        Some(s) if s.phase.can_send() => s,
        _ => return None,
      };

      let checkpoint_sha = session.last_checkpoint_sha.clone()?;

      if session.last_local_sha != checkpoint_sha {
        return None;
      }

      let unanswered = session.unanswered_upload(&mut self.uploads_in_flight);
      (session.file_path.clone(), checkpoint_sha, unanswered)
    };

    let current_sha = match self.file_system.read(Path::new(&file_path)).await {
      Ok(bytes) => hash_bytes(&bytes),
      Err(e) => {
        let session = self.sessions.get_mut(session_id).unwrap();
        session.last_error = Some(format!("Failed to read file before finalize: {e}"));
        session.phase.failed();
        self.persist_sessions().await;
        self.emit_state_change();
        return None;
      }
    };

    // Only the waiting save's answer carries the token a finish must send.
    if current_sha != checkpoint_sha || unanswered.is_waiting().await {
      let session = self.sessions.get_mut(session_id).unwrap();
      session.last_local_sha = current_sha;
      session.phase.ask_to_finish(false);
      self.persist_sessions().await;
      self.emit_state_change();
      return None;
    }

    let session = self.sessions.get_mut(session_id).unwrap();
    session.phase.begin_finalize();
    session.pending_remote_close = None;
    session.last_error = None;
    let api_base_url = session.api_base_url.clone();
    let sid = session.id.clone();
    let session_token = session.session_token.clone();
    let pending_finalize = session.phase.pending_finalize();

    Some(FinalizeInput {
      generation: session.generation,
      api_base_url,
      session_id: sid,
      session_token,
      pending_finalize,
    })
  }

  async fn apply_finalize(
    &mut self,
    session_id: &str,
    pending_finalize: bool,
    generation: uuid::Uuid,
    result: FinalizeResult,
  ) -> bool {
    let Some(session) = self.sessions.get_mut(session_id) else {
      return false;
    };
    if session.generation != generation || session.phase.taken_over() {
      return false;
    }
    let changed_during_save = session.phase.end_save();
    let pending_remote_close = session
      .pending_remote_close
      .take()
      .filter(|(close_gen, _)| *close_gen == generation)
      .map(|(_, end)| end);

    match result {
      FinalizeResult::Finalized { version_number } => {
        if changed_during_save {
          if let Some(end) = pending_remote_close {
            self.close_remote_session(session_id, end).await;
            return false;
          }
          session.last_error = Some(
            "The file changed while stella desktop was finalizing. Your local copy was preserved."
              .to_string(),
          );
          session.phase.finalized_without_edit();
          self.persist_sessions().await;
          self.emit_state_change();
          return false;
        }

        let file_name = session.file_name.clone();
        self.show_notification(
          NotifType::RevisionCreated,
          crate::i18n::t("notification.revisionCreatedTitle"),
          Some(&crate::i18n::t_fmt(
            "notification.revisionCreatedBody",
            &[
              ("fileName", &file_name),
              ("versionNumber", &version_number.to_string()),
            ],
          )),
        );
        match self
          .cleanup_session_internal(session_id, CheckpointLanding::InVersion)
          .await
        {
          Ok(()) => true,
          Err(error) => {
            tracing::warn!(error = %error, "document cleanup remains pending");
            false
          }
        }
      }
      FinalizeResult::NoChanges => {
        if changed_during_save {
          if let Some(end) = pending_remote_close {
            self.close_remote_session(session_id, end).await;
            return false;
          }
          session.last_error = Some(
            "The file changed while stella desktop was finalizing. Your local copy was preserved."
              .to_string(),
          );
          session.phase.finalized_without_edit();
          self.persist_sessions().await;
          self.emit_state_change();
          return false;
        }

        // Finalize runs only for a saved checkpoint, and the server answers
        // "no changes" to one that equals its base version.
        match self
          .cleanup_session_internal(session_id, CheckpointLanding::InVersion)
          .await
        {
          Ok(()) => true,
          Err(error) => {
            tracing::warn!(error = %error, "document cleanup remains pending");
            false
          }
        }
      }
      FinalizeResult::TakenOver(message) => {
        self.mark_session_taken_over(session_id, &message).await;
        false
      }
      FinalizeResult::SessionClosed(end) => {
        self.close_remote_session(session_id, end).await;
        false
      }
      FinalizeResult::Unexplained(message) | FinalizeResult::Error(message) => {
        if let Some(end) = pending_remote_close {
          self.close_remote_session(session_id, end).await;
          return false;
        }
        let session = self.sessions.get_mut(session_id).unwrap();
        session.last_error = Some(message);
        session.phase.failed();
        let file_name = session.file_name.clone();
        let show_notice = !session.retry_notice_shown;
        session.retry_notice_shown = true;
        self.persist_sessions().await;
        self.emit_state_change();

        if show_notice {
          let body_key = if pending_finalize {
            "notification.finalizeDelayedPreserved"
          } else {
            "notification.finalizeDelayedResumed"
          };
          self.show_notification(
            NotifType::SyncIssues,
            crate::i18n::t("notification.finalizeDelayedTitle"),
            Some(&format!("{file_name} — {}", crate::i18n::t(body_key))),
          );
        }
        false
      }
    }
  }

  async fn do_finalize(
    client: &DesktopHttpClient,
    session_id: &str,
    api_base_url: &str,
    session_token: &str,
  ) -> FinalizeResult {
    let url = format!("{api_base_url}/v1/desktop-edit-sessions/{session_id}/finalize");
    let body = serde_json::json!({ "sessionToken": session_token });

    let response = match client
      .post(&url)
      .json(&body)
      .timeout(REMOTE_SAVE_TIMEOUT)
      .send()
      .await
    {
      Ok(r) => r,
      Err(e) => {
        return FinalizeResult::Error(format!(
          "stella desktop could not finalize this edit: {e}"
        ));
      }
    };

    if !response.status().is_success() {
      let status = response.status();
      let error_body: Option<ErrorResponse> = response.json().await.ok();

      let refusal = read_refusal(status.as_u16(), error_body.as_ref());
      let message = error_body.and_then(|e| e.message);
      return match refusal {
        RemoteRefusal::TakenOver => {
          FinalizeResult::TakenOver(message.unwrap_or_else(|| {
            crate::i18n::t("notification.takenOverLocalError").to_string()
          }))
        }
        RemoteRefusal::Ended(end) => FinalizeResult::SessionClosed(end),
        RemoteRefusal::Unexplained | RemoteRefusal::Other => {
          let message = message.unwrap_or_else(|| {
            "stella desktop could not finalize this edit.".to_string()
          });
          if refusal == RemoteRefusal::Unexplained {
            FinalizeResult::Unexplained(message)
          } else {
            FinalizeResult::Error(message)
          }
        }
      };
    }

    match response.json::<FinalizeResponse>().await {
      Ok(FinalizeResponse::Finalized { version_number, .. }) => {
        FinalizeResult::Finalized { version_number }
      }
      Ok(FinalizeResponse::NoChanges) => FinalizeResult::NoChanges,
      Err(e) => FinalizeResult::Error(format!(
        "stella desktop received an invalid finalize response: {e}"
      )),
    }
  }

  // --- Retry loop (called from spawned timer) ---

  // --- File watcher ---

  pub async fn attach_pending_listeners(manager: &Arc<Mutex<Self>>) {
    let ids = manager.lock().await.session_ids_needing_watchers();
    for id in &ids {
      Self::attach_watcher(manager, id).await;
    }
    let mut state = manager.lock().await;
    for id in &ids {
      state.ensure_sse_listener(manager, id);
    }
  }

  pub async fn attach_watcher(manager: &Arc<Mutex<Self>>, session_id: &str) {
    let (watch_dir, file_name, sid) = {
      let mgr = manager.lock().await;
      let session = match mgr.sessions.get(session_id) {
        Some(s) if !s.phase.taken_over() => s,
        _ => return,
      };

      let dir = Path::new(&session.file_path)
        .parent()
        .unwrap_or(Path::new("."));

      let watched = (
        dir.to_path_buf(),
        session.file_name.clone(),
        session.id.clone(),
      );
      drop(mgr);
      watched
    };

    let mgr_for_watcher = Arc::clone(manager);
    let sid_for_watcher = sid.clone();
    let fname_for_watcher = file_name.clone();

    let runtime = tokio::runtime::Handle::current();
    let watcher_result = notify::recommended_watcher(move |res: Result<Event, _>| {
      if let Ok(event) = res {
        if !event_needs_open_probe(&event.kind) {
          return;
        }
        let changed_file = event
          .paths
          .iter()
          .filter_map(|path| path.file_name().and_then(|name| name.to_str()))
          .find(|name| {
            *name == fname_for_watcher
              || is_temporary_lock_file_for(name, &fname_for_watcher)
          })
          .map(str::to_string);
        if !event.paths.is_empty() && changed_file.is_none() {
          return;
        }

        let mgr = Arc::clone(&mgr_for_watcher);
        let sid = sid_for_watcher.clone();
        let fname = fname_for_watcher.clone();

        runtime.spawn(async move {
          handle_filesystem_event(mgr, &sid, changed_file.as_deref(), &fname).await;
        });
      }
    });

    let mut mgr = manager.lock().await;
    if let Some(session) = mgr.sessions.get_mut(&sid) {
      match watcher_result {
        Ok(mut w) => match w.watch(&watch_dir, RecursiveMode::NonRecursive) {
          Ok(()) => {
            ensure_open_probe_loop(session, manager, &sid);
            session.watcher = Some(w);
          }
          Err(error) => tracing::warn!(%error, "failed to watch editing directory"),
        },
        Err(e) => {
          tracing::warn!(error = %e, "failed to create file watcher");
        }
      }
    }
  }

  // --- Internal helpers ---

  async fn mark_session_taken_over(&mut self, session_id: &str, message: &str) {
    let Some(session) = self.sessions.get_mut(session_id) else {
      return;
    };
    // The live event and a status answer can both report the same takeover. The
    // first one told the person; its write may have failed.
    if session.phase.taken_over() {
      self.persist_sessions().await;
      return;
    }

    session.cancel_timers();
    session.generation = uuid::Uuid::new_v4();
    session.phase.take_over();
    session.pending_remote_close = None;
    session.last_error = Some(message.to_string());
    session.retry_notice_shown = false;
    let file_name = session.file_name.clone();

    self.persist_sessions().await;
    self.emit_state_change();

    self.show_notification(
      NotifType::SyncIssues,
      crate::i18n::t("notification.takenOverTitle"),
      Some(&crate::i18n::t_fmt(
        "notification.takenOverBody",
        &[("fileName", &file_name)],
      )),
    );
  }

  async fn close_remote_session(&mut self, session_id: &str, end: RemoteEnd) {
    let mut notice = KeptNotice::Due;
    if let Some(file_path) = self.sessions.get(session_id).map(|s| s.file_path.clone())
    {
      let read = tokio::fs::read(&file_path).await;
      let missing = matches!(&read, Err(error) if error.kind() == ErrorKind::NotFound);
      let observed_local_sha = read.ok().map(|bytes| hash_bytes(&bytes));
      if let Some(session) = self.sessions.get(session_id) {
        let local_sha = observed_local_sha.as_deref();
        // An unedited or missing copy can still leave one behind: a save whose
        // answer never came, or a file its editor writes again. That one is
        // announced when it is set aside.
        if !missing && !is_unedited(session, local_sha) {
          notice = KeptNotice::Given;
        }
        let body = if missing {
          session.file_name.clone()
        } else {
          closed_session_body(session, local_sha, end)
        };
        self.show_notification(NotifType::SyncIssues, end.title(), Some(&body));
      }
    }
    if let Err(error) = self
      .retire_session(session_id, CheckpointLanding::Unconfirmed, notice)
      .await
    {
      tracing::warn!(error = %error, "document cleanup remains pending");
    }
  }

  async fn cleanup_session_internal(
    &mut self,
    session_id: &str,
    landing: CheckpointLanding,
  ) -> Result<(), String> {
    self
      .retire_session(session_id, landing, KeptNotice::Due)
      .await
  }

  async fn retire_session(
    &mut self,
    session_id: &str,
    landing: CheckpointLanding,
    notice: KeptNotice,
  ) -> Result<(), String> {
    let Some(session) = self.sessions.get(session_id) else {
      return Ok(());
    };
    let mut record =
      RetiredSession::plan(session.to_persisted(), landing, &self.quarantine_root())?;
    record.notice = notice;
    self.retired_sessions.push(record);
    let mut session = self
      .sessions
      .remove(session_id)
      .expect("session was present while retiring");
    session.cancel_timers();
    self.session_ids_by_key.remove(&session.key);
    // The session holds its upload copy, which counts as in flight until then
    // and would leave the retirement below pending.
    drop(session);
    self.unconfirmed_sessions.remove(session_id);
    self.persist_sessions_result().await?;
    self.retry_retired_sessions(RetirementPass::Pending).await?;
    self.emit_state_change();
    Ok(())
  }

  async fn try_remove_cleanup_path(&mut self, path: &str) -> bool {
    let Some(owner) = &self.account_owner else {
      return false;
    };
    if !crate::app_data::lies_in(Path::new(path), &self.edit_root.join(owner.as_str()))
    {
      return false;
    }
    match tokio::fs::remove_dir_all(path).await {
      Ok(()) => {
        self.cleanup_paths.remove(path);
        true
      }
      Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
        self.cleanup_paths.remove(path);
        true
      }
      Err(_) => {
        self.cleanup_paths.insert(path.to_string());
        false
      }
    }
  }

  async fn retry_pending_cleanup(&mut self) {
    let active_folders: HashSet<String> = self
      .sessions
      .values()
      .map(|session| session.file_path.as_str())
      .chain(
        self
          .unconfirmed_sessions
          .values()
          .map(|session| session.file_path.as_str()),
      )
      .filter_map(|file_path| {
        Path::new(file_path)
          .parent()
          .map(|p| p.to_string_lossy().to_string())
      })
      .collect();

    let paths: Vec<String> = self.cleanup_paths.iter().cloned().collect();
    let mut changed = false;

    for path in paths {
      if active_folders.contains(&path) {
        self.cleanup_paths.remove(&path);
        changed = true;
        continue;
      }
      if self.try_remove_cleanup_path(&path).await {
        changed = true;
      }
    }

    if changed {
      self.persist_sessions().await;
    }
  }

  /// Spawn an SSE listener for a session if one isn't already running.
  pub fn ensure_sse_listener(
    &mut self,
    manager_arc: &Arc<Mutex<SessionManager>>,
    session_id: &str,
  ) {
    let Some(session) = self.sessions.get_mut(session_id) else {
      return;
    };

    // Don't spawn if already active or session is in error state
    if session
      .sse_listener
      .as_ref()
      .is_some_and(|h| !h.is_finished())
      || session.phase.taken_over()
    {
      return;
    }

    let events =
      crate::sse::follow_events(Arc::clone(manager_arc), session_id.to_string());
    session.sse_listener = Some(tokio::spawn(events));
  }

  /// Every copy gets a folder of its own. An earlier copy may hold unsent work
  /// that nothing here knows of, or be out of sight while its editor saves it.
  async fn write_managed_copy(
    &self,
    file_name: &str,
    buffer: &[u8],
  ) -> Result<String, String> {
    let owner = self
      .account_owner
      .as_ref()
      .ok_or("Connect your account to edit documents")?;
    let edit_root = self.edit_root.join(owner.as_str());
    let session_folder = edit_root.join(uuid::Uuid::new_v4().to_string());
    let file_path = session_folder.join(file_name);
    let buffer = buffer.to_vec();
    tokio::task::spawn_blocking(move || {
      crate::local_store::create_private_dir(&edit_root)
        .and_then(|()| crate::local_store::create_private_dir(&session_folder))
        .map_err(|error| format!("Failed to create editing folder: {error}"))?;
      crate::local_store::write_private_atomic(&file_path, &buffer)
        .map_err(|error| format!("Failed to write Office file: {error}"))?;
      Ok(file_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|error| format!("Office file task failed: {error}"))?
  }

  async fn persist_sessions_result(&self) -> Result<(), String> {
    if self.store_access != SessionStoreAccess::Ready || self.store_load_issue.is_some()
    {
      return Err(crate::i18n::t("settings.errorReadState").into());
    }
    #[cfg(test)]
    {
      let earlier = self
        .costs
        .writes
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
      if self
        .costs
        .refused_from
        .get()
        .is_some_and(|from| earlier >= *from)
      {
        return Err("the store is full".into());
      }
    }
    let mut persisted: Vec<PersistedDesktopSession> = self
      .unconfirmed_sessions
      .values()
      .filter(|session| !self.sessions.contains_key(&session.id))
      .cloned()
      .collect();
    persisted.extend(self.sessions.values().map(|s| s.to_persisted()));
    persisted.sort_by(|a, b| a.id.cmp(&b.id));

    let cleanup: Vec<String> = {
      let mut v: Vec<String> = self.cleanup_paths.iter().cloned().collect();
      v.sort();
      v
    };

    session_store::persist_session_store(
      &self.store_path,
      &session_store::SessionStorePayload {
        retired_sessions: self.retired_sessions.clone(),
        cleanup_paths: cleanup,
        linked_account: self.linked_account.clone(),
        linked_account_web_origin: self.linked_account_web_origin.clone(),
        selected_self_host_connection: self.selected_self_host_connection.clone(),
        notification_preferences: Some(self.notification_preferences.clone()),
        sessions: persisted,
        trusted_self_host_connections: self.trusted_self_host_connections.clone(),
      },
    )
    .await
  }

  async fn persist_sessions(&self) {
    if let Err(e) = self.persist_sessions_result().await {
      tracing::error!(error = %e, "failed to persist session store");
    }
  }

  fn emit_state_change(&self) {
    #[cfg(test)]
    self
      .costs
      .emits
      .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    if let Some(ref handle) = self.app_handle {
      let snapshot = self.get_snapshot();
      best_effort(
        handle.emit_to("main", "state-changed", &snapshot),
        "session state change was not announced",
      );

      crate::tray::refresh(handle, &snapshot);
    }
  }

  fn show_notification(&self, notif_type: NotifType, title: &str, body: Option<&str>) {
    let enabled = match notif_type {
      NotifType::DocumentReady => self.notification_preferences.document_ready,
      NotifType::RevisionCreated => self.notification_preferences.revision_created,
      NotifType::SyncIssues => self.notification_preferences.sync_issues,
    };

    if !enabled {
      return;
    }

    #[cfg(test)]
    self
      .notices
      .lock()
      .unwrap()
      .push((title.to_string(), body.unwrap_or_default().to_string()));

    if let Some(ref handle) = self.app_handle {
      let mut builder =
        tauri_plugin_notification::NotificationExt::notification(handle)
          .builder()
          .title(title);
      if let Some(b) = body {
        builder = builder.body(b);
      }
      match builder.show() {
        Ok(()) => tracing::info!(title, "notification shown"),
        Err(e) => tracing::warn!(title, error = %e, "notification failed"),
      }
    } else {
      tracing::warn!(title, "notification skipped: no app_handle");
    }
  }

  fn get_diagnostics_text(&self) -> String {
    render_diagnostics(DiagnosticsInput {
      generated_at: chrono_now(),
      bridge_port: self.bridge_port,
      running_since: &self.running_since,
      linked_account_present: self.linked_account.is_some(),
      store_load_issue: self.store_load_issue.as_ref().map(|issue| match issue {
        StoreLoadIssue::InvalidStore => DiagnosticStoreLoadIssue::InvalidStore,
        StoreLoadIssue::UnreadableStore => DiagnosticStoreLoadIssue::UnreadableStore,
      }),
      notification_preferences: DiagnosticNotificationPreferences {
        document_ready: self.notification_preferences.document_ready,
        revision_created: self.notification_preferences.revision_created,
        sync_issues: self.notification_preferences.sync_issues,
      },
      update: DiagnosticUpdate {
        current_version: self.update.current_version.as_deref(),
        updater: crate::updater::current().state,
      },
      sessions: self
        .sessions
        .values()
        .map(|session| DiagnosticSession {
          status: session.phase.status(),
          has_last_checkpoint: session.last_checkpoint_at.is_some(),
          has_last_error: session.last_error.is_some(),
          pending_finalize: session.phase.pending_finalize(),
          takeover_detected: session.phase.taken_over(),
        })
        .collect(),
      cleanup_paths_queued: self.cleanup_paths.len(),
    })
  }
}

// --- Helper types ---

enum CheckpointResult {
  Unchanged {
    sha: String,
  },
  Uploaded {
    next_sha: String,
    current_sha: String,
    checkpointed_at: String,
    rotated_token: Option<String>,
  },
  TakenOver(String),
  SessionClosed(RemoteEnd),
  /// Refused for its content, so never stored.
  Refused(String),
  /// The edit's status decides whether it goes on.
  Unexplained(String),
  Error(String),
}

struct FinalizeInput {
  generation: uuid::Uuid,
  api_base_url: String,
  session_id: String,
  session_token: String,
  pending_finalize: bool,
}

enum FinalizeResult {
  Finalized {
    version_number: i64,
  },
  NoChanges,
  TakenOver(String),
  SessionClosed(RemoteEnd),
  /// The edit's status decides whether it goes on.
  Unexplained(String),
  Error(String),
}

enum NotifType {
  DocumentReady,
  RevisionCreated,
  SyncIssues,
}

fn event_needs_open_probe(kind: &EventKind) -> bool {
  matches!(
    kind,
    EventKind::Modify(_)
      | EventKind::Create(_)
      | EventKind::Remove(_)
      | EventKind::Access(AccessKind::Close(AccessMode::Write))
  )
}

// --- File system event handler (called from watcher callback) ---

async fn handle_filesystem_event(
  manager: Arc<Mutex<SessionManager>>,
  session_id: &str,
  changed_file: Option<&str>,
  managed_file_name: &str,
) {
  let is_managed = changed_file.is_none() || changed_file == Some(managed_file_name);
  let is_temporary_lock = changed_file
    .is_some_and(|file| is_temporary_lock_file_for(file, managed_file_name));
  let is_relevant = is_managed || is_temporary_lock;
  let mut state_changed = false;

  {
    let mut mgr = manager.lock().await;
    let session = match mgr.sessions.get_mut(session_id) {
      Some(s) if !s.phase.taken_over() => s,
      _ => return,
    };

    if is_relevant {
      session.editor_state = EditorState::Attached;
      if is_managed {
        session.last_observed_file = None;
      }
      if session.phase.take_back_finish(session.is_checkpointed()) {
        session.local_open_seen = true;
        session.closed_recheck_count = 0;
        state_changed = true;
      }

      if is_managed {
        session.phase.file_changed();
      }
      ensure_open_probe_loop(session, &manager, session_id);
    }
    drop(mgr);
  }

  if state_changed {
    let mgr = manager.lock().await;
    mgr.persist_sessions().await;
    mgr.emit_state_change();
  }

  if is_managed {
    // Schedule debounced checkpoint
    let mgr_clone = Arc::clone(&manager);
    let sid = session_id.to_string();

    {
      let mut mgr = manager.lock().await;
      if let Some(session) = mgr.sessions.get_mut(&sid) {
        if let Some(handle) = session.checkpoint_timer.take() {
          handle.abort();
        }
        let mgr_for_timer = Arc::clone(&mgr_clone);
        let sid_for_timer = sid.clone();
        session.checkpoint_timer = Some(tokio::spawn(async move {
          tokio::time::sleep(CHECKPOINT_DEBOUNCE).await;
          if let Some(session) =
            mgr_for_timer.lock().await.sessions.get_mut(&sid_for_timer)
          {
            session.checkpoint_timer.take();
          }
          retry_session(mgr_for_timer, &sid_for_timer).await;
        }));
      }
    }
  }
}

fn ensure_open_probe_loop(
  session: &mut DesktopSession,
  manager: &Arc<Mutex<SessionManager>>,
  session_id: &str,
) {
  if let Some(handle) = session.open_probe_timer.take() {
    handle.abort();
  }
  session.closed_recheck_count = 0;
  let mgr_clone = Arc::clone(manager);
  let sid = session_id.to_string();
  session.open_probe_timer = Some(tokio::spawn(async move {
    run_open_probe_loop(|| probe_session_open(&mgr_clone, &sid)).await;
  }));
}

enum OpenProbeSchedule {
  Stopped,
  Watching,
  ConfirmingClose,
}

/// Lockless editors can close without a filesystem event. Keep a sparse
/// fallback alive; only a suspected close needs the faster confirmation rate.
async fn run_open_probe_loop<F, Fut>(mut probe: F)
where
  F: FnMut() -> Fut,
  Fut: std::future::Future<Output = OpenProbeSchedule>,
{
  let mut interval = OPEN_PROBE_INTERVAL;
  loop {
    tokio::time::sleep(interval).await;
    interval = match probe().await {
      OpenProbeSchedule::Stopped => return,
      OpenProbeSchedule::Watching => OPEN_PROBE_IDLE_INTERVAL,
      OpenProbeSchedule::ConfirmingClose => OPEN_PROBE_INTERVAL,
    };
  }
}

async fn probe_session_open(
  manager: &Arc<Mutex<SessionManager>>,
  session_id: &str,
) -> OpenProbeSchedule {
  let open_files = Arc::clone(&manager.lock().await.open_file_probe);
  probe_session_open_with(manager, session_id, |file_path, _| async move {
    let path = Path::new(&file_path);
    observe_editor(open_files.as_ref(), path, path).await
  })
  .await
}

async fn probe_session_open_with<F, Fut>(
  manager: &Arc<Mutex<SessionManager>>,
  session_id: &str,
  observe_open: F,
) -> OpenProbeSchedule
where
  F: FnOnce(String, String) -> Fut,
  Fut: std::future::Future<Output = EditorState>,
{
  let Some((file_path, file_name, generation)) = ({
    let mgr = manager.lock().await;
    let input = mgr.sessions.get(session_id).and_then(|session| {
      (!session.phase.pending_finalize() && !session.phase.taken_over()).then(|| {
        (
          session.file_path.clone(),
          session.file_name.clone(),
          session.generation,
        )
      })
    });
    drop(mgr);
    input
  }) else {
    return OpenProbeSchedule::Stopped;
  };

  let editor_state = observe_open(file_path, file_name).await;
  let mut mgr = manager.lock().await;
  let Some(session) = mgr.sessions.get_mut(session_id) else {
    return OpenProbeSchedule::Stopped;
  };
  if session.generation != generation
    || session.phase.pending_finalize()
    || session.phase.taken_over()
  {
    return OpenProbeSchedule::Stopped;
  }
  session.editor_state = editor_state;
  if matches!(editor_state, EditorState::Unknown | EditorState::Missing) {
    session.closed_recheck_count = 0;
    return OpenProbeSchedule::Watching;
  }
  if editor_state == EditorState::Attached {
    session.local_open_seen = true;
    session.closed_recheck_count = 0;
    return OpenProbeSchedule::Watching;
  }
  if !session.local_open_seen {
    return OpenProbeSchedule::Watching;
  }
  session.closed_recheck_count = session.closed_recheck_count.saturating_add(1);
  if session.closed_recheck_count < CLOSED_RECHECK_COUNT || !session.phase.can_send() {
    return OpenProbeSchedule::ConfirmingClose;
  }

  // Stop detection before remote work: a new watcher event may safely rearm
  // the timer without canceling a checkpoint upload.
  session.open_probe_timer.take();
  mgr.finish_session(session_id);
  mgr.persist_sessions().await;
  drop(mgr);
  retry_session(Arc::clone(manager), session_id).await;
  OpenProbeSchedule::Stopped
}

pub async fn respond_to_takeover(
  manager: Arc<Mutex<SessionManager>>,
  session_id: &str,
  approved: bool,
) -> bool {
  let request = manager
    .lock()
    .await
    .prepare_takeover_response(session_id, approved);
  let Some(request) = request else {
    return false;
  };
  match request.send().await {
    Ok(r) if r.status().is_success() => true,
    Ok(r) => {
      tracing::warn!(
        session_id,
        status = r.status().as_u16(),
        "respond-takeover failed"
      );
      false
    }
    Err(e) => {
      tracing::warn!(
        session_id,
        error = %e,
        "respond-takeover network error"
      );
      false
    }
  }
}

/// Each remote operation owns its input; the manager guard cannot cross the request.
pub async fn retry_session(manager: Arc<Mutex<SessionManager>>, session_id: &str) {
  for _ in 0..3 {
    let (input, client, file_system) = {
      let mut mgr = manager.lock().await;
      (
        mgr.prepare_checkpoint(session_id).await,
        mgr.http_client.clone(),
        Arc::clone(&mgr.file_system),
      )
    };
    let checkpoint_ready = match input {
      Some(input) => {
        let result =
          SessionManager::do_sync_checkpoint(&client, file_system.as_ref(), &input)
            .await;
        // Its copy is written by now, so an answer may end the session at once.
        drop(input.upload);
        if matches!(result, CheckpointResult::Unexplained(_)) {
          crate::sse::follow_remote_status(&manager, session_id).await;
        }
        let mut mgr = manager.lock().await;
        mgr
          .apply_checkpoint(session_id, input.fingerprint, input.generation, result)
          .await
      }
      None => manager
        .lock()
        .await
        .sessions
        .get(session_id)
        .is_some_and(|s| {
          s.phase.can_send() && s.last_error.is_none() && s.is_checkpointed()
        }),
    };
    if checkpoint_ready {
      let input = {
        let mut mgr = manager.lock().await;
        // A confirmed close remains pending when its last probe overlapped
        // the upload. The save owner resumes finalization after it settles.
        if mgr.finish_confirmed_closed_session(session_id) {
          mgr.persist_sessions().await;
        }
        if mgr
          .sessions
          .get(session_id)
          .is_some_and(|s| s.phase.pending_finalize())
        {
          mgr.prepare_finalize(session_id).await
        } else {
          None
        }
      };
      if let Some(input) = input {
        let result = SessionManager::do_finalize(
          &client,
          &input.session_id,
          &input.api_base_url,
          &input.session_token,
        )
        .await;
        if matches!(result, FinalizeResult::Unexplained(_)) {
          crate::sse::follow_remote_status(&manager, session_id).await;
        }
        manager
          .lock()
          .await
          .apply_finalize(session_id, input.pending_finalize, input.generation, result)
          .await;
      }
      return;
    }
    let should_retry = manager
      .lock()
      .await
      .sessions
      .get(session_id)
      .is_some_and(|s| s.last_error.is_none() && s.phase.needs_another_save());
    if !should_retry {
      return;
    }
  }
}

// --- Retry loop (spawned as background task) ---

trait RetryClock {
  fn tick(&mut self) -> futures_util::future::BoxFuture<'_, bool>;
}

struct IntervalRetryClock(tokio::time::Interval);

impl RetryClock for IntervalRetryClock {
  fn tick(&mut self) -> futures_util::future::BoxFuture<'_, bool> {
    Box::pin(async move {
      self.0.tick().await;
      true
    })
  }
}

pub async fn run_retry_loop(manager: Arc<Mutex<SessionManager>>) {
  let mut interval = tokio::time::interval(RETRY_INTERVAL);
  interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
  let mut clock = IntervalRetryClock(interval);
  run_retry_clock(manager, &mut clock).await;
}

async fn run_retry_clock(
  manager: Arc<Mutex<SessionManager>>,
  clock: &mut (impl RetryClock + Send),
) {
  while clock.tick().await {
    let (probe, probe_targets) = {
      let mgr = manager.lock().await;
      if mgr.store_access == SessionStoreAccess::Ready {
        mgr.retired_editor_probe_targets()
      } else {
        (Arc::clone(&mgr.open_file_probe), Vec::new())
      }
    };
    let mut observations = HashMap::with_capacity(probe_targets.len());
    for target in probe_targets {
      let state =
        observe_editor(probe.as_ref(), &target.original, &target.current).await;
      observations.insert(target.id, state);
    }
    let session_ids = {
      let mut mgr = manager.lock().await;
      if let Err(error) = mgr
        .retry_retired_sessions_with_observations(
          RetirementPass::ObserveEditors,
          Some(&observations),
        )
        .await
      {
        tracing::warn!(error = %error, "document recovery retry remains pending");
      }
      mgr.retry_pending_cleanup().await;
      mgr.sessions.keys().cloned().collect::<Vec<_>>()
    };
    for id in session_ids {
      retry_session(Arc::clone(&manager), &id).await;
    }
  }
}

/// Download an Office file without holding the session manager lock.
/// Used by the bridge to avoid blocking other operations during network I/O.
pub async fn download_file_standalone(
  file_type: DesktopEditFileType,
  client: &DesktopHttpClient,
  url: &str,
) -> Result<Vec<u8>, String> {
  let response = client
    .get(url)
    .timeout(DOWNLOAD_TIMEOUT)
    .send()
    .await
    .map_err(|e| format!("stella desktop could not download the Office file: {e}"))?;

  if !response.status().is_success() {
    return Err("stella desktop could not download the Office file.".to_string());
  }

  validate_office_download_response(file_type, &response)?;

  let bytes = read_office_download_bytes(response).await?;
  validate_office_download_bytes(file_type, &bytes)?;
  Ok(bytes)
}

// --- Platform helpers ---

#[cfg(not(test))]
fn open_path_native(path: &str) -> Result<(), String> {
  tauri_plugin_opener::open_path(path, None::<&str>)
    .map_err(|e| format!("stella desktop could not open the file: {e}"))
}

#[cfg(test)]
thread_local! {
  /// What an editor would have been started with.
  static OPENED_PATHS: std::cell::RefCell<Vec<String>> = const {
    std::cell::RefCell::new(Vec::new())
  };
}

/// A test never starts an editor.
#[cfg(test)]
#[allow(clippy::unnecessary_wraps, reason = "mirrors the native opener")]
fn open_path_native(path: &str) -> Result<(), String> {
  OPENED_PATHS.with_borrow_mut(|opened| opened.push(path.into()));
  Ok(())
}

fn reveal_in_folder(path: &str) {
  #[cfg(target_os = "macos")]
  {
    best_effort(
      std::process::Command::new("open")
        .args(["-R", path])
        .spawn(),
      "file manager could not be opened",
    );
  }
  #[cfg(target_os = "windows")]
  {
    best_effort(
      std::process::Command::new("explorer")
        .args(["/select,", path])
        .spawn(),
      "file manager could not be opened",
    );
  }
  #[cfg(target_os = "linux")]
  {
    if let Some(parent) = Path::new(path).parent() {
      best_effort(
        std::process::Command::new("xdg-open").arg(parent).spawn(),
        "file manager could not be opened",
      );
    }
  }
}

fn open_url(url: &str) -> bool {
  tauri_plugin_opener::open_url(url, None::<&str>).is_ok()
}

/// Percent-encode a string for use in URL query/hash parameters.
fn urlencode(s: &str) -> String {
  let mut out = String::with_capacity(s.len());
  for byte in s.bytes() {
    match byte {
      b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
        out.push(byte as char);
      }
      _ => {
        out.push_str(&format!("%{byte:02X}"));
      }
    }
  }
  out
}

async fn show_takeover_dialog(
  handle: &AppHandle,
  requested_by: &str,
  file_name: &str,
) -> bool {
  // Pass dynamic data via URL hash — the static HTML reads it via JS. The
  // dialog's own wording travels the same way: it holds no strings of its own,
  // so it renders in the language the rest of the app runs in.
  let hash = format!(
    "requester={}&fileName={}&strings={}&lang={}&dir={}",
    urlencode(requested_by),
    urlencode(file_name),
    urlencode(&crate::i18n::namespace_json("dialog")),
    urlencode(crate::i18n::active_locale()),
    urlencode(crate::i18n::text_direction()),
  );

  let builder = crate::app_window::builder(
    handle,
    "takeover-dialog",
    format!("takeover-dialog.html#{hash}"),
    crate::app_window::WindowKind::App,
  )
  .title(crate::i18n::t("dialog.takeoverWindowTitle"))
  .inner_size(400.0, 260.0)
  .resizable(false)
  .always_on_top(true);
  let window = crate::window_placement::centered_on_target_screen(
    handle,
    builder,
    tauri::LogicalSize::new(400.0, 260.0),
  )
  .build();

  match window {
    Ok(w) => {
      let label = w.label().to_string();

      // Register a per-dialog response channel
      let rx = register_takeover_dialog(&label);

      // Wait for the dialog button click. A closed dialog drops the sender and denies.
      rx.await.unwrap_or_default()
    }
    Err(e) => {
      tracing::warn!(error = %e, "failed to open takeover dialog");
      false
    }
  }
}

fn chrono_now() -> String {
  chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

#[cfg(test)]
#[allow(
  clippy::disallowed_methods,
  reason = "tests construct local file fixtures"
)]
mod tests {
  use super::*;
  use crate::unanswered_upload::UploadRetired;
  use std::io::{Cursor, Write};
  use zip::write::SimpleFileOptions;

  mod reopening;
  mod transitions;

  fn test_manager() -> SessionManager {
    let mut manager = SessionManager::new().expect("test data directory");
    manager.store_access = SessionStoreAccess::Ready;
    manager.account_owner = Some(AccountOwner::fixture("account"));
    manager
  }

  #[cfg(unix)]
  #[tokio::test]
  async fn local_file_creation_keeps_edit_copies() {
    use std::os::unix::fs::PermissionsExt;
    if crate::local_store::local_file_creation_child(
      "session_manager::tests::local_file_creation_keeps_edit_copies",
    ) {
      return;
    }
    let mut manager = test_manager();
    manager.edit_root =
      std::env::temp_dir().join(format!("stella-edit-{}", uuid::Uuid::new_v4()));
    let path = PathBuf::from(
      manager
        .write_managed_copy("document.docx", b"document")
        .await
        .unwrap(),
    );
    assert_eq!(std::fs::read(&path).unwrap(), b"document");
    assert_eq!(
      std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
      0o600
    );
    for directory in [manager.edit_root.as_path(), path.parent().unwrap()] {
      assert_eq!(
        std::fs::metadata(directory).unwrap().permissions().mode() & 0o777,
        0o700
      );
    }
    std::fs::remove_dir_all(manager.edit_root).unwrap();
  }

  #[tokio::test]
  async fn a_new_copy_never_replaces_an_earlier_one() {
    let mut manager = test_manager();
    manager.edit_root =
      std::env::temp_dir().join(format!("stella-edit-{}", uuid::Uuid::new_v4()));
    // No record says that this copy exists.
    let preserved = PathBuf::from(
      manager
        .write_managed_copy("document.docx", b"unsynced edits")
        .await
        .unwrap(),
    );

    let reopened = PathBuf::from(
      manager
        .write_managed_copy("document.docx", b"server version")
        .await
        .unwrap(),
    );

    assert_ne!(reopened.parent(), preserved.parent());
    assert_eq!(std::fs::read(&preserved).unwrap(), b"unsynced edits");
    assert_eq!(std::fs::read(&reopened).unwrap(), b"server version");
    std::fs::remove_dir_all(manager.edit_root).unwrap();
  }

  fn persisted_session_for_test(id: &str) -> PersistedDesktopSession {
    PersistedDesktopSession {
      editor_state: EditorState::Unknown,
      account_owner: Some(AccountOwner::fixture("account")),
      download_sha: None,
      api_base_url: "https://api.example.com".to_string(),
      base_version_number: 1,
      entity_id: format!("entity-{id}"),
      file_type: DesktopEditFileType::Docx,
      file_name: format!("{id}.docx"),
      file_path: std::env::temp_dir()
        .join(format!("{id}.docx"))
        .to_string_lossy()
        .to_string(),
      id: id.to_string(),
      key: format!("workspace-{id}:entity-{id}:property-{id}"),
      last_checkpoint_at: None,
      last_checkpoint_sha: None,
      last_error: None,
      last_local_sha: "local-sha".to_string(),
      pending_finalize: false,
      property_id: format!("property-{id}"),
      status: SessionStatus::Ready,
      takeover_detected: false,
      workspace_id: format!("workspace-{id}"),
    }
  }

  fn desktop_session_for_test(
    persisted: PersistedDesktopSession,
    session_token: &str,
  ) -> DesktopSession {
    DesktopSession {
      phase: SessionPhase::restored(&persisted),
      editor_state: persisted.editor_state,
      account_owner: persisted.account_owner.unwrap(),
      download_sha: persisted.download_sha,
      api_base_url: persisted.api_base_url,
      base_version_number: persisted.base_version_number,
      entity_id: persisted.entity_id,
      file_type: persisted.file_type,
      file_name: persisted.file_name,
      file_path: persisted.file_path,
      id: persisted.id,
      key: persisted.key,
      last_checkpoint_at: persisted.last_checkpoint_at,
      last_checkpoint_sha: persisted.last_checkpoint_sha,
      last_error: persisted.last_error,
      last_local_sha: persisted.last_local_sha,
      property_id: persisted.property_id,
      session_token: session_token.to_string(),
      workspace_id: persisted.workspace_id,
      generation: uuid::Uuid::new_v4(),
      last_observed_file: None,
      upload_copy: None,
      pending_remote_close: None,
      local_open_seen: false,
      closed_recheck_count: 0,
      retry_notice_shown: false,
      watcher: None,
      checkpoint_timer: None,
      open_probe_timer: None,
      sse_listener: None,
    }
  }

  #[tokio::test]
  async fn editor_observations_keep_the_original_folder_hints() {
    let sandbox = std::env::temp_dir()
      .join(format!("desktop-editor-hints-{}", uuid::Uuid::new_v4()));
    let original = sandbox.join("editing/document.docx");
    let recovery = sandbox.join("recovery/document.docx");
    let hint = original.with_file_name("~$document.docx");
    let open_files = FixedOpenFileProbe(EditorState::Closed);
    for path in [&original, &recovery] {
      crate::local_store::create_private_dir(path.parent().unwrap()).unwrap();
    }
    crate::local_store::write_private_atomic(&original, b"document").unwrap();
    crate::local_store::write_private_atomic(&hint, b"editor").unwrap();
    crate::local_store::move_private(&original, &recovery).unwrap();
    assert_eq!(
      observe_editor(&open_files, &original, &recovery).await,
      EditorState::Attached
    );
    crate::local_store::remove_private(&hint).unwrap();
    crate::local_store::remove_private(&recovery).unwrap();
    assert_eq!(
      observe_editor(&open_files, &original, &recovery).await,
      EditorState::Missing
    );
    std::fs::remove_dir_all(sandbox).unwrap();
  }

  #[cfg(unix)]
  #[tokio::test]
  async fn a_folder_stored_by_its_link_is_cleaned_up() {
    let dir = crate::harness_archive::tests::TempDir::new();
    let real = dir.path().join("real");
    let linked = dir.path().join("linked");
    let mut manager = test_manager();
    let owner = AccountOwner::fixture("account");
    manager.edit_root = real.join("editing");
    manager.account_owner = Some(owner.clone());
    let folder = Path::new("editing").join(owner.as_str()).join("closed");
    let other = Path::new("elsewhere").join("kept");
    for folder in [&folder, &other] {
      crate::local_store::create_private_dir(&real.join(folder)).unwrap();
    }
    std::os::unix::fs::symlink(&real, &linked).unwrap();

    let stored = |folder: &Path| linked.join(folder).to_string_lossy().into_owned();
    assert!(manager.try_remove_cleanup_path(&stored(&folder)).await);
    assert!(!manager.try_remove_cleanup_path(&stored(&other)).await);

    assert!(!real.join(&folder).exists());
    assert!(real.join(&other).exists());
  }

  fn missing_copy_manager() -> (SessionManager, PathBuf, PathBuf) {
    crate::i18n::init_en();
    let sandbox = std::env::temp_dir()
      .join(format!("desktop-missing-copy-{}", uuid::Uuid::new_v4()));
    let mut manager = test_manager();
    manager.store_path = sandbox.join("sessions.json");
    manager.edit_root = sandbox.join("editing");
    let mut stored = persisted_session_for_test("missing");
    let source = manager.edit_root.join("missing/document.docx");
    stored.file_path = source.to_string_lossy().into_owned();
    let mut record = RetiredSession::plan(
      stored,
      CheckpointLanding::Unconfirmed,
      &manager.quarantine_root(),
    )
    .unwrap();
    record.token = document_sessions::TokenRetirement::Deleted;
    let CopyRetirement::Pending { destination, .. } = &record.copy else {
      unreachable!();
    };
    let destination = destination.clone();
    for path in [&source, &destination] {
      crate::local_store::create_private_dir(path.parent().unwrap()).unwrap();
    }
    manager.retired_sessions.push(record);
    (manager, source, destination)
  }

  #[tokio::test]
  async fn missing_copy_requires_two_durable_observations() {
    let (mut manager, _, _) = missing_copy_manager();
    manager
      .retry_retired_sessions(RetirementPass::ObserveEditors)
      .await
      .unwrap();
    assert!(matches!(
      manager.retired_sessions[0].copy,
      CopyRetirement::Pending { .. }
    ));
    assert_eq!(
      manager.retired_sessions[0].editor_state,
      EditorState::Missing
    );
    assert!(manager.get_snapshot().document_recovery.pending);
    let loaded = session_store::load_session_store(&manager.store_path).await;
    assert_eq!(
      loaded.retired_sessions[0].editor_state,
      EditorState::Missing
    );
    manager.retired_sessions = loaded.retired_sessions;
    manager
      .retry_retired_sessions(RetirementPass::ObserveEditors)
      .await
      .unwrap();
    assert!(manager.retired_sessions.is_empty());
    let recovery = manager.get_snapshot().document_recovery;
    assert!(!recovery.pending);
    assert!(recovery.edits.is_empty());
    std::fs::remove_dir_all(manager.store_path.parent().unwrap()).unwrap();
  }

  #[tokio::test]
  async fn missing_quarantined_copy_retires_after_two_observations_across_a_restart() {
    let (mut manager, source, destination) = missing_copy_manager();
    let landed_sha = match &manager.retired_sessions[0].copy {
      CopyRetirement::Pending { landed_sha, .. } => landed_sha.clone(),
      _ => unreachable!(),
    };
    manager.retired_sessions[0].copy = CopyRetirement::Quarantined {
      source,
      path: destination,
      landed_sha,
      upload: UploadRetired::recorded(),
    };
    manager
      .retry_retired_sessions(RetirementPass::ObserveEditors)
      .await
      .unwrap();
    assert_eq!(
      manager.retired_sessions[0].editor_state,
      EditorState::Missing
    );
    let loaded = session_store::load_session_store(&manager.store_path).await;
    manager.retired_sessions = loaded.retired_sessions;
    manager
      .retry_retired_sessions(RetirementPass::ObserveEditors)
      .await
      .unwrap();
    assert!(manager.retired_sessions.is_empty());
    assert!(manager.get_snapshot().document_recovery.edits.is_empty());
    std::fs::remove_dir_all(manager.store_path.parent().unwrap()).unwrap();
  }

  #[tokio::test]
  async fn missing_copy_keeps_a_returning_rename_save() {
    let (mut manager, source, destination) = missing_copy_manager();
    manager
      .retry_retired_sessions(RetirementPass::ObserveEditors)
      .await
      .unwrap();
    assert!(matches!(
      manager.retired_sessions[0].copy,
      CopyRetirement::Pending { .. }
    ));
    crate::local_store::write_private_atomic(&source, b"saved edits").unwrap();
    manager.open_file_probe = Arc::new(FixedOpenFileProbe(EditorState::Attached));
    manager
      .retry_retired_sessions(RetirementPass::ObserveEditors)
      .await
      .unwrap();
    assert_eq!(
      manager.retired_sessions[0].editor_state,
      EditorState::Attached
    );
    assert!(matches!(
      manager.retired_sessions[0].copy,
      CopyRetirement::Pending { .. }
    ));
    manager.open_file_probe = Arc::new(FixedOpenFileProbe(EditorState::Closed));
    manager
      .retry_retired_sessions(RetirementPass::ObserveEditors)
      .await
      .unwrap();
    assert!(matches!(
      manager.retired_sessions[0].copy,
      CopyRetirement::Quarantined { .. }
    ));
    assert_eq!(std::fs::read(&destination).unwrap(), b"saved edits");
    assert!(!manager.get_snapshot().document_recovery.pending);
    std::fs::remove_dir_all(manager.store_path.parent().unwrap()).unwrap();
  }

  #[tokio::test]
  async fn missing_copy_lock_hints_reset_consecutive_observations() {
    for lock_in_source in [true, false] {
      let (mut manager, source, destination) = missing_copy_manager();
      manager
        .retry_retired_sessions(RetirementPass::ObserveEditors)
        .await
        .unwrap();
      let hint = if lock_in_source {
        &source
      } else {
        &destination
      }
      .with_file_name("~$document.docx");
      crate::local_store::write_private_atomic(&hint, b"editor").unwrap();
      for _ in 0..3 {
        manager
          .retry_retired_sessions(RetirementPass::ObserveEditors)
          .await
          .unwrap();
        assert_eq!(
          manager.retired_sessions[0].editor_state,
          EditorState::Attached
        );
        assert!(matches!(
          manager.retired_sessions[0].copy,
          CopyRetirement::Pending { .. }
        ));
        assert!(manager.get_snapshot().document_recovery.pending);
      }
      crate::local_store::remove_private(&hint).unwrap();
      manager
        .retry_retired_sessions(RetirementPass::ObserveEditors)
        .await
        .unwrap();
      assert!(matches!(
        manager.retired_sessions[0].copy,
        CopyRetirement::Pending { .. }
      ));
      manager
        .retry_retired_sessions(RetirementPass::ObserveEditors)
        .await
        .unwrap();
      assert!(manager.retired_sessions.is_empty());
      std::fs::remove_dir_all(manager.store_path.parent().unwrap()).unwrap();
    }
  }

  #[derive(Debug, Clone, Copy)]
  enum CloseReason {
    Finalized,
    NoChanges,
    FinalizeRefused,
    CheckpointRefused,
    RemoteClosed,
    Replaced,
    AccountSwitched,
    OwnerChanged,
    CredentialMissing,
  }

  impl CloseReason {
    const ALL: [Self; 9] = [
      Self::Finalized,
      Self::NoChanges,
      Self::FinalizeRefused,
      Self::CheckpointRefused,
      Self::RemoteClosed,
      Self::Replaced,
      Self::AccountSwitched,
      Self::OwnerChanged,
      Self::CredentialMissing,
    ];

    const fn lands_checkpoint(self) -> bool {
      matches!(self, Self::Finalized | Self::NoChanges)
    }

    async fn close(self, manager: &mut SessionManager, id: &str) {
      let generation = manager.sessions.get(id).map(|session| session.generation);
      let finalized = match self {
        Self::Finalized => FinalizeResult::Finalized { version_number: 2 },
        Self::NoChanges => FinalizeResult::NoChanges,
        Self::FinalizeRefused => FinalizeResult::SessionClosed(RemoteEnd::Closed),
        Self::CheckpointRefused => {
          let fingerprint = FileFingerprint {
            size: 0,
            modified: std::time::UNIX_EPOCH,
            identity: 0,
          };
          let closed = CheckpointResult::SessionClosed(RemoteEnd::Closed);
          manager
            .apply_checkpoint(id, fingerprint, generation.unwrap(), closed)
            .await;
          return;
        }
        Self::RemoteClosed => {
          assert_eq!(
            manager
              .close_remote_session_public(id, RemoteEnd::Closed)
              .await,
            RemoteClose::Closed
          );
          return;
        }
        Self::Replaced => {
          manager
            .cleanup_session_internal(id, CheckpointLanding::Unconfirmed)
            .await
            .unwrap();
          return;
        }
        // These retire every session of the manager at once.
        Self::AccountSwitched => {
          let other = Some(AccountOwner::fixture("other"));
          manager.set_account_owner(other).await.unwrap();
          return;
        }
        Self::OwnerChanged | Self::CredentialMissing => {
          if manager.sessions.is_empty() {
            return;
          }
          manager.persist_sessions_result().await.unwrap();
          manager.sessions.clear();
          let owner = match self {
            Self::CredentialMissing => "account",
            _ => "other",
          };
          manager
            .initialize_with_tokens(Some(AccountOwner::fixture(owner)), |_| async {
              Ok(None)
            })
            .await
            .unwrap();
          return;
        }
      };
      manager
        .apply_finalize(id, true, generation.unwrap(), finalized)
        .await;
    }
  }

  /// One closed editing session and what a version holds of it.
  struct ClosedEdit {
    id: String,
    local: &'static [u8],
    checkpoint: Option<&'static [u8]>,
    resumed: bool,
  }

  impl ClosedEdit {
    const DOWNLOAD: &'static [u8] = b"download";
    const CHECKPOINT: &'static [u8] = b"checkpoint";
    const EDIT: &'static [u8] = b"edit";

    fn all() -> Vec<Self> {
      let mut edits = Vec::new();
      for resumed in [false, true] {
        for checkpointed in [false, true] {
          for local in [Self::DOWNLOAD, Self::CHECKPOINT, Self::EDIT] {
            edits.push(Self {
              id: format!("edit-{}", edits.len()),
              local,
              checkpoint: if checkpointed {
                Some(Self::CHECKPOINT)
              } else {
                resumed.then_some(Self::DOWNLOAD)
              },
              resumed,
            });
          }
        }
      }
      edits
    }

    fn session(&self, root: &Path, editor_state: EditorState) -> DesktopSession {
      let source = root.join(&self.id).join("document.docx");
      crate::local_store::create_private_dir(source.parent().unwrap()).unwrap();
      crate::local_store::write_private_atomic(&source, self.local).unwrap();
      let mut stored = persisted_session_for_test(&self.id);
      stored.file_path = source.to_string_lossy().into_owned();
      stored.editor_state = editor_state;
      stored.download_sha = Some(hash_bytes(Self::DOWNLOAD));
      stored.last_checkpoint_sha = self.checkpoint.map(hash_bytes);
      stored.last_local_sha = hash_bytes(self.local);
      desktop_session_for_test(stored, "token")
    }

    fn landed(&self, reason: CloseReason) -> bool {
      (!self.resumed && self.local == Self::DOWNLOAD)
        || (reason.lands_checkpoint() && self.checkpoint == Some(self.local))
    }

    /// The desktop can tell that the copy landed without asking the server.
    fn landing_is_proven(&self, reason: CloseReason) -> bool {
      if reason.lands_checkpoint() {
        self.checkpoint == Some(self.local)
      } else {
        self.checkpoint.is_none() && self.local == Self::DOWNLOAD
      }
    }

    fn kept(&self, manager: &SessionManager) -> Option<Vec<u8>> {
      let record = manager
        .retired_sessions
        .iter()
        .find(|record| record.session_id == self.id)?;
      match &record.copy {
        CopyRetirement::Pending {
          source,
          destination,
          ..
        } => std::fs::read(source)
          .or_else(|_| std::fs::read(destination))
          .ok(),
        CopyRetirement::Quarantined { path, .. } => std::fs::read(path).ok(),
        CopyRetirement::Removed { .. } => None,
      }
    }
  }

  #[tokio::test]
  async fn closing_a_session_removes_only_bytes_a_version_holds() {
    crate::i18n::init_en();
    let states = [
      EditorState::Unknown,
      EditorState::Missing,
      EditorState::Attached,
      EditorState::Closed,
    ];
    join_all(CloseReason::ALL.into_iter().flat_map(|reason| {
      states
        .into_iter()
        .map(move |state| check_closed_edits(reason, state))
    }))
    .await;
  }

  async fn check_closed_edits(reason: CloseReason, editor_state: EditorState) {
    let sandbox =
      std::env::temp_dir().join(format!("desktop-close-{}", uuid::Uuid::new_v4()));
    let mut manager = test_manager();
    manager.store_path = sandbox.join("sessions.json");
    manager.edit_root = sandbox.join("editing");
    manager.open_file_probe = Arc::new(FixedOpenFileProbe(editor_state));
    let edits = ClosedEdit::all();
    for edit in &edits {
      let mut session = edit.session(&manager.edit_root, editor_state);
      // Every poll of a session looks at its upload copy, which it then holds.
      session.unanswered_upload(&mut manager.uploads_in_flight);
      manager.sessions.insert(session.id.clone(), session);
    }
    for edit in &edits {
      reason.close(&mut manager, &edit.id).await;
    }
    assert!(manager.sessions.is_empty(), "{reason:?}");
    // These two end a session at the next start instead of closing it.
    let at_next_start = matches!(
      reason,
      CloseReason::OwnerChanged | CloseReason::CredentialMissing
    );
    if editor_state == EditorState::Closed && !at_next_start {
      assert!(
        !manager
          .retired_sessions
          .iter()
          .any(|record| matches!(record.copy, CopyRetirement::Pending { .. })),
        "{reason:?}"
      );
    }

    let check = |manager: &SessionManager, step: &str| {
      for edit in edits.iter().filter(|edit| !edit.landed(reason)) {
        assert_eq!(
          edit.kept(manager).as_deref(),
          Some(edit.local),
          "{step}: {reason:?}, {editor_state:?}, {}",
          edit.id
        );
      }
    };
    check(&manager, "closed");
    for _ in 0..2 {
      manager
        .retry_retired_sessions(RetirementPass::ObserveEditors)
        .await
        .unwrap();
    }
    check(&manager, "observed");
    if editor_state == EditorState::Closed {
      for edit in edits.iter().filter(|edit| edit.landing_is_proven(reason)) {
        assert_eq!(edit.kept(&manager), None, "{reason:?}, {}", edit.id);
      }
    }

    let stored = session_store::load_session_store(&manager.store_path).await;
    manager.retired_sessions = stored.retired_sessions;
    manager.open_file_probe = Arc::new(FixedOpenFileProbe(EditorState::Closed));
    for _ in 0..2 {
      manager
        .retry_retired_sessions(RetirementPass::ObserveEditors)
        .await
        .unwrap();
    }
    check(&manager, "restarted");
    std::fs::remove_dir_all(sandbox).unwrap();
  }

  #[tokio::test]
  async fn a_remote_close_waits_for_a_finalize_in_flight() {
    crate::i18n::init_en();
    let sandbox =
      std::env::temp_dir().join(format!("desktop-finalize-{}", uuid::Uuid::new_v4()));
    let mut manager = test_manager();
    manager.store_path = sandbox.join("sessions.json");
    manager.edit_root = sandbox.join("editing");
    let edit = ClosedEdit {
      id: "edit".into(),
      local: ClosedEdit::CHECKPOINT,
      checkpoint: Some(ClosedEdit::CHECKPOINT),
      resumed: false,
    };
    let session = edit.session(&manager.edit_root, EditorState::Closed);
    manager.sessions.insert(session.id.clone(), session);
    manager.prepare_finalize(&edit.id).await.unwrap();
    assert_eq!(
      manager
        .close_remote_session_public(&edit.id, RemoteEnd::Closed)
        .await,
      RemoteClose::AwaitingFinalize
    );
    CloseReason::Finalized.close(&mut manager, &edit.id).await;
    assert_eq!(edit.kept(&manager), None);
    std::fs::remove_dir_all(sandbox).unwrap();
  }

  #[tokio::test]
  async fn a_remote_close_during_finalize_retires_when_finalize_errors() {
    let sandbox =
      std::env::temp_dir().join(format!("desktop-close-err-{}", uuid::Uuid::new_v4()));
    let mut manager = test_manager();
    manager.edit_root = sandbox.join("edits");
    manager.store_path = sandbox.join("sessions.json");
    let edit = ClosedEdit {
      id: "finalize-error-after-close".into(),
      local: ClosedEdit::CHECKPOINT,
      checkpoint: Some(ClosedEdit::CHECKPOINT),
      resumed: false,
    };
    let session = edit.session(&manager.edit_root, EditorState::Closed);
    manager.sessions.insert(session.id.clone(), session);
    let input = manager.prepare_finalize(&edit.id).await.unwrap();
    assert_eq!(
      manager
        .close_remote_session_public(&edit.id, RemoteEnd::Closed)
        .await,
      RemoteClose::AwaitingFinalize
    );
    manager
      .apply_finalize(
        &edit.id,
        input.pending_finalize,
        input.generation,
        FinalizeResult::Error("connection dropped".into()),
      )
      .await;
    assert!(!manager.sessions.contains_key(&edit.id));
    assert_eq!(edit.kept(&manager), Some(ClosedEdit::CHECKPOINT.to_vec()));
    std::fs::remove_dir_all(sandbox).unwrap();
  }

  #[test]
  fn a_close_notice_describes_the_kept_copy() {
    crate::i18n::init_en();
    let root =
      std::env::temp_dir().join(format!("desktop-notice-{}", uuid::Uuid::new_v4()));
    for edit in ClosedEdit::all() {
      let session = edit.session(&root, EditorState::Closed);
      let observed = std::fs::read(&session.file_path)
        .ok()
        .map(|bytes| hash_bytes(&bytes));
      let body = closed_session_body(&session, observed.as_deref(), RemoteEnd::Closed);
      if edit.landing_is_proven(CloseReason::RemoteClosed) {
        assert_eq!(body, session.file_name);
        continue;
      }
      assert_ne!(body, session.file_name);
      assert_eq!(
        body.contains("unsaved"),
        edit.checkpoint != Some(edit.local),
        "{}",
        edit.id
      );
    }

    // Stale last_local_sha (still equal to download_sha) must not produce a
    // filename-only notice when the file on disk changed or cannot be read.
    let unedited = ClosedEdit {
      id: "stale-hash-edit".into(),
      local: ClosedEdit::DOWNLOAD,
      checkpoint: None,
      resumed: false,
    };
    let session = unedited.session(&root, EditorState::Closed);
    let changed_sha = hash_bytes(b"edited-before-first-checkpoint");
    let changed_body =
      closed_session_body(&session, Some(&changed_sha), RemoteEnd::Closed);
    assert_ne!(changed_body, session.file_name);
    assert!(changed_body.contains("unsaved"));
    let unreadable_body = closed_session_body(&session, None, RemoteEnd::Closed);
    assert_ne!(unreadable_body, session.file_name);
    assert!(unreadable_body.contains("unsaved"));

    std::fs::remove_dir_all(root).unwrap();
  }

  #[tokio::test]
  async fn account_profile_updates_keep_document_sessions() {
    let sandbox =
      std::env::temp_dir().join(format!("desktop-profile-{}", uuid::Uuid::new_v4()));
    let mut manager = test_manager();
    manager.store_path = sandbox.join("sessions.json");
    let session = desktop_session_for_test(persisted_session_for_test("open"), "token");
    manager.sessions.insert(session.id.clone(), session);
    manager
      .link_account(
        LinkedAccountSnapshot {
          organization_name: None,
          email: "updated@example.test".into(),
          name: Some("Updated".into()),
          verified_at: "2026-01-01T00:00:00Z".into(),
        },
        None,
      )
      .await
      .unwrap();
    assert_eq!(manager.get_snapshot().sessions.len(), 1);
    assert!(manager.retired_sessions.is_empty());
    assert_eq!(
      manager.account_owner,
      Some(AccountOwner::fixture("account"))
    );
    std::fs::remove_dir_all(sandbox).unwrap();
  }

  #[test]
  fn a_missing_data_directory_is_a_construction_error() {
    assert!(matches!(
      SessionManager::with_data_dir(None),
      Err(error) if error == "desktop data directory is unavailable"
    ));
  }

  #[tokio::test]
  async fn account_recovery_keeps_an_unreadable_store_intact() {
    // The refusal is a localized message.
    crate::i18n::init_en();
    let sandbox =
      std::env::temp_dir().join(format!("desktop-journal-{}", uuid::Uuid::new_v4()));
    crate::local_store::create_private_dir(&sandbox).unwrap();
    let mut manager = test_manager();
    manager.store_path = sandbox.join("sessions.json");
    let bytes = b"{unreadable journal";
    crate::local_store::write_private_atomic(&manager.store_path, bytes).unwrap();
    assert!(
      manager
        .initialize(Some(AccountOwner::fixture("account")))
        .await
        .is_err()
    );
    assert!(manager.persist_sessions_result().await.is_err());
    for owner in [None, Some(AccountOwner::fixture("other"))] {
      manager.set_account_owner(owner.clone()).await.unwrap();
      assert!(manager.is_account_owner(owner.as_ref()));
      assert!(manager.persist_sessions_result().await.is_err());
      assert_eq!(std::fs::read(&manager.store_path).unwrap(), bytes);
    }
    assert!(manager.sessions.is_empty());
    assert!(manager.retired_sessions.is_empty());
    std::fs::remove_dir_all(sandbox).unwrap();
  }

  #[tokio::test]
  async fn account_recovery_follows_the_current_namespace() {
    let sandbox =
      std::env::temp_dir().join(format!("desktop-recovery-{}", uuid::Uuid::new_v4()));
    let mut manager = test_manager();
    manager.store_path = sandbox.join("sessions.json");
    manager.edit_root = sandbox.join("editing");
    let owner = AccountOwner::fixture("account");
    let other = AccountOwner::fixture("other");
    let mut stored = persisted_session_for_test("saved");
    stored.file_path = manager
      .edit_root
      .join(owner.as_str())
      .join("saved/file.docx")
      .to_string_lossy()
      .into_owned();
    let mut record = RetiredSession::plan(
      stored,
      CheckpointLanding::Unconfirmed,
      &manager.quarantine_root(),
    )
    .unwrap();
    record.token = document_sessions::TokenRetirement::Deleted;
    record.copy = CopyRetirement::Quarantined {
      source: PathBuf::from("/unused"),
      landed_sha: None,
      upload: UploadRetired::recorded(),
      path: manager
        .quarantine_root()
        .join(owner.as_str())
        .join("saved/file.docx"),
    };
    manager.retired_sessions.push(record);
    assert_eq!(manager.get_snapshot().document_recovery.edits.len(), 1);
    manager.set_account_owner(None).await.unwrap();
    assert!(manager.get_snapshot().document_recovery.edits.is_empty());
    manager.set_account_owner(Some(other)).await.unwrap();
    assert!(manager.get_snapshot().document_recovery.edits.is_empty());
    assert!(matches!(
      manager.get_snapshot().document_recovery.access,
      RecoveryAccess::SignInRequired
    ));
    manager.set_account_owner(Some(owner)).await.unwrap();
    assert_eq!(
      manager.get_snapshot().document_recovery.edits[0].file_name,
      "saved.docx"
    );
    let loaded = session_store::load_session_store(&manager.store_path).await;
    assert!(loaded.sessions.is_empty());
    assert_eq!(loaded.retired_sessions.len(), 1);
    std::fs::remove_dir_all(sandbox).unwrap();
  }

  #[tokio::test]
  async fn account_transition_keeps_a_journal_before_cleanup() {
    let sandbox =
      std::env::temp_dir().join(format!("desktop-transition-{}", uuid::Uuid::new_v4()));
    crate::local_store::create_private_dir(&sandbox).unwrap();
    let blocked = sandbox.join("blocked");
    crate::local_store::write_private_atomic(&blocked, b"directory unavailable")
      .unwrap();
    let mut manager = test_manager();
    manager.store_path = blocked.join("sessions.json");
    manager.edit_root = sandbox.join("editing");
    let mut stored = persisted_session_for_test("editing");
    stored.file_path = manager
      .edit_root
      .join("editing/file.docx")
      .to_string_lossy()
      .into_owned();
    let file = PathBuf::from(&stored.file_path);
    crate::local_store::create_private_dir(file.parent().unwrap()).unwrap();
    crate::local_store::write_private_atomic(&file, b"unsaved").unwrap();
    let runtime = desktop_session_for_test(stored, "token");
    manager.sessions.insert(runtime.id.clone(), runtime);
    assert!(manager.set_account_owner(None).await.is_err());
    assert!(
      manager
        .retry_retired_sessions(RetirementPass::Pending)
        .await
        .is_err()
    );
    assert!(manager.get_snapshot().sessions.is_empty());
    assert_eq!(manager.retired_sessions.len(), 1);
    assert!(matches!(
      manager.retired_sessions[0].copy,
      CopyRetirement::Pending { .. }
    ));
    assert_eq!(std::fs::read(file).unwrap(), b"unsaved");
    std::fs::remove_dir_all(sandbox).unwrap();
  }

  #[test]
  fn open_detection_ignores_its_own_file_read_events() {
    for access in [
      AccessKind::Read,
      AccessKind::Open(AccessMode::Read),
      AccessKind::Close(AccessMode::Read),
    ] {
      assert!(!event_needs_open_probe(&EventKind::Access(access)));
    }
    assert!(event_needs_open_probe(&EventKind::Access(
      AccessKind::Close(AccessMode::Write)
    )));
  }

  #[tokio::test(start_paused = true)]
  async fn open_detection_bounds_probes_for_five_idle_sessions() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let spawns = Arc::new(AtomicUsize::new(0));
    let mut handles = Vec::new();
    for _ in 0..5 {
      let spawns = Arc::clone(&spawns);
      handles.push(tokio::spawn(async move {
        run_open_probe_loop(|| {
          spawns.fetch_add(1, Ordering::SeqCst);
          std::future::ready(OpenProbeSchedule::Watching)
        })
        .await;
      }));
    }
    tokio::task::yield_now().await;
    tokio::time::advance(OPEN_PROBE_INTERVAL).await;
    tokio::task::yield_now().await;
    assert_eq!(spawns.load(Ordering::SeqCst), 5);
    for _ in 0..3 {
      tokio::time::advance(OPEN_PROBE_IDLE_INTERVAL).await;
      tokio::task::yield_now().await;
    }
    tokio::time::advance(OPEN_PROBE_IDLE_INTERVAL - OPEN_PROBE_INTERVAL).await;
    tokio::task::yield_now().await;
    assert_eq!(spawns.load(Ordering::SeqCst), 20);
    for handle in handles {
      assert!(!handle.is_finished());
      handle.abort();
      assert!(handle.await.unwrap_err().is_cancelled());
    }
  }

  #[tokio::test(start_paused = true)]
  async fn closing_an_unchanged_lockless_document_finalizes_without_a_filesystem_event()
  {
    use axum::{Router, routing::post};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    let (manager, _, _) = idle_test_manager();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let requests = Arc::new(AtomicUsize::new(0));
    let request_count = Arc::clone(&requests);
    let router = Router::new().route(
      "/v1/desktop-edit-sessions/{id}/finalize",
      post(move || {
        let requests = Arc::clone(&request_count);
        async move {
          requests.fetch_add(1, Ordering::SeqCst);
          axum::Json(serde_json::json!({ "outcome": "no_changes" }))
        }
      }),
    );
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });
    {
      let mut mgr = manager.lock().await;
      let session = mgr.sessions.get_mut("idle-0").unwrap();
      session.api_base_url = base_url;
      assert!(
        session.last_checkpoint_sha.as_deref() == Some(session.last_local_sha.as_str())
      );
      drop(mgr);
    }
    let open = Arc::new(AtomicBool::new(true));
    let observed_open = Arc::clone(&open);
    let probe_manager = Arc::clone(&manager);
    let handle = tokio::spawn(async move {
      run_open_probe_loop(|| {
        probe_session_open_with(&probe_manager, "idle-0", |_, _| {
          std::future::ready(if observed_open.load(Ordering::SeqCst) {
            EditorState::Attached
          } else {
            EditorState::Closed
          })
        })
      })
      .await;
    });
    tokio::task::yield_now().await;
    tokio::time::advance(OPEN_PROBE_INTERVAL).await;
    tokio::task::yield_now().await;
    assert!(manager.lock().await.sessions["idle-0"].local_open_seen);
    assert_eq!(requests.load(Ordering::SeqCst), 0);
    // Closing changes only the OS observation, with no watcher event or save.
    open.store(false, Ordering::SeqCst);
    tokio::time::advance(OPEN_PROBE_IDLE_INTERVAL).await;
    tokio::task::yield_now().await;
    for _ in 1..CLOSED_RECHECK_COUNT {
      tokio::time::advance(OPEN_PROBE_INTERVAL).await;
      tokio::task::yield_now().await;
    }
    tokio::time::resume();
    handle.await.unwrap();
    assert_eq!(requests.load(Ordering::SeqCst), 1);
    assert!(!manager.lock().await.sessions.contains_key("idle-0"));
    server.abort();
    std::fs::remove_file(&manager.lock().await.store_path).unwrap();
  }

  #[derive(Default)]
  struct CountingFileSystem {
    files: std::sync::Mutex<HashMap<PathBuf, (FileFingerprint, Vec<u8>)>>,
    reads: std::sync::atomic::AtomicUsize,
  }

  impl CountingFileSystem {
    fn put(&self, path: &str, bytes: &[u8], revision: u64) -> FileFingerprint {
      let fingerprint = FileFingerprint {
        size: bytes.len() as u64,
        modified: std::time::UNIX_EPOCH + Duration::from_secs(revision),
        identity: revision,
      };
      self
        .files
        .lock()
        .unwrap()
        .insert(PathBuf::from(path), (fingerprint.clone(), bytes.to_vec()));
      fingerprint
    }
  }

  impl SessionFileSystem for CountingFileSystem {
    fn fingerprint(&self, path: &Path) -> std::io::Result<FileFingerprint> {
      self
        .files
        .lock()
        .unwrap()
        .get(path)
        .map(|(fingerprint, _)| fingerprint.clone())
        .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::NotFound))
    }

    fn read<'a>(
      &'a self,
      path: &'a Path,
    ) -> futures_util::future::BoxFuture<'a, std::io::Result<Vec<u8>>> {
      self
        .reads
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
      Box::pin(async move {
        self
          .files
          .lock()
          .unwrap()
          .get(path)
          .map(|(_, bytes)| bytes.clone())
          .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::NotFound))
      })
    }
  }

  fn idle_test_manager() -> (
    Arc<Mutex<SessionManager>>,
    Arc<CountingFileSystem>,
    Arc<SessionCosts>,
  ) {
    crate::i18n::init_en();
    let mut manager = SessionManager::new().expect("test data directory");
    let fs = Arc::new(CountingFileSystem::default());
    manager.file_system = fs.clone();
    manager.store_access = SessionStoreAccess::Ready;
    let root =
      std::env::temp_dir().join(format!("stella-idle-{}", uuid::Uuid::new_v4()));
    manager.store_path = root.join("sessions.json");
    manager.edit_root = root.join("editing");
    for n in 0..5 {
      let mut session = desktop_session_for_test(
        persisted_session_for_test(&format!("idle-{n}")),
        "token",
      );
      session.file_path = manager
        .edit_root
        .join(&session.id)
        .join(&session.file_name)
        .to_string_lossy()
        .into_owned();
      session.last_local_sha = hash_bytes(b"unchanged document");
      session.last_checkpoint_sha = if n % 2 == 0 {
        Some(session.last_local_sha.clone())
      } else {
        None
      };
      session.last_observed_file =
        Some(fs.put(&session.file_path, b"unchanged document", 1));
      manager.sessions.insert(session.id.clone(), session);
    }
    let costs = Arc::clone(&manager.costs);
    (Arc::new(Mutex::new(manager)), fs, costs)
  }

  struct MinuteRetryClock {
    elapsed: Duration,
  }

  impl RetryClock for MinuteRetryClock {
    fn tick(&mut self) -> futures_util::future::BoxFuture<'_, bool> {
      Box::pin(async move {
        if self.elapsed == Duration::from_secs(60) {
          return false;
        }
        self.elapsed += RETRY_INTERVAL;
        true
      })
    }
  }

  #[tokio::test]
  async fn idle_cost_all_sessions_do_no_work_for_one_minute() {
    use std::sync::atomic::Ordering;
    let (manager, fs, costs) = idle_test_manager();
    let mut clock = MinuteRetryClock {
      elapsed: Duration::ZERO,
    };
    run_retry_clock(Arc::clone(&manager), &mut clock).await;
    assert_eq!(clock.elapsed, Duration::from_secs(60));
    assert_eq!(manager.lock().await.sessions.len(), 5);
    tracing::debug!(
      "idle minute / 5 sessions: reads={} writes={} emits={}",
      fs.reads.load(Ordering::Relaxed),
      costs.writes.load(Ordering::Relaxed),
      costs.emits.load(Ordering::Relaxed)
    );
    assert_eq!(fs.reads.load(Ordering::Relaxed), 0, "idle file reads");
    assert_eq!(costs.writes.load(Ordering::Relaxed), 0, "idle store writes");
    assert_eq!(costs.emits.load(Ordering::Relaxed), 0, "idle state emits");
  }

  #[tokio::test]
  async fn idle_cost_fingerprint_changes_read_once_without_publishing_equal_content() {
    use std::sync::atomic::Ordering;
    let (manager, fs, costs) = idle_test_manager();
    // Enumerate the manager's entire registry; every session follows the same gate.
    let sessions = manager
      .lock()
      .await
      .sessions
      .values()
      .map(|s| (s.id.clone(), s.file_path.clone()))
      .collect::<Vec<_>>();
    for (id, path) in &sessions {
      // A replacement inode with identical content must refresh the observation,
      // without a remote save or a persisted/UI state transition.
      fs.put(path, b"unchanged document", 2);
      retry_session(Arc::clone(&manager), id).await;
      retry_session(Arc::clone(&manager), id).await;
    }
    assert_eq!(fs.reads.load(Ordering::Relaxed), sessions.len());
    assert_eq!(costs.writes.load(Ordering::Relaxed), 0);
    assert_eq!(costs.emits.load(Ordering::Relaxed), 0);
  }

  #[tokio::test]
  async fn idle_cost_remote_operations_release_manager_and_publish_once() {
    use axum::{Router, routing::post};
    use std::sync::atomic::Ordering;
    let (manager, fs, costs) = idle_test_manager();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let requests = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let request_count = Arc::clone(&requests);
    let manager_in_request = Arc::clone(&manager);
    let router = Router::new().route("/v1/desktop-edit-sessions/{id}/checkpoint", post(move || {
      let manager = Arc::clone(&manager_in_request);
      let requests = Arc::clone(&request_count);
      async move {
        assert!(manager.try_lock().is_ok(), "manager held across upload");
        requests.fetch_add(1, Ordering::Relaxed);
        axum::Json(serde_json::json!({ "checkpointedAt": "2026-01-01T00:00:00Z", "noop": false }))
      }
    }));
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });
    let sessions = {
      let mut mgr = manager.lock().await;
      for s in mgr.sessions.values_mut() {
        s.api_base_url = base_url.clone();
      }
      mgr
        .sessions
        .values()
        .map(|s| (s.id.clone(), s.file_path.clone()))
        .collect::<Vec<_>>()
    };
    for (id, path) in &sessions {
      fs.put(path, b"changed document", 2);
      retry_session(Arc::clone(&manager), id).await;
      retry_session(Arc::clone(&manager), id).await;
    }
    assert_eq!(requests.load(Ordering::Relaxed), sessions.len());
    assert_eq!(fs.reads.load(Ordering::Relaxed), sessions.len());
    assert_eq!(costs.writes.load(Ordering::Relaxed), sessions.len());
    assert_eq!(costs.emits.load(Ordering::Relaxed), sessions.len());
    server.abort();
    std::fs::remove_file(&manager.lock().await.store_path).unwrap();
  }

  #[tokio::test]
  async fn managed_file_events_checkpoint_changed_bytes_with_the_same_fingerprint() {
    use axum::{Router, routing::post};
    use std::sync::atomic::Ordering;
    let (manager, fs, _) = idle_test_manager();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let requests = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let request_count = Arc::clone(&requests);
    let router = Router::new().route(
      "/v1/desktop-edit-sessions/{id}/checkpoint",
      post(move || {
        let requests = Arc::clone(&request_count);
        async move {
          requests.fetch_add(1, Ordering::Relaxed);
          axum::Json(serde_json::json!({
            "checkpointedAt": "2026-01-01T00:00:00Z",
            "noop": false
          }))
        }
      }),
    );
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });
    let (id, path, name, previous_fingerprint) = {
      let mut mgr = manager.lock().await;
      let session = mgr.sessions.get_mut("idle-0").unwrap();
      session.api_base_url = base_url;
      let values = (
        session.id.clone(),
        session.file_path.clone(),
        session.file_name.clone(),
        session.last_observed_file.clone().unwrap(),
      );
      drop(mgr);
      values
    };
    let changed = b"modified! document";
    assert_ne!(hash_bytes(changed), hash_bytes(b"unchanged document"));
    assert_eq!(fs.put(&path, changed, 1), previous_fingerprint);
    retry_session(Arc::clone(&manager), &id).await;
    assert_eq!(fs.reads.load(Ordering::Relaxed), 0);
    assert_eq!(requests.load(Ordering::Relaxed), 0);

    handle_filesystem_event(Arc::clone(&manager), &id, Some(&name), &name).await;
    {
      let mut mgr = manager.lock().await;
      let session = mgr.sessions.get_mut(&id).unwrap();
      assert!(session.last_observed_file.is_none());
      // Drive the same retry boundary directly, without waiting on debounce
      // or starting platform-specific open-file probes in this fixture.
      if let Some(timer) = session.checkpoint_timer.take() {
        timer.abort();
      }
      if let Some(timer) = session.open_probe_timer.take() {
        timer.abort();
      }
      drop(mgr);
    }
    retry_session(Arc::clone(&manager), &id).await;
    retry_session(Arc::clone(&manager), &id).await;
    assert_eq!(fs.reads.load(Ordering::Relaxed), 1);
    assert_eq!(requests.load(Ordering::Relaxed), 1);
    let checkpoint = manager.lock().await.sessions[&id]
      .last_checkpoint_sha
      .clone();
    assert_eq!(checkpoint, Some(hash_bytes(changed)));
    server.abort();
    std::fs::remove_file(&manager.lock().await.store_path).unwrap();
  }

  type SentUpload = (String, Vec<u8>);

  /// Stores every upload, then answers from `answers`; `None` cuts the reply.
  async fn upload_server(
    answers: Vec<Option<(u16, serde_json::Value)>>,
  ) -> (
    String,
    Arc<std::sync::Mutex<Vec<SentUpload>>>,
    JoinHandle<()>,
  ) {
    use axum::{Router, body::Bytes, response::IntoResponse, routing::post};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let sent = Arc::new(std::sync::Mutex::new(Vec::new()));
    let received = Arc::clone(&sent);
    let answers = Arc::new(std::sync::Mutex::new(answers.into_iter()));
    let router = Router::new().route(
      "/v1/desktop-edit-sessions/{id}/checkpoint",
      post(move |body: Bytes| {
        let received = Arc::clone(&received);
        let answers = Arc::clone(&answers);
        async move {
          let text = String::from_utf8_lossy(&body);
          let part = |name: &str| {
            let from = text.find(&format!("name=\"{name}\"")).unwrap();
            let value = &text[from..];
            let start = value.find("\r\n\r\n").unwrap() + 4;
            let end = start + value[start..].find("\r\n--").unwrap();
            value[start..end].to_string()
          };
          received
            .lock()
            .unwrap()
            .push((part("sessionToken"), part("file").into_bytes()));
          let answer = answers.lock().unwrap().next();
          match answer.expect("an expected upload") {
            Some((status, answer)) => (
              axum::http::StatusCode::from_u16(status).unwrap(),
              axum::Json(answer),
            )
              .into_response(),
            None => axum::response::Response::new(axum::body::Body::from_stream(
              futures_util::stream::once(async {
                Err::<Bytes, _>(std::io::Error::other("reply lost"))
              }),
            )),
          }
        }
      }),
    );
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });
    (base_url, sent, server)
  }

  fn stored_answer(rotated: &str) -> (u16, serde_json::Value) {
    (
      200,
      serde_json::json!({
        "checkpointedAt": "2026-01-01T00:00:00Z",
        "noop": true,
        "rotatedSessionToken": rotated,
      }),
    )
  }

  async fn start_lost_upload(
    manager: &Arc<Mutex<SessionManager>>,
    fs: &CountingFileSystem,
    base_url: String,
  ) -> SyncCheckpointInput {
    let mut mgr = manager.lock().await;
    let session = mgr.sessions.get_mut("idle-0").unwrap();
    session.api_base_url = base_url;
    let path = session.file_path.clone();
    crate::local_store::create_private_dir(Path::new(&path).parent().unwrap()).unwrap();
    fs.put(&path, b"first edit", 2);
    let input = mgr.prepare_checkpoint("idle-0").await.unwrap();
    let lost =
      SessionManager::do_sync_checkpoint(&mgr.http_client.clone(), fs, &input).await;
    assert!(matches!(lost, CheckpointResult::Error(_)));
    mgr
      .apply_checkpoint("idle-0", input.fingerprint.clone(), input.generation, lost)
      .await;
    drop(mgr);
    input
  }

  /// What an app that has just started would find.
  async fn waits_on_disk(input: &SyncCheckpointInput) -> bool {
    UnansweredUpload::beside(Path::new(&input.file_path), &input.session_token)
      .is_waiting()
      .await
  }

  #[tokio::test]
  async fn an_upload_with_a_lost_reply_is_sent_again_before_newer_edits() {
    let (manager, fs, _) = idle_test_manager();
    let (base_url, sent, server) =
      upload_server(vec![None, Some(stored_answer("recovered"))]).await;
    let input = start_lost_upload(&manager, &fs, base_url).await;
    fs.put(&input.file_path, b"second edit", 3);

    let client = manager.lock().await.http_client.clone();
    let next = manager
      .lock()
      .await
      .prepare_checkpoint("idle-0")
      .await
      .unwrap();
    let CheckpointResult::Uploaded {
      next_sha,
      current_sha,
      rotated_token,
      ..
    } = SessionManager::do_sync_checkpoint(&client, fs.as_ref(), &next).await
    else {
      panic!("the repeated upload was not answered");
    };
    assert_eq!(
      *sent.lock().unwrap(),
      vec![
        (input.session_token.clone(), b"first edit".to_vec()),
        (input.session_token.clone(), b"first edit".to_vec()),
      ]
    );
    // The newer edit is still unsent, so the save owner uploads it next.
    assert_eq!(next_sha, hash_bytes(b"first edit"));
    assert_eq!(current_sha, hash_bytes(b"second edit"));
    assert_eq!(rotated_token.as_deref(), Some("recovered"));
    server.abort();
    std::fs::remove_dir_all(manager.lock().await.store_path.parent().unwrap()).unwrap();
  }

  #[tokio::test]
  async fn a_save_the_server_ended_with_an_error_stays_here_and_is_sent_again() {
    for edited in [false, true] {
      let (manager, fs, _) = idle_test_manager();
      let failed = || Some((500, serde_json::json!({"message": "unexpected"})));
      let saved = || {
        Some((
          200,
          serde_json::json!({
            "checkpointedAt": "2026-01-01T00:00:00Z",
            "noop": false,
          }),
        ))
      };
      let (base_url, sent, server) =
        upload_server(vec![failed(), failed(), saved(), saved()]).await;
      let (path, token) = {
        let mut mgr = manager.lock().await;
        let session = mgr.sessions.get_mut("idle-0").unwrap();
        session.api_base_url = base_url;
        let found = (session.file_path.clone(), session.session_token.clone());
        drop(mgr);
        found
      };
      crate::local_store::create_private_dir(Path::new(&path).parent().unwrap())
        .unwrap();
      fs.put(&path, b"first edit", 2);
      let upload = UnansweredUpload::beside(Path::new(&path), &token);
      for _ in 0..2 {
        retry_session(Arc::clone(&manager), "idle-0").await;
        assert!(upload.is_waiting().await);
        let mgr = manager.lock().await;
        let session = &mgr.sessions["idle-0"];
        assert_eq!(session.phase.status(), SessionStatus::Error);
        assert_eq!(session.last_error.as_deref(), Some("unexpected"));
        drop(mgr);
      }

      if edited {
        fs.put(&path, b"second edit", 3);
      }
      for _ in 0..3 {
        retry_session(Arc::clone(&manager), "idle-0").await;
      }
      let mut expected = vec![(token.clone(), b"first edit".to_vec()); 3];
      if edited {
        expected.push((token.clone(), b"second edit".to_vec()));
      }
      assert_eq!(*sent.lock().unwrap(), expected);
      assert!(!upload.is_waiting().await);
      let mgr = manager.lock().await;
      let session = &mgr.sessions["idle-0"];
      assert_eq!(session.phase.status(), SessionStatus::Ready);
      assert_eq!(session.last_error, None);
      let newest = &expected.last().unwrap().1;
      assert_eq!(session.last_checkpoint_sha, Some(hash_bytes(newest)));
      let root = mgr.store_path.parent().unwrap().to_path_buf();
      drop(mgr);
      server.abort();
      std::fs::remove_dir_all(root).unwrap();
    }
  }

  #[tokio::test]
  async fn an_undone_edit_still_settles_the_unanswered_upload() {
    let (manager, fs, _) = idle_test_manager();
    let (base_url, sent, server) =
      upload_server(vec![None, Some(stored_answer("recovered"))]).await;
    let input = start_lost_upload(&manager, &fs, base_url).await;
    fs.put(&input.file_path, b"unchanged document", 3);
    let mut mgr = manager.lock().await;
    let next = mgr.prepare_checkpoint("idle-0").await.unwrap();
    let result =
      SessionManager::do_sync_checkpoint(&mgr.http_client.clone(), fs.as_ref(), &next)
        .await;
    assert!(matches!(result, CheckpointResult::Uploaded { .. }));
    assert_eq!(sent.lock().unwrap().len(), 2);
    let root = mgr.store_path.parent().unwrap().to_path_buf();
    mgr.sessions.clear();
    drop(mgr);
    server.abort();
    std::fs::remove_dir_all(root).unwrap();
  }

  #[tokio::test]
  async fn an_upload_refused_for_its_content_gives_way_to_later_edits() {
    let (manager, fs, _) = idle_test_manager();
    let (base_url, sent, server) = upload_server(vec![
      None,
      Some((422, serde_json::json!({"message": "refused"}))),
      Some(stored_answer("next")),
    ])
    .await;
    let input = start_lost_upload(&manager, &fs, base_url).await;
    fs.put(&input.file_path, b"second edit", 3);
    let client = manager.lock().await.http_client.clone();
    let refused =
      SessionManager::do_sync_checkpoint(&client, fs.as_ref(), &input).await;
    assert!(matches!(refused, CheckpointResult::Refused(_)));
    let mut mgr = manager.lock().await;
    // An answer to an attempt the session has moved on from changes nothing.
    mgr
      .apply_checkpoint(
        "idle-0",
        input.fingerprint.clone(),
        uuid::Uuid::new_v4(),
        CheckpointResult::Refused("refused".into()),
      )
      .await;
    assert!(waits_on_disk(&input).await);
    mgr
      .apply_checkpoint(
        "idle-0",
        input.fingerprint.clone(),
        input.generation,
        refused,
      )
      .await;
    assert!(!waits_on_disk(&input).await);
    drop(mgr);
    SessionManager::do_sync_checkpoint(&client, fs.as_ref(), &input).await;
    assert_eq!(sent.lock().unwrap().last().unwrap().1, b"second edit");
    server.abort();
    std::fs::remove_dir_all(manager.lock().await.store_path.parent().unwrap()).unwrap();
  }

  #[derive(Clone, Copy)]
  enum Ending {
    SignedOut,
    SwitchedAccount,
    MissingToken,
  }

  /// Every way a session ends while a save waits for its answer.
  #[tokio::test]
  async fn an_ended_session_leaves_no_upload_copy_behind() {
    use document_sessions::TokenRetirement;
    for ending in [
      Ending::SignedOut,
      Ending::SwitchedAccount,
      Ending::MissingToken,
    ] {
      // The document as it rests, and what recovery must hold afterwards.
      for (rests, recovered) in [
        (Some(&b"sent"[..]), vec![&b"sent"[..]]),
        (None, vec![&b"sent"[..]]),
        (Some(&b"cut sh"[..]), vec![&b"cut sh"[..], &b"sent"[..]]),
      ] {
        let sandbox =
          std::env::temp_dir().join(format!("desktop-ended-{}", uuid::Uuid::new_v4()));
        let owner = AccountOwner::fixture("account");
        let mut manager = test_manager();
        manager.store_path = sandbox.join("sessions.json");
        manager.edit_root = sandbox.join("editing");
        manager.account_owner = Some(owner.clone());
        let mut stored = persisted_session_for_test("ended");
        stored.account_owner = Some(owner.clone());
        stored.editor_state = EditorState::Closed;
        let source = manager
          .edit_root
          .join(owner.as_str())
          .join("ended/document.docx");
        stored.file_path = source.to_string_lossy().into_owned();
        crate::local_store::create_private_dir(source.parent().unwrap()).unwrap();
        if let Some(bytes) = rests {
          crate::local_store::write_test_fixture(&source, bytes).unwrap();
        }
        let upload = UnansweredUpload::beside(&source, "token");
        UnansweredUpload::beside(&source, "token")
          .keep(b"sent".to_vec())
          .await
          .unwrap();

        if matches!(ending, Ending::MissingToken) {
          manager
            .unconfirmed_sessions
            .insert(stored.id.clone(), stored);
          manager.store_access = SessionStoreAccess::Ready;
          manager.persist_sessions_result().await.unwrap();
          manager
            .initialize_with_tokens(Some(owner), |_| async { Ok(None) })
            .await
            .unwrap();
        } else {
          manager.store_access = SessionStoreAccess::Ready;
          let session = desktop_session_for_test(stored, "token");
          manager.sessions.insert(session.id.clone(), session);
          let next = matches!(ending, Ending::SwitchedAccount)
            .then(|| AccountOwner::fixture("other"));
          manager.set_account_owner(next).await.unwrap();
        }
        // Retirement goes on, across restarts, once the editor is known closed.
        for record in &mut manager.retired_sessions {
          record.editor_state = EditorState::Closed;
          record.token = TokenRetirement::Deleted;
          document_sessions::retire_session(
            record,
            &manager.edit_root,
            &manager.uploads_in_flight,
            &document_sessions::NativeRetirementIo,
          )
          .unwrap();
        }

        assert!(!upload.is_waiting().await);
        assert!(!source.exists());
        let CopyRetirement::Quarantined { path, .. } =
          &manager.retired_sessions[0].copy
        else {
          panic!("the sent text stays recoverable");
        };
        let mut found: Vec<_> = std::fs::read_dir(path.parent().unwrap())
          .unwrap()
          .map(|entry| std::fs::read(entry.unwrap().path()).unwrap())
          .collect();
        found.sort();
        assert_eq!(found, recovered);
        std::fs::remove_dir_all(sandbox).unwrap();
      }
    }
  }

  /// The copy of an upload that was prepared before a sign-out is written after
  /// it. The app may stop at any point in between.
  #[tokio::test]
  async fn a_session_ends_only_after_its_last_upload() {
    for restarts in [false, true] {
      let (manager, fs, _) = idle_test_manager();
      let (base_url, _, server) = upload_server(vec![None]).await;
      let mut mgr = manager.lock().await;
      let owner = AccountOwner::fixture("account");
      mgr.account_owner = Some(owner);
      mgr.sessions.retain(|id, _| id == "idle-0");
      let session = mgr.sessions.get_mut("idle-0").unwrap();
      session.api_base_url = base_url;
      session.editor_state = EditorState::Closed;
      let source = PathBuf::from(&session.file_path);
      crate::local_store::create_private_dir(source.parent().unwrap()).unwrap();
      crate::local_store::write_test_fixture(&source, b"earlier").unwrap();
      fs.put(&source.to_string_lossy(), b"sent", 2);
      let input = mgr.prepare_checkpoint("idle-0").await.unwrap();

      mgr.set_account_owner(None).await.unwrap();
      // Only the copy is under test.
      let finish = |mgr: &mut SessionManager| {
        let record = &mut mgr.retired_sessions[0];
        record.editor_state = EditorState::Closed;
        record.token = document_sessions::TokenRetirement::Deleted;
        document_sessions::retire_session(
          record,
          &mgr.edit_root,
          &mgr.uploads_in_flight,
          &document_sessions::NativeRetirementIo,
        )
        .unwrap();
      };
      finish(&mut mgr);
      assert!(!mgr.retired_sessions[0].finished());
      assert!(source.exists());
      mgr.persist_sessions_result().await.unwrap();

      let client = mgr.http_client.clone();
      SessionManager::do_sync_checkpoint(&client, fs.as_ref(), &input).await;
      assert!(input.upload.is_waiting().await);
      let copy = UnansweredUpload::beside(&source, &input.session_token);
      if restarts {
        mgr.uploads_in_flight = UploadsInFlight::default();
        mgr.retired_sessions = session_store::load_session_store(&mgr.store_path)
          .await
          .retired_sessions;
      }
      drop(input);
      finish(&mut mgr);
      assert!(mgr.retired_sessions[0].finished());
      assert!(!copy.is_waiting().await);
      assert!(!source.exists());
      let CopyRetirement::Quarantined { path, .. } = &mgr.retired_sessions[0].copy
      else {
        panic!("the sent text stays recoverable");
      };
      let mut found: Vec<_> = std::fs::read_dir(path.parent().unwrap())
        .unwrap()
        .map(|entry| std::fs::read(entry.unwrap().path()).unwrap())
        .collect();
      found.sort();
      assert_eq!(found, [&b"earlier"[..], &b"sent"[..]]);
      let root = mgr.store_path.parent().unwrap().to_path_buf();
      drop(mgr);
      server.abort();
      std::fs::remove_dir_all(root).unwrap();
    }
  }

  /// The server's answer was applied, but the keychain kept the earlier token,
  /// and the app was started again.
  #[tokio::test]
  async fn a_restart_with_the_earlier_token_settles_the_save_before_finishing() {
    let (manager, fs, _) = idle_test_manager();
    let (base_url, sent, server) =
      upload_server(vec![None, Some(stored_answer("recovered"))]).await;
    let input = start_lost_upload(&manager, &fs, base_url).await;
    let mut mgr = manager.lock().await;
    let sha = hash_bytes(b"first edit");
    let session = mgr.sessions.get_mut("idle-0").unwrap();
    session.last_checkpoint_sha = Some(sha.clone());
    session.last_local_sha = sha;
    session.last_observed_file = Some(input.fingerprint.clone());
    session.last_error = None;
    session.phase.settle();

    assert!(mgr.prepare_finalize("idle-0").await.is_none());
    assert!(mgr.sessions["idle-0"].phase.pending_finalize());
    // An idle session settles it as well, without a finish being asked for.
    let session = mgr.sessions.get_mut("idle-0").unwrap();
    session.phase.take_back_finish(true);
    let next = mgr.prepare_checkpoint("idle-0").await.unwrap();
    let result =
      SessionManager::do_sync_checkpoint(&mgr.http_client.clone(), fs.as_ref(), &next)
        .await;
    let CheckpointResult::Uploaded { rotated_token, .. } = result else {
      panic!("the repeated upload was not answered");
    };
    assert_eq!(rotated_token.as_deref(), Some("recovered"));
    assert_eq!(
      sent.lock().unwrap().last().unwrap(),
      &(input.session_token.clone(), b"first edit".to_vec())
    );

    let session = mgr.sessions.get_mut("idle-0").unwrap();
    session.phase.end_save();
    session.session_token = "recovered".to_string();
    let finish = mgr.prepare_finalize("idle-0").await.unwrap();
    assert_eq!(finish.session_token, "recovered");
    let root = mgr.store_path.parent().unwrap().to_path_buf();
    mgr.sessions.clear();
    drop(mgr);
    server.abort();
    std::fs::remove_dir_all(root).unwrap();
  }

  #[tokio::test]
  async fn a_status_answer_waits_for_the_devices_own_save() {
    let (manager, fs, _) = idle_test_manager();
    let (base_url, _, server) = upload_server(vec![None]).await;
    let input = start_lost_upload(&manager, &fs, base_url).await;
    let token = input.session_token.as_str();
    let upload = UnansweredUpload::beside(Path::new(&input.file_path), token);
    let mut mgr = manager.lock().await;

    assert!(!mgr.accept_probed_takeover("idle-0", token, "moved").await);
    assert!(
      !mgr
        .accept_probed_takeover("idle-1", "earlier", "moved")
        .await
    );
    mgr
      .sessions
      .get_mut("idle-2")
      .unwrap()
      .phase
      .begin_checkpoint();
    assert!(!mgr.accept_probed_takeover("idle-2", token, "moved").await);
    assert!(mgr.sessions.values().all(|s| !s.phase.taken_over()));

    // The live event says who holds the session, so it is always believed.
    mgr.mark_session_taken_over_public("idle-0", "moved").await;
    assert!(mgr.sessions["idle-0"].phase.taken_over());
    // Its copy stays with the document until the session is retired.
    assert!(upload.is_waiting().await);
    assert!(mgr.accept_probed_takeover("idle-3", token, "moved").await);
    assert!(mgr.sessions["idle-3"].phase.taken_over());
    let root = mgr.store_path.parent().unwrap().to_path_buf();
    drop(mgr);
    server.abort();
    std::fs::remove_dir_all(root).unwrap();
  }

  #[tokio::test]
  async fn idle_cost_finalize_releases_manager_during_request() {
    use axum::{Router, routing::post};
    use std::sync::atomic::Ordering;
    let (manager, _, costs) = idle_test_manager();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let manager_in_request = Arc::clone(&manager);
    let requests = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let request_count = Arc::clone(&requests);
    let router = Router::new().route(
      "/v1/desktop-edit-sessions/{id}/finalize",
      post(move || {
        let manager = Arc::clone(&manager_in_request);
        let requests = Arc::clone(&request_count);
        async move {
          assert!(manager.try_lock().is_ok(), "manager held across finalize");
          requests.fetch_add(1, Ordering::Relaxed);
          // Keep this isolated fixture out of keychain/session-removal code.
          (
            axum::http::StatusCode::SERVICE_UNAVAILABLE,
            axum::Json(serde_json::json!({"message": "retry fixture"})),
          )
        }
      }),
    );
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });
    let sessions = {
      let mut mgr = manager.lock().await;
      for s in mgr.sessions.values_mut() {
        s.api_base_url = base_url.clone();
        s.last_checkpoint_sha = Some(s.last_local_sha.clone());
        s.phase.ask_to_finish(true);
      }
      mgr.sessions.keys().cloned().collect::<Vec<_>>()
    };
    for id in &sessions {
      retry_session(Arc::clone(&manager), id).await;
    }
    assert_eq!(requests.load(Ordering::Relaxed), sessions.len());
    assert_eq!(costs.writes.load(Ordering::Relaxed), sessions.len());
    assert_eq!(costs.emits.load(Ordering::Relaxed), sessions.len());
    server.abort();
    std::fs::remove_file(&manager.lock().await.store_path).unwrap();
  }

  #[tokio::test(start_paused = true)]
  async fn confirmed_close_finishes_after_in_flight_checkpoint_settles() {
    use axum::{Router, routing::post};
    let (manager, _, _) = idle_test_manager();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let router = Router::new().route(
      "/v1/desktop-edit-sessions/{id}/finalize",
      post(|| async {
        (
          axum::http::StatusCode::SERVICE_UNAVAILABLE,
          axum::Json(serde_json::json!({"message": "retry fixture"})),
        )
      }),
    );
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });
    let ids = {
      let mut mgr = manager.lock().await;
      for session in mgr.sessions.values_mut() {
        session.api_base_url = base_url.clone();
        session.last_checkpoint_sha = Some(session.last_local_sha.clone());
        session.local_open_seen = true;
        session.closed_recheck_count = CLOSED_RECHECK_COUNT;
        session.phase.begin_checkpoint();
      }
      mgr.sessions.keys().cloned().collect::<Vec<_>>()
    };
    for id in &ids {
      retry_session(Arc::clone(&manager), id).await;
      assert!(!manager.lock().await.sessions[id].phase.pending_finalize());
    }
    tokio::time::advance(OPEN_PROBE_INTERVAL * u32::from(CLOSED_RECHECK_COUNT)).await;
    {
      let mut mgr = manager.lock().await;
      for session in mgr.sessions.values_mut() {
        session.phase.end_save();
      }
    }
    for id in &ids {
      retry_session(Arc::clone(&manager), id).await;
      assert!(manager.lock().await.sessions[id].phase.pending_finalize());
    }
    server.abort();
    std::fs::remove_file(&manager.lock().await.store_path).unwrap();
  }

  #[tokio::test]
  async fn idle_cost_stale_responses_preserve_the_current_generation() {
    use std::sync::atomic::Ordering;
    let (manager, fs, costs) = idle_test_manager();
    {
      let mut mgr = manager.lock().await;
      let ids = mgr.sessions.keys().cloned().collect::<Vec<_>>();
      for id in &ids {
        let (old_generation, fingerprint) = {
          let session = mgr.sessions.get_mut(id).unwrap();
          let old_generation = session.generation;
          session.generation = uuid::Uuid::new_v4();
          session.session_token = "refreshed-token".into();
          (
            old_generation,
            fs.fingerprint(Path::new(&session.file_path)).unwrap(),
          )
        };
        let before = serde_json::to_value(mgr.sessions[id].to_persisted()).unwrap();
        assert!(
          !mgr
            .apply_checkpoint(
              id,
              fingerprint,
              old_generation,
              CheckpointResult::Uploaded {
                next_sha: "obsolete-sha".into(),
                current_sha: "obsolete-sha".into(),
                checkpointed_at: "obsolete-time".into(),
                rotated_token: None,
              }
            )
            .await
        );
        assert!(
          !mgr
            .apply_finalize(
              id,
              true,
              old_generation,
              FinalizeResult::Error("obsolete-error".into())
            )
            .await
        );
        assert_eq!(
          serde_json::to_value(mgr.sessions[id].to_persisted()).unwrap(),
          before
        );
        assert_eq!(mgr.sessions[id].session_token, "refreshed-token");
      }
      drop(mgr);
    }
    assert_eq!(costs.writes.load(Ordering::Relaxed), 0);
    assert_eq!(costs.emits.load(Ordering::Relaxed), 0);
  }

  #[tokio::test]
  async fn idle_cost_unchanged_content_converges_after_an_event_during_save() {
    use std::sync::atomic::Ordering;
    let (manager, fs, costs) = idle_test_manager();
    let mut mgr = manager.lock().await;
    let ids = mgr.sessions.keys().cloned().collect::<Vec<_>>();
    for id in &ids {
      let (fingerprint, generation, sha) = {
        let session = mgr.sessions.get_mut(id).unwrap();
        session.phase.begin_checkpoint();
        session.phase.file_changed();
        (
          fs.fingerprint(Path::new(&session.file_path)).unwrap(),
          session.generation,
          session.last_local_sha.clone(),
        )
      };
      assert!(
        !mgr
          .apply_checkpoint(
            id,
            fingerprint,
            generation,
            CheckpointResult::Unchanged { sha }
          )
          .await
      );
      let input = mgr.prepare_checkpoint(id).await.unwrap();
      // The save owner rechecks after an event, even when it ultimately reads equal bytes.
      assert!(
        mgr
          .apply_checkpoint(
            id,
            input.fingerprint,
            input.generation,
            CheckpointResult::Unchanged {
              sha: input.last_local_sha
            }
          )
          .await
      );
      assert_eq!(mgr.sessions[id].phase.status(), SessionStatus::Ready);
      assert!(mgr.prepare_checkpoint(id).await.is_none());
    }
    drop(mgr);
    assert_eq!(costs.writes.load(Ordering::Relaxed), 0);
    assert_eq!(costs.emits.load(Ordering::Relaxed), 0);
  }

  #[tokio::test]
  async fn idle_cost_takeover_response_releases_manager_during_request() {
    use axum::{Router, routing::post};
    use std::sync::atomic::Ordering;
    let (manager, _, costs) = idle_test_manager();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let manager_in_request = Arc::clone(&manager);
    let requests = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let request_count = Arc::clone(&requests);
    let router = Router::new().route(
      "/v1/desktop-edit-sessions/{id}/respond-takeover",
      post(move || {
        let manager = Arc::clone(&manager_in_request);
        let requests = Arc::clone(&request_count);
        async move {
          assert!(
            manager.try_lock().is_ok(),
            "manager held across takeover response"
          );
          requests.fetch_add(1, Ordering::Relaxed);
          axum::http::StatusCode::OK
        }
      }),
    );
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });
    let ids = {
      let mut mgr = manager.lock().await;
      for s in mgr.sessions.values_mut() {
        s.api_base_url = base_url.clone();
      }
      mgr.sessions.keys().cloned().collect::<Vec<_>>()
    };
    for id in &ids {
      assert!(respond_to_takeover(Arc::clone(&manager), id, true).await);
    }
    assert_eq!(requests.load(Ordering::Relaxed), ids.len());
    assert_eq!(costs.writes.load(Ordering::Relaxed), 0);
    assert_eq!(costs.emits.load(Ordering::Relaxed), 0);
    server.abort();
  }

  #[tokio::test]
  async fn idle_cost_restored_syncing_state_converges_once() {
    use std::sync::atomic::Ordering;
    let (manager, _, costs) = idle_test_manager();
    let ids = {
      let mut mgr = manager.lock().await;
      for s in mgr.sessions.values_mut() {
        s.phase.uploaded(true);
      }
      mgr.sessions.keys().cloned().collect::<Vec<_>>()
    };
    for id in &ids {
      retry_session(Arc::clone(&manager), id).await;
      retry_session(Arc::clone(&manager), id).await;
    }
    assert!(
      manager
        .lock()
        .await
        .sessions
        .values()
        .all(|s| s.phase.status() == SessionStatus::Ready)
    );
    assert_eq!(costs.writes.load(Ordering::Relaxed), ids.len());
    assert_eq!(costs.emits.load(Ordering::Relaxed), ids.len());
    std::fs::remove_file(&manager.lock().await.store_path).unwrap();
  }

  #[test]
  fn is_microsoft_office_lock_file_for_matches_supported_extensions() {
    for extension in ["docx", "xlsx", "pptx"] {
      let file_name = format!("document.{extension}");
      assert!(is_microsoft_office_lock_file_for(
        &format!("~$cument.{extension}"),
        &file_name
      ));
      assert!(is_microsoft_office_lock_file_for(
        &format!("~${file_name}"),
        &file_name
      ));
      assert!(!is_microsoft_office_lock_file_for(&file_name, &file_name));
    }
    assert!(!is_microsoft_office_lock_file_for(
      "~$brief.docx",
      "~$brief.docx"
    ));
  }

  #[test]
  fn temporary_lock_file_detection_matches_supported_owner_files() {
    assert!(is_temporary_lock_file_for("~$cument.docx", "document.docx"));
    assert!(is_temporary_lock_file_for(
      ".~lock.document.docx#",
      "document.docx"
    ));
    assert!(!is_temporary_lock_file_for(
      ".~lock.other.docx#",
      "document.docx"
    ));
    assert!(!is_temporary_lock_file_for(
      "document.docx",
      "document.docx"
    ));
  }

  #[test]
  fn sanitize_file_name_preserves_the_expected_office_extension() {
    for (file_type, extension) in [
      (DesktopEditFileType::Docx, "docx"),
      (DesktopEditFileType::Xlsx, "xlsx"),
      (DesktopEditFileType::Pptx, "pptx"),
    ] {
      assert_eq!(
        sanitize_file_name(&format!("brief.{extension}"), file_type),
        format!("brief.{extension}")
      );
      assert_eq!(
        sanitize_file_name("Agreement", file_type),
        format!("Agreement.{extension}")
      );
      assert_eq!(
        sanitize_file_name("../payload.bat", file_type),
        format!("payload.bat.{extension}")
      );
    }
  }

  #[test]
  fn office_download_content_type_matches_expected_kind() {
    assert!(is_allowed_download_content_type(
      DesktopEditFileType::Docx,
      DOCX_MIME_TYPE
    ));
    assert!(is_allowed_download_content_type(
      DesktopEditFileType::Docx,
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document; charset=binary"
    ));
    assert!(is_allowed_download_content_type(
      DesktopEditFileType::Xlsx,
      XLSX_MIME_TYPE
    ));
    assert!(is_allowed_download_content_type(
      DesktopEditFileType::Pptx,
      PPTX_MIME_TYPE
    ));
    assert!(is_allowed_download_content_type(
      DesktopEditFileType::Docx,
      "application/octet-stream"
    ));
    assert!(is_allowed_download_content_type(
      DesktopEditFileType::Pptx,
      "binary/octet-stream"
    ));
    assert!(!is_allowed_download_content_type(
      DesktopEditFileType::Xlsx,
      DOCX_MIME_TYPE
    ));
    assert!(!is_allowed_download_content_type(
      DesktopEditFileType::Docx,
      "text/html"
    ));
  }

  #[test]
  fn office_download_bytes_require_kind_specific_archive_entries() {
    assert!(
      validate_office_download_bytes(
        DesktopEditFileType::Docx,
        &zip_bytes(&[
          CONTENT_TYPES_ENTRY,
          DesktopEditFileType::Docx.main_part_path(),
        ])
      )
      .is_ok()
    );
    assert!(
      validate_office_download_bytes(
        DesktopEditFileType::Xlsx,
        &zip_bytes(&[
          CONTENT_TYPES_ENTRY,
          DesktopEditFileType::Xlsx.main_part_path(),
        ])
      )
      .is_ok()
    );
    assert!(
      validate_office_download_bytes(
        DesktopEditFileType::Pptx,
        &zip_bytes(&[
          CONTENT_TYPES_ENTRY,
          DesktopEditFileType::Pptx.main_part_path(),
        ])
      )
      .is_ok()
    );
    assert!(
      validate_office_download_bytes(
        DesktopEditFileType::Docx,
        &zip_bytes(&["payload.bin"])
      )
      .is_err()
    );
    assert!(
      validate_office_download_bytes(DesktopEditFileType::Docx, b"#!/bin/sh\n")
        .is_err()
    );
  }

  #[tokio::test]
  async fn a_paused_account_read_uses_the_completed_link_owner() {
    let linked = |label: &str| crate::account::LinkedAccount {
      api_base_url: "https://api.example.test".into(),
      web_origin: "https://example.test".into(),
      account: LinkedAccountSnapshot {
        organization_name: None,
        email: "desktop@example.test".into(),
        name: None,
        verified_at: "2026-10-01T00:00:00Z".into(),
      },
      identity: crate::types::DesktopAccountIdentity {
        user_id: label.into(),
        organization_id: "org_fixture".into(),
      },
      credential: crate::types::DesktopAccountCredential {
        key: format!("stella_dr_{label}"),
        expires_at: (chrono::Utc::now() + chrono::Duration::minutes(10)).to_rfc3339(),
      },
      device_key: crate::device_proof::DeviceKey::fixture(),
    };
    let a = linked("a");
    let b = linked("b");
    let owner_a = AccountOwner::for_account(&a);
    let owner_b = AccountOwner::for_account(&b);
    let account = Arc::new(Mutex::new(crate::account::AccountStore::Memory(Some(a))));
    let root = std::env::temp_dir()
      .join(format!("stella-account-read-{}", uuid::Uuid::new_v4()));
    let mut manager = test_manager();
    manager.store_path = root.join("sessions.json");
    manager.edit_root = root.join("edit");
    manager.account_owner = Some(owner_a.clone());
    let mut persisted = persisted_session_for_test("account-a");
    persisted.account_owner = Some(owner_a);
    persisted.file_path = manager
      .edit_root
      .join("a/document.docx")
      .to_string_lossy()
      .into_owned();
    manager.retired_sessions.push(
      RetiredSession::plan(
        persisted,
        CheckpointLanding::Unconfirmed,
        &manager.quarantine_root(),
      )
      .unwrap(),
    );
    let sessions = Arc::new(Mutex::new(manager));
    // A link owns this lease while updating the durable account and manager.
    // Poll the read at the old account-read boundary; it must wait for the link.
    let link_lease = crate::account::lock_requests().await;
    let read = crate::account::read_session_account(&account, &sessions);
    tokio::pin!(read);
    assert!(futures_util::poll!(&mut read).is_pending());
    *account.lock().await = crate::account::AccountStore::Memory(Some(b));
    sessions
      .lock()
      .await
      .set_account_owner(Some(owner_b.clone()))
      .await
      .unwrap();
    drop(link_lease);
    let crate::account::SessionAccountRead {
      mut manager,
      current,
      lease: _lease,
    } = read.await;
    let selected = current.unwrap().as_ref().map(AccountOwner::for_account);
    assert_eq!(selected, Some(owner_b.clone()));
    manager.set_account_owner(selected).await.unwrap();
    assert!(manager.is_account_owner(Some(&owner_b)));
    let snapshot = manager.get_snapshot();
    assert!(snapshot.sessions.is_empty());
    assert!(snapshot.document_recovery.edits.is_empty());
    drop(manager);
    std::fs::remove_dir_all(root).unwrap();
  }

  #[tokio::test]
  async fn restored_sessions_stay_retired_after_restart() {
    let mut manager = test_manager();
    let root =
      std::env::temp_dir().join(format!("stella-retire-{}", uuid::Uuid::new_v4()));
    manager.store_path = root.join("sessions.json");
    manager.edit_root = root.join("edit");
    let id = "restored-session";
    let mut persisted = persisted_session_for_test(id);
    persisted.file_path = manager
      .edit_root
      .join("account/document.docx")
      .to_string_lossy()
      .into_owned();
    manager.unconfirmed_sessions.insert(id.into(), persisted);
    manager.persist_sessions_result().await.unwrap();
    manager
      .initialize_with_tokens(Some(AccountOwner::fixture("account")), |_| async {
        Ok(Some("session-token".into()))
      })
      .await
      .unwrap();
    assert!(manager.sessions.contains_key(id));
    assert!(!manager.unconfirmed_sessions.contains_key(id));
    // Retirement also prunes any pending metadata for the same runtime id.
    manager
      .unconfirmed_sessions
      .insert(id.into(), manager.sessions[id].to_persisted());
    manager
      .cleanup_session_internal(id, CheckpointLanding::Unconfirmed)
      .await
      .unwrap();
    assert!(!manager.unconfirmed_sessions.contains_key(id));
    manager.persist_sessions_result().await.unwrap();
    let before = session_store::load_session_store(&manager.store_path).await;
    assert!(before.sessions.is_empty());
    let retirement_ids: Vec<_> = before
      .retired_sessions
      .iter()
      .map(|record| record.id.clone())
      .collect();
    assert_eq!(retirement_ids.len(), 1);
    manager
      .initialize_with_tokens(Some(AccountOwner::fixture("account")), |_| async {
        panic!("retired session requested a credential")
      })
      .await
      .unwrap();
    assert!(manager.sessions.is_empty());
    let after = session_store::load_session_store(&manager.store_path).await;
    assert!(after.sessions.is_empty());
    assert_eq!(
      after
        .retired_sessions
        .iter()
        .map(|record| record.id.clone())
        .collect::<Vec<_>>(),
      retirement_ids
    );
    std::fs::remove_dir_all(root).unwrap();
  }

  /// The session has no such state any more; its document and record stay.
  #[tokio::test]
  async fn a_stored_takeover_counts_over_whatever_is_stored_beside_it() {
    let root =
      std::env::temp_dir().join(format!("stella-takeover-{}", uuid::Uuid::new_v4()));
    let mut manager = test_manager();
    manager.store_path = root.join("sessions.json");
    manager.edit_root = root.join("editing");
    let document = manager.edit_root.join("account/document.docx");
    crate::local_store::create_private_dir(document.parent().unwrap()).unwrap();
    crate::local_store::write_test_fixture(&document, b"unsaved edit").unwrap();
    let mut ids = Vec::new();
    for status in [
      SessionStatus::Opening,
      SessionStatus::Ready,
      SessionStatus::Syncing,
      SessionStatus::Finalizing,
      SessionStatus::Error,
    ] {
      for pending_finalize in [false, true] {
        let mut stored = persisted_session_for_test(&format!("stored-{}", ids.len()));
        stored.file_path = document.to_string_lossy().into_owned();
        stored.status = status;
        stored.pending_finalize = pending_finalize;
        stored.takeover_detected = true;
        ids.push(stored.id.clone());
        manager
          .unconfirmed_sessions
          .insert(stored.id.clone(), stored);
      }
    }
    manager.persist_sessions_result().await.unwrap();
    manager
      .initialize_with_tokens(Some(AccountOwner::fixture("account")), |_| async {
        Ok(Some("token".into()))
      })
      .await
      .unwrap();
    assert!(manager.retired_sessions.is_empty());
    assert_eq!(manager.sessions.len(), ids.len());
    for id in &ids {
      let stored = manager.sessions[id].to_persisted();
      assert!(stored.takeover_detected);
      assert!(!stored.pending_finalize);
      assert_eq!(stored.status, SessionStatus::Error);
      assert_eq!(Path::new(&stored.file_path), document);
    }
    assert_eq!(std::fs::read(&document).unwrap(), b"unsaved edit");
    std::fs::remove_dir_all(root).unwrap();
  }

  #[tokio::test]
  async fn persist_sessions_keeps_unconfirmed_sessions() {
    let path = std::env::temp_dir()
      .join(format!(
        "stella-desktop-sessions-{}.json",
        uuid::Uuid::new_v4()
      ))
      .join("sessions.json");
    let mut manager = test_manager();
    manager.store_path = path.clone();
    manager.unconfirmed_sessions.insert(
      "session-unconfirmed".to_string(),
      persisted_session_for_test("session-unconfirmed"),
    );

    manager.persist_sessions().await;

    let loaded = session_store::load_session_store(&path).await;
    let session_ids: Vec<String> = loaded
      .sessions
      .into_iter()
      .map(|session| session.id)
      .collect();
    assert_eq!(session_ids, vec!["session-unconfirmed"]);

    tokio::fs::remove_file(path).await.unwrap();
  }

  #[tokio::test]
  async fn document_account_identity_and_origin_persist() {
    let path = std::env::temp_dir()
      .join(format!(
        "stella-desktop-sessions-{}.json",
        uuid::Uuid::new_v4()
      ))
      .join("sessions.json");
    let mut manager = test_manager();
    manager.store_path = path.clone();
    let account = LinkedAccountSnapshot {
      organization_name: None,
      email: "user@example.com".to_string(),
      name: Some("Test User".to_string()),
      verified_at: "2026-08-31T10:00:00Z".to_string(),
    };

    manager.trust_self_host_connection_for_test(
      "https://selfhost.example".to_string(),
      "https://api.selfhost.example".to_string(),
    );
    manager
      .link_account(account, Some("https://selfhost.example".to_string()))
      .await
      .unwrap();

    assert_eq!(
      manager
        .linked_account
        .as_ref()
        .map(|value| value.email.as_str()),
      Some("user@example.com")
    );
    assert_eq!(
      manager.linked_self_host_origin(),
      Some("https://selfhost.example")
    );
    let loaded = session_store::load_session_store(&path).await;
    assert_eq!(
      loaded
        .linked_account
        .as_ref()
        .map(|value| value.email.as_str()),
      Some("user@example.com")
    );
    assert_eq!(
      loaded.linked_account_web_origin.as_deref(),
      Some("https://selfhost.example")
    );

    tokio::fs::remove_file(path).await.unwrap();
  }

  #[tokio::test]
  async fn the_selected_self_host_keeps_its_api_and_origin_together() {
    let path = std::env::temp_dir()
      .join(format!(
        "stella-selected-selfhost-{}.json",
        uuid::Uuid::new_v4()
      ))
      .join("sessions.json");
    let mut manager = test_manager();
    manager.store_path = path.clone();
    manager.trust_self_host_connection_for_test(
      "https://selfhost.example".into(),
      "https://api.first.example".into(),
    );
    manager.trust_self_host_connection_for_test(
      "https://selfhost.example".into(),
      "https://api.selected.example".into(),
    );
    let selected = manager.selected_self_host_connection().unwrap();
    assert_eq!(selected.api_base_url, "https://api.selected.example");
    assert_eq!(selected.web_origin, "https://selfhost.example");
    manager.persist_sessions_result().await.unwrap();
    let mut restored = test_manager();
    restored.store_path = path.clone();
    restored
      .initialize(Some(AccountOwner::fixture("account")))
      .await
      .unwrap();
    let selected = restored.selected_self_host_connection().unwrap();
    assert_eq!(selected.api_base_url, "https://api.selected.example");
    assert_eq!(selected.web_origin, "https://selfhost.example");
    tokio::fs::remove_file(path).await.unwrap();
  }

  #[tokio::test]
  async fn document_relink_preserves_the_account_origin() {
    let path = std::env::temp_dir()
      .join(format!(
        "stella-desktop-account-origin-{}.json",
        uuid::Uuid::new_v4()
      ))
      .join("sessions.json");
    let mut manager = test_manager();
    manager.store_path = path.clone();
    manager.trust_self_host_connection_for_test(
      "https://first.example".to_string(),
      "https://api.first.example".to_string(),
    );
    let account = LinkedAccountSnapshot {
      organization_name: None,
      email: "user@example.com".to_string(),
      name: Some("Test User".to_string()),
      verified_at: "2026-08-31T10:00:00Z".to_string(),
    };
    manager
      .link_account(account.clone(), Some("https://first.example".to_string()))
      .await
      .unwrap();

    // A relink with changed profile details keeps the stored origin.
    let renamed = LinkedAccountSnapshot {
      name: Some("Renamed User".to_string()),
      ..account
    };
    manager.sync_linked_account(Some(&renamed)).await.unwrap();
    assert_eq!(
      manager.linked_self_host_origin(),
      Some("https://first.example")
    );

    tokio::fs::remove_file(path).await.unwrap();
  }

  #[tokio::test]
  async fn active_session_supersedes_unconfirmed_copy_on_persist() {
    let path = std::env::temp_dir()
      .join(format!(
        "stella-desktop-sessions-{}.json",
        uuid::Uuid::new_v4()
      ))
      .join("sessions.json");
    let mut manager = test_manager();
    manager.store_path = path.clone();
    let persisted = persisted_session_for_test("session-restored");
    manager
      .unconfirmed_sessions
      .insert(persisted.id.clone(), persisted.clone());
    manager.sessions.insert(
      persisted.id.clone(),
      desktop_session_for_test(persisted, "restored-token"),
    );

    manager.persist_sessions().await;

    let loaded = session_store::load_session_store(&path).await;
    assert_eq!(loaded.sessions.len(), 1);
    assert_eq!(loaded.sessions[0].id, "session-restored");

    tokio::fs::remove_file(path).await.unwrap();
  }

  fn zip_bytes(entries: &[&str]) -> Vec<u8> {
    let cursor = Cursor::new(Vec::new());
    let mut archive = zip::ZipWriter::new(cursor);
    let options =
      SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);

    for entry in entries {
      archive.start_file(entry, options).unwrap();
      archive.write_all(b"test").unwrap();
    }

    archive.finish().unwrap().into_inner()
  }

  #[test]
  fn diagnostics_export_redacts_private_session_and_account_data() {
    let mut manager = test_manager();
    manager.support_root = PathBuf::from("/Users/alice/Client Matter/support");
    manager.edit_root = PathBuf::from("/Users/alice/Client Matter/editing");
    manager.linked_account = Some(LinkedAccountSnapshot {
      organization_name: None,
      email: "attorney@example.com".to_string(),
      name: Some("Private Attorney".to_string()),
      verified_at: "private-verification-time".to_string(),
    });
    manager.store_load_issue = Some(StoreLoadIssue::InvalidStore);

    let mut persisted = persisted_session_for_test("private-session-id");
    persisted.file_name = "Client Matter.docx".to_string();
    persisted.file_path = "/Users/alice/Client Matter.docx".to_string();
    persisted.last_checkpoint_at = Some("private-checkpoint-time".to_string());
    persisted.last_error =
      Some("upload failed for /Users/alice/Client Matter.docx".to_string());
    persisted.pending_finalize = true;
    persisted.status = SessionStatus::Error;
    let mut taken_over = persisted.clone();
    taken_over.id = "private-session-id-taken-over".to_string();
    taken_over.last_checkpoint_at = None;
    taken_over.pending_finalize = false;
    taken_over.takeover_detected = true;
    for persisted in [persisted, taken_over] {
      manager.sessions.insert(
        persisted.id.clone(),
        desktop_session_for_test(persisted, "private-session-token"),
      );
    }
    manager
      .cleanup_paths
      .insert("/Users/alice/Client Matter/orphan.docx".to_string());

    let diagnostics = manager.get_diagnostics_text();
    let parsed: serde_json::Value = serde_json::from_str(&diagnostics).unwrap();

    for private_value in [
      "/Users/alice",
      "Client Matter",
      "attorney@example.com",
      "Private Attorney",
      "private-verification-time",
      "private-session-id",
      "private-session-token",
      "private-checkpoint-time",
      "upload failed",
    ] {
      assert!(!diagnostics.contains(private_value));
    }

    assert!(parsed.get("linkedAccount").is_none());
    assert!(parsed["app"].get("supportRoot").is_none());
    assert!(parsed["app"].get("temporaryWorkingCopiesRoot").is_none());
    assert_eq!(parsed["linkedAccountPresent"], true);
    assert_eq!(parsed["storeLoadIssue"], "invalidStore");
    assert_eq!(
      parsed["notificationPreferences"],
      serde_json::json!({
        "documentReady": true,
        "revisionCreated": true,
        "syncIssues": true,
      })
    );
    assert!(parsed["update"]["updater"]["status"].is_string());
    assert_eq!(parsed["sessions"]["total"], 2);
    assert_eq!(parsed["sessions"]["byStatus"]["error"], 2);
    assert_eq!(parsed["sessions"]["withLastCheckpoint"], 1);
    assert_eq!(parsed["sessions"]["withLastError"], 2);
    assert_eq!(parsed["sessions"]["pendingFinalize"], 1);
    assert_eq!(parsed["sessions"]["takeoverDetected"], 1);
    assert_eq!(parsed["cleanupPathsQueued"], 1);
    assert!(parsed["managedPolicy"]["updatesDisabled"].is_boolean());
    assert!(parsed["managedPolicy"]["serverConfigured"].is_boolean());
  }

  #[test]
  fn trust_lookup_canonicalizes_api_base_url_like_approval() {
    let mut manager = test_manager();
    manager.trust_self_host_connection_for_test(
      "https://web.example".to_string(),
      "https://api.example".to_string(),
    );

    // A lookup using a canonical-equivalent form (explicit default port,
    // uppercase host, trailing slash) must still match the stored connection.
    assert!(manager.is_trusted_self_host_connection(
      "https://web.example",
      "https://API.example:443/",
    ));
    assert!(manager.is_trusted_self_host_api_base_url("https://API.example:443/"));
    assert!(
      !manager.is_trusted_self_host_connection(
        "https://web.example",
        "https://other.example"
      )
    );
  }
}

#[cfg(feature = "allocation-tests")]
#[path = "session_allocation_harness.rs"]
pub mod allocation_harness;
