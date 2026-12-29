//! Keyboard events for formatting, paste shortcuts and the Unicode typing
//! fallback. The caller paces batches of typed text.

use core_foundation::{
  base::{CFType, CFTypeRef, TCFType},
  data::CFData,
  string::CFStringRef,
};
use objc2::MainThreadMarker;
use objc2_core_graphics::{CGEvent, CGEventFlags, CGEventTapLocation};

/// The most UTF-16 units one event carries:
/// `CGEventKeyboardSetUnicodeString` honours about twenty.
pub const TEXT_EVENT_UNITS: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TypeTextError;

/// Posts `units`, at most [`TEXT_EVENT_UNITS`] of whole characters, to the
/// session as one key press. The system drops these events silently unless
/// the process holds Accessibility access; check that first.
pub fn post_text(units: &[u16]) -> Result<(), TypeTextError> {
  if units.len() > TEXT_EVENT_UNITS {
    return Err(TypeTextError);
  }
  for key_down in [true, false] {
    let event = CGEvent::new_keyboard_event(None, 0, key_down).ok_or(TypeTextError)?;
    // Modifiers still held from a shortcut must not reach the app.
    CGEvent::set_flags(Some(&event), CGEventFlags::empty());
    // SAFETY: `units` outlives the call, which copies `units.len()` units.
    unsafe {
      CGEvent::keyboard_set_unicode_string(
        Some(&event),
        units.len() as _,
        units.as_ptr(),
      );
    }
    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
  }
  Ok(())
}

/// A key a formatted dictation presses, never one that carries text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FormattingKey {
  Return,
  B,
  /// Deletes the character before the cursor.
  Backspace,
}

impl FormattingKey {
  /// The virtual key code (`kVK_Return`, `kVK_ANSI_B`, `kVK_Delete`).
  const fn code(self) -> u16 {
    match self {
      Self::Return => 0x24,
      Self::B => 0x0B,
      Self::Backspace => 0x33,
    }
  }
}

/// Presses and releases `key` with exactly the given modifiers held, so a
/// modifier still down from a shortcut cannot change what the app receives.
pub fn press_key(
  key: FormattingKey,
  command: bool,
  shift: bool,
) -> Result<(), TypeTextError> {
  let mut flags = CGEventFlags::empty();
  if command {
    flags |= CGEventFlags::MaskCommand;
  }
  if shift {
    flags |= CGEventFlags::MaskShift;
  }
  press_code(key.code(), flags)
}

fn press_code(code: u16, flags: CGEventFlags) -> Result<(), TypeTextError> {
  // Allocate both first: an error must mean no key-down was posted.
  let down = CGEvent::new_keyboard_event(None, code, true).ok_or(TypeTextError)?;
  let up = CGEvent::new_keyboard_event(None, code, false).ok_or(TypeTextError)?;
  for event in [down, up] {
    CGEvent::set_flags(Some(&event), flags);
    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
  }
  Ok(())
}

#[link(name = "Carbon", kind = "framework")]
unsafe extern "C" {
  fn TISCopyCurrentKeyboardLayoutInputSource() -> CFTypeRef;
  fn TISGetInputSourceProperty(source: CFTypeRef, key: CFStringRef) -> CFTypeRef;
  static kTISPropertyUnicodeKeyLayoutData: CFStringRef;
  fn LMGetKbdType() -> u8;
  fn UCKeyTranslate(
    layout: *const u8,
    code: u16,
    action: u16,
    modifiers: u32,
    keyboard: u32,
    options: u32,
    dead_keys: *mut u32,
    capacity: usize,
    length: *mut usize,
    output: *mut u16,
  ) -> i32;
}

/// Command can itself switch the layout (Dvorak – QWERTY ⌘).
/// <https://developer.apple.com/documentation/coreservices/1390584-uckeytranslate>
fn command_v(_main: MainThreadMarker) -> Option<u16> {
  // SAFETY: TIS is called on the main thread. Copy returns an owned source.
  let source = unsafe { TISCopyCurrentKeyboardLayoutInputSource() };
  if source.is_null() {
    return None;
  }
  // SAFETY: The non-null source owns its properties. The key is immortal.
  let source = unsafe { CFType::wrap_under_create_rule(source) };
  // SAFETY: The source is still retained here.
  let layout = unsafe {
    TISGetInputSourceProperty(source.as_CFTypeRef(), kTISPropertyUnicodeKeyLayoutData)
  };
  if layout.is_null() {
    return None;
  }
  // SAFETY: Non-null property borrowed from the source under the get rule.
  let layout =
    unsafe { CFType::wrap_under_get_rule(layout) }.downcast_into::<CFData>()?;
  if layout.is_empty() {
    return None;
  }
  // SAFETY: No arguments or caller-owned storage.
  let keyboard = unsafe { LMGetKbdType() };
  const KEY_DOWN: u16 = 0;
  const COMMAND: u32 = (1 << 8) >> 8; // Carbon cmdKey >> 8
  const NO_DEAD_KEYS: u32 = 1; // kUCKeyTranslateNoDeadKeysMask
  (0..=127).find(|&code| {
    let mut length = 0;
    let mut character = 0;
    let mut state = 0;
    // SAFETY: TIS supplies the 'uchr' resource, retained throughout the
    // translation. Output capacity is one UniChar and all outputs are live.
    let status = unsafe {
      UCKeyTranslate(
        layout.bytes().as_ptr(),
        code,
        KEY_DOWN,
        COMMAND,
        keyboard.into(),
        NO_DEAD_KEYS,
        &mut state,
        1,
        &mut length,
        &mut character,
      )
    };
    status == 0 && length == 1 && character == u16::from(b'v')
  })
}

/// Posts Command+V on the main thread, falling back to kVK_ANSI_V.
pub fn press_paste() -> Result<(), TypeTextError> {
  let main = MainThreadMarker::new().ok_or(TypeTextError)?;
  press_code(command_v(main).unwrap_or(0x09), CGEventFlags::MaskCommand)
}
