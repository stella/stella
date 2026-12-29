//! How many keys have come up and mouse buttons gone down in this login
//! session: one count, read without any permission, that names no key and
//! no place. A modifier held on its own, as the dictation hold key, moves
//! no key up and so leaves it as it is.

use objc2_core_graphics::{CGEventSource, CGEventSourceStateID, CGEventType};

/// The count at one moment; two that differ had a key or a click between.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InputCount(u64);

/// The count now.
pub fn input_count() -> InputCount {
  InputCount(count(CGEventType::KeyUp) + clicks())
}

/// Only button presses and scrolling, never pointer locations.
pub fn pointer_count() -> u64 {
  clicks() + count(CGEventType::ScrollWheel)
}

fn clicks() -> u64 {
  count(CGEventType::LeftMouseDown)
    + count(CGEventType::RightMouseDown)
    + count(CGEventType::OtherMouseDown)
}

fn count(kind: CGEventType) -> u64 {
  u64::from(CGEventSource::counter_for_event_type(
    CGEventSourceStateID::CombinedSessionState,
    kind,
  ))
}
