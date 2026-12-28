//! Whether the app is following an open menu.

use objc2_core_foundation::CFRunLoop;

/// The mode AppKit runs the main run loop in while a menu is open: the value
/// of `NSEventTrackingRunLoopMode`.
const EVENT_TRACKING_MODE: &str = "NSEventTrackingRunLoopMode";

/// Whether a menu of this app is open, read on the thread that shows menus.
/// AppKit tracks a scroller or a window being resized in the same mode; what
/// waits for a menu then waits for that too.
pub fn menu_is_open() -> bool {
  CFRunLoop::current()
    .and_then(|run_loop| run_loop.current_mode())
    .is_some_and(|mode| mode.to_string() == EVENT_TRACKING_MODE)
}

#[cfg(test)]
mod tests {
  use objc2_app_kit::NSEventTrackingRunLoopMode;

  use super::*;

  #[test]
  fn the_mode_is_the_one_appkit_names() {
    // SAFETY: AppKit's constant is a string that lives as long as the process.
    let named = unsafe { NSEventTrackingRunLoopMode };
    assert_eq!(named.to_string(), EVENT_TRACKING_MODE);
  }

  #[test]
  fn no_menu_is_open_on_a_thread_that_follows_none() {
    assert!(!menu_is_open());
  }
}
