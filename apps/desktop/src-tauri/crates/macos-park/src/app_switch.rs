//! Tells the caller when another app comes to the front on macOS.
//!
//! Approach informed by screenpipe (MIT).
//!
//! The one source is `NSWorkspaceDidActivateApplicationNotification`, which
//! needs no permission and attaches nothing to other apps. An accessibility
//! observer on the app in front would also report window changes, but
//! Chromium and Electron buffer keystrokes while one is attached and replay
//! them into the focused field when it detaches, so none is used.

use std::ptr::NonNull;

use block2::RcBlock;
use objc2::{
  rc::Retained,
  runtime::{AnyObject, NSObjectProtocol, ProtocolObject},
};
use objc2_app_kit::{NSWorkspace, NSWorkspaceDidActivateApplicationNotification};
use objc2_foundation::{NSNotification, NSNotificationCenter};

/// Watches while it lives; dropping it removes the observer.
pub struct AppSwitchWatch {
  center: Retained<NSNotificationCenter>,
  observer: Retained<ProtocolObject<dyn NSObjectProtocol>>,
}

impl Drop for AppSwitchWatch {
  fn drop(&mut self) {
    let observer: &AnyObject = (*self.observer).as_ref();
    // SAFETY: `observer` is the token this center returned when the block
    // was added; removing it once is what the center expects.
    // NSNotificationCenter may be used from any thread.
    unsafe { self.center.removeObserver(observer) };
  }
}

/// Runs `on_switch` on the main thread each time another app becomes
/// active, until the returned watch is dropped. `on_switch` must return
/// quickly: it runs inside AppKit's event handling. One that is already
/// under way when the watch is dropped may still finish.
pub fn watch_app_switches(
  on_switch: impl Fn() + Send + Sync + 'static,
) -> Option<AppSwitchWatch> {
  // NSWorkspace and its notification center may be used from any thread.
  let center = NSWorkspace::sharedWorkspace().notificationCenter();
  let block = RcBlock::new(move |_notification: NonNull<NSNotification>| on_switch());
  // SAFETY: the name is AppKit's constant. No object filter is passed. A nil
  // queue runs the block on the posting thread (AppKit posts this on the main
  // thread), and the block captures only `Send + Sync` state, so it may run
  // there.
  let observer = unsafe {
    center.addObserverForName_object_queue_usingBlock(
      Some(NSWorkspaceDidActivateApplicationNotification),
      None,
      None,
      &block,
    )
  };
  Some(AppSwitchWatch { center, observer })
}
