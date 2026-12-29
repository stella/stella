use block2::RcBlock;
use objc2::rc::{Retained, Weak};
use objc2::runtime::{AnyClass, AnyObject, NSObjectProtocol};
use objc2::{MainThreadMarker, Message, available};
use objc2_app_kit::{
  NSApplication, NSApplicationActivationOptions, NSEvent, NSEventMask,
  NSRunningApplication, NSView, NSWindow, NSWindowStyleMask,
};
use std::cell::{OnceCell, RefCell};
use std::ptr::NonNull;

/// A window people type into that opens over another app's work. WebKit draws
/// the caret only in the key window of the active app, so stella must be
/// active while one is key; each kind presented through
/// `present_activating_window` also gets activation back on the person's next
/// click or keystroke in it (see `install_input_activation`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditingWindow {
  /// The clipboard editor, opened from the non-activating clipboard panel.
  ClipboardEditor,
}

/// What presenting an editing window asked of the system.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActivationRequest {
  /// stella was already active, so the window is the active app's key window.
  AlreadyActive,
  /// Activation was requested. The system grants or declines it after the
  /// call returns (`isActive` changes once the app receives the activation
  /// event), so `editing_window_activation` reads the answer later.
  Requested,
  /// The window has no native handle.
  NoWindow,
  /// Not called on the main thread, where AppKit must be used.
  NotOnMainThread,
}

/// Whether an editing window ended up as the key window of the active app,
/// read once an activation request has had time to settle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditingWindowActivation {
  /// stella is active and the window is its key window: the caret draws.
  Active,
  /// The window is on screen but stella is not active: the system declined
  /// the request (or, rarely, the person switched apps before the check).
  Declined,
  /// stella is active and another of its windows is key.
  OtherWindowKey,
  /// The window was hidden or closed before the check.
  NotVisible,
  /// The window has no native handle.
  NoWindow,
  /// Not called on the main thread, where AppKit must be used.
  NotOnMainThread,
}

/// Makes `ns_window` key and requests activation for this app, so the window
/// is the key window of the active app and WebKit draws its caret and focus
/// ring. A non-activating panel cannot serve here: making one key lets the
/// app's window take keystrokes while the app stays inactive.
///
/// The page is made the first responder as well: a window built out of sight,
/// as the prewarmed editor is, holds the keyboard itself, and WebKit then
/// matches no `:focus` and draws no caret however active the app is.
///
/// From macOS 14 activation is cooperative: `activate()` is a request the
/// system honours "after considering the user's intent and larger system
/// context"
/// (<https://developer.apple.com/documentation/appkit/passing-control-from-one-app-to-another-with-cooperative-activation>),
/// and it "doesn't guarantee app activation"
/// (<https://developer.apple.com/documentation/appkit/nsapplication/activate()>).
/// Callers therefore request it while handling the user's own action, and
/// `activate(ignoringOtherApps: true)` is asked too, the request behind every
/// other window stella opens (tao's `set_focus`). Before macOS 14 it activates
/// "regardless" of the active app
/// (<https://developer.apple.com/documentation/appkit/nsapplication/activate(ignoringotherapps:)>).
pub(crate) fn activate_with_key_window(
  application: &NSApplication,
  ns_window: &NSWindow,
) -> ActivationRequest {
  // "When you send a makeKey() message to an NSWindow object, you ensure that
  // it's the key window when the app is active" (activate(ignoringOtherApps:)).
  ns_window.makeKeyAndOrderFront(None);
  focus_page(ns_window);
  activate(application)
}

/// Makes the page in `ns_window` its first responder when the window itself, or
/// a view around the page, holds the keyboard. A control that took the keyboard
/// on its own keeps it.
fn focus_page(ns_window: &NSWindow) {
  let Some(page) = ns_window
    .contentView()
    .and_then(|content| page_in(&content))
  else {
    return;
  };
  let held_elsewhere = ns_window
    .firstResponder()
    .and_then(|responder| responder.downcast::<NSView>().ok())
    .is_some_and(|view| {
      std::ptr::eq::<NSView>(&*view, &*page) || !page.isDescendantOf(&view)
    });
  if !held_elsewhere {
    ns_window.makeFirstResponder(Some(&page));
  }
}

/// The web view at or under `view`.
fn page_in(view: &NSView) -> Option<Retained<NSView>> {
  let web_view = AnyClass::get(c"WKWebView")?;
  if view.isKindOfClass(web_view) {
    return Some(view.retain());
  }
  view.subviews().iter().find_map(|child| page_in(&child))
}

/// Requests activation for a dialog of the system's own, which opens without
/// one and would not take the member's keys.
#[allow(
  dead_code,
  reason = "used by the desktop app; panel_lifecycle compiles activation.rs directly"
)]
pub fn activate_for_dialog() -> ActivationRequest {
  MainThreadMarker::new().map_or(ActivationRequest::NotOnMainThread, |main_thread| {
    activate(&NSApplication::sharedApplication(main_thread))
  })
}

fn activate(application: &NSApplication) -> ActivationRequest {
  if application.isActive() {
    return ActivationRequest::AlreadyActive;
  }
  if available!(macos = 14.0) {
    application.activate();
  }
  #[allow(
    deprecated,
    reason = "the system may decline activate() for an app outside the Dock"
  )]
  application.activateIgnoringOtherApps(true);
  ActivationRequest::Requested
}

pub(crate) fn editing_window_activation(
  application: &NSApplication,
  ns_window: &NSWindow,
) -> EditingWindowActivation {
  if !ns_window.isVisible() {
    return EditingWindowActivation::NotVisible;
  }
  if !application.isActive() {
    return EditingWindowActivation::Declined;
  }
  if ns_window.isKeyWindow() {
    EditingWindowActivation::Active
  } else {
    EditingWindowActivation::OtherWindowKey
  }
}

thread_local! {
  /// The editing window of each kind, by the window last presented for it.
  /// Weak, so a closed window is never kept alive or matched. Main thread
  /// only: every access holds a `MainThreadMarker`.
  static EDITING_WINDOWS: RefCell<Vec<(EditingWindow, Weak<NSWindow>)>> =
    const { RefCell::new(Vec::new()) };
  /// The input monitor, retained for the process lifetime.
  static CLICK_MONITOR: OnceCell<Retained<AnyObject>> = const { OnceCell::new() };
}

/// Makes `ns_window` the editing window of `kind`, replacing the one recorded
/// before.
pub(crate) fn remember_editing_window(
  _main_thread: MainThreadMarker,
  ns_window: &NSWindow,
  kind: EditingWindow,
) {
  EDITING_WINDOWS.with_borrow_mut(|windows| {
    windows.retain(|(recorded, _)| *recorded != kind);
    windows.push((kind, Weak::new(ns_window)));
  });
}

fn is_editing_window(ns_window: &NSWindow) -> bool {
  EDITING_WINDOWS.with_borrow(|windows| {
    windows.iter().any(|(_, recorded)| {
      recorded
        .load()
        .is_some_and(|recorded| std::ptr::eq::<NSWindow>(&*recorded, ns_window))
    })
  })
}

/// What the input monitor did for one mouse-down or key-down.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InputActivation {
  /// The event went to an editing window while stella was inactive, and
  /// activation was requested inside the event's dispatch.
  Requested,
  /// stella was already active.
  AlreadyActive,
  /// The event went to a non-activating panel, which never activates stella,
  /// even if it was recorded as an editing window.
  NonactivatingPanel,
  /// The event went to no editing window.
  NotEditingWindow,
}

#[cfg(test)]
thread_local! {
  /// The monitor's last decision, which the native lifecycle test reads: from
  /// macOS 14 the system may decline the request itself, so whether it was
  /// made is observable only here.
  pub(crate) static LAST_INPUT_ACTIVATION: std::cell::Cell<Option<InputActivation>> =
    const { std::cell::Cell::new(None) };
}

fn activate_for_input(
  main_thread: MainThreadMarker,
  event: &NSEvent,
) -> InputActivation {
  let application = NSApplication::sharedApplication(main_thread);
  let event_window = event.window(main_thread);
  if application.isActive() {
    // An active app is not enough: input that reaches the editor while its
    // window holds the keyboard would be swallowed, with no caret drawn.
    if let Some(ns_window) = event_window.filter(|window| is_editing_window(window)) {
      focus_page(&ns_window);
    }
    return InputActivation::AlreadyActive;
  }
  let Some(ns_window) = event_window else {
    return InputActivation::NotEditingWindow;
  };
  if ns_window
    .styleMask()
    .contains(NSWindowStyleMask::NonactivatingPanel)
  {
    return InputActivation::NonactivatingPanel;
  }
  if !is_editing_window(&ns_window) {
    return InputActivation::NotEditingWindow;
  }
  // The request is made while AppKit dispatches the person's own click or
  // keystroke, which is the "user's intent" cooperative activation weighs
  // (see `activate_with_key_window`). Asking only when the editor opens can
  // be declined, and anything that deactivates stella later (a Dock presence
  // change, another app's request) leaves the window key in an inactive app:
  // keystrokes still reach it through the clipboard panel's non-activating
  // hand-off, but WebKit draws no caret, and the window server does not
  // activate stella on a click in it.
  activate_with_key_window(&application, &ns_window);
  InputActivation::Requested
}

/// Whether the input monitor is in place.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputActivationMonitor {
  Installed,
  /// An earlier call installed it; there is only ever one.
  AlreadyInstalled,
  /// AppKit returned no monitor.
  Refused,
  /// Not called on the main thread, where AppKit must be used.
  NotOnMainThread,
}

/// Installs one in-process monitor for left and right mouse-downs and
/// key-downs. A click or keystroke in an editing window while stella is
/// inactive requests activation from inside that event's dispatch, so a
/// person who opened the editor from the keyboard gets it on their first
/// keystroke; the event itself passes through unchanged. Input to the
/// non-activating clipboard panel never activates stella.
pub fn install_input_activation() -> InputActivationMonitor {
  let Some(main_thread) = MainThreadMarker::new() else {
    return InputActivationMonitor::NotOnMainThread;
  };
  CLICK_MONITOR.with(|installed| {
    if installed.get().is_some() {
      return InputActivationMonitor::AlreadyInstalled;
    }
    let handler = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
      // SAFETY: AppKit hands the handler a valid event for the duration of
      // the call, on the main thread.
      let event_ref = unsafe { event.as_ref() };
      #[cfg_attr(
        not(test),
        expect(
          unused_variables,
          reason = "only the native lifecycle test reads the decision"
        )
      )]
      let decision = activate_for_input(main_thread, event_ref);
      #[cfg(test)]
      LAST_INPUT_ACTIVATION.set(Some(decision));
      event.as_ptr()
    });
    // SAFETY: the handler returns the event it was given, a valid pointer.
    let monitor = unsafe {
      NSEvent::addLocalMonitorForEventsMatchingMask_handler(
        NSEventMask::LeftMouseDown | NSEventMask::RightMouseDown | NSEventMask::KeyDown,
        &handler,
      )
    };
    let Some(monitor) = monitor else {
      return InputActivationMonitor::Refused;
    };
    installed.get_or_init(|| monitor);
    InputActivationMonitor::Installed
  })
}

/// Outcome of handing activation back to the app that was frontmost before an
/// activating window opened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActivationReturn {
  /// The system accepted the request to activate the previous app.
  Requested,
  /// The system declined the request; stella stays active.
  Declined,
  /// stella is no longer active, so the user already chose where focus went.
  NotActive,
  /// No running app has the recorded process identifier any more.
  PreviousAppGone,
  /// Not called on the main thread, where AppKit must be used.
  NotOnMainThread,
}

/// Hands activation back to the app with `process_id` when stella is still
/// active and that app is still running.
pub fn return_activation(process_id: i32) -> ActivationReturn {
  let Some(main_thread) = MainThreadMarker::new() else {
    return ActivationReturn::NotOnMainThread;
  };
  let application = NSApplication::sharedApplication(main_thread);
  if !application.isActive() {
    return ActivationReturn::NotActive;
  }
  let Some(previous) =
    NSRunningApplication::runningApplicationWithProcessIdentifier(process_id)
      .filter(|previous| !previous.isTerminated())
  else {
    return ActivationReturn::PreviousAppGone;
  };
  let requested = if available!(macos = 14.0) {
    // "Only the active app can influence the activation context. It does so
    // by yielding to an explicit target app before the target app activates"
    // (<https://developer.apple.com/documentation/appkit/passing-control-from-one-app-to-another-with-cooperative-activation>).
    // `activate(from:options:)` then names stella as the app the target takes
    // active status from, after the yield
    // (<https://developer.apple.com/documentation/appkit/nsrunningapplication/activate(from:options:)>).
    application.yieldActivationToApplication(&previous);
    previous.activateFromApplication_options(
      &NSRunningApplication::currentApplication(),
      NSApplicationActivationOptions::empty(),
    )
  } else {
    // Without ignoring other apps, "activation deactivates the calling app
    // (assuming it was active), and then the new app is activated only if
    // there's no currently active application"
    // (<https://developer.apple.com/documentation/appkit/nsapplication/activationoptions/activateignoringotherapps>).
    previous.activateWithOptions(NSApplicationActivationOptions::empty())
  };
  if requested {
    ActivationReturn::Requested
  } else {
    ActivationReturn::Declined
  }
}
