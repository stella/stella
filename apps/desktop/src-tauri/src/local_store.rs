//! Encrypted at-rest storage shared by the local-only features.
//!
//! Every local-only store follows the same rules (see
//! `apps/desktop/docs/local-only-data.md`): its own keychain key, AES-256-GCM
//! JSON envelopes written atomically with owner-only permissions, and a key
//! that is never re-minted while encrypted data still depends on it.
//!
//! Harness files and staged directories are created and published through
//! pinned parent handles. Files the user saves where they choose are the
//! user's own documents and go through [`user_file`]. The Codex token channel's directory, socket and
//! pipe operations are owned by [`token_broker`].

#![allow(
  clippy::disallowed_methods,
  reason = "local_store owns local file creation"
)]

use aes_gcm::{
  Aes256Gcm, Nonce,
  aead::{Aead, Generate, KeyInit, Payload},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{
  fs,
  io::Write,
  path::{Path, PathBuf},
};

use crate::keychain::{self, LocalDataKey, LocalDataKeyLookup};
use crate::logging::log_json_error;

pub(crate) mod token_broker;
mod user_file;
pub(crate) use user_file::{
  PickedSavePath, PublishGuard, stream_user_picked_atomic, sync_file,
};

pub use user_file::{pick_save_path, write_user_picked_atomic};

const ENVELOPE_VERSION: u8 = 1;
const NONCE_BYTES: usize = 12;

/// On-disk shape of an encrypted JSON file. Field names and hex encoding are
/// part of the format existing stores were written in.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EncryptedEnvelope {
  ciphertext: String,
  nonce: String,
  version: u8,
}

fn read_envelope(
  path: &Path,
  label: &str,
) -> Result<Option<EncryptedEnvelope>, EncryptedReadError> {
  let raw = match fs::read(path) {
    Ok(raw) => raw,
    Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
    Err(error) => {
      return Err(EncryptedReadError::Unavailable(format!(
        "{label} store read failed: {error}"
      )));
    }
  };
  parse_envelope(&raw, label).map(Some)
}

fn parse_envelope(
  raw: &[u8],
  label: &str,
) -> Result<EncryptedEnvelope, EncryptedReadError> {
  let metadata: serde_json::Value = serde_json::from_slice(raw).map_err(|error| {
    log_json_error(&error, "encrypted store envelope is invalid");
    EncryptedReadError::Unreadable(format!("{label} envelope is invalid"))
  })?;
  let object = metadata.as_object().ok_or_else(|| {
    EncryptedReadError::Unreadable(format!("{label} envelope is not an object"))
  })?;
  if object.get("version").and_then(serde_json::Value::as_u64)
    != Some(u64::from(ENVELOPE_VERSION))
  {
    return Err(EncryptedReadError::Incompatible(format!(
      "{label} store version is unsupported"
    )));
  }
  serde_json::from_slice(raw).map_err(|error| {
    log_json_error(&error, "encrypted store envelope is invalid");
    EncryptedReadError::Unreadable(format!("{label} envelope is invalid"))
  })
}

fn cipher(key: &[u8; 32], label: &str) -> Result<Aes256Gcm, String> {
  Aes256Gcm::new_from_slice(key)
    .map_err(|error| format!("{label} encryption key is invalid: {error}"))
}

/// The envelope holding `value` as JSON encrypted under `key`, bound to
/// `associated_data`.
fn seal<T: Serialize>(
  key: &[u8; 32],
  associated_data: &[u8],
  value: &T,
  label: &str,
) -> Result<Vec<u8>, String> {
  let plaintext = serde_json::to_vec(value)
    .map_err(|error| format!("{label} serialization failed: {error}"))?;
  let nonce = Nonce::generate();
  let ciphertext = cipher(key, label)?
    .encrypt(
      &nonce,
      Payload {
        msg: &plaintext,
        aad: associated_data,
      },
    )
    .map_err(|error| format!("{label} encryption failed: {error}"))?;
  let envelope = EncryptedEnvelope {
    ciphertext: hex::encode(ciphertext),
    nonce: hex::encode(nonce),
    version: ENVELOPE_VERSION,
  };
  serde_json::to_vec(&envelope)
    .map_err(|error| format!("{label} envelope serialization failed: {error}"))
}

/// The value `envelope` holds, if it decrypts under `key` bound to
/// `associated_data`.
fn unseal<T: DeserializeOwned>(
  key: &[u8; 32],
  associated_data: &[u8],
  envelope: EncryptedEnvelope,
  label: &str,
) -> Result<T, EncryptedReadError> {
  let nonce = hex::decode(envelope.nonce).map_err(|error| {
    EncryptedReadError::Unreadable(format!("{label} nonce is invalid: {error}"))
  })?;
  if nonce.len() != NONCE_BYTES {
    return Err(EncryptedReadError::Unreadable(format!(
      "{label} nonce has an invalid length"
    )));
  }
  let nonce = Nonce::try_from(nonce.as_slice()).map_err(|error| {
    EncryptedReadError::Unreadable(format!("{label} nonce is invalid: {error}"))
  })?;
  let ciphertext = hex::decode(envelope.ciphertext).map_err(|error| {
    EncryptedReadError::Unreadable(format!("{label} ciphertext is invalid: {error}"))
  })?;
  let plaintext = cipher(key, label)
    .map_err(EncryptedReadError::Unavailable)?
    .decrypt(
      &nonce,
      Payload {
        msg: &ciphertext,
        aad: associated_data,
      },
    )
    .map_err(|error| {
      EncryptedReadError::Unreadable(format!(
        "{label} store could not be decrypted: {error}"
      ))
    })?;
  serde_json::from_slice(&plaintext).map_err(|error| {
    // serde would quote the decrypted contents it failed on.
    log_json_error(&error, "encrypted store contents are invalid");
    EncryptedReadError::Incompatible(format!("{label} store is invalid"))
  })
}

pub(crate) fn check_envelope_compatibility(
  path: &Path,
  label: &str,
) -> Result<(), EncryptedReadError> {
  read_envelope(path, label).map(|_| ())
}

#[derive(Debug, PartialEq, Eq)]
pub enum EncryptedReadError {
  Unavailable(String),
  Unreadable(String),
  Incompatible(String),
}

impl std::fmt::Display for EncryptedReadError {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    match self {
      Self::Unavailable(message)
      | Self::Unreadable(message)
      | Self::Incompatible(message) => formatter.write_str(message),
    }
  }
}

/// One JSON value encrypted under a store key. `associated_data` binds the
/// ciphertext to its purpose (for example the day a file holds), so a file
/// moved to another name fails to decrypt instead of reading as that name.
#[derive(Clone)]
pub struct EncryptedJsonFile {
  key: [u8; 32],
  path: PathBuf,
  associated_data: Vec<u8>,
  label: &'static str,
}

impl EncryptedJsonFile {
  /// `label` names the store in error messages; it must not carry user data.
  pub fn new(key: [u8; 32], path: PathBuf, label: &'static str) -> Self {
    Self {
      key,
      path,
      associated_data: Vec::new(),
      label,
    }
  }

  pub fn with_associated_data(mut self, associated_data: impl Into<Vec<u8>>) -> Self {
    self.associated_data = associated_data.into();
    self
  }

  pub fn path(&self) -> &Path {
    &self.path
  }

  pub fn load<T: DeserializeOwned>(&self) -> Result<Option<T>, String> {
    self.load_checked().map_err(|error| error.to_string())
  }

  pub fn load_checked<T: DeserializeOwned>(
    &self,
  ) -> Result<Option<T>, EncryptedReadError> {
    let Some(envelope) = read_envelope(&self.path, self.label)? else {
      return Ok(None);
    };
    unseal(&self.key, &self.associated_data, envelope, self.label).map(Some)
  }

  pub fn persist<T: Serialize>(&self, value: &T) -> Result<(), String> {
    let label = self.label;
    if let Some(parent) = self.path.parent() {
      create_private_dir(parent)
        .map_err(|error| format!("{label} store directory failed: {error}"))?;
    }
    let json = seal(&self.key, &self.associated_data, value, label)?;
    write_private_atomic(&self.path, &json)
      .map_err(|error| format!("{label} store write failed: {error}"))
  }
}

/// Values appended to one file, each encrypted under a store key as one
/// envelope per line. Each line is bound to `associated_data` and to its
/// position, so a line moved, repeated or dropped from the middle fails to
/// decrypt. Appending writes only the new line; [`Self::replace`] rewrites
/// the file whole and atomically.
#[derive(Clone)]
pub struct EncryptedJsonLog {
  key: [u8; 32],
  path: PathBuf,
  associated_data: Vec<u8>,
  label: &'static str,
}

/// What [`EncryptedJsonLog::load`] read.
pub struct LogContents<T> {
  /// Every whole line, in order.
  pub values: Vec<T>,
  /// The file ends in a line a crash cut short. It is left out, and the
  /// file must be replaced before anything is appended to it.
  pub torn: bool,
}

impl EncryptedJsonLog {
  /// `label` names the store in error messages; it must not carry user data.
  pub fn new(key: [u8; 32], path: PathBuf, label: &'static str) -> Self {
    Self {
      key,
      path,
      associated_data: Vec::new(),
      label,
    }
  }

  pub fn with_associated_data(mut self, associated_data: impl Into<Vec<u8>>) -> Self {
    self.associated_data = associated_data.into();
    self
  }

  /// The associated data of the line at `index`: the log's own, a byte no
  /// UTF-8 text holds, then the position at a fixed width.
  fn line_associated_data(&self, index: u64) -> Vec<u8> {
    let mut associated_data = self.associated_data.clone();
    associated_data.push(0xff);
    associated_data.extend_from_slice(&index.to_be_bytes());
    associated_data
  }

  fn line<T: Serialize>(&self, index: u64, value: &T) -> Result<Vec<u8>, String> {
    let mut line = seal(
      &self.key,
      &self.line_associated_data(index),
      value,
      self.label,
    )?;
    line.push(b'\n');
    Ok(line)
  }

  /// Every value the file holds; `None` when there is no file. Bytes after
  /// the last newline are what an interrupted append leaves, since a line's
  /// newline is the last byte it writes: they are reported as `torn`, not as
  /// an error. A whole line that does not read makes the file unreadable,
  /// as it may hold a value already acted on.
  pub fn load<T: DeserializeOwned>(
    &self,
  ) -> Result<Option<LogContents<T>>, EncryptedReadError> {
    let label = self.label;
    let raw = match fs::read(&self.path) {
      Ok(raw) => raw,
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
      Err(error) => {
        return Err(EncryptedReadError::Unavailable(format!(
          "{label} store read failed: {error}"
        )));
      }
    };
    let mut values = Vec::new();
    let mut torn = false;
    for line in raw.split_inclusive(|byte| *byte == b'\n') {
      let Some(line) = line.strip_suffix(b"\n") else {
        torn = true;
        break;
      };
      let envelope = parse_envelope(line, label)?;
      let index = u64::try_from(values.len()).map_err(|error| {
        EncryptedReadError::Unreadable(format!("{label} holds too many lines: {error}"))
      })?;
      values.push(unseal(
        &self.key,
        &self.line_associated_data(index),
        envelope,
        label,
      )?);
    }
    Ok(Some(LogContents { values, torn }))
  }

  /// Replace the file with exactly `values`, atomically; the bytes written.
  pub fn replace<T: Serialize>(&self, values: &[T]) -> Result<u64, String> {
    let label = self.label;
    if let Some(parent) = self.path.parent() {
      create_private_dir(parent)
        .map_err(|error| format!("{label} store directory failed: {error}"))?;
    }
    let mut bytes = Vec::new();
    for (index, value) in (0_u64..).zip(values) {
      bytes.extend(self.line(index, value)?);
    }
    write_private_atomic(&self.path, &bytes)
      .map_err(|error| format!("{label} store write failed: {error}"))?;
    Ok(u64::try_from(bytes.len()).unwrap_or(u64::MAX))
  }

  /// Append `value` as the line at `index`, the number of whole lines the
  /// file holds, synced to the disk before this returns; the bytes written.
  /// After a failure the file may end in a partial line: [`Self::replace`]
  /// it before appending again.
  pub fn append<T: Serialize>(&self, index: u64, value: &T) -> Result<u64, String> {
    let label = self.label;
    let line = self.line(index, value)?;
    let mut file = open_private(OpenMode::Append, &self.path)
      .map_err(|error| format!("{label} store open failed: {error}"))?;
    file
      .write_all(&line)
      .and_then(|()| file.sync_data())
      .map_err(|error| format!("{label} store append failed: {error}"))?;
    Ok(u64::try_from(line.len()).unwrap_or(u64::MAX))
  }
}

#[cfg(any(windows, test))]
mod contended_rename;
#[cfg(unix)]
#[path = "local_store/unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "local_store/windows.rs"]
mod platform;

#[derive(Clone, Copy)]
pub enum OpenMode {
  Read,
  #[cfg(windows)]
  ExclusiveRead,
  CreateNew,
  Append,
  #[cfg(test)]
  AppendExisting,
  Lock,
}

pub fn create_private_dir_new(path: &Path) -> std::io::Result<()> {
  platform::Parent::at(path)?.create_directory_new()
}

pub fn publish_directory(source: &Path, destination: &Path) -> std::io::Result<()> {
  platform::Parent::at(source)?.publish_directory(&platform::Parent::at(destination)?)
}

pub fn create_private_dir(directory: &Path) -> std::io::Result<()> {
  platform::create_directory(directory)
}

#[cfg(test)]
pub(crate) fn write_test_fixture(
  path: impl AsRef<Path>,
  bytes: impl AsRef<[u8]>,
) -> Result<(), String> {
  write_private_atomic(path.as_ref(), bytes.as_ref())
}

pub fn open_private(mode: OpenMode, path: &Path) -> std::io::Result<fs::File> {
  #[cfg(unix)]
  {
    open_private_with(mode, path, restrict_private_file)
  }
  #[cfg(windows)]
  {
    platform::Parent::at(path)?.open(mode)
  }
}

#[cfg(unix)]
fn open_private_with(
  mode: OpenMode,
  path: &Path,
  restrict: impl FnOnce(&fs::File) -> std::io::Result<()>,
) -> std::io::Result<fs::File> {
  let file = platform::Parent::at(path)?.open(mode)?;
  restrict(&file)?;
  Ok(file)
}

#[cfg(unix)]
fn restrict_private_file(file: &fs::File) -> std::io::Result<()> {
  rustix::fs::fchmod(file, rustix::fs::Mode::from_raw_mode(0o600)).map_err(Into::into)
}

pub(crate) fn create_harness_file(
  path: &Path,
  executable: bool,
) -> std::io::Result<fs::File> {
  let file = open_private(OpenMode::CreateNew, path)?;
  #[cfg(unix)]
  if executable {
    rustix::fs::fchmod(&file, rustix::fs::Mode::from_raw_mode(0o700))?;
  }
  #[cfg(not(unix))]
  let _ = executable;
  Ok(file)
}

pub fn rename_private(source: &Path, destination: &Path) -> std::io::Result<()> {
  platform::Parent::at(source)?.rename_to(&platform::Parent::at(destination)?)
}

/// A resumable listing. Only names escape the opened directory. Re-pin the
/// parent on use, since the path may have changed between passes.
pub(crate) type PrivateEntries =
  Box<dyn Iterator<Item = std::io::Result<std::ffi::OsString>> + Send>;

pub(crate) fn private_entries(path: &Path) -> std::io::Result<PrivateEntries> {
  platform::entries(path)
}

/// Never removes a directory recursively, even if a writer arrived since
/// the listing. The same pinned parent serves the age check and removal.
pub(crate) fn remove_expired(
  path: &Path,
  cutoff: std::time::SystemTime,
  kind: EntryKind,
) -> std::io::Result<()> {
  let parent = platform::Parent::at(path)?;
  let metadata = parent.metadata_no_follow()?;
  let matches = match kind {
    EntryKind::File => metadata.is_file(),
    EntryKind::EmptyDirectory => metadata.is_dir(),
  };
  if matches && metadata.modified()? <= cutoff {
    parent.unlink(kind)?;
  }
  Ok(())
}

#[derive(Clone, Copy)]
pub(crate) enum EntryKind {
  File,
  EmptyDirectory,
}

pub fn remove_private(path: &Path) -> std::io::Result<()> {
  platform::Parent::at(path)?.remove()
}

pub fn move_private(source: &Path, destination: &Path) -> std::io::Result<()> {
  platform::Parent::at(source)?.move_to(&platform::Parent::at(destination)?)
}

pub fn link_private(source: &Path, destination: &Path) -> std::io::Result<()> {
  platform::Parent::at(source)?.link_to(&platform::Parent::at(destination)?)
}

// Dependency-managed writes are enumerated in docs/local-file-creation.md.
pub fn enable_autostart(app: &tauri::AppHandle) -> Result<(), String> {
  use tauri_plugin_autostart::ManagerExt;
  app
    .autolaunch()
    .enable()
    .map_err(|error| format!("autostart enable failed: {error}"))
}

pub fn disable_autostart(app: &tauri::AppHandle) -> Result<(), String> {
  use tauri_plugin_autostart::ManagerExt;
  app
    .autolaunch()
    .disable()
    .map_err(|error| format!("autostart disable failed: {error}"))
}

/// On Windows the installer takes over and quits the app, so an install is a
/// relaunch too: it asks for the updater's relaunch clearance, which carries
/// the `app_exit::ExitClearance` every exit takes.
pub fn install_update(
  update: &tauri_plugin_updater::Update,
  package: &crate::updater::VerifiedUpdatePackage,
  _clearance: &crate::updater::RelaunchClearance<'_>,
) -> Result<(), String> {
  update
    .install(package.as_bytes())
    .map_err(|error| error.to_string())
}

// Repository code generation writes a fixed documentation page, outside application data.
#[cfg(test)]
pub(crate) fn write_generated_activity_data_map(page: &str) -> std::io::Result<()> {
  fs::write(
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../docs/activity-data-map.gen.md"),
    page,
  )
}

// Repository code generation writes a fixed source artifact, outside application data.
#[cfg(test)]
pub(crate) fn write_generated_rpc_bindings(bindings: &str) -> std::io::Result<()> {
  fs::write(
    Path::new(env!("CARGO_MANIFEST_DIR"))
      .join("../../../packages/api-contract/src/desktop-rpc.gen.ts"),
    bindings,
  )
}

#[cfg(all(test, unix))]
pub(crate) fn local_file_creation_child(test_name: &str) -> bool {
  if std::env::var_os("STELLA_LOCAL_FILE_CHILD").is_some() {
    return false;
  }
  // `/bin/sh` exists on every Unix host; the crate forbids the unsafe
  // `pre_exec` hook that would set the child's umask in-process.
  // kit-allow: the umask is process-global, so the test runs in a child process
  let result = std::process::Command::new("/bin/sh")
    .args(["-c", "umask 0; exec \"$0\" \"$@\""])
    .arg(std::env::current_exe().unwrap())
    .args(["--exact", test_name, "--nocapture"])
    .env("STELLA_LOCAL_FILE_CHILD", "1")
    .status()
    .unwrap();
  assert!(result.success(), "local file child failed: {result}");
  true
}

/// Replaces `path` with `bytes` through a uniquely named sibling, so a reader
/// sees the old or the new file and never a partial one. The file is
/// readable by the owner only; a failed write leaves no temporary behind.
/// The new contents reach the disk before the rename, and the rename itself
/// before this returns, so a crash keeps the old file or the new one whole.
/// Only application roots are accepted; a place the user chose in a save
/// dialog is written with [`write_user_picked_atomic`].
pub fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
  write_private_atomic_parts(path, &[bytes])
}

/// [`write_private_atomic`] for contents the caller holds in pieces, so a large
/// one need not be copied into a joined buffer first.
pub fn write_private_atomic_parts(path: &Path, parts: &[&[u8]]) -> Result<(), String> {
  write_private_atomic_with(path, parts, fs::File::sync_all)
}

fn write_private_atomic_with(
  path: &Path,
  parts: &[&[u8]],
  sync: impl Fn(&fs::File) -> std::io::Result<()>,
) -> Result<(), String> {
  let destination = platform::Parent::at(path).map_err(|error| error.to_string())?;
  let temporary_name = path.with_extension(format!(
    "{}.{}.tmp",
    std::process::id(),
    uuid::Uuid::new_v4()
  ));
  let temporary = destination
    .sibling(
      temporary_name
        .file_name()
        .ok_or("invalid temporary file name")?
        .to_os_string(),
    )
    .map_err(|error| error.to_string())?;
  let mut file = temporary
    .open(OpenMode::CreateNew)
    .map_err(|error| error.to_string())?;
  let written = parts
    .iter()
    .try_for_each(|part| file.write_all(part))
    .and_then(|()| sync(&file));
  drop(file);
  let replaced = written.and_then(|()| temporary.rename_to_with(&destination, &sync));
  if let Err(error) = replaced {
    return match temporary.remove() {
      Ok(()) => Err(format!("replace failed: {error}")),
      Err(cleanup) if cleanup.kind() == std::io::ErrorKind::NotFound => {
        Err(format!("replace failed: {error}"))
      }
      Err(cleanup) => Err(format!(
        "replace failed: {error}; temporary file cleanup failed: {cleanup}"
      )),
    };
  }
  Ok(())
}

/// How a local store may persist, decided before it loads anything.
pub enum StoreKey {
  Key([u8; 32]),
  /// Nothing is written: no data directory, or no key and no data to lose.
  MemoryOnly,
  /// Encrypted data exists but cannot be opened; the user may only delete it.
  DeletionOnly,
}

/// Resolves the key for a store whose encrypted data does (or does not) exist.
///
/// A store whose key is missing must never be re-keyed: the miss may be
/// transient (a locked or migrating keychain) and minting a new key would make
/// the data undecryptable for good. Deletion-only lets the user reset it,
/// after which a new key is created.
pub fn resolve_key(key: LocalDataKey<'_>, data_exists: bool) -> StoreKey {
  resolve_key_with(
    || keychain::get_local_data_key(key),
    || keychain::create_local_data_key(key),
    data_exists,
  )
}

fn resolve_key_with(
  lookup: impl FnOnce() -> Result<LocalDataKeyLookup, String>,
  create: impl FnOnce() -> Result<[u8; 32], String>,
  data_exists: bool,
) -> StoreKey {
  let resolved = lookup().and_then(|lookup| match lookup {
    LocalDataKeyLookup::Found(key) => Ok(key),
    LocalDataKeyLookup::Missing if data_exists => {
      Err("encrypted data exists but its key is missing from the keychain".to_string())
    }
    LocalDataKeyLookup::Missing => create(),
  });
  match resolved {
    Ok(key) => StoreKey::Key(key),
    Err(error) => {
      tracing::warn!(error = %error, "local store key is unavailable");
      if data_exists {
        StoreKey::DeletionOnly
      } else {
        StoreKey::MemoryOnly
      }
    }
  }
}

/// Debug builds keep local stores in memory so development never touches the
/// production keychain item or data, unless `env` opts in.
#[cfg(debug_assertions)]
pub fn debug_build_is_memory_only(env: &str) -> bool {
  if std::env::var_os(env).is_some() {
    return false;
  }
  tracing::info!(
    env,
    "local store is memory-only in debug builds; set the variable to 1 to test encrypted persistence"
  );
  true
}

#[cfg(not(debug_assertions))]
pub fn debug_build_is_memory_only(_env: &str) -> bool {
  false
}

#[cfg(test)]
mod tests {
  use super::*;

  #[cfg(windows)]
  #[test]
  fn runtime_publication_pins_windows_directory_paths() {
    let root = unique_path().parent().unwrap().to_path_buf();
    create_private_dir(&root).unwrap();
    let staging = root.join("staging");
    create_private_dir_new(&staging).unwrap();
    let path = staging.join("tool.exe");
    let mut file = create_harness_file(&path, true).unwrap();
    file.write_all(b"runtime").unwrap();
    drop(file);
    let source = platform::Parent::at(&staging).unwrap();
    let destination = platform::Parent::at(&root.join("published")).unwrap();
    assert!(fs::rename(&root, root.with_extension("moved")).is_err());
    source.publish_directory(&destination).unwrap();
    assert_eq!(
      fs::read(root.join("published/tool.exe")).unwrap(),
      b"runtime"
    );
    drop(source);
    drop(destination);
    fs::remove_dir_all(root).unwrap();
  }

  #[cfg(unix)]
  #[test]
  fn harness_modes_and_directory_publication_use_pinned_parents() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let root = unique_path().parent().unwrap().to_path_buf();
    create_private_dir(&root).unwrap();
    assert_eq!(
      fs::metadata(&root).unwrap().permissions().mode() & 0o777,
      0o700
    );
    let staging = root.join("staging");
    create_private_dir_new(&staging).unwrap();
    assert_eq!(
      create_private_dir_new(&staging).unwrap_err().kind(),
      std::io::ErrorKind::AlreadyExists
    );
    for (name, executable, expected) in [("tool", true, 0o700), ("data", false, 0o600)]
    {
      let file = create_harness_file(&staging.join(name), executable).unwrap();
      assert_eq!(
        file.metadata().unwrap().permissions().mode() & 0o777,
        expected
      );
    }
    let source = platform::Parent::at(&staging).unwrap();
    let destination = platform::Parent::at(&root.join("published")).unwrap();
    let moved = root.with_extension("moved");
    let outside = root.with_extension("outside");
    create_private_dir(&outside).unwrap();
    fs::rename(&root, &moved).unwrap();
    symlink(&outside, &root).unwrap();
    source.publish_directory(&destination).unwrap();
    assert!(!moved.join("staging").exists());
    assert!(moved.join("published/tool").is_file());
    assert_eq!(
      fs::metadata(moved.join("published/tool"))
        .unwrap()
        .permissions()
        .mode()
        & 0o777,
      0o700
    );
    assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
    assert!(create_harness_file(&root.join("unexpected"), true).is_err());
    assert!(create_private_dir_new(&root.join("unexpected")).is_err());
    fs::remove_file(&root).unwrap();
    fs::remove_dir_all(moved).unwrap();
    fs::remove_dir(outside).unwrap();
  }

  #[cfg(unix)]
  fn assert_link_error(error: std::io::Error) {
    assert!(
      matches!(error.raw_os_error(), Some(code) if
      code == rustix::io::Errno::LOOP.raw_os_error()
      || code == rustix::io::Errno::NOTDIR.raw_os_error()),
      "unexpected local file error: {error}"
    );
  }

  #[cfg(unix)]
  #[test]
  fn local_file_creation_rejects_linked_entries() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let root = unique_path().parent().unwrap().to_path_buf();
    create_private_dir(&root).unwrap();
    let outside = root.join("outside");
    create_private_dir(&outside).unwrap();
    let sentinel = outside.join("sentinel");
    fs::write(&sentinel, b"original").unwrap();
    fs::set_permissions(&sentinel, fs::Permissions::from_mode(0o666)).unwrap();
    let leaf = root.join("leaf");
    symlink(&sentinel, &leaf).unwrap();
    assert_link_error(open_private(OpenMode::Append, &leaf).unwrap_err());
    assert!(write_private_atomic(&leaf, b"replacement").is_err());
    let source = root.join("source");
    write_private_atomic(&source, b"value").unwrap();
    assert_link_error(rename_private(&source, &leaf).unwrap_err());
    assert_link_error(link_private(&source, &leaf).unwrap_err());
    let directory_link = root.join("directory");
    symlink(&outside, &directory_link).unwrap();
    assert_link_error(create_private_dir(&directory_link).unwrap_err());
    assert_link_error(
      publish_directory(&directory_link, &root.join("published")).unwrap_err(),
    );
    assert!(write_private_atomic(&directory_link.join("file"), b"value").is_err());
    let middle = root.join("middle");
    create_private_dir(&middle).unwrap();
    symlink(&outside, middle.join("link")).unwrap();
    assert_link_error(create_private_dir(&middle.join("link/nested")).unwrap_err());
    assert_link_error(
      open_private(OpenMode::Append, &middle.join("link/sentinel")).unwrap_err(),
    );
    assert_eq!(fs::read(&sentinel).unwrap(), b"original");
    assert_eq!(
      fs::metadata(&sentinel).unwrap().permissions().mode() & 0o777,
      0o666
    );
    assert!(!outside.join("nested").exists());
    assert!(!outside.join("file").exists());
    fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn harness_directories_are_created_once_and_published_whole() {
    let root = unique_path().parent().unwrap().to_path_buf();
    create_private_dir(&root).unwrap();
    let staged = root.join("staged");
    create_private_dir_new(&staged).unwrap();
    assert_eq!(
      create_private_dir_new(&staged).unwrap_err().kind(),
      std::io::ErrorKind::AlreadyExists
    );
    write_private_atomic(&staged.join("record"), b"complete").unwrap();
    let published = root.join("published");
    publish_directory(&staged, &published).unwrap();
    assert!(!staged.exists());
    assert_eq!(fs::read(published.join("record")).unwrap(), b"complete");
    fs::remove_dir_all(root).unwrap();
  }

  #[cfg(unix)]
  #[test]
  fn local_file_creation_keeps_the_open_directory() {
    use std::os::unix::fs::symlink;
    let root = unique_path().parent().unwrap().to_path_buf();
    let original = root.join("original");
    let moved = root.join("moved");
    let outside = root.join("outside");
    create_private_dir(&original).unwrap();
    create_private_dir(&outside).unwrap();
    let parent = platform::Parent::at(&original.join("file")).unwrap();
    fs::rename(&original, &moved).unwrap();
    symlink(&outside, &original).unwrap();
    parent
      .open(OpenMode::CreateNew)
      .unwrap()
      .write_all(b"value")
      .unwrap();
    assert_eq!(fs::read(moved.join("file")).unwrap(), b"value");
    assert!(!outside.join("file").exists());
    fs::remove_dir_all(root).unwrap();
  }

  #[cfg(unix)]
  #[test]
  fn local_file_creation_uses_one_contract() {
    use std::os::unix::fs::PermissionsExt;
    if local_file_creation_child(
      "local_store::tests::local_file_creation_uses_one_contract",
    ) {
      return;
    }
    let path = unique_path();
    create_private_dir(path.parent().unwrap()).unwrap();
    let file = open_private_with(OpenMode::CreateNew, &path, |file| {
      assert_eq!(file.metadata()?.permissions().mode() & 0o777, 0o600);
      restrict_private_file(file)
    })
    .unwrap();
    drop(file);
    fs::set_permissions(&path, fs::Permissions::from_mode(0o666)).unwrap();
    let reopened = open_private(OpenMode::Read, &path).unwrap();
    assert_eq!(
      reopened.metadata().unwrap().permissions().mode() & 0o777,
      0o600
    );
    let error = open_private_with(OpenMode::Read, &path, |_| {
      Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
    })
    .unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
    fs::set_permissions(path.parent().unwrap(), fs::Permissions::from_mode(0o777))
      .unwrap();
    create_private_dir(path.parent().unwrap()).unwrap();
    assert_eq!(
      fs::metadata(path.parent().unwrap())
        .unwrap()
        .permissions()
        .mode()
        & 0o777,
      0o700
    );
    write_private_atomic(&path, b"first").unwrap();
    write_private_atomic(&path, b"second").unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"second");
    assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    let directory_target = path.parent().unwrap().join("directory");
    create_private_dir(&directory_target).unwrap();
    assert!(
      write_private_atomic(&directory_target, b"value")
        .unwrap_err()
        .contains("replace failed")
    );
    assert!(directory_target.is_dir());
    assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 2);
    fs::remove_dir_all(path.parent().unwrap()).unwrap();
  }

  #[cfg(windows)]
  #[test]
  fn local_file_creation_observes_shared_handles() {
    let path = unique_path();
    create_private_dir(path.parent().unwrap()).unwrap();
    write_private_atomic(&path, b"document").unwrap();
    drop(open_private(OpenMode::ExclusiveRead, &path).unwrap());
    let reader = open_private(OpenMode::Read, &path).unwrap();
    assert!(open_private(OpenMode::ExclusiveRead, &path).is_err());
    drop(reader);
    drop(open_private(OpenMode::ExclusiveRead, &path).unwrap());
    fs::remove_dir_all(path.parent().unwrap()).unwrap();
  }

  #[test]
  fn local_file_creation_moves_without_replacing_a_copy() {
    let source = unique_path();
    let destination = source.with_file_name("recovery.docx");
    create_private_dir(source.parent().unwrap()).unwrap();
    write_private_atomic(&source, b"first").unwrap();
    move_private(&source, &destination).unwrap();
    assert!(!source.exists());
    assert_eq!(fs::read(&destination).unwrap(), b"first");
    write_private_atomic(&source, b"second").unwrap();
    assert_eq!(
      move_private(&source, &destination).unwrap_err().kind(),
      std::io::ErrorKind::AlreadyExists
    );
    assert_eq!(fs::read(&source).unwrap(), b"second");
    assert_eq!(fs::read(&destination).unwrap(), b"first");
    fs::remove_dir_all(source.parent().unwrap()).unwrap();
  }

  /// A store path in its own fresh directory, so `persist` restricts that
  /// directory rather than the shared temp directory.
  fn unique_path() -> PathBuf {
    std::env::temp_dir()
      .join(format!("stella-local-store-{}", uuid::Uuid::new_v4()))
      .join("store.json")
  }

  #[test]
  fn checked_reads_distinguish_unreadable_envelopes_from_unavailable_storage() {
    let path = unique_path();
    let file = EncryptedJsonFile::new([9; 32], path.clone(), "fixture");
    file.persist(&serde_json::json!({ "saved": true })).unwrap();
    let wrong_key = EncryptedJsonFile::new([8; 32], path.clone(), "fixture");
    assert!(matches!(
      wrong_key.load_checked::<serde_json::Value>(),
      Err(EncryptedReadError::Unreadable(_))
    ));
    fs::write(&path, b"malformed envelope").unwrap();
    assert!(matches!(
      file.load_checked::<serde_json::Value>(),
      Err(EncryptedReadError::Unreadable(_))
    ));
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(matches!(
      file.load_checked::<serde_json::Value>(),
      Err(EncryptedReadError::Unavailable(_))
    ));
    fs::remove_dir_all(path.parent().unwrap()).unwrap();
  }

  fn remove_store(path: &Path) {
    fs::remove_dir_all(path.parent().unwrap()).unwrap();
  }

  #[test]
  fn newer_envelopes_and_decryptable_unknown_variants_are_incompatible() {
    #[derive(Debug, Deserialize)]
    enum SavedState {
      Ready,
    }
    let _ = SavedState::Ready;
    let path = unique_path();
    let file = EncryptedJsonFile::new([9; 32], path.clone(), "fixture");
    file.persist(&"FutureState").unwrap();
    let original = fs::read(&path).unwrap();
    assert!(matches!(
      file.load_checked::<SavedState>(),
      Err(EncryptedReadError::Incompatible(_))
    ));
    assert_eq!(fs::read(&path).unwrap(), original);
    let mut envelope: serde_json::Value = serde_json::from_slice(&original).unwrap();
    envelope["version"] = serde_json::json!(ENVELOPE_VERSION + 1);
    fs::write(&path, serde_json::to_vec(&envelope).unwrap()).unwrap();
    assert!(matches!(
      file.load_checked::<serde_json::Value>(),
      Err(EncryptedReadError::Incompatible(_))
    ));
    remove_store(&path);
  }

  #[test]
  fn envelope_version_999_is_incompatible_before_decoding_changed_fields() {
    let path = unique_path();
    let file = EncryptedJsonFile::new([9; 32], path.clone(), "fixture");
    file.persist(&true).unwrap();
    let original = br#"{"version":999,"futureCiphertext":{"data":"saved"}}"#;
    fs::write(&path, original).unwrap();
    assert!(matches!(
      file.load_checked::<serde_json::Value>(),
      Err(EncryptedReadError::Incompatible(_))
    ));
    assert!(matches!(
      check_envelope_compatibility(&path, "fixture"),
      Err(EncryptedReadError::Incompatible(_))
    ));
    assert_eq!(fs::read(&path).unwrap(), original);
    remove_store(&path);
  }

  #[test]
  fn object_envelopes_without_a_supported_integer_version_are_incompatible() {
    let path = unique_path();
    let file = EncryptedJsonFile::new([7; 32], path.clone(), "fixture");
    file.persist(&true).unwrap();
    for raw in [
      "{}",
      r#"{"futureCiphertext":"saved"}"#,
      r#"{"version":null}"#,
      r#"{"version":"1"}"#,
      r#"{"version":1.5}"#,
      r#"{"version":-1}"#,
      r#"{"version":999}"#,
    ] {
      fs::write(&path, raw).unwrap();
      assert!(
        matches!(
          file.load_checked::<serde_json::Value>(),
          Err(EncryptedReadError::Incompatible(_))
        ),
        "{raw}"
      );
      assert!(
        matches!(
          check_envelope_compatibility(&path, "fixture"),
          Err(EncryptedReadError::Incompatible(_))
        ),
        "{raw}"
      );
      assert_eq!(fs::read_to_string(&path).unwrap(), raw);
    }
    for raw in ["invalid json", "null", "1", "[]", r#""text""#] {
      fs::write(&path, raw).unwrap();
      assert!(
        matches!(
          file.load_checked::<serde_json::Value>(),
          Err(EncryptedReadError::Unreadable(_))
        ),
        "{raw}"
      );
    }
    remove_store(&path);
  }

  #[test]
  fn round_trips_without_plaintext_on_disk() {
    let path = unique_path();
    let file = EncryptedJsonFile::new([7; 32], path.clone(), "test");
    file.persist(&vec!["private value"]).unwrap();

    let raw = fs::read_to_string(&path).unwrap();
    assert!(!raw.contains("private value"));
    let envelope: serde_json::Value = serde_json::from_str(&raw).unwrap();
    let mut fields = envelope
      .as_object()
      .unwrap()
      .keys()
      .cloned()
      .collect::<Vec<_>>();
    fields.sort();
    assert_eq!(fields, ["ciphertext", "nonce", "version"]);
    assert_eq!(
      file.load::<Vec<String>>().unwrap(),
      Some(vec!["private value".to_string()])
    );
    #[cfg(unix)]
    {
      use std::os::unix::fs::PermissionsExt;
      assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
      );
      assert_eq!(
        fs::metadata(path.parent().unwrap())
          .unwrap()
          .permissions()
          .mode()
          & 0o777,
        0o700
      );
    }
    remove_store(&path);
  }

  #[cfg(unix)]
  #[test]
  fn new_nested_directories_and_atomic_files_have_private_modes() {
    use std::os::unix::fs::PermissionsExt;
    let root = unique_path().with_extension("directory");
    let nested = root.join("nested");
    create_private_dir(&nested).unwrap();
    for directory in [&root, &nested] {
      assert_eq!(
        fs::metadata(directory).unwrap().permissions().mode() & 0o777,
        0o700
      );
    }
    let path = nested.join("data.json.enc");
    write_private_atomic(&path, b"encrypted").unwrap();
    assert_eq!(
      fs::metadata(&path).unwrap().permissions().mode() & 0o777,
      0o600
    );
    fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn atomic_writes_reach_the_disk_before_they_replace_the_file() {
    let path = unique_path();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    write_private_atomic(&path, b"old").unwrap();
    let synced = std::cell::RefCell::new(Vec::new());
    write_private_atomic_with(&path, &[b"ne", b"w"], |file| {
      // The temporary is synced holding the new bytes while the old file is
      // still in place; then the directory holding the rename.
      let metadata = file.metadata()?;
      let size = if metadata.is_dir() { 0 } else { metadata.len() };
      synced
        .borrow_mut()
        .push((metadata.is_dir(), size, fs::read_to_string(&path)?));
      Ok(())
    })
    .unwrap();
    let mut expected = vec![(false, 3, "old".to_owned())];
    if cfg!(unix) {
      expected.push((true, 0, "new".to_owned()));
    }
    assert_eq!(synced.into_inner(), expected);
    remove_store(&path);
  }

  #[cfg(unix)]
  #[test]
  fn atomic_writes_sync_the_pinned_directory_after_a_platform_path_change() {
    use std::os::unix::fs::{MetadataExt, symlink};
    let root = unique_path().parent().unwrap().to_path_buf();
    let original = root.join("original");
    let moved = root.join("moved");
    let outside = root.join("outside");
    create_private_dir(&original).unwrap();
    create_private_dir(&outside).unwrap();
    let path = original.join("store.json");
    write_private_atomic(&path, b"old").unwrap();
    let pinned_inode = fs::metadata(&original).unwrap().ino();
    let directory_synced = std::cell::Cell::new(false);
    write_private_atomic_with(&path, &[b"ne", b"w"], |file| {
      if file.metadata()?.is_dir() {
        assert_eq!(file.metadata()?.ino(), pinned_inode);
        assert_eq!(fs::read(moved.join("store.json"))?, b"new");
        directory_synced.set(true);
      } else {
        assert_eq!(fs::read(&path)?, b"old");
        fs::rename(&original, &moved)?;
        symlink(&outside, &original)?;
      }
      file.sync_all()
    })
    .unwrap();
    assert!(directory_synced.get());
    assert_eq!(fs::read(moved.join("store.json")).unwrap(), b"new");
    assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
    assert_eq!(fs::read_dir(&moved).unwrap().count(), 1);
    fs::remove_dir_all(root).unwrap();
  }

  #[cfg(unix)]
  #[test]
  fn a_failed_directory_sync_is_reported_after_replacement() {
    let path = unique_path();
    create_private_dir(path.parent().unwrap()).unwrap();
    write_private_atomic(&path, b"old").unwrap();
    let result = write_private_atomic_with(&path, &[b"ne", b"w"], |file| {
      if file.metadata()?.is_dir() {
        return Err(std::io::Error::other("directory sync unavailable"));
      }
      file.sync_all()
    });
    assert!(result.unwrap_err().contains("directory sync unavailable"));
    assert_eq!(fs::read(&path).unwrap(), b"new");
    assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    remove_store(&path);
  }

  #[test]
  fn a_failed_sync_keeps_the_old_file_and_no_temporary() {
    let path = unique_path();
    let directory = path.parent().unwrap().to_owned();
    fs::create_dir_all(&directory).unwrap();
    write_private_atomic(&path, b"old").unwrap();
    let failed = write_private_atomic_with(&path, &[b"new"], |_| {
      Err(std::io::Error::other("disk full"))
    });
    assert!(failed.is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "old");
    assert_eq!(fs::read_dir(&directory).unwrap().count(), 1);
    remove_store(&path);
  }

  #[test]
  fn a_missing_file_loads_as_nothing() {
    let file = EncryptedJsonFile::new([7; 32], unique_path(), "test");
    assert_eq!(file.load::<Vec<String>>().unwrap(), None);
  }

  #[test]
  fn wrong_key_or_associated_data_cannot_decrypt() {
    let path = unique_path();
    EncryptedJsonFile::new([7; 32], path.clone(), "test")
      .with_associated_data("day:2026-01-01")
      .persist(&1)
      .unwrap();

    assert!(
      EncryptedJsonFile::new([8; 32], path.clone(), "test")
        .with_associated_data("day:2026-01-01")
        .load::<i32>()
        .is_err()
    );
    assert!(
      EncryptedJsonFile::new([7; 32], path.clone(), "test")
        .with_associated_data("day:2026-01-02")
        .load::<i32>()
        .is_err()
    );
    assert_eq!(
      EncryptedJsonFile::new([7; 32], path.clone(), "test")
        .with_associated_data("day:2026-01-01")
        .load::<i32>()
        .unwrap(),
      Some(1)
    );
    remove_store(&path);
  }

  #[test]
  fn log_lines_append_without_plaintext_and_stay_bound_to_their_position() {
    let path = unique_path();
    let log = EncryptedJsonLog::new([7; 32], path.clone(), "test")
      .with_associated_data("log:1");
    assert!(log.load::<String>().unwrap().is_none());
    assert_eq!(log.replace::<String>(&[]).unwrap(), 0);
    let first = log.append(0, &"private one").unwrap();
    let second = log.append(1, &"private two").unwrap();
    let raw = fs::read(&path).unwrap();
    // Each append wrote its own line and nothing else.
    assert_eq!(u64::try_from(raw.len()).unwrap(), first + second);
    assert!(!String::from_utf8_lossy(&raw).contains("private"));
    let read = log.load::<String>().unwrap().unwrap();
    assert_eq!(read.values, ["private one", "private two"]);
    assert!(!read.torn);
    #[cfg(unix)]
    {
      use std::os::unix::fs::PermissionsExt;
      assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
      );
    }
    // Swapped lines do not read: each is bound to its position.
    let text = String::from_utf8(raw.clone()).unwrap();
    let lines: Vec<&str> = text.lines().collect();
    fs::write(&path, format!("{}\n{}\n", lines[1], lines[0])).unwrap();
    assert!(matches!(
      log.load::<String>(),
      Err(EncryptedReadError::Unreadable(_))
    ));
    // Nor does another log's file, or the file under another key.
    fs::write(&path, &raw).unwrap();
    let other = EncryptedJsonLog::new([7; 32], path.clone(), "test")
      .with_associated_data("log:2");
    assert!(other.load::<String>().is_err());
    let wrong_key = EncryptedJsonLog::new([8; 32], path.clone(), "test")
      .with_associated_data("log:1");
    assert!(wrong_key.load::<String>().is_err());
    remove_store(&path);
  }

  #[test]
  fn a_log_line_an_append_cut_short_is_torn_not_unreadable() {
    let path = unique_path();
    let log = EncryptedJsonLog::new([7; 32], path.clone(), "test");
    log.replace(&["kept".to_owned()]).unwrap();
    log.append(1, &"cut").unwrap();
    let whole = fs::read(&path).unwrap();
    let kept = whole.iter().position(|byte| *byte == b'\n').unwrap() + 1;
    // An append ends with its newline: anything after the last one is cut.
    let mut zeros = whole[..kept].to_vec();
    zeros.extend([0; 16]);
    for torn in [&whole[..=kept], &whole[..whole.len() - 1], &zeros[..]] {
      fs::write(&path, torn).unwrap();
      let read = log.load::<String>().unwrap().unwrap();
      assert_eq!(read.values, ["kept"]);
      assert!(read.torn);
    }
    // A whole line that does not read is damage, last or not: it may hold
    // a value already acted on.
    let mut last = whole[..kept].to_vec();
    last.extend_from_slice(b"garbage\n");
    let mut middle = last.clone();
    middle.extend_from_slice(&whole[kept..]);
    for damaged in [last, middle] {
      fs::write(&path, &damaged).unwrap();
      assert!(matches!(
        log.load::<String>(),
        Err(EncryptedReadError::Unreadable(_))
      ));
    }
    log.replace(&["again".to_owned()]).unwrap();
    let read = log.load::<String>().unwrap().unwrap();
    assert_eq!(read.values, ["again"]);
    assert!(!read.torn);
    remove_store(&path);
  }

  #[test]
  fn empty_associated_data_reads_envelopes_written_without_it() {
    // Envelopes written before associated data existed were encrypted with
    // the plain AEAD call; an empty AAD must stay byte-compatible with it.
    let path = unique_path();
    let parent = path.parent().unwrap();
    assert!(!parent.exists());
    create_private_dir(parent).unwrap();
    #[cfg(unix)]
    {
      use std::os::unix::fs::PermissionsExt;
      assert_eq!(
        fs::metadata(parent).unwrap().permissions().mode() & 0o777,
        0o700
      );
    }
    let nonce = Nonce::generate();
    let ciphertext = Aes256Gcm::new_from_slice(&[7; 32])
      .unwrap()
      .encrypt(&nonce, b"42".as_ref())
      .unwrap();
    fs::write(
      &path,
      serde_json::to_vec(&EncryptedEnvelope {
        ciphertext: hex::encode(ciphertext),
        nonce: hex::encode(nonce),
        version: ENVELOPE_VERSION,
      })
      .unwrap(),
    )
    .unwrap();

    assert_eq!(
      EncryptedJsonFile::new([7; 32], path.clone(), "test")
        .load::<i32>()
        .unwrap(),
      Some(42)
    );
    remove_store(&path);
  }

  #[test]
  fn a_missing_key_is_minted_only_when_no_data_depends_on_it() {
    for data_exists in [false, true] {
      let mut minted = false;
      let resolved = resolve_key_with(
        || Ok(LocalDataKeyLookup::Missing),
        || {
          minted = true;
          Ok([1; 32])
        },
        data_exists,
      );
      assert_eq!(minted, !data_exists);
      match resolved {
        StoreKey::Key(key) => {
          assert!(!data_exists);
          assert_eq!(key, [1; 32]);
        }
        StoreKey::DeletionOnly => assert!(data_exists),
        StoreKey::MemoryOnly => panic!("a missing key must not fall back to memory"),
      }
    }
  }

  #[test]
  fn an_unreadable_keychain_never_mints_a_key() {
    for data_exists in [false, true] {
      let resolved = resolve_key_with(
        || Err("locked".to_string()),
        || panic!("must not mint"),
        data_exists,
      );
      assert!(matches!(
        (resolved, data_exists),
        (StoreKey::DeletionOnly, true) | (StoreKey::MemoryOnly, false)
      ));
    }
  }

  #[test]
  fn a_found_key_is_used_as_is() {
    let resolved = resolve_key_with(
      || Ok(LocalDataKeyLookup::Found([3; 32])),
      || panic!("must not mint"),
      true,
    );
    assert!(matches!(resolved, StoreKey::Key(key) if key == [3; 32]));
  }
}
