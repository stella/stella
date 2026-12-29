// A harness-free executable keeps AppKit on the process main thread. Include
// the production implementation to exercise its private window-configuration seam.
#[cfg(target_os = "macos")]
include!("../src/park.rs");
#[cfg(target_os = "macos")]
#[path = "../src/activation.rs"]
mod activation;

/// Dispatches AppKit events until `condition` holds: activation changes reach
/// the process as events, and the harness has no running event loop. False
/// when it still does not hold after a bounded number of event waits.
#[cfg(target_os = "macos")]
fn pump_until(application: &NSApplication, condition: impl Fn() -> bool) -> bool {
  const EVENT_WAITS: usize = 200;

  for _ in 0..EVENT_WAITS {
    if condition() {
      return true;
    }
    pump_once(application);
  }
  condition()
}

/// Waits a bounded time for one AppKit event and dispatches it.
#[cfg(target_os = "macos")]
fn pump_once(application: &NSApplication) {
  use objc2_app_kit::NSEventMask;
  use objc2_foundation::{NSDate, NSDefaultRunLoopMode};

  const EVENT_WAIT_SECONDS: f64 = 0.05;

  let until = NSDate::dateWithTimeIntervalSinceNow(EVENT_WAIT_SECONDS);
  // SAFETY: NSDefaultRunLoopMode is an immutable Foundation constant.
  let mode = unsafe { NSDefaultRunLoopMode };
  if let Some(event) = application.nextEventMatchingMask_untilDate_inMode_dequeue(
    NSEventMask::Any,
    Some(&until),
    mode,
    true,
  ) {
    application.sendEvent(&event);
  }
}

/// Waits for an activation request to settle and reports whether the system
/// granted it. From macOS 14 activation is cooperative and a request may be
/// declined ("doesn't guarantee app activation", see `activation.rs`); this
/// harness cannot supply the user's own action, so there a decline is
/// asserted as the typed outcome production reports, and the caller skips what
/// depends on activation. Below macOS 14 activation ignores other apps and
/// must succeed.
#[cfg(target_os = "macos")]
fn settled_activation(application: &NSApplication, editor: &NSWindow) -> bool {
  use activation::EditingWindowActivation;

  if pump_until(application, || {
    application.isActive() && editor.isKeyWindow()
  }) {
    assert_eq!(
      activation::editing_window_activation(application, editor),
      EditingWindowActivation::Active
    );
    return true;
  }
  assert!(
    objc2::available!(macos = 14.0),
    "below macOS 14 the editor must be the key window of the active app"
  );
  assert_eq!(
    activation::editing_window_activation(application, editor),
    EditingWindowActivation::Declined
  );
  eprintln!(
    "the system declined activation without a user action; activation is not observed"
  );
  false
}

/// Requests activation for `editor` and reports whether the system granted it.
#[cfg(target_os = "macos")]
fn activated(application: &NSApplication, editor: &NSWindow) -> bool {
  use activation::ActivationRequest;

  match activation::activate_with_key_window(application, editor) {
    ActivationRequest::AlreadyActive => {
      assert!(editor.isKeyWindow());
      true
    }
    ActivationRequest::Requested => settled_activation(application, editor),
    outcome @ (ActivationRequest::NoWindow | ActivationRequest::NotOnMainThread) => {
      panic!("a native window on the main thread cannot report {outcome:?}")
    }
  }
}

/// Leaves `previous` as the active app the way production does when the
/// editor closes: an active stella yields to it through `return_activation`.
/// `NSApplication.deactivate()` is not that path, and once the system has
/// granted stella activation it can leave stella active. An inactive stella
/// (the system declined its request) must not take activation from anyone,
/// so the hand-back reports exactly that.
#[cfg(target_os = "macos")]
fn hand_activation_to(
  application: &NSApplication,
  previous: &objc2_app_kit::NSRunningApplication,
) {
  use activation::{ActivationReturn, return_activation};

  if application.isActive() {
    assert_eq!(
      return_activation(previous.processIdentifier()),
      ActivationReturn::Requested
    );
    assert!(
      pump_until(application, || previous.isActive()
        && !application.isActive()),
      "the hand-back must make the previous app active and stella inactive"
    );
  } else {
    assert_eq!(
      return_activation(previous.processIdentifier()),
      ActivationReturn::NotActive
    );
  }
}

/// A mouse-down in the middle of `window`'s 100-point content area, or a
/// key-down for "a", as AppKit would dispatch it to `window`.
#[cfg(target_os = "macos")]
fn input_event(
  window: &NSWindow,
  kind: objc2_app_kit::NSEventType,
) -> objc2::rc::Retained<objc2_app_kit::NSEvent> {
  use objc2_app_kit::{NSEvent, NSEventModifierFlags, NSEventType};
  use objc2_foundation::{NSPoint, NSString};

  /// `kVK_ANSI_A` from Carbon's `Events.h`.
  const ANSI_A_KEY_CODE: u16 = 0x00;

  let location = NSPoint::new(50.0, 50.0);
  let event = if kind == NSEventType::KeyDown {
    let characters = NSString::from_str("a");
    NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
      kind,
      location,
      NSEventModifierFlags::empty(),
      0.0,
      window.windowNumber(),
      None,
      &characters,
      &characters,
      false,
      ANSI_A_KEY_CODE,
    )
  } else {
    NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
      kind,
      location,
      NSEventModifierFlags::empty(),
      0.0,
      window.windowNumber(),
      None,
      0,
      1,
      1.0,
    )
  };
  event.expect("AppKit creates input events for an on-screen window")
}

/// What the page itself says about its text field: whether the document has
/// the focus, and whether the field matches `:focus`. WebKit draws the caret
/// exactly when both hold.
#[cfg(target_os = "macos")]
fn field_focus(
  application: &NSApplication,
  page: &objc2_web_kit::WKWebView,
) -> Option<String> {
  use objc2::runtime::AnyObject;
  use objc2_foundation::{NSError, NSString};
  use std::cell::RefCell;
  use std::rc::Rc;

  let answer = Rc::new(RefCell::new(None));
  let answered = Rc::clone(&answer);
  let completion =
    block2::RcBlock::new(move |value: *mut AnyObject, _error: *mut NSError| {
      // SAFETY: WebKit hands the block a valid object or null for the call.
      let text = unsafe { value.as_ref() }
        .and_then(|value| value.downcast_ref::<NSString>())
        .map(NSString::to_string);
      answered.replace(Some(text));
    });
  // SAFETY: called on the main thread with a live web view; the script only
  // reads the inline test page.
  unsafe {
    page.evaluateJavaScript_completionHandler(
      &NSString::from_str(
        "(() => { const field = document.getElementById('field'); \
         return field === null ? 'loading' : \
         `${document.hasFocus()} ${field.matches(':focus')}`; })()",
      ),
      Some(&completion),
    );
  }
  pump_until(application, || answer.borrow().is_some());
  answer.take().flatten()
}

/// Whether the page comes to report `expected` for its text field.
#[cfg(target_os = "macos")]
fn field_reports(
  application: &NSApplication,
  page: &objc2_web_kit::WKWebView,
  expected: &str,
) -> bool {
  const READS: usize = 40;

  (0..READS).any(|_| {
    if field_focus(application, page).as_deref() == Some(expected) {
      return true;
    }
    pump_once(application);
    false
  })
}

#[cfg(target_os = "macos")]
fn main() {
  use activation::{ActivationReturn, return_activation};
  use objc2::rc::{Retained, autoreleasepool};
  use objc2::runtime::{AnyClass, AnyObject, ClassBuilder};
  use objc2_app_kit::{
    NSApplicationActivationPolicy, NSBackingStoreType, NSRunningApplication,
    NSWorkspace,
  };
  use objc2_foundation::{NSPoint, NSRect, NSSize};
  use objc2_web_kit::{WKWebView, WKWebViewConfiguration};

  // A GUI test that blocks (a modal tracking loop, a window server that never
  // answers) would otherwise hold its CI job until the job's own timeout and
  // report only a cancellation.
  // The watchdog ends as soon as `finished` drops: when the test returns or
  // panics.
  const WATCHDOG: std::time::Duration = std::time::Duration::from_secs(300);
  let (finished, watched) = std::sync::mpsc::channel::<()>();
  std::thread::spawn(move || {
    if let Err(std::sync::mpsc::RecvTimeoutError::Timeout) =
      watched.recv_timeout(WATCHDOG)
    {
      eprintln!("panel_lifecycle did not finish within {WATCHDOG:?}; aborting");
      std::process::exit(1);
    }
  });

  autoreleasepool(|_| {
    let main_thread = MainThreadMarker::new().expect("AppKit requires the main thread");
    let application = NSApplication::sharedApplication(main_thread);
    // As in production, where stella lives in the menu bar.
    assert!(application.setActivationPolicy(NSApplicationActivationPolicy::Accessory));
    let own_process_id = NSRunningApplication::currentApplication().processIdentifier();
    // The app the user was in before stella's editor opened. Production
    // records it the same way, before activating. With no other app
    // frontmost, Finder, which runs in every logged-in GUI session, takes its
    // place, so every hand-back below is exercised; without either there is
    // no app to hand activation to, and the test cannot run.
    let previous_app = NSWorkspace::sharedWorkspace()
      .frontmostApplication()
      .filter(|app| app.processIdentifier() != own_process_id && !app.isTerminated())
      .or_else(|| {
        NSRunningApplication::runningApplicationsWithBundleIdentifier(
          &objc2_foundation::NSString::from_str("com.apple.finder"),
        )
        .firstObject()
        .filter(|finder| !finder.isTerminated())
      })
      .expect("another app must be running to take activation from stella");
    eprintln!(
      "activation is handed back to {:?}",
      previous_app.bundleIdentifier()
    );
    // This harness pumps events itself instead of calling run(), which
    // normally completes AppKit's launch before starting its event loop.
    application.finishLaunching();
    let frame = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(100.0, 100.0));
    for _ in 0..3 {
      // SAFETY: initialized on the main thread and retained until after close;
      // disabling release-on-close prevents AppKit consuming that ownership.
      let window = unsafe {
        let window = NSWindow::initWithContentRect_styleMask_backing_defer(
          NSWindow::alloc(main_thread),
          frame,
          NSWindowStyleMask::Borderless,
          NSBackingStoreType::Buffered,
          false,
        );
        window.setReleasedWhenClosed(false);
        window
      };
      // SAFETY: the configuration and webview are initialized and retained on
      // the main thread. The empty webview never loads a URL or user data.
      let webview = unsafe {
        let configuration = WKWebViewConfiguration::new(main_thread);
        WKWebView::initWithFrame_configuration(
          WKWebView::alloc(main_thread),
          frame,
          &configuration,
        )
      };
      window.setContentView(Some(&webview));
      let observed_class = window.class();
      for _ in 0..3 {
        configure_transient_overlay(&window);
        assert_eq!(window.class(), observed_class);
        assert!(
          window
            .collectionBehavior()
            .contains(NSWindowCollectionBehavior::FullScreenAuxiliary)
        );
        assert!(
          window
            .collectionBehavior()
            .contains(NSWindowCollectionBehavior::CanJoinAllSpaces)
        );
        assert!(std::ptr::eq::<objc2_app_kit::NSView>(
          window.contentView().as_deref().unwrap(),
          &**webview,
        ));
      }
      // WebKit unregisters its real contentLayoutRect observer here, exactly
      // as Wry does when dropping a closed registry webview. No UI is shown.
      webview.removeFromSuperview();
      assert!(webview.window().is_none());
      window.close();
    }

    // The persistent clipboard panel owns dismissal at AppKit's key-window
    // lifecycle boundary. Generic framework focus events are not reliable
    // after the runtime NSWindow is converted into this NSPanel subclass.
    let tao_window_class = {
      let mut class = ClassBuilder::new(c"StellaTestTaoWindow", NSWindow::class())
        .expect("test Tao window class must only be registered once");
      class.add_ivar::<Bool>(c"focusable");
      class.register()
    };
    let new_tao_window = || -> Retained<NSWindow> {
      // SAFETY: initialized on the main thread and retained until after close;
      // disabling release-on-close prevents AppKit consuming that ownership.
      unsafe {
        let allocated: *mut AnyObject = msg_send![tao_window_class, alloc];
        let window: *mut NSWindow = msg_send![
          allocated,
          initWithContentRect: frame,
          styleMask: NSWindowStyleMask::Borderless,
          backing: NSBackingStoreType::Buffered,
          defer: false,
        ];
        let window =
          Retained::from_raw(window).expect("test Tao window must initialize");
        window.setReleasedWhenClosed(false);
        window
      }
    };
    let panel = new_tao_window();
    let original_panel_class = panel.class();
    assert!(!class_layouts_match(
      NSWindow::class(),
      ClipboardPanel::class()
    ));
    assert!(class_layouts_match(
      original_panel_class,
      ClipboardPanel::class()
    ));

    assert!(make_nonactivating_panel(&panel));
    assert_eq!(panel.class(), ClipboardPanel::class());
    panel.setAlphaValue(1.0);
    panel.setIgnoresMouseEvents(false);
    panel.makeKeyAndOrderFront(None);
    assert!(panel.isKeyWindow());

    // Explicit dismissal (the path invoked after web content gives Escape to
    // the clipboard) uses the same native parking transition.
    set_panel_parked(&panel);
    assert_eq!(panel.alphaValue(), 0.0);
    assert!(panel.ignoresMouseEvents());

    panel.setAlphaValue(1.0);
    panel.setIgnoresMouseEvents(false);
    panel.makeKeyAndOrderFront(None);
    assert!(panel.isKeyWindow());

    let deactivations = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let observed = Arc::clone(&deactivations);
    observe_panel_deactivation(move || {
      observed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    });

    // Clicking outside transfers key status and invokes the panel override.
    panel.resignKeyWindow();

    assert_eq!(panel.alphaValue(), 0.0);
    assert!(panel.ignoresMouseEvents());
    assert_eq!(deactivations.load(std::sync::atomic::Ordering::SeqCst), 1);

    // A park the app requested marks the panel parked before key status
    // moves, so the resign that follows is not an outside click.
    panel.setAlphaValue(1.0);
    panel.setIgnoresMouseEvents(false);
    panel.makeKeyAndOrderFront(None);
    set_panel_parked(&panel);
    panel.resignKeyWindow();
    assert_eq!(deactivations.load(std::sync::atomic::Ordering::SeqCst), 1);

    // Presenting the parked panel keeps the webview as first responder: the
    // content-view visibility cycle that resumes WebKit's commits makes AppKit
    // resign the responder inside it, and a panel that is key without the
    // webview as first responder swallows every keystroke.
    // SAFETY: the configuration and webview are initialized and retained on
    // the main thread. The empty webview never loads a URL or user data.
    let webview = unsafe {
      let configuration = WKWebViewConfiguration::new(main_thread);
      WKWebView::initWithFrame_configuration(
        WKWebView::alloc(main_thread),
        frame,
        &configuration,
      )
    };
    panel.setContentView(Some(&webview));
    assert!(panel.makeFirstResponder(Some(&webview)));
    // Every open after a dismissal (Escape, copy, outside click) walks the
    // same park → present round trip, so the responder must survive it
    // repeatedly, not only on a fresh panel.
    for _ in 0..3 {
      present_panel(&panel);
      assert!(panel.isKeyWindow());
      assert_eq!(panel.alphaValue(), 1.0);
      assert!(!panel.ignoresMouseEvents());
      assert!(std::ptr::eq::<objc2_app_kit::NSResponder>(
        panel.firstResponder().as_deref().unwrap(),
        &***webview,
      ));
      park_panel(&panel);
      assert_eq!(panel.alphaValue(), 0.0);
      assert!(panel.ignoresMouseEvents());
      assert!(std::ptr::eq::<objc2_app_kit::NSResponder>(
        panel.firstResponder().as_deref().unwrap(),
        &***webview,
      ));
    }

    // Each park above gave up key status on the app's request.
    assert_eq!(deactivations.load(std::sync::atomic::Ordering::SeqCst), 1);

    // A window whose page loads ahead of its first open is parked without ever
    // having been shown: on screen for WebKit, which would suspend its page
    // otherwise, and unnoticed by the person. As in production its webview sits
    // in a plain content view and becomes first responder once it is parked.
    let ready = new_tao_window();
    let ready_content = objc2_app_kit::NSView::initWithFrame(
      objc2_app_kit::NSView::alloc(main_thread),
      frame,
    );
    // SAFETY: the configuration and webview are initialized and retained on
    // the main thread. The empty webview never loads a URL or user data.
    let ready_webview = unsafe {
      let configuration = WKWebViewConfiguration::new(main_thread);
      WKWebView::initWithFrame_configuration(
        WKWebView::alloc(main_thread),
        frame,
        &configuration,
      )
    };
    ready_content.addSubview(&ready_webview);
    ready.setContentView(Some(&ready_content));
    present_panel(&panel);
    assert!(!ready.isVisible());
    let was_active = application.isActive();

    assert!(park_unshown_panel(&ready));

    assert!(ready.isVisible());
    assert!(!panel_presented(&ready));
    assert_eq!(ready.alphaValue(), 0.0);
    assert!(ready.ignoresMouseEvents());
    assert!(!ready.isKeyWindow());
    assert!(panel.isKeyWindow(), "parking must not take the keyboard");
    ready.makeKeyWindow();
    assert!(
      !ready.canBecomeKeyWindow() && !ready.isKeyWindow() && panel.isKeyWindow(),
      "a window nobody can see must refuse the keyboard"
    );
    assert_eq!(application.isActive(), was_active);
    assert!(ready.makeFirstResponder(Some(&ready_webview)));
    assert!(panel.isKeyWindow());

    // Its first open is then the same as any later one.
    park_panel(&panel);
    present_panel(&ready);
    assert!(ready.canBecomeKeyWindow());
    assert!(ready.isKeyWindow());
    assert!(panel_presented(&ready));
    assert!(std::ptr::eq::<objc2_app_kit::NSResponder>(
      ready.firstResponder().as_deref().unwrap(),
      &***ready_webview,
    ));
    park_panel(&ready);
    assert!(!ready.canBecomeKeyWindow());
    assert_eq!(deactivations.load(std::sync::atomic::Ordering::SeqCst), 1);
    ready.close();
    // Outlives the pool for the same reason as the panel below.
    std::mem::forget(ready_webview);
    std::mem::forget(ready);

    // The editor is an ordinary window that activates the app: WebKit draws
    // the caret and focus ring only in the active app's key window, and a
    // non-activating panel would leave the app inactive while it is key.
    // SAFETY: initialized on the main thread and retained until after close;
    // disabling release-on-close prevents AppKit consuming that ownership.
    let editor = unsafe {
      let editor = NSWindow::initWithContentRect_styleMask_backing_defer(
        NSWindow::alloc(main_thread),
        frame,
        NSWindowStyleMask::Titled
          | NSWindowStyleMask::Closable
          | NSWindowStyleMask::Resizable,
        NSBackingStoreType::Buffered,
        false,
      );
      editor.setReleasedWhenClosed(false);
      editor
    };
    let editor_class = editor.class();
    let mut activation_observed = true;
    for _ in 0..3 {
      // Production opens the editor while another app is active.
      hand_activation_to(&application, &previous_app);

      if !activated(&application, &editor) {
        activation_observed = false;
        editor.orderOut(None);
        break;
      }
      assert!(std::ptr::eq::<NSWindow>(
        application.keyWindow().as_deref().unwrap(),
        &*editor,
      ));
      // Presenting keeps the runtime class WebKit registers its observers
      // against, unlike the clipboard panel's conversion.
      assert_eq!(editor.class(), editor_class);

      assert_eq!(
        return_activation(previous_app.processIdentifier()),
        ActivationReturn::Requested
      );
      editor.orderOut(None);
      assert!(
        pump_until(&application, || previous_app.isActive()
          && !application.isActive()),
        "closing the editor must reactivate the app frontmost before it opened"
      );
    }

    // The hand-back never takes activation from wherever the user went.
    hand_activation_to(&application, &previous_app);
    assert_eq!(
      return_activation(own_process_id),
      ActivationReturn::NotActive
    );

    // An app that is no longer running cannot be reactivated, and stella
    // stays active. macOS process identifiers stay far below i32::MAX, so
    // it names no running app.
    if activation_observed && activated(&application, &editor) {
      assert_eq!(
        return_activation(i32::MAX),
        ActivationReturn::PreviousAppGone
      );
      assert!(application.isActive());
    }
    editor.orderOut(None);

    // A page loaded in a window that was never shown, as the prewarmed editor
    // is: its field took the DOM focus out of sight. Presenting the window
    // hands the page the keyboard.
    // SAFETY: initialized on the main thread and retained until after close;
    // disabling release-on-close prevents AppKit consuming that ownership.
    let prewarmed = unsafe {
      let window = NSWindow::initWithContentRect_styleMask_backing_defer(
        NSWindow::alloc(main_thread),
        frame,
        NSWindowStyleMask::Titled | NSWindowStyleMask::Resizable,
        NSBackingStoreType::Buffered,
        false,
      );
      window.setReleasedWhenClosed(false);
      window
    };
    let prewarmed_content = objc2_app_kit::NSView::initWithFrame(
      objc2_app_kit::NSView::alloc(main_thread),
      frame,
    );
    // SAFETY: the configuration and webview are initialized and retained on
    // the main thread. The page is inline and loads nothing.
    let page = unsafe {
      let configuration = WKWebViewConfiguration::new(main_thread);
      let page = WKWebView::initWithFrame_configuration(
        WKWebView::alloc(main_thread),
        frame,
        &configuration,
      );
      page.loadHTMLString_baseURL(
        &objc2_foundation::NSString::from_str(
          "<div id=field contenteditable>clip</div>\
           <script>document.getElementById('field').focus()</script>",
        ),
        None,
      );
      page
    };
    prewarmed_content.addSubview(&page);
    prewarmed.setContentView(Some(&prewarmed_content));
    let page_holds_keyboard = || {
      prewarmed.firstResponder().is_some_and(|responder| {
        std::ptr::eq::<objc2_app_kit::NSResponder>(&*responder, &***page)
      })
    };
    assert!(
      field_reports(&application, &page, "false false"),
      "a page nobody can see must not report the focus"
    );
    activation::remember_editing_window(
      main_thread,
      &prewarmed,
      activation::EditingWindow::ClipboardEditor,
    );
    // The first open and a reopen after the editor was hidden.
    for _ in 0..2 {
      hand_activation_to(&application, &previous_app);
      // The window may hold the keyboard itself, whatever the page did while
      // it was out of sight.
      assert!(prewarmed.makeFirstResponder(None));
      assert!(!page_holds_keyboard());
      let active = activated(&application, &prewarmed);
      assert!(page_holds_keyboard());
      if active {
        assert!(
          field_reports(&application, &page, "true true"),
          "the presented editor must draw its caret"
        );
        // The window taking the keyboard back is what hides the caret.
        assert!(prewarmed.makeFirstResponder(None));
        assert!(field_reports(&application, &page, "false false"));
        // Presenting again, stella being active already, repairs it.
        assert!(activated(&application, &prewarmed));
        assert!(page_holds_keyboard());
        assert!(field_reports(&application, &page, "true true"));
      }
      prewarmed.orderOut(None);
    }

    // A click or keystroke in an editing window while stella is inactive
    // requests activation inside that event's own dispatch: opening the
    // editor may have been declined, or something deactivated stella while
    // it stayed open, and keystrokes still reach the editor then. Events go
    // through `sendEvent`, where AppKit runs local monitors. The editor hosts
    // a webview as first responder, as in production, so the keystroke has a
    // view to go to.
    // SAFETY: the configuration and webview are initialized and retained on
    // the main thread. The empty webview never loads a URL or user data.
    let editor_webview = unsafe {
      let configuration = WKWebViewConfiguration::new(main_thread);
      WKWebView::initWithFrame_configuration(
        WKWebView::alloc(main_thread),
        frame,
        &configuration,
      )
    };
    // A mouse-down goes to a plain view: a right mouse-down in a webview opens
    // its context menu, whose tracking loop waits for a person and never
    // returns on a CI runner.
    let editor_plain_view = objc2_app_kit::NSView::initWithFrame(
      objc2_app_kit::NSView::alloc(main_thread),
      frame,
    );
    use activation::{EditingWindow, InputActivation, InputActivationMonitor};
    assert_eq!(
      activation::install_input_activation(),
      InputActivationMonitor::Installed
    );
    assert_eq!(
      activation::install_input_activation(),
      InputActivationMonitor::AlreadyInstalled
    );
    if activated(&application, &prewarmed) {
      // Input repairs it as well, before the keystroke is dispatched.
      assert!(prewarmed.makeFirstResponder(None));
      application.sendEvent(&input_event(
        &prewarmed,
        objc2_app_kit::NSEventType::KeyDown,
      ));
      assert_eq!(
        activation::LAST_INPUT_ACTIVATION.get(),
        Some(InputActivation::AlreadyActive)
      );
      assert!(page_holds_keyboard());
    }
    prewarmed.orderOut(None);
    page.removeFromSuperview();
    prewarmed.close();
    activation::remember_editing_window(
      main_thread,
      &editor,
      EditingWindow::ClipboardEditor,
    );
    for kind in [
      objc2_app_kit::NSEventType::LeftMouseDown,
      objc2_app_kit::NSEventType::RightMouseDown,
      objc2_app_kit::NSEventType::KeyDown,
    ] {
      if kind == objc2_app_kit::NSEventType::KeyDown {
        editor.setContentView(Some(&editor_webview));
        assert!(editor.makeFirstResponder(Some(&editor_webview)));
      } else {
        editor.setContentView(Some(&editor_plain_view));
      }
      editor.makeKeyAndOrderFront(None);
      // Another app takes activation while the editor stays open.
      hand_activation_to(&application, &previous_app);
      activation::LAST_INPUT_ACTIVATION.set(None);
      application.sendEvent(&input_event(&editor, kind));
      assert_eq!(
        activation::LAST_INPUT_ACTIVATION.get(),
        Some(InputActivation::Requested),
        "{kind:?} in the editor must request activation"
      );
      if settled_activation(&application, &editor) {
        // Once stella is active input changes nothing.
        application.sendEvent(&input_event(&editor, kind));
        assert_eq!(
          activation::LAST_INPUT_ACTIVATION.get(),
          Some(InputActivation::AlreadyActive)
        );
      }
    }
    editor.orderOut(None);
    // WebKit unregisters its observers here, as Wry does when it drops a
    // webview; the editor keeps its own runtime class.
    editor_webview.removeFromSuperview();
    editor.close();

    // Input to the non-activating clipboard panel never makes the monitor
    // request activation, even with the panel recorded as an editing window.
    // Whether stella ends up active is not asserted: for a mouse-down sent
    // in-process, without the window server's prevents-activation handling of
    // a real click, AppKit itself activates the app (observed on macOS 27.2
    // with the monitor's decision unchanged), so only the decision is this
    // code's.
    activation::remember_editing_window(
      main_thread,
      &panel,
      EditingWindow::ClipboardEditor,
    );
    for kind in [
      objc2_app_kit::NSEventType::KeyDown,
      objc2_app_kit::NSEventType::LeftMouseDown,
    ] {
      panel.setAlphaValue(1.0);
      panel.setIgnoresMouseEvents(false);
      panel.orderFront(None);
      hand_activation_to(&application, &previous_app);
      activation::LAST_INPUT_ACTIVATION.set(None);
      application.sendEvent(&input_event(&panel, kind));
      assert_eq!(
        activation::LAST_INPUT_ACTIVATION.get(),
        Some(InputActivation::NonactivatingPanel),
        "{kind:?} in the panel must not request activation"
      );
    }
    set_panel_parked(&panel);

    // Activating the app for the editor leaves the clipboard panel's
    // non-activating presentation as it was. AppKit may start observing the
    // panel by then; key-value observing swaps its runtime class for an
    // `NSKVONotifying_` subclass and answers `-class` with the class it was,
    // so the panel's own answer is what still has to be the clipboard panel.
    // SAFETY: `-class` takes no arguments and returns the receiver's class;
    // the panel is retained and used on the main thread.
    let reported_panel_class: &AnyClass = unsafe { msg_send![&*panel, class] };
    assert_eq!(reported_panel_class, ClipboardPanel::class());
    assert!(
      panel
        .styleMask()
        .contains(NSWindowStyleMask::NonactivatingPanel)
    );
    assert!(panel.collectionBehavior().contains(
      NSWindowCollectionBehavior::FullScreenAuxiliary
        | NSWindowCollectionBehavior::CanJoinAllSpaces
    ));
    assert!(!panel.hidesOnDeactivate());

    panel.close();
    // The production panel lives as long as the process. Deallocating a
    // re-classed window that hosted a webview trips WebKit's observer
    // teardown (the reason transient overlays keep their class), so the
    // panel and its webview outlive the pool.
    std::mem::forget(webview);
    std::mem::forget(panel);
  });
  drop(finished);
}

#[cfg(not(target_os = "macos"))]
fn main() {}
