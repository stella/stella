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
  InputCount(
    [
      CGEventType::KeyUp,
      CGEventType::LeftMouseDown,
      CGEventType::RightMouseDown,
      CGEventType::OtherMouseDown,
    ]
    .into_iter()
    .map(|kind| {
      u64::from(CGEventSource::counter_for_event_type(
        CGEventSourceStateID::CombinedSessionState,
        kind,
      ))
    })
    .sum(),
  )
}
