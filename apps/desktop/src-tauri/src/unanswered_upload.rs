//! The exact bytes of a document save whose reply has not arrived.
//!
//! The server stores a save and replaces the session token in one step, so
//! after a lost reply only the same bytes under the same token learn the new
//! one. The document itself may already hold newer edits by then, so a private
//! copy of what was sent waits beside it, across restarts, until the server
//! answers. A session that ends before that hands the copy over with its
//! document: see [`retire_with_document`].

use std::collections::HashMap;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};

use sha2::{Digest, Sha256};

use crate::local_store;

const FILE_NAME: &str = ".stella-unanswered-upload";
const TOKEN_HASH_BYTES: usize = 32;
/// Marks the copy when it is set aside next to a document it differs from.
const SET_ASIDE_PREFIX: &str = "last-upload-";

/// What the copy's file holds. Only this run writes the file, so once read it is
/// known, and asking again costs neither a read nor a buffer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Held {
  Unread,
  Nothing,
  SentUnder([u8; TOKEN_HASH_BYTES]),
}

/// One owner per path. The lock spans each file operation and its result.
#[derive(Debug)]
struct CopyFile {
  path: PathBuf,
  held: Mutex<Held>,
}

impl CopyFile {
  fn at(path: PathBuf) -> Self {
    Self {
      path,
      held: Mutex::new(Held::Unread),
    }
  }

  fn lock(&self) -> MutexGuard<'_, Held> {
    self.held.lock().unwrap_or_else(PoisonError::into_inner)
  }

  /// Never waits: a file operation on its way counts as unread.
  fn known(&self) -> Held {
    self.held.try_lock().map_or(Held::Unread, |held| *held)
  }

  /// The file after its token hash, when it was sent under this token.
  fn open(
    &self,
    token_hash: [u8; TOKEN_HASH_BYTES],
  ) -> std::io::Result<Option<std::fs::File>> {
    let mut held = self.lock();
    let opened = open_copy(&self.path)?;
    *held = opened
      .as_ref()
      .map_or(Held::Nothing, |(found, _)| Held::SentUnder(*found));
    drop(held);
    Ok(opened.and_then(|(found, file)| (found == token_hash).then_some(file)))
  }

  fn write(
    &self,
    token_hash: [u8; TOKEN_HASH_BYTES],
    bytes: &[u8],
  ) -> Result<(), String> {
    let mut held = self.lock();
    *held = Held::Unread;
    local_store::write_private_atomic_parts(&self.path, &[&token_hash, bytes])?;
    *held = Held::SentUnder(token_hash);
    drop(held);
    Ok(())
  }

  fn remove(&self) -> std::io::Result<()> {
    let mut held = self.lock();
    *held = Held::Unread;
    remove(&self.path)?;
    *held = Held::Nothing;
    drop(held);
    Ok(())
  }
}

fn open_copy(
  path: &Path,
) -> std::io::Result<Option<([u8; TOKEN_HASH_BYTES], std::fs::File)>> {
  let mut file = match local_store::open_private(local_store::OpenMode::Read, path) {
    Ok(file) => file,
    Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
    Err(error) => return Err(error),
  };
  let mut token_hash = [0; TOKEN_HASH_BYTES];
  match file.read_exact(&mut token_hash) {
    Ok(()) => Ok(Some((token_hash, file))),
    Err(error) if error.kind() == ErrorKind::UnexpectedEof => Ok(None),
    Err(error) => Err(error),
  }
}

/// A document's copy, held by its session for as long as the session is active.
#[derive(Debug)]
pub struct UploadCopy(Arc<CopyFile>);

impl UploadCopy {
  pub fn under(&self, session_token: &str) -> UnansweredUpload {
    UnansweredUpload {
      file: Arc::clone(&self.0),
      token_hash: Sha256::digest(session_token).into(),
    }
  }
}

/// The copy opens with the hash of the token it was sent under, so it never
/// answers for a session that has moved on to another token. Only this can
/// write a copy, and it counts as in flight until its last clone is gone, a
/// cancelled task's pending write included.
#[derive(Debug, Clone)]
pub struct UnansweredUpload {
  file: Arc<CopyFile>,
  token_hash: [u8; TOKEN_HASH_BYTES],
}

/// The copy could not be written. The bytes come back for the save itself,
/// unless the writing task was lost with them.
#[derive(Debug)]
pub struct NotKept {
  pub bytes: Option<Vec<u8>>,
  pub message: String,
}

impl UnansweredUpload {
  /// The copy as an app that has just started finds it.
  #[cfg(test)]
  pub fn beside(document: &Path, session_token: &str) -> Self {
    UploadsInFlight::default()
      .track(document)
      .under(session_token)
  }

  /// Whether the file is known to hold nothing sent under this token.
  fn known_absent(&self) -> bool {
    let held = self.file.known();
    held != Held::Unread && held != Held::SentUnder(self.token_hash)
  }

  /// Whether a save under this token still waits for its answer. A copy that
  /// cannot be read counts: nobody knows what became of that save.
  pub async fn is_waiting(&self) -> bool {
    if self.known_absent() {
      return false;
    }
    let upload = self.clone();
    !matches!(
      tokio::task::spawn_blocking(move || upload.file.open(upload.token_hash)).await,
      Ok(Ok(None))
    )
  }

  pub async fn read(&self) -> std::io::Result<Option<Vec<u8>>> {
    if self.known_absent() {
      return Ok(None);
    }
    let upload = self.clone();
    tokio::task::spawn_blocking(move || {
      let Some(mut file) = upload.file.open(upload.token_hash)? else {
        return Ok(None);
      };
      let mut bytes = Vec::new();
      file.read_to_end(&mut bytes)?;
      Ok(Some(bytes))
    })
    .await
    .map_err(std::io::Error::other)?
  }

  /// Takes the bytes and hands them back, so a save holds them only once.
  pub async fn keep(&self, bytes: Vec<u8>) -> Result<Vec<u8>, NotKept> {
    let upload = self.clone();
    tokio::task::spawn_blocking(move || {
      match upload.file.write(upload.token_hash, &bytes) {
        Ok(()) => Ok(bytes),
        Err(message) => Err(NotKept {
          bytes: Some(bytes),
          message,
        }),
      }
    })
    .await
    .unwrap_or_else(|error| {
      Err(NotKept {
        bytes: None,
        message: error.to_string(),
      })
    })
  }

  pub async fn discard(&self) {
    let file = Arc::clone(&self.file);
    let removed = tokio::task::spawn_blocking(move || file.remove())
      .await
      .map_err(std::io::Error::other)
      .flatten();
    if let Err(error) = removed {
      tracing::warn!(%error, "failed to remove a settled upload copy");
    }
  }
}

fn remove(path: &Path) -> std::io::Result<()> {
  match local_store::remove_private(path) {
    Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
    result => result,
  }
}

/// The copies that an active session or an upload on its way may still write,
/// by path.
#[derive(Debug, Default, Clone)]
pub struct UploadsInFlight(HashMap<PathBuf, Weak<CopyFile>>);

/// Proof that no upload can write a copy beside this document any more. A new
/// one needs an active session, which a retired document no longer has.
#[derive(Debug)]
pub struct SettledUploads {
  path: PathBuf,
}

/// Proof that an ended session left no upload copy behind. A session's copy
/// reaches its final state only with it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadRetired(());

impl UploadRetired {
  /// A stored final state was written with the proof.
  pub fn recorded() -> Self {
    Self(())
  }
}

impl UploadsInFlight {
  /// Shared with an earlier session's upload that is still on its way.
  pub fn track(&mut self, document: &Path) -> UploadCopy {
    self.0.retain(|_, copy| copy.strong_count() > 0);
    let path = document.with_file_name(FILE_NAME);
    let copy = self
      .0
      .get(&path)
      .and_then(Weak::upgrade)
      .unwrap_or_else(|| Arc::new(CopyFile::at(path.clone())));
    self.0.insert(path, Arc::downgrade(&copy));
    UploadCopy(copy)
  }

  /// None while the document's session is active or an upload is on its way.
  pub fn settled(&self, document: &Path) -> Option<SettledUploads> {
    let path = document.with_file_name(FILE_NAME);
    let in_flight = self
      .0
      .get(&path)
      .is_some_and(|copy| copy.strong_count() > 0);
    (!in_flight).then_some(SettledUploads { path })
  }
}

/// Where the document of an ended session is now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RetiredDocument {
  Present,
  Missing,
}

fn read_if_present(path: &Path) -> Result<Option<Vec<u8>>, String> {
  let mut bytes = Vec::new();
  match local_store::open_private(local_store::OpenMode::Read, path) {
    Ok(mut file) => file
      .read_to_end(&mut bytes)
      .map(|_| Some(bytes))
      .map_err(|error| error.to_string()),
    Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
    Err(error) => Err(error.to_string()),
  }
}

/// Removes an ended session's copy once its text is safe elsewhere: in a
/// version (`landed_sha`) or at `document`, where the session's document now
/// rests. Text that is in neither moves there first: as the document when
/// there is none, or when a version holds the one there, and otherwise next to
/// it, since nothing tells which of the two the person wants. Safe to repeat
/// after an interruption at any step.
pub fn retire_with_document(
  settled: SettledUploads,
  document: &Path,
  landed_sha: Option<&str>,
) -> Result<(RetiredDocument, UploadRetired), String> {
  let resting = read_if_present(document)?;
  let mut retired = match resting {
    Some(_) => RetiredDocument::Present,
    None => RetiredDocument::Missing,
  };
  let Some(content) = read_if_present(&settled.path)? else {
    return Ok((retired, UploadRetired(())));
  };
  let sent = content.get(TOKEN_HASH_BYTES..).unwrap_or_default();
  let landed =
    |bytes: &[u8]| landed_sha == Some(hex::encode(Sha256::digest(bytes)).as_str());
  if !sent.is_empty() && !landed(sent) {
    match resting {
      Some(bytes) if bytes == sent => {}
      Some(bytes) if !landed(&bytes) => {
        let mut name = std::ffi::OsString::from(SET_ASIDE_PREFIX);
        name.push(document.file_name().ok_or("invalid document copy name")?);
        local_store::write_private_atomic(&document.with_file_name(name), sent)?;
      }
      Some(_) | None => {
        local_store::write_private_atomic(document, sent)?;
        retired = RetiredDocument::Present;
      }
    }
  }
  remove(&settled.path).map_err(|error| error.to_string())?;
  Ok((retired, UploadRetired(())))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[tokio::test]
  async fn a_copy_answers_only_for_the_token_it_was_sent_under() {
    let folder =
      std::env::temp_dir().join(format!("stella-unanswered-{}", uuid::Uuid::new_v4()));
    local_store::create_private_dir(&folder).unwrap();
    let document = folder.join("Retainer.docx");
    let upload = UnansweredUpload::beside(&document, "first");
    assert!(!upload.is_waiting().await);
    assert_eq!(upload.read().await.unwrap(), None);

    let sent = upload.keep(b"sent".to_vec()).await.unwrap();
    assert_eq!(sent, b"sent");
    assert!(upload.is_waiting().await);
    // A restart knows only the document's path and the stored token.
    let restarted = UnansweredUpload::beside(&document, "first");
    assert!(restarted.is_waiting().await);
    assert_eq!(
      restarted.read().await.unwrap().as_deref(),
      Some(&b"sent"[..])
    );

    let moved_on = UnansweredUpload::beside(&document, "second");
    assert!(!moved_on.is_waiting().await);
    assert_eq!(moved_on.read().await.unwrap(), None);
    upload.discard().await;
    assert!(!upload.is_waiting().await);
    assert_eq!(upload.read().await.unwrap(), None);
    assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0);
    std::fs::remove_dir_all(folder).unwrap();
  }

  /// The app may stop after any step; the next start repeats the retirement.
  #[test]
  fn an_interrupted_retirement_is_finished_on_the_next_start() {
    let folder =
      std::env::temp_dir().join(format!("stella-unanswered-{}", uuid::Uuid::new_v4()));
    let source = folder.join("editing/Retainer.docx");
    let recovery = folder.join("recovery/Retainer.docx");
    for path in [&source, &recovery] {
      local_store::create_private_dir(path.parent().unwrap()).unwrap();
    }
    let waiting = source.with_file_name(FILE_NAME);
    let content = [[0; TOKEN_HASH_BYTES].as_slice(), b"sent"].concat();
    let retire = |landed: Option<&str>| {
      let settled = UploadsInFlight::default().settled(&source).unwrap();
      let (document, _) = retire_with_document(settled, &recovery, landed).unwrap();
      assert!(!waiting.exists());
      document
    };
    let landed = |bytes: &[u8]| hex::encode(Sha256::digest(bytes));
    let copies = || {
      let mut found: Vec<_> = std::fs::read_dir(recovery.parent().unwrap())
        .unwrap()
        .map(|entry| std::fs::read(entry.unwrap().path()).unwrap())
        .collect();
      found.sort();
      found
    };

    // Stopped once the document had moved, or the text had been written out.
    local_store::write_private_atomic(&waiting, &content).unwrap();
    local_store::write_private_atomic(&recovery, b"sent").unwrap();
    assert_eq!(retire(None), RetiredDocument::Present);
    assert_eq!(copies(), [b"sent"]);

    // The document is gone, or a version holds the one that rests: the text
    // takes its place, so removing landed bytes cannot leave it out of sight.
    for resting in [None, Some(&b"download"[..])] {
      std::fs::remove_file(&recovery).unwrap();
      if let Some(bytes) = resting {
        local_store::write_private_atomic(&recovery, bytes).unwrap();
      }
      local_store::write_private_atomic(&waiting, &content).unwrap();
      assert_eq!(
        retire(Some(landed(b"download").as_str())),
        RetiredDocument::Present
      );
      assert_eq!(copies(), [b"sent"]);
    }

    // A version already holds the text itself: nothing is set aside.
    std::fs::remove_file(&recovery).unwrap();
    local_store::write_private_atomic(&waiting, &content).unwrap();
    assert_eq!(
      retire(Some(landed(b"sent").as_str())),
      RetiredDocument::Missing
    );

    // Other text rests there, older or newer: both stay.
    local_store::write_private_atomic(&recovery, b"other").unwrap();
    for _ in 0..2 {
      local_store::write_private_atomic(&waiting, &content).unwrap();
      assert_eq!(retire(None), RetiredDocument::Present);
      assert_eq!(copies(), [&b"other"[..], &b"sent"[..]]);
    }
    std::fs::remove_dir_all(folder).unwrap();
  }

  #[tokio::test]
  async fn a_document_is_settled_once_its_last_upload_is_gone() {
    let folder =
      std::env::temp_dir().join(format!("stella-unanswered-{}", uuid::Uuid::new_v4()));
    local_store::create_private_dir(&folder).unwrap();
    let document = folder.join("Retainer.docx");
    let mut uploads = UploadsInFlight::default();
    let session = uploads.track(&document);
    let first = session.under("first");
    let second = uploads.track(&document).under("second");
    assert!(uploads.settled(&document).is_none());
    assert!(
      uploads
        .settled(Path::new("/elsewhere/Retainer.docx"))
        .is_some()
    );
    drop((session, first));
    assert!(uploads.settled(&document).is_none());
    second.keep(b"sent".to_vec()).await.unwrap();
    drop(second);
    assert!(uploads.settled(&document).is_some());
    std::fs::remove_dir_all(folder).unwrap();
  }
}
