//! Which app a dictation types into. The target is read when the shortcut is
//! pressed and again right before typing; when focus moved to another app,
//! process or window in between (transcription and cleanup take a moment),
//! or focus cannot be read again, nothing is typed, so a dictation never
//! lands in a window the speaker did not choose. Only identity is read: the
//! app, its process and the number of its focused window (the foreground
//! window on Windows, the frontmost normal window of the frontmost app on
//! macOS), never window titles or contents; `dictation_context` reads those
//! only when the speaker shares them with cleanup.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine read focus")
)]

use tauri::AppHandle;

/// The focused app: identifier (bundle identifier on macOS, executable on
/// Windows), display name, process and window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FocusTarget {
  pub identifier: Option<String>,
  pub name: String,
  #[cfg(target_os = "macos")]
  bundle_path: Option<String>,
  process_id: i64,
  window: Option<isize>,
}

impl FocusTarget {
  /// The focused app's process, for the opt-in context reads in
  /// `dictation_context`.
  pub const fn process_id(&self) -> i64 {
    self.process_id
  }

  /// Use the same app identity that delivery checks, even if another
  /// process comes to the front while the preview is loading.
  #[cfg(any(target_os = "macos", target_os = "windows"))]
  pub fn source_app(&self) -> Option<crate::foreground_app::ForegroundApp> {
    Some(crate::foreground_app::ForegroundApp {
      identifier: self.identifier.clone(),
      name: self.name.clone(),
      process_id: self.process_id.try_into().ok()?,
      #[cfg(target_os = "macos")]
      bundle_path: self.bundle_path.clone(),
    })
  }

  /// A target as focus reads it, for other modules' tests.
  #[cfg(test)]
  pub(crate) fn for_tests(
    identifier: &str,
    process_id: i64,
    window: Option<isize>,
  ) -> Self {
    Self {
      identifier: Some(identifier.to_string()),
      name: identifier.to_string(),
      #[cfg(target_os = "macos")]
      bundle_path: None,
      process_id,
      window,
    }
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Insertion {
  Allowed,
  /// Another app, process or window has focus now.
  FocusMoved,
  /// Focus was read at the press but cannot be read now, so whether it moved
  /// is unknown.
  FocusUnconfirmed,
}

/// What differs between the focus at the press and the focus now, the
/// broadest difference first, for the local log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Moved {
  /// Another app.
  App,
  /// The same app, another process of it.
  Process,
  /// The same process, another of its windows in front, or none.
  Window,
}

pub fn moved(pressed: &FocusTarget, now: &FocusTarget) -> Option<Moved> {
  if pressed.identifier != now.identifier {
    Some(Moved::App)
  } else if pressed.process_id != now.process_id {
    Some(Moved::Process)
  } else if pressed.window != now.window {
    Some(Moved::Window)
  } else {
    None
  }
}

/// Whether text may go to the app focused now. Without a target read at the
/// press there is nothing to compare, and typing goes ahead as plain text
/// (`dictation_format` gives an unread app no formatting keystrokes); once a
/// target was read, a focus that cannot be read again types nothing.
pub fn insertion(
  pressed: Option<&FocusTarget>,
  now: Option<&FocusTarget>,
) -> Insertion {
  match (pressed, now) {
    (None, _) => Insertion::Allowed,
    (Some(pressed), Some(now)) if pressed == now => Insertion::Allowed,
    (Some(_), Some(_)) => Insertion::FocusMoved,
    (Some(_), None) => Insertion::FocusUnconfirmed,
  }
}

/// Whether keyboard focus in `target` is a password field: nothing is
/// recorded for one or typed into one. False when it cannot be read; on
/// Windows only classic edit controls say.
pub fn in_password_field(target: Option<&FocusTarget>) -> bool {
  let Some(target) = target else {
    return false;
  };
  #[cfg(target_os = "macos")]
  {
    i32::try_from(target.process_id)
      .is_ok_and(stella_desktop_macos::focused_field_is_secure)
  }
  #[cfg(target_os = "windows")]
  {
    u32::try_from(target.process_id)
      .is_ok_and(stella_desktop_macos::focused_field_is_secure)
  }
  #[cfg(not(any(target_os = "macos", target_os = "windows")))]
  {
    let _ = target;
    false
  }
}

#[cfg(target_os = "macos")]
pub fn current(app: &AppHandle) -> Option<FocusTarget> {
  let foreground = crate::foreground_app::current(app)?;
  // Window numbers come from the window server and need no permission; an
  // app without an on-screen window reads as none both times.
  let window = stella_desktop_macos::frontmost_window_number(foreground.process_id)
    .and_then(|number| isize::try_from(number).ok());
  Some(FocusTarget {
    identifier: foreground.identifier,
    name: foreground.name,
    bundle_path: foreground.bundle_path,
    process_id: i64::from(foreground.process_id),
    window,
  })
}

#[cfg(target_os = "windows")]
pub fn current(app: &AppHandle) -> Option<FocusTarget> {
  use winsafe::HWND;

  let window = HWND::GetForegroundWindow()?;
  let foreground = crate::foreground_app::current(app)?;
  let (_, process_id) = window.GetWindowThreadProcessId();
  // The app lookup reads the foreground window again; a different process
  // means focus moved between the two reads.
  if process_id != foreground.process_id {
    return None;
  }
  Some(FocusTarget {
    identifier: foreground.identifier,
    name: foreground.name,
    process_id: i64::from(process_id),
    window: Some(window.ptr() as isize),
  })
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn current(_app: &AppHandle) -> Option<FocusTarget> {
  None
}

#[cfg(test)]
mod tests {
  use super::*;

  fn target(identifier: &str, process_id: i64, window: Option<isize>) -> FocusTarget {
    FocusTarget {
      identifier: Some(identifier.to_string()),
      name: identifier.to_string(),
      #[cfg(target_os = "macos")]
      bundle_path: None,
      process_id,
      window,
    }
  }

  #[test]
  fn the_app_focused_at_the_press_still_receives_the_text() {
    let word = target("com.microsoft.word", 41, None);
    assert_eq!(
      insertion(Some(&word), Some(&word.clone())),
      Insertion::Allowed
    );
  }

  #[test]
  fn another_app_another_process_or_another_window_gets_nothing() {
    let pressed = target("winword.exe", 41, Some(7));
    for now in [
      target("slack.exe", 41, Some(7)),
      target("winword.exe", 42, Some(7)),
      target("winword.exe", 41, Some(8)),
    ] {
      assert_eq!(
        insertion(Some(&pressed), Some(&now)),
        Insertion::FocusMoved,
        "{now:?}"
      );
    }
  }

  #[test]
  fn the_log_names_the_broadest_difference_in_focus() {
    let pressed = target("com.microsoft.word", 41, Some(7));
    assert_eq!(moved(&pressed, &pressed.clone()), None);
    assert_eq!(
      moved(&pressed, &target("com.tinyspeck.slackmacgap", 52, Some(9))),
      Some(Moved::App)
    );
    assert_eq!(
      moved(&pressed, &target("com.microsoft.word", 42, Some(7))),
      Some(Moved::Process)
    );
    assert_eq!(
      moved(&pressed, &target("com.microsoft.word", 41, None)),
      Some(Moved::Window)
    );
  }

  #[test]
  fn a_focus_that_cannot_be_read_again_is_unconfirmed_not_moved() {
    let pressed = target("com.apple.mail", 3, Some(12));
    assert_eq!(insertion(Some(&pressed), None), Insertion::FocusUnconfirmed);
  }

  #[test]
  fn without_a_target_at_the_press_typing_goes_ahead_as_before() {
    assert_eq!(insertion(None, None), Insertion::Allowed);
    assert_eq!(
      insertion(None, Some(&target("com.apple.mail", 3, None))),
      Insertion::Allowed
    );
  }
}
