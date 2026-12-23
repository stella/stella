//! The exact bytes of a document save whose reply has not arrived.
//!
//! The server stores a save and replaces the session token in one step, so
//! after a lost reply only the same bytes under the same token learn the new
//! one. The document itself may already hold newer edits by then, so a private
//! copy of what was sent waits beside it, across restarts, until the server
//! answers.

use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::local_store;

const FILE_NAME: &str = ".stella-unanswered-upload";
const TOKEN_HASH_BYTES: usize = 32;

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

  pub fn discard(&self) {
    match local_store::remove_private(&self.path) {
      Ok(()) => {}
      Err(error) if error.kind() == ErrorKind::NotFound => {}
      Err(error) => tracing::warn!(%error, "failed to remove a settled upload copy"),
    }
  }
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
    moved_on.discard();
    assert!(!restarted.is_waiting().await);
    assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0);
    std::fs::remove_dir_all(folder).unwrap();
  }
}
