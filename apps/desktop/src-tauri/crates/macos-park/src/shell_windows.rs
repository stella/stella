//! Windows shell windows that hold the foreground only for a moment.
//!
//! Ported from screenpipe's crates/screenpipe-a11y/src/platform/windows.rs at commit 892199f7 (MIT, see NOTICE).
//!
//! From Windows 11 24H2, a click in any app can briefly hand the foreground
//! to a text-input or taskbar window that Explorer owns. Such a window is
//! not an app the user switched to: the app in use before it still is.

/// Window classes of those shell windows, matched exactly.
const TRANSIENT_SHELL_WINDOW_CLASSES: &[&str] = &[
  // Text input (IME) windows that take the foreground on a click.
  "MSCTFIME UI",
  "CiceroUIWndFrame",
  // The taskbar, while one of its buttons is clicked.
  "Shell_TrayWnd",
  "tooltips_class32",
  // The notification area's overflow popup.
  "TopLevelWindowForOverflowXamlIsland",
];

/// Whether a foreground window of class `class` is a passing shell window.
pub fn is_transient_shell_window_class(class: &str) -> bool {
  TRANSIENT_SHELL_WINDOW_CLASSES.contains(&class)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn shell_windows_that_take_a_click_are_passing() {
    for class in [
      "MSCTFIME UI",
      "CiceroUIWndFrame",
      "Shell_TrayWnd",
      "tooltips_class32",
      "TopLevelWindowForOverflowXamlIsland",
    ] {
      assert!(is_transient_shell_window_class(class), "{class}");
    }
  }

  #[test]
  fn app_windows_and_near_misses_are_not_passing() {
    for class in [
      "OpusApp",
      "Chrome_WidgetWin_1",
      "CabinetWClass",
      "msctfime ui",
      "Shell_TrayWnd ",
      "",
    ] {
      assert!(!is_transient_shell_window_class(class), "{class}");
    }
  }
}
