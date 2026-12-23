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
use std::sync::{Arc, Weak};

use sha2::{Digest, Sha256};

use crate::local_store;

const FILE_NAME: &str = ".stella-unanswered-upload";
const TOKEN_HASH_BYTES: usize = 32;
/// Marks the copy when it is set aside next to a document it differs from.
const SET_ASIDE_PREFIX: &str = "last-upload-";

/// The copy opens with the hash of the token it was sent under, so it never
/// answers for a session that has moved on to another token.
#[derive(Debug, Clone)]
pub struct UnansweredUpload {
  path: PathBuf,
  token_hash: [u8; TOKEN_HASH_BYTES],
}

impl UnansweredUpload {
  pub fn beside(document: &Path, session_token: &str) -> Self {
    Self {
      path: document.with_file_name(FILE_NAME),
      token_hash: Sha256::digest(session_token).into(),
    }
  }

  fn open(&self) -> std::io::Result<Option<std::fs::File>> {
    let mut file =
      match local_store::open_private(local_store::OpenMode::Read, &self.path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
      };
    let mut token_hash = [0; TOKEN_HASH_BYTES];
    match file.read_exact(&mut token_hash) {
      Ok(()) => Ok((token_hash == self.token_hash).then_some(file)),
      Err(error) if error.kind() == ErrorKind::UnexpectedEof => Ok(None),
      Err(error) => Err(error),
    }
  }

  /// Whether a save under this token still waits for its answer. A copy that
  /// cannot be read counts: nobody knows what became of that save.
  pub async fn is_waiting(&self) -> bool {
    let upload = self.clone();
    !matches!(
      tokio::task::spawn_blocking(move || upload.open()).await,
      Ok(Ok(None))
    )
  }

  pub async fn read(&self) -> std::io::Result<Option<Vec<u8>>> {
    let upload = self.clone();
    tokio::task::spawn_blocking(move || {
      let Some(mut file) = upload.open()? else {
        return Ok(None);
      };
      let mut bytes = Vec::new();
      file.read_to_end(&mut bytes)?;
      Ok(Some(bytes))
    })
    .await
    .map_err(std::io::Error::other)?
  }

  pub async fn discard(&self) {
    let path = self.path.clone();
    let removed = tokio::task::spawn_blocking(move || remove(&path))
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

/// The uploads that may still write a copy, by the copy's path.
#[derive(Debug, Default, Clone)]
pub struct UploadsInFlight(HashMap<PathBuf, Weak<()>>);

/// One upload on its way. Only it can write a copy, and it counts as in flight
/// until its last clone is gone, a cancelled task's pending write included.
#[derive(Debug, Clone)]
pub struct UploadInFlight {
  pub copy: UnansweredUpload,
  held: Arc<()>,
}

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
  pub fn begin(&mut self, document: &Path, session_token: &str) -> UploadInFlight {
    self.0.retain(|_, held| held.strong_count() > 0);
    let copy = UnansweredUpload::beside(document, session_token);
    let held = self
      .0
      .get(&copy.path)
      .and_then(Weak::upgrade)
      .unwrap_or_default();
    self.0.insert(copy.path.clone(), Arc::downgrade(&held));
    UploadInFlight { copy, held }
  }

  /// None while an upload beside this document is on its way.
  pub fn settled(&self, document: &Path) -> Option<SettledUploads> {
    let path = document.with_file_name(FILE_NAME);
    let in_flight = self
      .0
      .get(&path)
      .is_some_and(|held| held.strong_count() > 0);
    (!in_flight).then_some(SettledUploads { path })
  }
}

impl UploadInFlight {
  pub async fn keep(&self, bytes: &[u8]) -> Result<(), String> {
    let upload = self.clone();
    let content = [upload.copy.token_hash.as_slice(), bytes].concat();
    tokio::task::spawn_blocking(move || {
      let kept = local_store::write_private_atomic(&upload.copy.path, &content);
      drop(upload.held);
      kept
    })
    .await
    .map_err(|error| error.to_string())?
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

    UploadsInFlight::default()
      .begin(&document, "first")
      .keep(b"sent")
      .await
      .unwrap();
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
    moved_on.discard().await;
    assert!(!restarted.is_waiting().await);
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
    let first = uploads.begin(&document, "first");
    let second = uploads.begin(&document, "second");
    assert!(uploads.settled(&document).is_none());
    assert!(
      uploads
        .settled(Path::new("/elsewhere/Retainer.docx"))
        .is_some()
    );
    drop(first);
    assert!(uploads.settled(&document).is_none());
    second.keep(b"sent").await.unwrap();
    drop(second);
    assert!(uploads.settled(&document).is_some());
    std::fs::remove_dir_all(folder).unwrap();
  }
}
