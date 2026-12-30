//! Types the last dictation again into the field that has focus now, from
//! its own shortcut or the tray. The text stays only in this process's
//! memory, and only while clipboard history holds that dictation: one that
//! history did not keep (history paused or turned off by the organization,
//! an app left out of it, a password field) is never remembered, and
//! deleting it from history, clearing or pausing history forgets it here
//! too. Typing it again passes the guards a dictation passes: never into a
//! password field, never while a shortcut key is still held, and never into
//! another app than the one focused when it was asked for.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine type text")
)]

use std::time::{Duration, Instant};

use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};

use crate::dictation_format::Segment;

/// Maximum lifetime of a temporary in-memory `LastDictation` kept when
/// clipboard history is off and a mid-dictation replacement + guard refusal
/// leaves remaining runs nowhere else.
pub const TEMPORARY_RETENTION: Duration = Duration::from_secs(10 * 60);

/// The tray menu closes and focus settles back on the app under it before
/// focus is read.
pub const TRAY_SETTLE: Duration = Duration::from_millis(250);

/// Option+Shift+V on a Mac. Elsewhere Control+Alt+Shift+V: Windows reads
/// Control+Alt as AltGr, and AltGr+V types `@` on Czech, Slovak and
/// Hungarian keyboards.
#[cfg(target_os = "macos")]
pub fn shortcut() -> Shortcut {
  Shortcut::new(Some(Modifiers::ALT.union(Modifiers::SHIFT)), Code::KeyV)
}

#[cfg(not(target_os = "macos"))]
pub fn shortcut() -> Shortcut {
  Shortcut::new(
    Some(
      Modifiers::CONTROL
        .union(Modifiers::ALT)
        .union(Modifiers::SHIFT),
    ),
    Code::KeyV,
  )
}

/// What asked for the last dictation again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Request {
  Shortcut,
  Tray,
}

/// Where a remembered `LastDictation` lives.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LastSource<T = Instant> {
  /// Its clipboard history item: once history no longer holds it, it is
  /// not typed again.
  History(String),
  /// Temporary in-memory copy kept only when clipboard history was off,
  /// another copy replaced the board mid-dictation, and a non-password guard
  /// refused typing. Dropped on next dictation start, quit, screen lock, or
  /// after `TEMPORARY_RETENTION`.
  Temporary { generation: u64, expires_at: T },
}

/// The last dictation kept in memory for typing again.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LastDictation<T = Instant> {
  pub source: LastSource<T>,
  pub transcript: String,
  pub cleaned: Option<Vec<Segment>>,
}

/// Whether `last` satisfies a retype request for `requested` generation
/// (`None` for tray/shortcut; `Some(gen)` for a notice button click).
pub fn matches_retype_generation<T>(
  last: &LastDictation<T>,
  requested: Option<u64>,
) -> bool {
  match requested {
    None => true,
    Some(expected) => matches!(
      last.source,
      LastSource::Temporary { generation, .. } if generation == expected
    ),
  }
}

/// Whether a temporary in-memory dictation must be dropped now.
pub fn should_drop_temporary<T: Copy + Ord>(
  source: &LastSource<T>,
  now: T,
  screen_locked: bool,
) -> bool {
  match source {
    LastSource::History(_) => false,
    LastSource::Temporary { expires_at, .. } => screen_locked || now >= *expires_at,
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::clipboard_shortcut::{self, ShortcutKeys};

  #[test]
  fn the_shortcut_passes_the_shortcut_rules_and_clashes_with_no_other_stella_shortcut()
  {
    let keys = ShortcutKeys::of(&shortcut());
    assert_eq!(clipboard_shortcut::validate(&keys), Ok(shortcut()));
    assert_ne!(shortcut(), clipboard_shortcut::default_shortcut());
    assert_ne!(shortcut(), crate::dictation::shortcut());
  }

  #[test]
  fn temporary_last_dictation_drops_on_lock_and_expiry_only() {
    let temp = LastSource::Temporary {
      generation: 1,
      expires_at: TEMPORARY_RETENTION,
    };
    assert!(!should_drop_temporary(&temp, Duration::ZERO, false));
    assert!(!should_drop_temporary(
      &temp,
      TEMPORARY_RETENTION - Duration::from_secs(1),
      false
    ));
    assert!(should_drop_temporary(&temp, TEMPORARY_RETENTION, false));
    assert!(should_drop_temporary(&temp, Duration::ZERO, true));

    let history = LastSource::History("clip-1".to_owned());
    assert!(!should_drop_temporary(&history, TEMPORARY_RETENTION, true));

    // Generation matching: click for 1 never types dictation 2 (memory or history).
    let temp1 = LastDictation {
      source: LastSource::Temporary {
        generation: 1,
        expires_at: TEMPORARY_RETENTION,
      },
      transcript: "one".into(),
      cleaned: None,
    };
    let temp2 = LastDictation {
      source: LastSource::Temporary {
        generation: 2,
        expires_at: TEMPORARY_RETENTION,
      },
      transcript: "two".into(),
      cleaned: None,
    };
    let hist2 = LastDictation {
      source: LastSource::<Duration>::History("clip-2".into()),
      transcript: "two".into(),
      cleaned: None,
    };
    assert!(matches_retype_generation(&temp1, Some(1)));
    assert!(!matches_retype_generation(&temp2, Some(1)));
    assert!(!matches_retype_generation(&hist2, Some(1)));
    // Tray and shortcut pass None and match any active LastDictation.
    assert!(matches_retype_generation(&temp2, None));
    assert!(matches_retype_generation(&hist2, None));
  }

  #[test]
  fn the_shortcut_is_never_altgr_with_a_letter() {
    let mods = shortcut().mods;
    let altgr = Modifiers::CONTROL.union(Modifiers::ALT);
    assert!(
      cfg!(target_os = "macos") || mods != altgr,
      "Control+Alt+V is AltGr+V, which types a character on many layouts"
    );
  }
}
