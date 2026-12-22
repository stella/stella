//! Runs the system's own recognition on rendered Czech and Slovak text.
#![cfg(target_os = "macos")]

use stella_desktop_image_text::{LanguageSupport, read_image_text};

#[test]
fn czech_text_keeps_its_lines_and_accents() {
  let read = read_image_text(include_bytes!("fixtures/czech.png"), "cs").unwrap();
  assert_eq!(read.language, LanguageSupport::Available);
  let lines: Vec<_> = read.text.lines().collect();
  assert_eq!(lines.len(), 2, "{}", read.text);
  assert!(lines[0].contains("18 500 Kč"), "{}", read.text);
  assert!(lines[1].contains("řízení podal odvolání"), "{}", read.text);
}

#[test]
fn slovak_text_has_no_detached_carons() {
  let read = read_image_text(include_bytes!("fixtures/slovak.png"), "sk").unwrap();
  assert!(read.text.contains("podľa"), "{}", read.text);
  assert!(!read.text.contains('\''), "{}", read.text);
}

#[test]
fn bytes_that_are_no_picture_are_an_error() {
  assert!(read_image_text(b"not a picture", "cs").is_err());
}
