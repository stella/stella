//! The quits that reach the app from outside it on macOS: Quit in the Dock,
//! another program's, and the system's own when the member logs out, restarts
//! or shuts down.
//!
//! AppKit answers all of them by ending the app at once. Here the system's go
//! on to do that, since a log out must not wait for a question, and the others
//! are handed to the app, which may ask first. Quit in the app's own menu
//! sends no event; the app builds that item itself.
//!
//! No Objective-C object leaves this module.

use std::sync::{Arc, Mutex, PoisonError};

use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObject};
use objc2::{AnyThread, MainThreadMarker, define_class, msg_send, sel};
use objc2_app_kit::NSApplication;
use objc2_foundation::{NSAppleEventDescriptor, NSAppleEventManager};

/// `kCoreEventClass` and `kAEQuitApplication`: "quit" among the events every
/// app answers.
const CORE_EVENTS: u32 = u32::from_be_bytes(*b"aevt");
const QUIT: u32 = u32::from_be_bytes(*b"quit");
/// `kAEQuitReason`, on a quit the system asks for.
const REASON: u32 = u32::from_be_bytes(*b"why?");
/// `kAELogOut`, `kAEReallyLogOut`, `kAEShowRestartDialog`, `kAERestart`,
/// `kAEShowShutdownDialog` and `kAEShutDown`: the session ends.
const SESSION_ENDS: [u32; 6] = [
  u32::from_be_bytes(*b"logo"),
  u32::from_be_bytes(*b"rlgo"),
  u32::from_be_bytes(*b"rrst"),
  u32::from_be_bytes(*b"rest"),
  u32::from_be_bytes(*b"rsdn"),
  u32::from_be_bytes(*b"shut"),
];

type QuitObserver = Arc<dyn Fn() + Send + Sync>;

static QUIT_OBSERVER: Mutex<Option<QuitObserver>> = Mutex::new(None);

define_class!(
  // SAFETY: NSObject has no subclassing requirements, and the class has no
  // instance variables and no `Drop`.
  #[unsafe(super(NSObject))]
  #[name = "StellaQuitEvents"]
  struct QuitEvents;

  impl QuitEvents {
    #[unsafe(method(quit:withReply:))]
    fn quit(&self, event: &NSAppleEventDescriptor, _reply: &NSAppleEventDescriptor) {
      if ends_session(event) {
        // Apple events arrive on the main thread.
        if let Some(main_thread) = MainThreadMarker::new() {
          NSApplication::sharedApplication(main_thread).terminate(None);
        }
        return;
      }
      let observer = QUIT_OBSERVER
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
      if let Some(observer) = observer {
        observer();
      }
    }
  }
);

fn ends_session(event: &NSAppleEventDescriptor) -> bool {
  // SAFETY: the method takes one four-character code and returns a descriptor
  // or nil, as its declaration says.
  let reason: Option<Retained<NSAppleEventDescriptor>> =
    unsafe { msg_send![event, attributeDescriptorForKeyword: REASON] };
  reason.is_some_and(|reason| {
    SESSION_ENDS
      .iter()
      .any(|ends| reason.typeCodeValue() == *ends || reason.enumCodeValue() == *ends)
  })
}

/// Hands every quit another program or the Dock asks for to `asked` instead of
/// ending the app. A quit for the end of the session still ends it. To be
/// called on the main thread once the app has finished launching, since AppKit
/// registers its own answer until then; `false` off the main thread.
pub fn observe_quit_events(asked: impl Fn() + Send + Sync + 'static) -> bool {
  if MainThreadMarker::new().is_none() {
    return false;
  }
  *QUIT_OBSERVER.lock().unwrap_or_else(PoisonError::into_inner) = Some(Arc::new(asked));
  // SAFETY: `init` of NSObject, on an object just allocated.
  let handler: Retained<QuitEvents> =
    unsafe { msg_send![super(QuitEvents::alloc().set_ivars(())), init] };
  // The manager does not keep its handlers alive; this one stays for good.
  let handler: &AnyObject = Box::leak(Box::new(handler));
  // SAFETY: `handler` lives as long as the program and answers the selector,
  // which takes the event and its reply. The codes are plain integers.
  unsafe {
    let () = msg_send![
      &*NSAppleEventManager::sharedAppleEventManager(),
      setEventHandler: handler,
      andSelector: sel!(quit:withReply:),
      forEventClass: CORE_EVENTS,
      andEventID: QUIT
    ];
  }
  true
}

#[cfg(test)]
mod tests {
  use super::*;

  fn quit_event(reason: Option<u32>) -> Retained<NSAppleEventDescriptor> {
    let no_target: Option<&NSAppleEventDescriptor> = None;
    // SAFETY: the arguments have the types the method declares; no target,
    // an automatic return id and no transaction.
    let event: Retained<NSAppleEventDescriptor> = unsafe {
      msg_send![
        objc2::class!(NSAppleEventDescriptor),
        appleEventWithEventClass: CORE_EVENTS,
        eventID: QUIT,
        targetDescriptor: no_target,
        returnID: -1_i16,
        transactionID: 0_i32
      ]
    };
    if let Some(reason) = reason {
      let reason = NSAppleEventDescriptor::descriptorWithTypeCode(reason);
      // SAFETY: a live descriptor and a four-character code, as declared.
      unsafe {
        let () =
          msg_send![&*event, setAttributeDescriptor: &*reason, forKeyword: REASON];
      }
    }
    event
  }

  #[test]
  fn only_a_quit_for_the_end_of_the_session_ends_the_app_unasked() {
    for reason in SESSION_ENDS {
      assert!(ends_session(&quit_event(Some(reason))), "{reason:#x}");
    }
    // The Dock and other programs give no reason, or one of their own.
    assert!(!ends_session(&quit_event(None)));
    assert!(!ends_session(&quit_event(Some(u32::from_be_bytes(
      *b"quia"
    )))));
  }
}
