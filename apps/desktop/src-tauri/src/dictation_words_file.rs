//! Reading the speaker's custom words from a file they pick, and writing
//! the list to a file they name. The window parses and lays out the words
//! (`@stll/api-contract/dictation-vocabulary`); this side owns the native
//! dialogs and keeps the bytes bounded. Nothing read or written is logged.

use std::path::Path;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Window};
use tauri_plugin_dialog::DialogExt;

use crate::SETTINGS_WINDOW_LABEL as MAIN_WINDOW_LABEL;

/// Far more than any list of words: a member's list holds 100, an
/// organization's export 10,000.
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const EXTENSIONS: &[&str] = &["txt", "csv", "tsv"];

/// Why a file could not be read or written; the window names each.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "reason")]
pub enum WordsFileError {
  TooLarge,
  /// Neither UTF-8 nor UTF-16 text.
  NotText,
  Unreadable,
  Unwritable,
  /// Dictation is not offered here, so there is no list to read into.
  Unavailable,
}

/// The file the speaker picked, or that they closed the picker.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum PickedWordsFile {
  Cancelled,
  Picked { name: String, text: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WordsFileFormat {
  Text,
  Csv,
}

impl WordsFileFormat {
  const fn extension(self) -> &'static str {
    match self {
      Self::Text => "txt",
      Self::Csv => "csv",
    }
  }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveWordsRequest {
  format: WordsFileFormat,
  /// The name the window suggests, in the speaker's language, without an
  /// extension.
  file_name: String,
  text: String,
}

/// The text of a words file: UTF-8, or UTF-16 with its byte order mark as
/// Windows editors save it. A UTF-8 byte order mark stays for the parser.
fn decode(bytes: &[u8]) -> Result<String, WordsFileError> {
  let units = |pairs: &[u8], from: fn([u8; 2]) -> u16| {
    let (pairs, rest) = pairs.as_chunks::<2>();
    if !rest.is_empty() {
      return Err(WordsFileError::NotText);
    }
    String::from_utf16(&pairs.iter().copied().map(from).collect::<Vec<_>>())
      .map_err(|_invalid| WordsFileError::NotText)
  };
  match bytes {
    [0xFF, 0xFE, rest @ ..] => units(rest, u16::from_le_bytes),
    [0xFE, 0xFF, rest @ ..] => units(rest, u16::from_be_bytes),
    _ => String::from_utf8(bytes.to_vec()).map_err(|_invalid| WordsFileError::NotText),
  }
}

fn read(path: &Path) -> Result<String, WordsFileError> {
  let metadata =
    std::fs::metadata(path).map_err(|_error| WordsFileError::Unreadable)?;
  if metadata.len() > MAX_FILE_BYTES {
    return Err(WordsFileError::TooLarge);
  }
  let bytes = std::fs::read(path).map_err(|_error| WordsFileError::Unreadable)?;
  // The file may have grown between the two reads.
  if bytes.len() as u64 > MAX_FILE_BYTES {
    return Err(WordsFileError::TooLarge);
  }
  decode(&bytes)
}

fn require(app: &AppHandle, window: &Window) -> Result<(), WordsFileError> {
  if window.label() == MAIN_WINDOW_LABEL && crate::dictation::available(app) {
    Ok(())
  } else {
    Err(WordsFileError::Unavailable)
  }
}

/// Opens the native picker for a list of words and returns its text.
#[tauri::command]
pub async fn dictation_words_open_file(
  app: AppHandle,
  window: Window,
) -> Result<PickedWordsFile, WordsFileError> {
  require(&app, &window)?;
  let (picked, answer) = tokio::sync::oneshot::channel();
  let mut dialog = app.dialog().file().add_filter("Words", EXTENSIONS);
  if let Some(parent) = app.get_webview_window(MAIN_WINDOW_LABEL) {
    dialog = dialog.set_parent(&parent);
  }
  dialog.pick_file(move |file| {
    if picked.send(file).is_err() {
      tracing::debug!("custom words pick finished after its command ended");
    }
  });
  let Ok(Some(file)) = answer.await else {
    return Ok(PickedWordsFile::Cancelled);
  };
  let path = file
    .into_path()
    .map_err(|_unreadable| WordsFileError::Unreadable)?;
  let name = path
    .file_name()
    .map(|name| name.to_string_lossy().into_owned())
    .unwrap_or_default();
  let text = tauri::async_runtime::spawn_blocking(move || read(&path))
    .await
    .map_err(|_join| WordsFileError::Unreadable)??;
  Ok(PickedWordsFile::Picked { name, text })
}

/// Saves the list where the speaker picks; `false` when they cancel.
#[tauri::command]
pub async fn dictation_words_save_file(
  app: AppHandle,
  window: Window,
  request: SaveWordsRequest,
) -> Result<bool, WordsFileError> {
  require(&app, &window)?;
  if request.text.len() as u64 > MAX_FILE_BYTES {
    return Err(WordsFileError::TooLarge);
  }
  let extension = request.format.extension();
  let (picked, answer) = tokio::sync::oneshot::channel();
  let mut dialog = app
    .dialog()
    .file()
    .set_file_name(format!(
      "{}.{extension}",
      safe_file_name(&request.file_name)
    ))
    .add_filter("Words", &[extension]);
  if let Some(parent) = app.get_webview_window(MAIN_WINDOW_LABEL) {
    dialog = dialog.set_parent(&parent);
  }
  dialog.save_file(move |file| {
    if picked.send(file).is_err() {
      tracing::debug!("custom words save finished after its command ended");
    }
  });
  let Ok(Some(file)) = answer.await else {
    return Ok(false);
  };
  let path = file
    .into_path()
    .map_err(|_unreadable| WordsFileError::Unwritable)?;
  let bytes = request.text.into_bytes();
  tauri::async_runtime::spawn_blocking(move || {
    crate::local_store::write_private_atomic(&path, &bytes)
  })
  .await
  .map_err(|_join| WordsFileError::Unwritable)?
  .map_err(|_error| WordsFileError::Unwritable)?;
  Ok(true)
}

/// The suggested name without path separators or characters file systems
/// refuse.
fn safe_file_name(name: &str) -> String {
  let cleaned: String = name
    .chars()
    .filter(|character| !character.is_control())
    .map(|character| match character {
      '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
      other => other,
    })
    .take(80)
    .collect();
  let cleaned = cleaned.trim().trim_start_matches('.').trim();
  if cleaned.is_empty() {
    "dictation-words".to_string()
  } else {
    cleaned.to_string()
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn utf8_and_both_utf16_byte_orders_read_as_text() {
    assert_eq!(decode("Novák\nKPMG".as_bytes()), Ok("Novák\nKPMG".into()));
    // A UTF-8 byte order mark is the parser's to drop.
    assert_eq!(
      decode("\u{feff}Novák".as_bytes()),
      Ok("\u{feff}Novák".into())
    );
    let le: Vec<u8> = [0xFF, 0xFE]
      .into_iter()
      .chain("Ďuriš".encode_utf16().flat_map(u16::to_le_bytes))
      .collect();
    assert_eq!(decode(&le), Ok("Ďuriš".into()));
    let be: Vec<u8> = [0xFE, 0xFF]
      .into_iter()
      .chain("Ďuriš".encode_utf16().flat_map(u16::to_be_bytes))
      .collect();
    assert_eq!(decode(&be), Ok("Ďuriš".into()));
  }

  #[test]
  fn other_bytes_are_not_text_and_never_an_empty_list() {
    for bytes in [
      &[0xC3, 0x28][..],
      &[0xFF, 0xFE, 0x41][..],
      // An unpaired surrogate.
      &[0xFF, 0xFE, 0x00, 0xD8][..],
    ] {
      assert_eq!(decode(bytes), Err(WordsFileError::NotText), "{bytes:?}");
    }
  }

  #[test]
  fn a_file_past_the_limit_is_refused_before_it_is_read() {
    let dir = crate::harness_archive::tests::TempDir::new();
    let path = dir.path().join("words.txt");
    crate::local_store::write_private_atomic(
      &path,
      &vec![b'a'; usize::try_from(MAX_FILE_BYTES).unwrap() + 1],
    )
    .unwrap();
    assert_eq!(read(&path), Err(WordsFileError::TooLarge));
    assert_eq!(
      read(&dir.path().join("missing.txt")),
      Err(WordsFileError::Unreadable)
    );
  }

  #[test]
  fn errors_reach_the_window_by_name() {
    assert_eq!(
      serde_json::to_value(WordsFileError::NotText).unwrap(),
      serde_json::json!({ "reason": "notText" })
    );
    assert_eq!(
      serde_json::to_value(PickedWordsFile::Picked {
        name: "a.csv".into(),
        text: "term".into()
      })
      .unwrap(),
      serde_json::json!({ "status": "picked", "name": "a.csv", "text": "term" })
    );
  }

  #[test]
  fn a_suggested_name_cannot_leave_the_chosen_folder() {
    assert_eq!(safe_file_name("../Dictation: words"), "-Dictation- words");
    assert_eq!(safe_file_name(" .. "), "dictation-words");
  }
}
