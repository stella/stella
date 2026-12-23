//! The exact bytes of a document save whose reply has not arrived.
//!
//! The server stores a save and replaces the session token in one step, so
//! after a lost reply only the same bytes under the same token learn the new
//! one. The document itself may already hold newer edits by then, so a private
//! copy of what was sent waits beside it, across restarts, until the server
//! answers. A session that ends before that hands the copy over with its
//! document: see [`retire_with_document`].

use std::io::{Cursor, ErrorKind, Read};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use zip::ZipArchive;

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

  pub async fn keep(&self, bytes: &[u8]) -> Result<(), String> {
    let path = self.path.clone();
    let content = [self.token_hash.as_slice(), bytes].concat();
    tokio::task::spawn_blocking(move || {
      local_store::write_private_atomic(&path, &content)
    })
    .await
    .map_err(|error| error.to_string())?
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

/// Where the document of an ended session is now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RetiredDocument {
  Present,
  Missing,
}

/// Whether the document at rest holds what was sent: the same bytes, or a
/// complete later save by the person's editor. A file cut short is neither.
fn holds_upload(document: &Path, sent: &[u8]) -> std::io::Result<bool> {
  let mut file = local_store::open_private(local_store::OpenMode::Read, document)?;
  let mut bytes = Vec::new();
  file.read_to_end(&mut bytes)?;
  Ok(bytes == sent || ZipArchive::new(Cursor::new(bytes)).is_ok())
}

/// Removes the copy left beside `source` once its text is safe elsewhere: in a
/// version (`landed_sha`) or in the document, which now rests at `document`.
/// Otherwise the text moves there first, so the copy is never the last to hold
/// it. Safe to repeat after an interruption at any step.
pub fn retire_with_document(
  source: &Path,
  document: &Path,
  found: RetiredDocument,
  landed_sha: Option<&str>,
) -> Result<RetiredDocument, String> {
  let path = source.with_file_name(FILE_NAME);
  let mut content = Vec::new();
  match local_store::open_private(local_store::OpenMode::Read, &path) {
    Ok(mut file) => file
      .read_to_end(&mut content)
      .map_err(|error| error.to_string())?,
    Err(error) if error.kind() == ErrorKind::NotFound => return Ok(found),
    Err(error) => return Err(error.to_string()),
  };
  let sent = content.get(TOKEN_HASH_BYTES..).unwrap_or_default();
  let landed = landed_sha == Some(hex::encode(Sha256::digest(sent)).as_str());
  let mut retired = found;
  if !sent.is_empty() && !landed {
    match found {
      RetiredDocument::Missing => {
        local_store::write_private_atomic(document, sent)?;
        retired = RetiredDocument::Present;
      }
      RetiredDocument::Present => {
        if !holds_upload(document, sent).map_err(|error| error.to_string())? {
          let mut name = std::ffi::OsString::from(SET_ASIDE_PREFIX);
          name.push(document.file_name().ok_or("invalid document copy name")?);
          local_store::write_private_atomic(&document.with_file_name(name), sent)?;
        }
      }
    }
  }
  remove(&path).map_err(|error| error.to_string())?;
  Ok(retired)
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

    upload.keep(b"sent").await.unwrap();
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
    let retire =
      |found, landed| retire_with_document(&source, &recovery, found, landed).unwrap();

    // Stopped once the document had moved.
    local_store::write_private_atomic(&waiting, &content).unwrap();
    local_store::write_private_atomic(&recovery, b"sent").unwrap();
    assert_eq!(
      retire(RetiredDocument::Present, None),
      RetiredDocument::Present
    );
    assert!(!waiting.exists());

    // Stopped once the text had been written out, before the copy went.
    std::fs::remove_file(&recovery).unwrap();
    for found in [RetiredDocument::Missing, RetiredDocument::Present] {
      local_store::write_private_atomic(&waiting, &content).unwrap();
      assert_eq!(retire(found, None), RetiredDocument::Present);
      assert_eq!(std::fs::read(&recovery).unwrap(), b"sent");
      assert!(!waiting.exists());
    }

    // A version already holds it: nothing is set aside.
    std::fs::remove_file(&recovery).unwrap();
    local_store::write_private_atomic(&waiting, &content).unwrap();
    let landed = hex::encode(Sha256::digest(b"sent"));
    assert_eq!(
      retire(RetiredDocument::Missing, Some(&landed)),
      RetiredDocument::Missing
    );
    assert!(!waiting.exists());

    // A complete later save by the editor holds it too.
    let mut archive = zip::ZipWriter::new(Cursor::new(Vec::new()));
    archive
      .start_file(
        "part",
        zip::write::SimpleFileOptions::default()
          .compression_method(zip::CompressionMethod::Stored),
      )
      .unwrap();
    let later = archive.finish().unwrap().into_inner();
    local_store::write_private_atomic(&recovery, &later).unwrap();
    local_store::write_private_atomic(&waiting, &content).unwrap();
    retire(RetiredDocument::Present, None);
    assert_eq!(
      std::fs::read_dir(recovery.parent().unwrap())
        .unwrap()
        .count(),
      1
    );
    assert!(!waiting.exists());
    std::fs::remove_dir_all(folder).unwrap();
  }
}
