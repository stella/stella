//! Bounded Accessibility reads for explicitly enabled local activity capture,
//! for the dictation context a speaker chose to share with cleanup, and for
//! the field a dictation went into while a speaker who chose to teach stella
//! from their edits corrects it.

use core_foundation::{
  array::CFArray,
  base::{CFIndex, CFRange, CFType, CFTypeRef, TCFType},
  boolean::CFBoolean,
  dictionary::{CFDictionary, CFDictionaryRef},
  number::CFNumber,
  string::{CFString, CFStringGetCharacters, CFStringRef},
};
use std::{
  collections::VecDeque,
  ffi::c_void,
  ptr,
  time::{Duration, Instant},
};

use crate::{FieldRead, FocusedWindowDetails, WindowSignals, browser_page::page_host};

const AX_SUCCESS: i32 = 0;
/// The element has no such attribute, or no value for it: not a failed read.
const AX_ATTRIBUTE_UNSUPPORTED: i32 = -25205;
const AX_NO_VALUE: i32 = -25212;
const AX_TIMEOUT_SECONDS: f32 = 0.15;
// Reject oversized values rather than dropping a private-window suffix.
const MAX_ATTRIBUTE_UTF16_UNITS: isize = 16_384;
/// Bounds on the walk through a browser window's own controls: the toolbar
/// sits a few levels below the window, so a breadth-first walk reaches it
/// well within them.
const CHROME_MAX_DEPTH: usize = 10;
const CHROME_MAX_ELEMENTS: usize = 200;
const CHROME_MAX_LABELS: usize = 64;
const CHROME_READ_BUDGET: Duration = Duration::from_millis(150);
/// Subtrees that hold the page or the person's own lists (bookmarks,
/// history, sidebars) rather than the browser's controls: never walked.
const CHROME_SKIPPED_ROLES: &[&str] =
  &["AXWebArea", "AXOutline", "AXTable", "AXList", "AXBrowser"];

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
  fn AXIsProcessTrusted() -> u8;
  fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> u8;
  static kAXTrustedCheckOptionPrompt: CFStringRef;
  fn AXUIElementCreateApplication(pid: i32) -> CFTypeRef;
  fn AXUIElementCreateSystemWide() -> CFTypeRef;
  fn AXUIElementGetTypeID() -> usize;
  fn AXUIElementCopyAttributeValue(
    element: CFTypeRef,
    attribute: CFStringRef,
    value: *mut CFTypeRef,
  ) -> i32;
  fn AXUIElementSetMessagingTimeout(element: CFTypeRef, timeout: f32) -> i32;
  fn AXValueGetTypeID() -> usize;
  fn AXValueGetType(value: CFTypeRef) -> u32;
  fn AXValueGetValue(value: CFTypeRef, the_type: u32, value_ptr: *mut c_void) -> u8;
}

/// `kAXValueTypeCFRange` in `AXValue.h`.
const AX_VALUE_TYPE_CF_RANGE: u32 = 4;
const SECURE_TEXT_FIELD: &str = "AXSecureTextField";

pub fn accessibility_trusted() -> bool {
  // SAFETY: This process-wide query takes no pointers and cannot prompt.
  unsafe { AXIsProcessTrusted() != 0 }
}

/// Requests the system prompt; the returned trust state can remain false
/// because permission is granted asynchronously in System Settings.
pub fn request_accessibility_permission() -> bool {
  // SAFETY: The framework exports an immortal CFString constant.
  let prompt = unsafe { CFString::wrap_under_get_rule(kAXTrustedCheckOptionPrompt) };
  let options = CFDictionary::from_CFType_pairs(&[(prompt, CFBoolean::true_value())]);
  // SAFETY: The dictionary owns a valid CFString/CFBoolean pair for the call.
  unsafe { AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef()) != 0 }
}

fn owned_type(reference: CFTypeRef) -> Option<CFType> {
  if reference.is_null() {
    return None;
  }
  // SAFETY: Callers supply non-null Create/Copy-rule references owned here.
  Some(unsafe { CFType::wrap_under_create_rule(reference) })
}

fn attribute(element: &CFType, name: &str) -> Option<CFType> {
  attribute_read(element, name).ok().flatten()
}

/// One attribute: `Ok(None)` when the element has no such attribute or no
/// value for it, `Err` when the app did not answer (it is busy and the read
/// timed out, say) or the read failed.
fn attribute_read(element: &CFType, name: &str) -> Result<Option<CFType>, ()> {
  let name = CFString::new(name);
  let mut value = ptr::null();
  // SAFETY: The live AX element and CFString remain owned during the call;
  // the output points to stack storage. Successful Copy results are retained.
  let status = unsafe {
    AXUIElementCopyAttributeValue(
      element.as_CFTypeRef(),
      name.as_concrete_TypeRef(),
      &mut value,
    )
  };
  match status {
    AX_SUCCESS => Ok(owned_type(value)),
    AX_ATTRIBUTE_UNSUPPORTED | AX_NO_VALUE => Ok(None),
    _ => Err(()),
  }
}

/// The window an app's keyboard focus is in, else its main window (an app
/// can report no focused window while one of its windows is in front):
/// `Ok(None)` when it has neither, `Err` when it did not answer.
fn focused_window(application: &CFType) -> Result<Option<CFType>, ()> {
  let window = match attribute_read(application, "AXFocusedWindow")? {
    Some(window) => window,
    None => match attribute_read(application, "AXMainWindow")? {
      Some(window) => window,
      None => return Ok(None),
    },
  };
  bounded_window(window).map(Some)
}

fn bounded_window(window: CFType) -> Result<CFType, ()> {
  // SAFETY: The framework's type-ID query has no arguments or ownership effects.
  if window.type_of() != unsafe { AXUIElementGetTypeID() } {
    return Err(());
  }
  // AX timeouts apply to each object, not to objects reached through it.
  if set_timeout(&window) {
    Ok(window)
  } else {
    Err(())
  }
}

/// The keyboard-focused window caption, without the Activity main-window fallback.
#[doc(hidden)]
pub fn ax_focused_window_title(pid: i32) -> Option<String> {
  if pid <= 0 || !accessibility_trusted() {
    return None;
  }
  // SAFETY: AX accepts a positive PID and the returned reference is owned.
  let application = owned_type(unsafe { AXUIElementCreateApplication(pid) })?;
  if !set_timeout(&application) {
    return None;
  }
  let window =
    bounded_window(attribute_read(&application, "AXFocusedWindow").ok()??).ok()?;
  string_attribute(&window, "AXTitle").ok()?
}

fn set_timeout(element: &CFType) -> bool {
  // SAFETY: Callers hold a live, type-checked AX element; the timeout is positive.
  unsafe {
    AXUIElementSetMessagingTimeout(element.as_CFTypeRef(), AX_TIMEOUT_SECONDS)
      == AX_SUCCESS
  }
}

/// Whether `element` is a password field, by its role and subrole; `None`
/// when either cannot be read, so a caller treats the element as one. An
/// element without a subrole is not one.
fn secure_text_field(element: &CFType) -> Option<bool> {
  for name in ["AXRole", "AXSubrole"] {
    let cf_name = CFString::new(name);
    let mut value = ptr::null();
    // SAFETY: The live AX element and CFString remain owned during the call;
    // the output points to stack storage. Successful Copy results are retained.
    let status = unsafe {
      AXUIElementCopyAttributeValue(
        element.as_CFTypeRef(),
        cf_name.as_concrete_TypeRef(),
        &mut value,
      )
    };
    let text = match status {
      AX_SUCCESS => owned_type(value)?.downcast::<CFString>()?,
      AX_ATTRIBUTE_UNSUPPORTED | AX_NO_VALUE if name == "AXSubrole" => continue,
      _ => return None,
    };
    if text.char_len() > MAX_ATTRIBUTE_UTF16_UNITS {
      return None;
    }
    if text == SECURE_TEXT_FIELD {
      return Some(true);
    }
  }
  Some(false)
}

fn string_attribute(element: &CFType, name: &str) -> Result<Option<String>, ()> {
  let Some(string) =
    attribute_read(element, name)?.and_then(|value| value.downcast::<CFString>())
  else {
    return Ok(None);
  };
  if string.char_len() > MAX_ATTRIBUTE_UTF16_UNITS {
    return Err(());
  }
  Ok(Some(string.to_string()))
}

fn local_document_path(value: &str) -> Option<String> {
  // Only local file authorities are accepted, including percent-encoded paths.
  let remainder = value.strip_prefix("file://")?;
  let slash = remainder.find('/')?;
  let authority = &remainder[..slash];
  if !authority.is_empty() && !authority.eq_ignore_ascii_case("localhost") {
    return None;
  }
  // A raw backslash is ambiguous: URL parsing reads it as a separator, so the
  // path would name another document. A literal one arrives encoded (%5C).
  if remainder[slash..].starts_with("//")
    || remainder[slash..].contains(['?', '#', '\\'])
    || value.chars().any(char::is_control)
  {
    return None;
  }
  let path = tauri::Url::parse(value).ok()?.to_file_path().ok()?;
  let path = path.to_str()?;
  if !std::path::Path::new(path).is_absolute()
    || path.starts_with("//")
    || path.chars().any(char::is_control)
  {
    return None;
  }
  Some(path.to_string())
}

/// Which labels of a browser control name it, by its role. A tab names the
/// page it shows and a text field's value is what was typed, so neither is
/// read: only the browser's own wording is.
fn chrome_label_attributes(role: &str) -> &'static [&'static str] {
  match role {
    "AXButton" | "AXMenuButton" | "AXPopUpButton" => &["AXTitle", "AXDescription"],
    "AXStaticText" => &["AXValue", "AXDescription"],
    "AXTextField" | "AXComboBox" | "AXImage" => &["AXDescription"],
    _ => &[],
  }
}

/// The live child elements of `element`, each with its own read timeout.
fn children(element: &CFType) -> Vec<CFType> {
  let Some(array) = attribute(element, "AXChildren")
    .and_then(|value| value.downcast::<CFArray<*const c_void>>())
  else {
    return Vec::new();
  };
  // SAFETY: The framework's type-ID query has no arguments or ownership effects.
  let element_type = unsafe { AXUIElementGetTypeID() };
  array
    .iter()
    .filter_map(|child| {
      // SAFETY: The array holds CF objects and stays alive while the item is
      // retained here under the get rule.
      let child = unsafe { CFType::wrap_under_get_rule(*child) };
      (child.type_of() == element_type && set_timeout(&child)).then_some(child)
    })
    .collect()
}

/// The labels of a browser window's own controls, walked breadth first
/// within fixed depth, element, label and time bounds. Elements that do not
/// answer are skipped, so a window that answers nothing gives no labels.
fn chrome_labels(window: &CFType) -> Vec<String> {
  let deadline = Instant::now() + CHROME_READ_BUDGET;
  let mut labels = Vec::new();
  let mut queue = VecDeque::from([(window.clone(), 0_usize)]);
  let mut queued = 1;
  while let Some((element, depth)) = queue.pop_front() {
    if labels.len() >= CHROME_MAX_LABELS || Instant::now() >= deadline {
      break;
    }
    let Ok(role) = string_attribute(&element, "AXRole") else {
      continue;
    };
    let role = role.unwrap_or_default();
    if CHROME_SKIPPED_ROLES.contains(&role.as_str()) {
      continue;
    }
    for name in chrome_label_attributes(&role) {
      if let Ok(Some(label)) = string_attribute(&element, name)
        && !label.trim().is_empty()
      {
        labels.push(label);
      }
    }
    if depth < CHROME_MAX_DEPTH {
      for child in children(&element) {
        if queued >= CHROME_MAX_ELEMENTS {
          break;
        }
        queued += 1;
        queue.push_back((child, depth + 1));
      }
    }
  }
  labels
}

/// Reads one focused window without prompting or logging captured values.
/// `None` when the app did not answer in time, a read failed or focus moved
/// during the bounded reads. An app that answered without a window, this
/// process and a process this one may not read give empty details.
/// The caller checks the raw title and, for browsers, the window identifier
/// and the labels of the window's own controls before reading document
/// metadata. A failed browser identifier read aborts capture.
pub fn focused_window_details(
  pid: i32,
  is_browser: bool,
  allows_metadata: impl FnOnce(&WindowSignals<'_>) -> bool,
) -> Option<FocusedWindowDetails> {
  let nothing = FocusedWindowDetails::default();
  if pid <= 0
    || !accessibility_trusted()
    || u32::try_from(pid).is_ok_and(|pid| pid == std::process::id())
  {
    return Some(nothing);
  }
  // SAFETY: A positive process ID is accepted by AX; its Create result is owned
  // below. A process exit yields failed attribute reads, not pointer misuse.
  let application = owned_type(unsafe { AXUIElementCreateApplication(pid) })?;
  if !set_timeout(&application) {
    return None;
  }
  let Some(window) = focused_window(&application).ok()? else {
    return Some(nothing);
  };
  let window_title = string_attribute(&window, "AXTitle").ok()?;
  // Arc names private windows in AXIdentifier, Chrome and Safari in their
  // controls. Only browsers need these reads.
  let (window_identifier, chrome_labels) = if is_browser {
    (
      string_attribute(&window, "AXIdentifier").ok()?,
      Some(chrome_labels(&window)),
    )
  } else {
    (None, None)
  };
  let signals = WindowSignals {
    title: window_title.as_deref(),
    identifier: window_identifier.as_deref(),
    chrome_labels: chrome_labels.as_deref(),
  };
  let (document, browser_host) = match (allows_metadata(&signals), is_browser) {
    (true, true) => {
      let host = string_attribute(&window, "AXDocument")
        .ok()
        .flatten()
        .as_deref()
        .and_then(page_host);
      (None, host)
    }
    (true, false) => {
      let path = string_attribute(&window, "AXDocument")
        .ok()?
        .as_deref()
        .and_then(local_document_path);
      (path, None)
    }
    _ => (None, None),
  };
  if Some(window) != focused_window(&application).ok()? {
    return None;
  }
  Some(FocusedWindowDetails {
    window_title,
    document,
    browser_host,
  })
}

/// Where the insertion point of a text element is: the start of its
/// selection, in UTF-16 units, as Accessibility reports it.
fn selection_start(element: &CFType) -> Option<CFIndex> {
  let value = attribute(element, "AXSelectedTextRange")?;
  // SAFETY: The framework's type-ID query has no arguments or ownership effects.
  if value.type_of() != unsafe { AXValueGetTypeID() } {
    return None;
  }
  // SAFETY: `value` is a live AXValue, checked above; the query only reads it.
  if unsafe { AXValueGetType(value.as_CFTypeRef()) } != AX_VALUE_TYPE_CF_RANGE {
    return None;
  }
  let mut range = CFRange {
    location: 0,
    length: 0,
  };
  // SAFETY: A CFRange AXValue, checked above, copies exactly one CFRange into
  // the stack value the pointer names, which outlives the call.
  let copied = unsafe {
    AXValueGetValue(
      value.as_CFTypeRef(),
      AX_VALUE_TYPE_CF_RANGE,
      ptr::from_mut(&mut range).cast(),
    )
  };
  (copied != 0 && range.location >= 0).then_some(range.location)
}

/// Whether the focused element of process `pid` is a password field, read
/// without prompting or logging. False when it cannot be read.
pub fn focused_field_is_secure(pid: i32) -> bool {
  if pid <= 0 || !accessibility_trusted() {
    return false;
  }
  // SAFETY: A positive process ID is accepted by AX; its Create result is owned
  // below. A process exit yields failed attribute reads, not pointer misuse.
  let Some(application) = owned_type(unsafe { AXUIElementCreateApplication(pid) })
  else {
    return false;
  };
  if !set_timeout(&application) {
    return false;
  }
  let Some(element) = attribute(&application, "AXFocusedUIElement") else {
    return false;
  };
  // SAFETY: The framework's type-ID query has no arguments or ownership effects.
  if element.type_of() != unsafe { AXUIElementGetTypeID() } || !set_timeout(&element) {
    return false;
  }
  ["AXRole", "AXSubrole"].into_iter().any(|name| {
    string_attribute(&element, name).ok().flatten().as_deref()
      == Some(SECURE_TEXT_FIELD)
  })
}

/// Up to `max_characters` characters right before the insertion point of the
/// focused text element of process `pid`, read without prompting or logging.
/// `None` for a password field, an element without text or an insertion
/// point, and whenever a read fails: the caller then goes on without it.
pub fn text_before_cursor(pid: i32, max_characters: usize) -> Option<String> {
  if pid <= 0 || max_characters == 0 || !accessibility_trusted() {
    return None;
  }
  // SAFETY: A positive process ID is accepted by AX; its Create result is owned
  // below. A process exit yields failed attribute reads, not pointer misuse.
  let application = owned_type(unsafe { AXUIElementCreateApplication(pid) })?;
  if !set_timeout(&application) {
    return None;
  }
  let element = attribute(&application, "AXFocusedUIElement")?;
  // SAFETY: The framework's type-ID query has no arguments or ownership effects.
  if element.type_of() != unsafe { AXUIElementGetTypeID() } || !set_timeout(&element) {
    return None;
  }
  // A password field never gives its text away, whatever else it reports,
  // and an element whose role cannot be read is treated as one.
  if secure_text_field(&element)? {
    return None;
  }
  let end = selection_start(&element)?;
  let value = attribute(&element, "AXValue")?.downcast::<CFString>()?;
  if end == 0 || end > value.char_len() {
    return None;
  }
  // A character takes at most two UTF-16 units.
  let wanted = CFIndex::try_from(max_characters.saturating_mul(2))
    .ok()?
    .min(end);
  let mut units = vec![0_u16; usize::try_from(wanted).ok()?];
  // SAFETY: The range lies inside the string (0 <= end - wanted < end <=
  // length) and the buffer holds exactly `wanted` units for the copy.
  unsafe {
    CFStringGetCharacters(
      value.as_concrete_TypeRef(),
      CFRange {
        location: end - wanted,
        length: wanted,
      },
      units.as_mut_ptr(),
    );
  }
  // A surrogate pair the cut splits decodes to nothing, not a replacement.
  let text: String = char::decode_utf16(units).filter_map(Result::ok).collect();
  let count = text.chars().count();
  Some(
    text
      .chars()
      .skip(count.saturating_sub(max_characters))
      .collect(),
  )
}

/// The text selected in the focused element of process `pid`, when it holds
/// at most `max_utf16_units` UTF-16 units: read once, without prompting or
/// logging, only when the person asks to fix a dictated word. `None` for a
/// password field, an element without a selection, a longer selection and
/// whenever a read fails.
pub fn selected_text(pid: i32, max_utf16_units: usize) -> Option<String> {
  if pid <= 0 || max_utf16_units == 0 || !accessibility_trusted() {
    return None;
  }
  // SAFETY: A positive process ID is accepted by AX; its Create result is owned
  // below. A process exit yields failed attribute reads, not pointer misuse.
  let application = owned_type(unsafe { AXUIElementCreateApplication(pid) })?;
  if !set_timeout(&application) {
    return None;
  }
  let element = attribute(&application, "AXFocusedUIElement")?;
  // SAFETY: The framework's type-ID query has no arguments or ownership effects.
  if element.type_of() != unsafe { AXUIElementGetTypeID() } || !set_timeout(&element) {
    return None;
  }
  // A password field never gives its text away, whatever else it reports,
  // and an element whose role cannot be read is treated as one.
  if secure_text_field(&element)? {
    return None;
  }
  let selected = attribute(&element, "AXSelectedText")?.downcast::<CFString>()?;
  let length = usize::try_from(selected.char_len()).ok()?;
  (length > 0 && length <= max_utf16_units).then(|| selected.to_string())
}

/// The focused text element of another app, held so that its text can be
/// read again while it keeps keyboard focus. Reads never prompt and nothing
/// read is logged.
pub struct WatchedField {
  system: CFType,
  element: CFType,
}

/// The focused text element of process `pid` to watch; `None` for a
/// password field, an element whose role cannot be read, and whenever a
/// read fails.
pub fn watch_focused_field(pid: i32) -> Option<WatchedField> {
  if pid <= 0 || !accessibility_trusted() {
    return None;
  }
  // SAFETY: A positive process ID is accepted by AX; its Create result is owned
  // below. A process exit yields failed attribute reads, not pointer misuse.
  let application = owned_type(unsafe { AXUIElementCreateApplication(pid) })?;
  if !set_timeout(&application) {
    return None;
  }
  let element = attribute(&application, "AXFocusedUIElement")?;
  // SAFETY: The framework's type-ID query has no arguments or ownership effects.
  if element.type_of() != unsafe { AXUIElementGetTypeID() } || !set_timeout(&element) {
    return None;
  }
  if secure_text_field(&element)? {
    return None;
  }
  // SAFETY: The system-wide element takes no arguments; its Create result is
  // owned below.
  let system = owned_type(unsafe { AXUIElementCreateSystemWide() })?;
  set_timeout(&system).then_some(WatchedField { system, element })
}

impl WatchedField {
  /// The field's text when it still has keyboard focus, is no password
  /// field and holds at most `max_utf16_units` UTF-16 units.
  pub fn read(&self, max_utf16_units: usize) -> FieldRead {
    // The system-wide focus, so another app taking focus ends the watch even
    // while this app's own focused element stays the same.
    if attribute(&self.system, "AXFocusedUIElement").as_ref() != Some(&self.element) {
      return FieldRead::FocusLeft;
    }
    if secure_text_field(&self.element) != Some(false) {
      return FieldRead::NotRead;
    }
    // The length first: a longer text is never copied out of the app.
    let length = attribute(&self.element, "AXNumberOfCharacters")
      .and_then(|value| value.downcast::<CFNumber>())
      .and_then(|number| number.to_i64())
      .and_then(|length| usize::try_from(length).ok());
    if length.is_none_or(|length| length > max_utf16_units) {
      return FieldRead::NotRead;
    }
    let Some(value) = attribute(&self.element, "AXValue")
      .and_then(|value| value.downcast::<CFString>())
    else {
      return FieldRead::NotRead;
    };
    match usize::try_from(value.char_len()) {
      Ok(units) if units <= max_utf16_units => FieldRead::Text(value.to_string()),
      _ => FieldRead::NotRead,
    }
  }
}

#[cfg(test)]
mod tests {
  use super::local_document_path;

  #[test]
  fn documents_reject_every_percent_encoded_ascii_control() {
    for byte in (0..=31).chain(std::iter::once(127)) {
      for encoded in [format!("%{byte:02X}"), format!("%{byte:02x}")] {
        assert_eq!(
          local_document_path(&format!("file:///Matter{encoded}.docx")),
          None,
        );
      }
    }
    assert_eq!(
      local_document_path("file:///Matter%2500.docx").as_deref(),
      Some("/Matter%00.docx"),
    );
  }

  #[test]
  fn documents_accept_only_local_file_urls() {
    assert_eq!(
      local_document_path("file:///Volumes/Matters/Matter%20notes.docx").as_deref(),
      Some("/Volumes/Matters/Matter notes.docx")
    );
    assert_eq!(
      local_document_path("file://localhost/Volumes/Matters/Matter.docx").as_deref(),
      Some("/Volumes/Matters/Matter.docx")
    );
    assert_eq!(
      local_document_path("file:///Users/me/Matter%5Cnotes.docx").as_deref(),
      Some("/Users/me/Matter\\notes.docx")
    );
    for value in [
      "https://example.test/Matter.docx",
      "file://server/share/Matter.docx",
      "file://user@localhost/Matter.docx",
      "file:///Matter.docx?token=sensitive",
      "file:///Matter.docx#fragment",
      "file:///Matter%00.docx",
      "file:///Matter%0A.docx",
      "file:////server/share/Matter.docx",
      "file:///%2Fserver/share/Matter.docx",
      "file:relative.docx",
      "file:///Users/me/Matter\\notes.docx",
    ] {
      assert_eq!(local_document_path(value), None);
    }
  }
}
