//! Learning from the speaker's own edits: off unless the speaker turns it on
//! (in setup or Settings), and never where the organization turned it off
//! (`managed_policy::DISABLE_DICTATION_LEARN_FROM_EDITS`).
//!
//! When it is on, the field a dictation was just typed into is read again,
//! through Accessibility on a Mac or UI Automation on Windows, for at most
//! `WATCH_WINDOW` and only while that field keeps keyboard focus: never a
//! password field, never stella's own windows, and never a field longer than
//! `MAX_FIELD_UTF16_UNITS`. What the speaker did to the dictated words then
//! teaches stella (`dictation_learned::learn_from_edits`): a word or short
//! phrase replaced by a close spelling of it, seen twice the same way,
//! becomes a fix. The text read stays in this process's memory until the
//! watch ends, and is never logged or sent; only the learned words are kept
//! and synced, like a fix the speaker teaches.

#![cfg_attr(
  not(dictation),
  allow(
    dead_code,
    reason = "only builds with the speech engine type dictations"
  )
)]

use std::{
  sync::atomic::{AtomicU64, Ordering},
  time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::dictation_corrections::DictatedSpan;

pub const PREFERENCE_FILE_NAME: &str = "dictation-learn-from-edits";
/// The field is read for this long after a dictation at most; the windows
/// that offer the choice say so.
pub const WATCH_SECONDS: u64 = 30;
const WATCH_WINDOW: Duration = Duration::from_secs(WATCH_SECONDS);
/// How long the typed text may take to show in the field.
const SETTLE_WINDOW: Duration = Duration::from_secs(2);
const READ_INTERVAL: Duration = Duration::from_millis(500);
/// A longer field is not read: a document, not a message.
const MAX_FIELD_UTF16_UNITS: usize = 8_192;

/// Whether this computer can read the field a dictation went into.
pub const SUPPORTED: bool = cfg!(dictation);

/// The speaker's choice, stored on this computer.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LearnFromEdits {
  #[default]
  Off,
  On,
}

const STORED_ON: &str = "on";
const STORED_OFF: &str = "off";

impl LearnFromEdits {
  /// Off unless stored as on.
  pub fn parse(stored: Option<&str>) -> Self {
    match stored {
      Some(STORED_ON) => Self::On,
      _ => Self::Off,
    }
  }

  pub const fn stored(self) -> &'static str {
    match self {
      Self::Off => STORED_OFF,
      Self::On => STORED_ON,
    }
  }
}

/// What setup and Settings show.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LearnFromEditsState {
  Off,
  On,
  /// The organization turned it off; the speaker's choice is kept.
  TurnedOffByOrganization,
  /// This computer cannot read the field a dictation went into.
  Unsupported,
}

impl LearnFromEditsState {
  pub const fn of(choice: LearnFromEdits, turned_off_by_organization: bool) -> Self {
    if !SUPPORTED {
      return Self::Unsupported;
    }
    if turned_off_by_organization {
      return Self::TurnedOffByOrganization;
    }
    match choice {
      LearnFromEdits::Off => Self::Off,
      LearnFromEdits::On => Self::On,
    }
  }
}

/// Counts watches started, so a new dictation, or turning learning off,
/// ends the one before.
static LATEST_WATCH: AtomicU64 = AtomicU64::new(0);

/// Ends the watch under way, if any, without learning from it.
pub fn stop() {
  LATEST_WATCH.fetch_add(1, Ordering::SeqCst);
}

/// The field's text right after the dictation showed in it.
struct Settled {
  text: String,
  start: usize,
  end: usize,
}

/// Where `typed` sits in `field`, when it is there exactly once.
fn locate(field: &str, typed: &str) -> Option<(usize, usize)> {
  let typed = typed.trim();
  if typed.is_empty() {
    return None;
  }
  let mut found = field.match_indices(typed).map(|(start, _)| start);
  let start = found.next()?;
  found
    .next()
    .is_none()
    .then_some((start, start + typed.len()))
}

/// What the watch saw of the field after the dictation showed in it.
struct Watched {
  settled: Settled,
  /// The last read, until a second read finds the same text.
  pending: Option<String>,
  /// The last text two reads in a row found: an edit still being typed
  /// never counts.
  stable: Option<String>,
}

impl Watched {
  /// The read that found the dictation is the first of two.
  fn new(settled: Settled) -> Self {
    Self {
      pending: Some(settled.text.clone()),
      settled,
      stable: None,
    }
  }

  /// One more read. A text without what stood around the dictation, as an
  /// emptied field once a message is sent, says nothing about the
  /// dictated words and is passed over.
  fn read(&mut self, text: String) {
    let before = &self.settled.text[..self.settled.start];
    let after = &self.settled.text[self.settled.end..];
    let framed = text.len() >= before.len() + after.len()
      && text.starts_with(before)
      && text.ends_with(after);
    if !framed {
      self.pending = None;
      return;
    }
    if self.pending.as_deref() == Some(text.as_str()) {
      self.stable = Some(text);
    } else {
      self.pending = Some(text);
    }
  }

  fn span(&self) -> DictatedSpan<'_> {
    DictatedSpan {
      text: &self.settled.text,
      start: self.settled.start,
      end: self.settled.end,
    }
  }
}

/// One read of the watched field.
enum Read {
  Text(String),
  /// Focus left the field, it turned into a password field, or it grew
  /// beyond what is read: the watch ends.
  Ended,
}

/// The reads of one field, through the platform's accessibility API.
trait Field {
  fn read(&self) -> Read;
}

/// Watches the field `typed` just went into, in the app of `process_id`,
/// when the speaker turned learning on; returns at once.
pub fn after_typing(app: &AppHandle, typed: &str, process_id: i64) {
  if !watching(app) {
    return;
  }
  // stella's own windows are never read.
  if u32::try_from(process_id).ok() == Some(std::process::id()) {
    return;
  }
  let generation = LATEST_WATCH.fetch_add(1, Ordering::SeqCst) + 1;
  let app = app.clone();
  let typed = typed.to_string();
  let spawned = std::thread::Builder::new()
    .name("dictation-edits".to_string())
    .spawn(move || {
      // The platform's handles stay on this thread, which made them.
      let Some(field) = platform_field(process_id) else {
        return;
      };
      let current = || LATEST_WATCH.load(Ordering::SeqCst) == generation;
      let Some(watched) = watch(&field, &typed, current, std::thread::sleep) else {
        return;
      };
      let Some(stable) = watched.stable.as_deref() else {
        return;
      };
      if !current() || !watching(&app) {
        return;
      }
      if crate::dictation_learned::learn_from_edits(&app, &watched.span(), stable)
        .is_err()
      {
        tracing::info!("dictation edits: what was learned could not be kept");
      }
    });
  if let Err(error) = spawned {
    tracing::warn!(%error, "dictation edits could not be watched");
  }
}

/// Reads `field` until the watch ends: first until `typed` shows in it,
/// then for `WATCH_WINDOW`, while `current` holds. `None` when `typed`
/// never showed, exactly once, within `SETTLE_WINDOW`.
fn watch(
  field: &impl Field,
  typed: &str,
  current: impl Fn() -> bool,
  mut pause: impl FnMut(Duration),
) -> Option<Watched> {
  let mut waited = Duration::ZERO;
  let settled = loop {
    pause(READ_INTERVAL);
    waited += READ_INTERVAL;
    if !current() {
      return None;
    }
    match field.read() {
      Read::Text(text) => {
        if let Some((start, end)) = locate(&text, typed) {
          break Settled { text, start, end };
        }
      }
      Read::Ended => return None,
    }
    if waited >= SETTLE_WINDOW {
      return None;
    }
  };
  let mut watched = Watched::new(settled);
  let ends = Instant::now() + WATCH_WINDOW;
  let mut reads = WATCH_WINDOW.as_millis() / READ_INTERVAL.as_millis();
  // Bounded twice: by the clock, and by the reads that fit in the window
  // when pauses take no time.
  while reads > 0 && Instant::now() < ends && current() {
    reads -= 1;
    pause(READ_INTERVAL);
    match field.read() {
      Read::Text(text) => watched.read(text),
      Read::Ended => break,
    }
  }
  Some(watched)
}

/// Whether a dictation's field is watched now.
fn watching(app: &AppHandle) -> bool {
  crate::dictation::learn_from_edits(app) == LearnFromEditsState::On
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
struct PlatformField(stella_desktop_macos::WatchedField);

#[cfg(any(target_os = "macos", target_os = "windows"))]
impl Field for PlatformField {
  fn read(&self) -> Read {
    match self.0.read(MAX_FIELD_UTF16_UNITS) {
      stella_desktop_macos::FieldRead::Text(text) => Read::Text(text),
      stella_desktop_macos::FieldRead::FocusLeft
      | stella_desktop_macos::FieldRead::NotRead => Read::Ended,
    }
  }
}

#[cfg(target_os = "macos")]
fn platform_field(process_id: i64) -> Option<PlatformField> {
  let process_id = i32::try_from(process_id).ok()?;
  stella_desktop_macos::watch_focused_field(process_id).map(PlatformField)
}

#[cfg(target_os = "windows")]
fn platform_field(process_id: i64) -> Option<PlatformField> {
  let process_id = u32::try_from(process_id).ok()?;
  stella_desktop_macos::watch_focused_field(process_id).map(PlatformField)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
struct PlatformField;

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
impl Field for PlatformField {
  fn read(&self) -> Read {
    Read::Ended
  }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
const fn platform_field(_process_id: i64) -> Option<PlatformField> {
  None
}

#[cfg(test)]
mod tests {
  use std::{cell::RefCell, collections::VecDeque};

  use super::*;

  /// A field whose reads come from a list; the watch ends after the last.
  struct Scripted(RefCell<VecDeque<Read>>);

  impl Scripted {
    fn new(texts: &[&str]) -> Self {
      Self(RefCell::new(
        texts
          .iter()
          .map(|text| Read::Text((*text).to_string()))
          .collect(),
      ))
    }
  }

  impl Field for Scripted {
    fn read(&self) -> Read {
      self.0.borrow_mut().pop_front().unwrap_or(Read::Ended)
    }
  }

  fn watched(texts: &[&str], typed: &str) -> Option<Watched> {
    watch(&Scripted::new(texts), typed, || true, |_| {})
  }

  #[test]
  fn the_choice_is_off_unless_stored_as_on() {
    assert_eq!(LearnFromEdits::parse(None), LearnFromEdits::Off);
    assert_eq!(LearnFromEdits::parse(Some("yes")), LearnFromEdits::Off);
    for choice in [LearnFromEdits::Off, LearnFromEdits::On] {
      assert_eq!(LearnFromEdits::parse(Some(choice.stored())), choice);
    }
    assert_eq!(LearnFromEdits::default(), LearnFromEdits::Off);
  }

  #[test]
  fn the_organization_wins_over_the_speakers_choice() {
    for choice in [LearnFromEdits::Off, LearnFromEdits::On] {
      let state = LearnFromEditsState::of(choice, true);
      assert!(matches!(
        state,
        LearnFromEditsState::TurnedOffByOrganization | LearnFromEditsState::Unsupported
      ));
    }
    if SUPPORTED {
      assert_eq!(
        LearnFromEditsState::of(LearnFromEdits::On, false),
        LearnFromEditsState::On
      );
    }
  }

  #[test]
  fn the_state_reads_in_the_shape_the_windows_take() {
    assert_eq!(
      serde_json::to_value(LearnFromEditsState::TurnedOffByOrganization).unwrap(),
      serde_json::json!("turnedOffByOrganization")
    );
    assert_eq!(
      serde_json::from_value::<LearnFromEdits>(serde_json::json!("on")).unwrap(),
      LearnFromEdits::On
    );
  }

  #[test]
  fn the_dictation_is_found_only_when_it_shows_once() {
    assert_eq!(
      locate("Ahoj. Pošli to Novakovi.", " Pošli to Novakovi."),
      Some((6, 25))
    );
    assert_eq!(locate("ano ano", "ano"), None);
    assert_eq!(locate("nic", "jinak"), None);
    assert_eq!(locate("cokoli", "  "), None);
  }

  #[test]
  fn an_edit_counts_once_two_reads_find_it() {
    let watched = watched(
      &[
        "Pošli to Novakovi.",
        "Pošli to Novkovi.",
        "Pošli to Novákovi.",
        "Pošli to Novákovi.",
      ],
      "Pošli to Novakovi.",
    )
    .unwrap();
    assert_eq!(watched.stable.as_deref(), Some("Pošli to Novákovi."));
    let span = watched.span();
    assert_eq!(&span.text[span.start..span.end], "Pošli to Novakovi.");
  }

  #[test]
  fn an_edit_still_being_typed_never_counts() {
    let watched = watched(
      &["Pošli to Novakovi.", "Pošli to Novakovi.", "Pošli to Nov."],
      "Pošli to Novakovi.",
    )
    .unwrap();
    assert_eq!(watched.stable.as_deref(), Some("Pošli to Novakovi."));
  }

  #[test]
  fn an_emptied_field_keeps_the_text_before_it() {
    let watched = watched(
      &[
        "Ahoj, pošli to Novakovi",
        "Ahoj, pošli to Novákovi",
        "Ahoj, pošli to Novákovi",
        "",
        "",
      ],
      "pošli to Novakovi",
    )
    .unwrap();
    assert_eq!(watched.stable.as_deref(), Some("Ahoj, pošli to Novákovi"));
  }

  #[test]
  fn text_typed_after_the_dictation_keeps_the_frame() {
    let watched = watched(
      &[
        "Ahoj, pošli to",
        "Ahoj, pošli to zítra",
        "Ahoj, pošli to zítra",
      ],
      "pošli to",
    )
    .unwrap();
    assert_eq!(watched.stable.as_deref(), Some("Ahoj, pošli to zítra"));
  }

  #[test]
  fn a_dictation_that_never_shows_is_not_watched() {
    assert!(watched(&["něco jiného"; 10], "Pošli to").is_none());
    assert!(watched(&[], "Pošli to").is_none());
  }

  #[test]
  fn the_watch_is_bounded_however_fast_the_reads_come() {
    let reads = vec!["Pošli to"; 10_000];
    let field = Scripted::new(&reads);
    let watched = watch(&field, "Pošli to", || true, |_| {}).unwrap();
    assert_eq!(watched.stable.as_deref(), Some("Pošli to"));
    let left = field.0.borrow().len();
    let limit =
      usize::try_from(WATCH_WINDOW.as_millis() / READ_INTERVAL.as_millis()).unwrap();
    assert_eq!(reads.len() - left, limit + 1);
  }

  #[test]
  fn a_newer_watch_ends_this_one() {
    let field = Scripted::new(&["Pošli to"; 20]);
    let reads = std::cell::Cell::new(0);
    let watched = watch(
      &field,
      "Pošli to",
      || {
        reads.set(reads.get() + 1);
        reads.get() <= 3
      },
      |_| {},
    )
    .unwrap();
    assert_eq!(watched.stable.as_deref(), Some("Pošli to"));
    assert_eq!(field.0.borrow().len(), 17);
  }
}
