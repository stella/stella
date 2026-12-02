//! Native Activity window metadata gated by the recorder's title consent.

#[derive(Debug, Default, PartialEq, Eq)]
pub struct FocusedWindowDetails {
  pub window_title: Option<String>,
  pub document: Option<String>,
  pub browser_host: Option<String>,
  /// The optional macOS `AXIdentifier` used to detect private browser windows.
  pub window_identifier: Option<String>,
}

pub(crate) type BrowserPagePermission = fn(Option<&str>, Option<&str>) -> bool;

/// A denied capture has no metadata. `None` means the macOS window read failed.
#[cfg_attr(
  target_os = "windows",
  allow(clippy::unnecessary_wraps, reason = "macOS can fail the window read")
)]
pub fn capture_activity_window(
  process_id: i64,
  titles_allowed: bool,
  read_document_metadata: bool,
  browser_allows_page: Option<BrowserPagePermission>,
) -> Option<FocusedWindowDetails> {
  if !titles_allowed {
    return Some(FocusedWindowDetails::default());
  }
  #[cfg(target_os = "macos")]
  {
    let Ok(pid) = i32::try_from(process_id) else {
      return Some(FocusedWindowDetails::default());
    };
    crate::focused_window_details(pid, read_document_metadata, browser_allows_page)
  }
  #[cfg(target_os = "windows")]
  {
    let Some(caption) = u32::try_from(process_id)
      .ok()
      .and_then(crate::focused_window_title)
    else {
      return Some(FocusedWindowDetails::default());
    };
    let browser_host = (read_document_metadata
      && browser_allows_page.is_some_and(|allows| allows(Some(&caption.title), None)))
    .then(|| caption.browser_host())
    .flatten();
    Some(FocusedWindowDetails {
      window_title: Some(caption.title),
      browser_host,
      ..FocusedWindowDetails::default()
    })
  }
}
