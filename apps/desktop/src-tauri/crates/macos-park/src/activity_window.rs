//! Native Activity window metadata gated by the recorder's title consent.

#[derive(Debug, Default, PartialEq, Eq)]
pub struct FocusedWindowDetails {
  pub window_title: Option<String>,
  pub document: Option<String>,
  pub browser_host: Option<String>,
}

/// A denied capture has no metadata. `None` means the macOS window read failed.
/// `allows_metadata` sees the raw title and, for a macOS browser, the window
/// identifier, and decides whether the document or page is read.
#[cfg_attr(
  target_os = "windows",
  allow(clippy::unnecessary_wraps, reason = "macOS can fail the window read")
)]
pub fn capture_activity_window(
  process_id: i64,
  titles_allowed: bool,
  is_browser: bool,
  allows_metadata: impl FnOnce(Option<&str>, Option<&str>) -> bool,
) -> Option<FocusedWindowDetails> {
  if !titles_allowed {
    return Some(FocusedWindowDetails::default());
  }
  #[cfg(target_os = "macos")]
  {
    let Ok(pid) = i32::try_from(process_id) else {
      return Some(FocusedWindowDetails::default());
    };
    crate::focused_window_details(pid, is_browser, allows_metadata)
  }
  #[cfg(target_os = "windows")]
  {
    let Some(caption) = u32::try_from(process_id)
      .ok()
      .and_then(crate::focused_window_title)
    else {
      return Some(FocusedWindowDetails::default());
    };
    // A Windows window has no identifier that names a private window, and
    // UI Automation gives top-level browser windows none: the caption is all
    // there is. The caller sees it even when no page is read.
    let title = Some(caption.title.as_str());
    let browser_host = (allows_metadata(title, None) && is_browser)
      .then(|| caption.browser_host())
      .flatten();
    Some(FocusedWindowDetails {
      window_title: Some(caption.title),
      browser_host,
      ..FocusedWindowDetails::default()
    })
  }
}
