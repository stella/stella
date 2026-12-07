//! Native Activity window metadata gated by the recorder's title consent.

#[derive(Debug, Default, PartialEq, Eq)]
pub struct FocusedWindowDetails {
  pub window_title: Option<String>,
  pub document: Option<String>,
  pub browser_host: Option<String>,
}

/// What a focused window says about itself, read before its document or page.
#[derive(Debug, Clone, Copy, Default)]
pub struct WindowSignals<'a> {
  /// The raw caption.
  pub title: Option<&'a str>,
  /// A macOS browser window's `AXIdentifier`, where Arc names its private
  /// windows. Windows has no such identifier.
  pub identifier: Option<&'a str>,
  /// For a browser window, the labels of its own controls: toolbar buttons
  /// (where Chrome puts its incognito badge), static text outside the page
  /// (Safari's Private pill) and the address field's description. Empty
  /// when none could be read within the bounds. `None` when the window is
  /// not a browser's and so was not read.
  pub chrome_labels: Option<&'a [String]>,
}

/// A denied capture has no metadata. `None` means the macOS window read failed.
/// `allows_metadata` sees what the window says about itself and decides
/// whether the document or page is read.
#[cfg_attr(
  target_os = "windows",
  allow(clippy::unnecessary_wraps, reason = "macOS can fail the window read")
)]
pub fn capture_activity_window(
  process_id: i64,
  titles_allowed: bool,
  is_browser: bool,
  allows_metadata: impl FnOnce(&WindowSignals<'_>) -> bool,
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
    // UI Automation gives top-level browser windows none. A browser's own
    // controls are read through UI Automation like on macOS; a read that
    // fails or times out leaves no labels. The caller sees the caption even
    // when no page is read.
    let chrome_labels = is_browser.then(|| caption.chrome_labels().unwrap_or_default());
    let signals = WindowSignals {
      title: Some(caption.title.as_str()),
      identifier: None,
      chrome_labels: chrome_labels.as_deref(),
    };
    let browser_host = (allows_metadata(&signals) && is_browser)
      .then(|| caption.browser_host())
      .flatten();
    Some(FocusedWindowDetails {
      window_title: Some(caption.title),
      browser_host,
      ..FocusedWindowDetails::default()
    })
  }
}
