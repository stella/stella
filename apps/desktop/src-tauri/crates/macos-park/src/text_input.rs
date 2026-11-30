//! Types text into the focused app as keyboard events, so inserting text
//! never touches the clipboard. Each call posts one batch; the caller paces
//! the batches.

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
  for key_down in [true, false] {
    let event =
      CGEvent::new_keyboard_event(None, key.code(), key_down).ok_or(TypeTextError)?;
    CGEvent::set_flags(Some(&event), flags);
    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
  }
  Ok(())
}
