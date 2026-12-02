//! Native Activity window metadata gated by the recorder's title consent.

#[derive(Debug, Default, PartialEq, Eq)]
pub struct FocusedWindowDetails {
  pub window_title: Option<String>,
  pub document: Option<String>,
  /// The optional macOS `AXIdentifier` used to detect private browser windows.
  pub window_identifier: Option<String>,
}

/// A denied capture has no metadata. `None` means the macOS window read failed.
#[cfg_attr(
  target_os = "windows",
  allow(clippy::unnecessary_wraps, reason = "macOS can fail the window read")
)]
pub fn capture_activity_window(
  process_id: i64,
  titles_allowed: bool,
  include_identifier: bool,
) -> Option<FocusedWindowDetails> {
  if !titles_allowed {
    return Some(FocusedWindowDetails::default());
  }
  #[cfg(target_os = "macos")]
  {
    let Ok(pid) = i32::try_from(process_id) else {
      return Some(FocusedWindowDetails::default());
    };
    crate::focused_window_details(pid, include_identifier)
  }
  #[cfg(target_os = "windows")]
  {
    let _ = include_identifier;
    Some(FocusedWindowDetails {
      window_title: u32::try_from(process_id)
        .ok()
        .and_then(crate::focused_window_title),
      ..FocusedWindowDetails::default()
    })
  }
}
