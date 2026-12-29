use crate::logging::best_effort;
use std::{
  sync::{Mutex, PoisonError},
  time::{Duration, Instant},
};
#[cfg(target_os = "macos")]
use tauri::window::{Effect, EffectState, EffectsBuilder};
use tauri::{
  AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewWindow,
  webview::PageLoadEvent,
};

use crate::clipboard::ClipboardAppState;
use crate::clipboard_screen_capture::ClipboardScreenCapture;
use crate::desktop_telemetry::{
  ClipboardOpenKind, DesktopErrorReport, DesktopTelemetry, DesktopTelemetryErrorCode,
  DesktopTelemetryOperation, DesktopTelemetrySpan, DesktopTelemetryWindow,
  DesktopTimingReport,
};
use crate::device_preference::DevicePreference;
use crate::onboarding::SetupWindow;
use crate::window_placement::{self, WorkArea};

pub(crate) const CLIPBOARD_WINDOW_LABEL: &str = "clipboard";
pub(crate) const CLIPBOARD_EDITOR_WINDOW_LABEL: &str = "clipboard-editor";
const CLIPBOARD_WINDOW_HEIGHT: f64 = 326.0;
const CLIPBOARD_WINDOW_INSET: f64 = 18.0;
#[cfg(target_os = "macos")]
const CLIPBOARD_WINDOW_RADIUS: f64 = 28.0;
const TEXT_EDITOR_SIZE: LogicalSize<f64> = LogicalSize::new(700.0, 520.0);
const IMAGE_EDITOR_SIZE: LogicalSize<f64> = LogicalSize::new(1000.0, 720.0);
const MIN_EDITOR_SIZE: LogicalSize<f64> = LogicalSize::new(560.0, 420.0);
/// Kept free around the editor on a small screen, title bar included.
const EDITOR_MARGIN: f64 = 64.0;

/// What the editor opens on, which decides how large it opens.
#[derive(Clone, Copy)]
pub enum EditorContent {
  Text,
  Image,
}

/// An image gets more room, to draw on; either fits the screen it opens on,
/// down to the smallest size the window can take.
fn editor_size(
  content: EditorContent,
  work_area: Option<window_placement::WorkArea>,
) -> LogicalSize<f64> {
  let size = match content {
    EditorContent::Text => TEXT_EDITOR_SIZE,
    EditorContent::Image => IMAGE_EDITOR_SIZE,
  };
  let Some(work_area) = work_area else {
    return size;
  };
  LogicalSize::new(
    (work_area.width - EDITOR_MARGIN).clamp(MIN_EDITOR_SIZE.width, size.width),
    (work_area.height - EDITOR_MARGIN).clamp(MIN_EDITOR_SIZE.height, size.height),
  )
}

/// Timing anchor for the clipboard window's creation. Page load and frontend
/// spans are measured against it, and the first snapshot read after creation
/// claims its spans once so steady-state history reads stay unmeasured.
#[derive(Default)]
pub struct ClipboardStartupTrace(Mutex<Option<StartupTrace>>);

struct StartupTrace {
  started: Instant,
  spans: StartupSpans,
}

/// A request for the window: the moment somebody starts to wait for it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct OpenRequest {
  at: Instant,
  kind: ClipboardOpenKind,
}

/// Which spans of the window's creation are still to be reported, and as what.
struct StartupSpans {
  open_kind: ClipboardOpenKind,
  snapshot_claimed: bool,
}

impl StartupSpans {
  fn new(open_kind: ClipboardOpenKind) -> Self {
    Self {
      open_kind,
      snapshot_claimed: false,
    }
  }

  fn claim_snapshot(&mut self) -> Option<ClipboardOpenKind> {
    (!std::mem::replace(&mut self.snapshot_claimed, true)).then_some(self.open_kind)
  }
}

impl ClipboardStartupTrace {
  fn begin(&self, started: Instant, open_kind: ClipboardOpenKind) {
    if let Ok(mut trace) = self.0.lock() {
      *trace = Some(StartupTrace {
        started,
        spans: StartupSpans::new(open_kind),
      });
    }
  }

  /// The window being prepared was asked for: its page load is waited for
  /// from now on. What its page already reported stays claimed.
  fn take_over(&self, requested: Instant, kind: ClipboardOpenKind) {
    if let Ok(mut trace) = self.0.lock()
      && let Some(trace) = trace.as_mut()
    {
      trace.started = requested;
      trace.spans.open_kind = kind;
    }
  }

  /// The request the window is created for.
  fn request(&self) -> Option<OpenRequest> {
    self.0.lock().ok()?.as_ref().map(|trace| OpenRequest {
      at: trace.started,
      kind: trace.spans.open_kind,
    })
  }

  pub fn open_kind(&self) -> Option<ClipboardOpenKind> {
    self
      .0
      .lock()
      .ok()?
      .as_ref()
      .map(|trace| trace.spans.open_kind)
  }

  /// Open kind for the first snapshot read after the window was created;
  /// `None` for every later read.
  pub fn claim_snapshot(&self) -> Option<ClipboardOpenKind> {
    self
      .0
      .lock()
      .ok()?
      .as_mut()
      .and_then(|trace| trace.spans.claim_snapshot())
  }
}

/// Who asked for the window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AskedBy {
  /// Starting the app brings it up without anyone asking.
  Launch,
  Person,
}

impl ClipboardOpenKind {
  fn asked_by(self) -> AskedBy {
    match self {
      Self::Launch => AskedBy::Launch,
      Self::FirstOpen | Self::Prepared | Self::Reopen => AskedBy::Person,
    }
  }
}

/// How far the clipboard window is. Closing hides it; only a close the system
/// forces destroys it, and the next request creates it again.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum WindowStage {
  #[default]
  NotCreated,
  /// Created hidden ahead of its first open; its page is loading.
  Preparing,
  /// Out of sight with its page loaded, not opened yet.
  Prepared,
  /// Asked for; its page is loading and shows it once done.
  Opening(AskedBy),
  /// Shown, but no open has reached its first paint yet.
  Opened,
  /// The first paint claimed the editor prewarm, even if it is still delayed.
  Painted,
}

/// What asking for the window takes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OpenStep {
  Create,
  /// The page of a window being prepared shows it instead.
  TakeOver,
  /// Already asked for: its page is about to show it.
  Wait,
  Present(ClipboardOpenKind),
}

/// What a loaded page means for its window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LoadedStep {
  /// Somebody waits for the window.
  Present,
  /// Nobody does yet: it is kept ready out of sight.
  KeepReady,
  /// The page loaded again: its window stays as it is.
  Leave,
}

impl WindowStage {
  fn open(&mut self, asked_by: AskedBy) -> OpenStep {
    let (next, step) = match *self {
      Self::NotCreated => (Self::Opening(asked_by), OpenStep::Create),
      Self::Preparing => (Self::Opening(asked_by), OpenStep::TakeOver),
      Self::Opening(AskedBy::Launch) => (Self::Opening(asked_by), OpenStep::Wait),
      Self::Opening(AskedBy::Person) => {
        (Self::Opening(AskedBy::Person), OpenStep::Wait)
      }
      // Stays prepared until it is really up: a failed first open is tried
      // again as one.
      Self::Prepared => (
        Self::Prepared,
        OpenStep::Present(ClipboardOpenKind::Prepared),
      ),
      Self::Opened | Self::Painted => {
        (*self, OpenStep::Present(ClipboardOpenKind::Reopen))
      }
    };
    *self = next;
    step
  }

  /// True when the window may be created ahead: nobody asked for it yet.
  fn prepare(&mut self) -> bool {
    if *self != Self::NotCreated {
      return false;
    }
    *self = Self::Preparing;
    true
  }

  /// The page loaded. A reload never brings the window up, and what a start
  /// opens by itself stays away from an open setup.
  fn page_loaded(&mut self, setup: SetupWindow) -> LoadedStep {
    let step = match *self {
      Self::Preparing => LoadedStep::KeepReady,
      Self::Opening(AskedBy::Launch) if setup == SetupWindow::Open => {
        LoadedStep::KeepReady
      }
      Self::Opening(AskedBy::Launch | AskedBy::Person) => LoadedStep::Present,
      Self::NotCreated | Self::Prepared | Self::Opened | Self::Painted => {
        return LoadedStep::Leave;
      }
    };
    *self = Self::Prepared;
    step
  }

  /// The window is up.
  fn presented(&mut self) {
    if *self == Self::Prepared {
      *self = Self::Opened;
    }
  }

  fn claim_editor_prewarm(&mut self) -> bool {
    if *self != Self::Opened {
      return false;
    }
    *self = Self::Painted;
    true
  }

  /// There is no window, as it could not be created or was destroyed: the
  /// next request creates it. True when somebody still waits for this one.
  fn gone(&mut self) -> bool {
    matches!(std::mem::replace(self, Self::NotCreated), Self::Opening(_))
  }
}

#[derive(Default)]
pub struct ClipboardWindowStage(Mutex<WindowStage>);

fn change_stage<T>(app: &AppHandle, change: impl FnOnce(&mut WindowStage) -> T) -> T {
  let stage = app.state::<ClipboardWindowStage>();
  // The stage is a plain value, so a panic elsewhere cannot leave it
  // half-written.
  change(&mut stage.0.lock().unwrap_or_else(PoisonError::into_inner))
}

/// Why the clipboard window hid.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
enum HideReason {
  /// Escape, a copy, the shortcut, or another close the window asked for.
  Requested,
  /// Another window or app took activation: an outside click.
  Deactivated,
}

/// What the clipboard webview is told about its window. Native presentation
/// owns the session: page focus and blur also fire for focus moves inside
/// the host window (WebView2), so they never start or end one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum WindowSessionEvent {
  Opened,
  Hidden { reason: HideReason },
}

pub const WINDOW_SESSION_EVENT: &str = "clipboard-window-session";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum WindowPresence<Request = OpenRequest> {
  #[default]
  Hidden,
  Presented {
    /// The request that brought the window up, until its page says that the
    /// clips are painted.
    unpainted: Option<Request>,
  },
}

impl<Request: Copy> WindowPresence<Request> {
  /// `Opened` only when the window was hidden: showing a window that is
  /// already up (the tray while it is open) keeps its session.
  fn open(&mut self, request: Option<Request>) -> Option<WindowSessionEvent> {
    match *self {
      Self::Hidden => {
        *self = Self::Presented { unpainted: request };
        Some(WindowSessionEvent::Opened)
      }
      Self::Presented { .. } => None,
    }
  }

  /// The request whose wait ends with this paint. A page also paints while
  /// nobody looks, and again after the first frame: neither ends a wait.
  fn painted(&mut self) -> Option<Request> {
    match self {
      Self::Presented { unpainted } => unpainted.take(),
      Self::Hidden => None,
    }
  }

  /// One `Hidden` per session, whichever signal reports the end first:
  /// AppKit's resign-key hook, the framework focus event and an explicit
  /// hide can all report the same dismissal.
  fn hide(&mut self, reason: HideReason) -> Option<WindowSessionEvent> {
    match std::mem::replace(self, Self::Hidden) {
      Self::Presented { .. } => Some(WindowSessionEvent::Hidden { reason }),
      Self::Hidden => None,
    }
  }
}

/// Whether the clipboard window is presented, as native presentation last
/// changed it.
#[derive(Default)]
pub struct ClipboardWindowSession(Mutex<WindowPresence>);

impl ClipboardWindowSession {
  fn change<T>(&self, change: impl FnOnce(&mut WindowPresence) -> T) -> T {
    // The presence is a plain value, so a panic elsewhere cannot leave it
    // half-written.
    change(&mut self.0.lock().unwrap_or_else(PoisonError::into_inner))
  }
}

fn change_window_session(
  app: &AppHandle,
  change: impl FnOnce(&mut WindowPresence) -> Option<WindowSessionEvent>,
) {
  let Some(event) = app.state::<ClipboardWindowSession>().change(change) else {
    return;
  };
  if app
    .emit_to(CLIPBOARD_WINDOW_LABEL, WINDOW_SESSION_EVENT, event)
    .is_ok()
  {
    return;
  }
  // A lost `Hidden` drops the selection an outside click commits.
  tracing::warn!("clipboard window session could not be announced");
  let operation = match event {
    WindowSessionEvent::Opened => DesktopTelemetryOperation::ClipboardWindowOpen,
    WindowSessionEvent::Hidden { .. } => DesktopTelemetryOperation::ClipboardWindowHide,
  };
  capture_window_error(app, operation, DesktopTelemetryWindow::Clipboard);
}

fn begin_window_session(app: &AppHandle, request: Option<OpenRequest>) {
  change_window_session(app, |presence| presence.open(request));
}

/// The page painted its clips. The first time after each open this reports how
/// long the person waited, from the request in this process: a page that has
/// to wake up first cannot measure that itself.
pub fn clips_painted(app: &AppHandle) {
  let painted = app
    .state::<ClipboardWindowSession>()
    .change(WindowPresence::painted);
  if let Some(request) = painted {
    capture_window_timing(
      app,
      DesktopTelemetrySpan::ClipboardOpenPaint,
      request.at.elapsed(),
      request.kind,
    );
    if change_stage(app, WindowStage::claim_editor_prewarm) {
      prewarm_editor(app);
    }
  }
}

fn end_window_session(app: &AppHandle, reason: HideReason) {
  change_window_session(app, |presence| presence.hide(reason));
  // Off the main thread: a clipboard command may hold the lock while it
  // waits for it.
  let Some(clips) = app.try_state::<ClipboardAppState>() else {
    return;
  };
  let clips = clips.inner().clone();
  let ended = Instant::now();
  tauri::async_runtime::spawn_blocking(move || match clips.lock() {
    Ok(mut clips) => clips.forget_deleted_item(ended),
    Err(error) => {
      tracing::warn!(error = %error, "a deleted clip was not forgotten");
    }
  });
}

fn capture_window_timing(
  app: &AppHandle,
  span: DesktopTelemetrySpan,
  duration: Duration,
  open_kind: ClipboardOpenKind,
) {
  if let Some(telemetry) = app.try_state::<DesktopTelemetry>() {
    telemetry.capture_timing(DesktopTimingReport {
      window: DesktopTelemetryWindow::Clipboard,
      span,
      duration,
      open_kind: Some(open_kind),
      item_count: None,
      payload_bytes: None,
    });
  }
}

fn capture_window_error(
  app: &AppHandle,
  operation: DesktopTelemetryOperation,
  window: DesktopTelemetryWindow,
) {
  if let Some(telemetry) = app.try_state::<DesktopTelemetry>() {
    telemetry.capture(DesktopErrorReport {
      window,
      operation,
      code: DesktopTelemetryErrorCode::WindowUnavailable,
    });
  }
}

/// The rail's frame docked to the bottom of a work area, inset on all sides
/// and shortened when the area is too low for the full height.
fn docked_frame(work_area: WorkArea) -> DockedRect {
  let width = (work_area.width - (CLIPBOARD_WINDOW_INSET * 2.0)).max(1.0);
  let available_height = (work_area.height - (CLIPBOARD_WINDOW_INSET * 2.0)).max(1.0);
  let height = CLIPBOARD_WINDOW_HEIGHT.min(available_height);
  DockedRect {
    x: work_area.x + CLIPBOARD_WINDOW_INSET,
    y: work_area.y + work_area.height - height - CLIPBOARD_WINDOW_INSET,
    width,
    height,
  }
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct DockedRect {
  x: f64,
  y: f64,
  width: f64,
  height: f64,
}

/// Docks the rail to the bottom of the target screen. With no screen known the
/// window keeps its last frame.
fn position_window(app: &AppHandle, window: &WebviewWindow) {
  let Some(work_area) = window_placement::target_work_area(app) else {
    return;
  };
  let frame = docked_frame(work_area);
  best_effort(
    window_placement::place_window(
      window,
      work_area,
      LogicalPosition::new(frame.x, frame.y),
      LogicalSize::new(frame.width, frame.height),
    ),
    "clipboard window was not placed",
  );
}

/// Runs `f` on the main thread and waits for its result; `default` when the
/// event loop is gone or does not answer in time.
#[cfg(target_os = "macos")]
fn on_main_thread<T: Send + 'static>(
  window: &WebviewWindow,
  default: T,
  f: impl FnOnce(&WebviewWindow) -> T + Send + 'static,
) -> T {
  let cloned = window.clone();
  window_placement::on_main_thread(window.app_handle(), default, move || f(&cloned))
}

/// Shows the window as the key window without activating the app: the app the
/// user was working in stays frontmost and gets its caret back on dismissal.
/// Falls back to an activating show when the panel cannot be presented.
#[cfg(target_os = "macos")]
fn present(window: &WebviewWindow) -> tauri::Result<()> {
  let presented = on_main_thread(window, false, |window| {
    stella_desktop_macos::present_key_panel(window)
  });
  if presented {
    return Ok(());
  }
  window.show().and_then(|()| window.set_focus())
}

#[cfg(not(target_os = "macos"))]
fn present(window: &WebviewWindow) -> tauri::Result<()> {
  window.show().and_then(|()| window.set_focus())
}

/// Shows the editor as the key window of the active app: WebKit draws the
/// caret and focus ring only in an active app's key window. The editor opens
/// from the non-activating clipboard panel, so the app the user was in is
/// still frontmost; it is recorded here, before activation, and gets
/// activation back when the editor closes.
///
/// A reopen reaches this synchronously from the Edit click: Tauri runs
/// synchronous commands on the main thread, so the activation request is
/// stella's direct response to the user's click in the panel. The panel's
/// prevents-activation state stops only the window server activating stella
/// on that click itself; the click is still delivered to stella.
///
/// A first open presents once the editor page has loaded, detached from the
/// click. Activating at the click instead, before the window can be shown,
/// would make stella active with no key window of its own: AppKit could then
/// bring an open main window over the app the person is in. The system may
/// decline the detached request; the person's first click or keystroke in the
/// editor then asks again from inside that event (`install_input_activation`).
#[cfg(target_os = "macos")]
fn present_editor(window: &WebviewWindow) -> tauri::Result<()> {
  use stella_desktop_macos::{ActivationRequest, EditingWindow};

  let request = on_main_thread(window, ActivationRequest::NotOnMainThread, |window| {
    remember_return_app(window);
    stella_desktop_macos::present_activating_window(
      window,
      EditingWindow::ClipboardEditor,
    )
  });
  match request {
    ActivationRequest::AlreadyActive => Ok(()),
    ActivationRequest::Requested => {
      confirm_activation(window);
      Ok(())
    }
    ActivationRequest::NoWindow | ActivationRequest::NotOnMainThread => {
      tracing::warn!(?request, "clipboard editor was not presented natively");
      window.show().and_then(|()| window.set_focus())
    }
  }
}

/// How long the system gets to answer an activation request before the
/// editor's state is read: it answers after the request returns, once the app
/// receives the activation event.
#[cfg(target_os = "macos")]
const ACTIVATION_SETTLE: Duration = Duration::from_millis(500);

/// Which app is frontmost when the editor is found in an inactive stella.
#[cfg(target_os = "macos")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DeclinedFrontmost {
  /// The app the editor opened over is still frontmost: the system declined
  /// the request.
  ReturnApp,
  /// Another app is frontmost: the person moved on before the check.
  PersonMovedOn,
  /// The app the editor opened over, or the frontmost app, is unknown.
  Unknown,
}

#[cfg(target_os = "macos")]
fn declined_frontmost(
  return_app: Option<i32>,
  frontmost: Option<i32>,
) -> DeclinedFrontmost {
  match (return_app, frontmost) {
    (Some(return_app), Some(frontmost)) if return_app == frontmost => {
      DeclinedFrontmost::ReturnApp
    }
    (Some(_), Some(_)) => DeclinedFrontmost::PersonMovedOn,
    (None, _) | (_, None) => DeclinedFrontmost::Unknown,
  }
}

/// Reports a declined activation: the editor is then on screen in an inactive
/// app and shows no caret until the person clicks or types in it. Reported
/// only while the app the editor opened over is still frontmost; another app
/// in front means the person switched apps before the check.
#[cfg(target_os = "macos")]
fn confirm_activation(window: &WebviewWindow) {
  let window = window.clone();
  tauri::async_runtime::spawn(async move {
    tokio::time::sleep(ACTIVATION_SETTLE).await;
    let app = window.app_handle().clone();
    let checked = app.run_on_main_thread(move || {
      use stella_desktop_macos::EditingWindowActivation;

      let activation = stella_desktop_macos::editing_window_activation(&window);
      match activation {
        EditingWindowActivation::Active
        | EditingWindowActivation::OtherWindowKey
        | EditingWindowActivation::NotVisible => {}
        EditingWindowActivation::Declined => {
          let frontmost = declined_frontmost(
            window.state::<ClipboardEditorSessions>().return_app(),
            crate::foreground_app::current_on_main_thread()
              .map(|foreground| foreground.process_id),
          );
          match frontmost {
            DeclinedFrontmost::ReturnApp => {
              tracing::warn!(
                "the system declined activating stella for the clipboard editor"
              );
              if let Some(telemetry) = window.try_state::<DesktopTelemetry>() {
                telemetry.capture(DesktopErrorReport {
                  window: DesktopTelemetryWindow::ClipboardEditor,
                  operation: DesktopTelemetryOperation::ClipboardWindowOpen,
                  code: DesktopTelemetryErrorCode::ActivationDeclined,
                });
              }
            }
            DeclinedFrontmost::PersonMovedOn | DeclinedFrontmost::Unknown => {
              tracing::debug!(
                ?frontmost,
                "clipboard editor is inactive; not reported as declined"
              );
            }
          }
        }
        EditingWindowActivation::NoWindow
        | EditingWindowActivation::NotOnMainThread => {
          tracing::warn!(?activation, "clipboard editor activation could not be read");
        }
      }
    });
    best_effort(checked, "clipboard editor activation was not checked");
  });
}

#[cfg(not(target_os = "macos"))]
fn present_editor(window: &WebviewWindow) -> tauri::Result<()> {
  window.show().and_then(|()| window.set_focus())
}

/// Records the frontmost app unless it is stella itself: reopening the editor
/// while stella is active keeps the app recorded when it first opened.
#[cfg(target_os = "macos")]
fn remember_return_app(window: &WebviewWindow) {
  let Some(foreground) = crate::foreground_app::current_on_main_thread() else {
    return;
  };
  if u32::try_from(foreground.process_id).is_ok_and(|id| id == std::process::id()) {
    return;
  }
  window
    .state::<ClipboardEditorSessions>()
    .remember_return_app(foreground.process_id);
}

/// Hands activation back to the app recorded when the editor opened, if stella
/// is still active and that app still runs.
#[cfg(target_os = "macos")]
fn return_activation(window: &WebviewWindow) {
  use stella_desktop_macos::ActivationReturn;

  let Some(process_id) = window.state::<ClipboardEditorSessions>().take_return_app()
  else {
    return;
  };
  let outcome = on_main_thread(window, ActivationReturn::NotOnMainThread, move |_| {
    stella_desktop_macos::return_activation(process_id)
  });
  match outcome {
    ActivationReturn::Requested
    | ActivationReturn::NotActive
    | ActivationReturn::PreviousAppGone => {}
    ActivationReturn::Declined | ActivationReturn::NotOnMainThread => {
      tracing::warn!(
        ?outcome,
        "clipboard editor could not return activation to the previous app"
      );
    }
  }
}

/// Parks the window instead of hiding it. Returns false when parking is not
/// possible (no main thread, no window handle); the caller then falls back to
/// ordering the window out.
#[cfg(target_os = "macos")]
fn park(window: &WebviewWindow) -> bool {
  on_main_thread(window, false, stella_desktop_macos::park_window)
}

/// Keeps a loaded window that nobody asked for yet ready to open. WebKit
/// suspends the page of a window that is not on screen, and the first open
/// would show an empty window until that page is awake again. Parked, the page
/// stays awake with its last frame, as it does between two opens.
#[cfg(target_os = "macos")]
fn keep_ready(window: &WebviewWindow) {
  if !on_main_thread(window, false, stella_desktop_macos::park_unshown_window) {
    tracing::warn!("the clipboard window could not be kept ready");
    return;
  }
  // The page of a window built out of sight is not its first responder, and
  // presenting restores the responder it finds: without this the first open
  // would swallow every keystroke. It neither activates the app nor makes the
  // window key.
  let page: &tauri::Webview = window.as_ref();
  best_effort(page.set_focus(), "the clipboard page did not take the keys");
}

/// Whether the clipboard windows are kept out of screenshots and screen
/// recordings. Hidden is the safe default whenever the preference cannot be
/// read.
fn content_protected(app: &AppHandle) -> bool {
  let Some(state) = app.try_state::<ClipboardAppState>() else {
    return true;
  };
  let Ok(manager) = state.lock() else {
    return true;
  };
  manager.screen_capture() == ClipboardScreenCapture::Hidden
}

/// Applies the preference to the windows that already exist; a window created
/// later reads it from `content_protected`.
pub fn apply_screen_capture(
  app: &AppHandle,
  capture: ClipboardScreenCapture,
) -> Result<(), String> {
  let protected = capture == ClipboardScreenCapture::Hidden;
  let mut failure = None;
  for label in [CLIPBOARD_WINDOW_LABEL, CLIPBOARD_EDITOR_WINDOW_LABEL] {
    let Some(window) = app.get_webview_window(label) else {
      continue;
    };
    if let Err(error) = window.set_content_protected(protected)
      && failure.is_none()
    {
      failure = Some(format!(
        "clipboard window screen recording setting failed: {error}"
      ));
    }
  }
  failure.map_or(Ok(()), Err)
}

pub fn show(app: &AppHandle) {
  show_as(app, Instant::now(), ClipboardOpenKind::FirstOpen);
}

pub fn show_on_launch(app: &AppHandle) {
  show_as(app, Instant::now(), ClipboardOpenKind::Launch);
}

/// `created_kind` labels the trace when the window has to be created; an
/// existing window is always a reopen.
fn show_as(app: &AppHandle, requested: Instant, created_kind: ClipboardOpenKind) {
  // Every way in (tray, shortcut, links, launch) ends here.
  if crate::managed_policy::current().clipboard_disabled {
    return;
  }
  // Starting the app also shows the window; only asking for it is use.
  if created_kind != ClipboardOpenKind::Launch {
    note_clips_opened();
  }

  let trace = app.state::<ClipboardStartupTrace>();
  let step = change_stage(app, |stage| {
    let step = stage.open(created_kind.asked_by());
    match step {
      OpenStep::Create => trace.begin(requested, created_kind),
      OpenStep::TakeOver => trace.take_over(requested, created_kind),
      OpenStep::Present(_) | OpenStep::Wait => {}
    }
    step
  });
  match step {
    OpenStep::Create => create_requested(app, requested, created_kind),
    OpenStep::TakeOver | OpenStep::Wait => {}
    OpenStep::Present(kind) => {
      present_existing(
        app,
        OpenRequest {
          at: requested,
          kind,
        },
      );
    }
  }
}

/// Creates the window somebody asked for.
fn create_requested(
  app: &AppHandle,
  requested: Instant,
  created_kind: ClipboardOpenKind,
) {
  if create_window(app, requested, created_kind).is_err() {
    change_stage(app, WindowStage::gone);
    capture_window_error(
      app,
      DesktopTelemetryOperation::ClipboardWindowOpen,
      DesktopTelemetryWindow::Clipboard,
    );
  }
}

fn present_existing(app: &AppHandle, request: OpenRequest) {
  let first_open = request.kind == ClipboardOpenKind::Prepared;
  let presented =
    app
      .get_webview_window(CLIPBOARD_WINDOW_LABEL)
      .is_some_and(|window| {
        // A window that was never on screen keeps WebKit's scrolling layers at
        // the old size when it is resized hidden, so it moves to another screen
        // only once it is up. On the same screen it already has its frame. A
        // parked window is on screen, only unseen: it moves before it shows.
        if first_open && !window.is_visible().unwrap_or(false) {
          let presented = present(&window).is_ok();
          position_window(app, &window);
          return presented;
        }
        position_window(app, &window);
        present(&window).is_ok()
      });
  if !presented {
    capture_window_error(
      app,
      DesktopTelemetryOperation::ClipboardWindowOpen,
      DesktopTelemetryWindow::Clipboard,
    );
    return;
  }
  change_stage(app, WindowStage::presented);
  begin_window_session(app, Some(request));
  capture_window_timing(
    app,
    DesktopTelemetrySpan::ClipboardWindowShow,
    request.at.elapsed(),
    request.kind,
  );
}

/// The day the clipboard window was last opened on this computer.
const LAST_OPENED_FILE_NAME: &str = "clipboard-last-opened";
/// Opened within this many days, the window is prepared at the next start.
const RECENT_USE_DAYS: i64 = 14;
/// Leaves the start of the app, and of the computer, to more urgent work.
const PREPARE_DELAY: Duration = Duration::from_secs(10);

fn note_clips_opened() {
  tauri::async_runtime::spawn_blocking(|| {
    let today = chrono::Utc::now().date_naive().to_string();
    if let Err(error) =
      DevicePreference::in_app_data(LAST_OPENED_FILE_NAME).write(&today)
    {
      tracing::warn!(%error, "the last use of the clipboard window was not kept");
    }
  });
}

fn used_recently(last_opened: Option<&str>, today: chrono::NaiveDate) -> bool {
  last_opened
    .and_then(|day| day.parse::<chrono::NaiveDate>().ok())
    .is_some_and(|day| (0..=RECENT_USE_DAYS).contains(&(today - day).num_days()))
}

/// Creates the clipboard window out of sight a while after launch, so its
/// first open finds the page loaded. Only where it was opened lately: the page
/// takes memory that nobody else should pay for.
pub fn prepare_after_launch(app: &AppHandle) {
  if crate::managed_policy::current().clipboard_disabled {
    return;
  }
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    tokio::time::sleep(PREPARE_DELAY).await;
    let recently = tauri::async_runtime::spawn_blocking(|| {
      let last_opened = DevicePreference::in_app_data(LAST_OPENED_FILE_NAME).read();
      used_recently(last_opened.as_deref(), chrono::Utc::now().date_naive())
    })
    .await
    .unwrap_or(false);
    if !recently {
      return;
    }
    let started = Instant::now();
    let trace = app.state::<ClipboardStartupTrace>();
    let preparing = change_stage(&app, |stage| {
      let preparing = stage.prepare();
      if preparing {
        trace.begin(started, ClipboardOpenKind::Prepared);
      }
      preparing
    });
    if !preparing {
      return;
    }
    let created = create_window(&app, started, ClipboardOpenKind::Prepared);
    if created.is_err() && change_stage(&app, WindowStage::gone) {
      show(&app);
    }
  });
}

/// Creates the window hidden; its page shows it once loaded, unless it is
/// only being prepared.
fn create_window(
  app: &AppHandle,
  requested: Instant,
  created_kind: ClipboardOpenKind,
) -> tauri::Result<()> {
  // Created at its docked frame: resizing the webview while the window is
  // hidden leaves WebKit's scrolling layers at the old size until a later
  // layout, which clips the rail on the first open.
  let initial_frame = window_placement::target_work_area(app).map(docked_frame);
  let builder = crate::app_window::builder(
    app,
    CLIPBOARD_WINDOW_LABEL,
    "index.html",
    crate::app_window::WindowKind::Panel,
  )
  .title("stella clipboard")
  .inner_size(
    initial_frame.map_or(1440.0, |frame| frame.width),
    initial_frame.map_or(CLIPBOARD_WINDOW_HEIGHT, |frame| frame.height),
  );
  let builder = match initial_frame {
    Some(frame) => builder.position(frame.x, frame.y),
    None => builder,
  };
  let builder = crate::app_window::hidden(builder)
    .always_on_top(true)
    .content_protected(content_protected(app))
    .decorations(false)
    // Tauri's native drag-drop handler consumes every drop on macOS and
    // Windows, so HTML5 drops (a card onto a group chip) never reach the
    // webview. The window accepts no OS file drops.
    .disable_drag_drop_handler()
    .resizable(false)
    .shadow(false)
    .skip_taskbar(true)
    .transparent(true)
    .visible_on_all_workspaces(true)
    .on_page_load(|window, payload| {
      if payload.event() != PageLoadEvent::Finished {
        return;
      }
      let app = window.app_handle();
      // A parked window (alpha 0) may be reported occluded, which would put
      // WebKit back to sleep and defeat the parking.
      #[cfg(target_os = "macos")]
      stella_desktop_macos::disable_occlusion_detection(&window);
      let setup = crate::onboarding::window_state();
      match change_stage(app, |stage| stage.page_loaded(setup)) {
        LoadedStep::Present => {}
        LoadedStep::KeepReady => {
          #[cfg(target_os = "macos")]
          keep_ready(&window);
          return;
        }
        LoadedStep::Leave => return,
      }
      position_window(app, &window);
      if present(&window).is_err() {
        capture_window_error(
          app,
          DesktopTelemetryOperation::ClipboardWindowOpen,
          DesktopTelemetryWindow::Clipboard,
        );
        return;
      }
      change_stage(app, WindowStage::presented);
      let request = app.state::<ClipboardStartupTrace>().request();
      // The page may not listen yet; it starts in a fresh session anyway.
      begin_window_session(app, request);
      if let Some(request) = request {
        capture_window_timing(
          app,
          DesktopTelemetrySpan::ClipboardPageLoad,
          request.at.elapsed(),
          request.kind,
        );
      }
    });

  // Menu is the most translucent appearance-adaptive material: the desktop and
  // windows underneath read through it in light mode too, where Popover is
  // nearly opaque and UnderWindowBackground is flat. Windows is left without a
  // material because acrylic paints the whole rectangular HWND, so the corners
  // stay square; there the page paints its own rounded surface instead.
  #[cfg(target_os = "macos")]
  let builder = builder.effects(
    EffectsBuilder::new()
      .effect(Effect::Menu)
      .state(EffectState::Active)
      .radius(CLIPBOARD_WINDOW_RADIUS)
      .build(),
  );

  match builder.build() {
    Ok(window) => {
      capture_window_timing(
        app,
        DesktopTelemetrySpan::ClipboardWindowCreate,
        requested.elapsed(),
        created_kind,
      );
      position_window(app, &window);
      // The panel parks itself when it resigns key status, and the framework
      // focus event is not guaranteed for its runtime class.
      #[cfg(target_os = "macos")]
      {
        let app = app.clone();
        stella_desktop_macos::observe_panel_deactivation(move || {
          end_window_session(&app, HideReason::Deactivated);
        });
      }
      let window_to_hide = window.clone();
      window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
          let app = window_to_hide.app_handle();
          end_window_session(app, HideReason::Requested);
          change_stage(app, WindowStage::gone);
          return;
        }
        if !matches!(event, tauri::WindowEvent::Focused(false)) {
          return;
        }
        end_window_session(window_to_hide.app_handle(), HideReason::Deactivated);
        if hide_window(&window_to_hide).is_err() {
          capture_window_error(
            window_to_hide.app_handle(),
            DesktopTelemetryOperation::ClipboardWindowHide,
            DesktopTelemetryWindow::Clipboard,
          );
        }
      });
      Ok(())
    }
    Err(error) => {
      tracing::error!(error = %error, "clipboard window could not be created");
      Err(error)
    }
  }
}

pub fn toggle(app: &AppHandle) {
  let requested = Instant::now();
  let Some(window) = app.get_webview_window(CLIPBOARD_WINDOW_LABEL) else {
    show_as(app, requested, ClipboardOpenKind::FirstOpen);
    return;
  };
  #[cfg(target_os = "macos")]
  let presented = on_main_thread(&window, false, |window| {
    stella_desktop_macos::is_panel_presented(window)
  });
  #[cfg(not(target_os = "macos"))]
  let presented = window.is_visible().unwrap_or(false);
  if presented {
    if hide(&window).is_err() {
      capture_window_error(
        app,
        DesktopTelemetryOperation::ClipboardWindowHide,
        DesktopTelemetryWindow::Clipboard,
      );
    }
    return;
  }
  show_as(app, requested, ClipboardOpenKind::FirstOpen);
}

/// Another stella window opened from the clipboard window takes key status
/// from it; that hand-off is the user's own action, not an outside click.
pub(crate) fn hand_off(window: &WebviewWindow) {
  if window.label() == CLIPBOARD_WINDOW_LABEL {
    end_window_session(window.app_handle(), HideReason::Requested);
  }
}

/// Closes the clipboard window on request (Escape, copy, the shortcut). The
/// session ends before the window gives up key status, so the focus loss that
/// follows is not taken for an outside click.
pub fn hide(window: &WebviewWindow) -> Result<(), String> {
  if window.label() == CLIPBOARD_WINDOW_LABEL {
    end_window_session(window.app_handle(), HideReason::Requested);
  }
  hide_window(window)
}

/// Parks the window, which also gives key status back to the app underneath,
/// or orders it out when parking is not possible. Serves both an explicit
/// dismissal and the hide on blur: whatever the user focused instead keeps it
/// either way.
fn hide_window(window: &WebviewWindow) -> Result<(), String> {
  #[cfg(target_os = "macos")]
  if park(window) {
    return Ok(());
  }
  order_out(window)
}

fn order_out(window: &WebviewWindow) -> Result<(), String> {
  window.hide().map_err(|error| {
    tracing::warn!(error = %error, "clipboard window could not be hidden");
    "clipboard window could not be hidden".to_string()
  })
}

/// The clip the editor window shows. Each open starts a new session; the
/// webview keys its editor by the session, so a reused window never carries
/// the previous clip's draft.
#[derive(Default)]
pub struct ClipboardEditorSessions(Mutex<EditorSessions>);

#[derive(Default)]
struct EditorSessions {
  last: u64,
  open: Option<OpenEditor>,
  /// Process identifier of the app that was frontmost when the editor opened.
  #[cfg(target_os = "macos")]
  return_app: Option<i32>,
}

struct OpenEditor {
  item_id: String,
  requested: Instant,
  open_kind: ClipboardOpenKind,
  read: bool,
  draft: EditorDraft,
  /// When the page was asked to close, until it answers.
  asked_to_close: Option<Instant>,
}

/// How long the page has to answer a close request. A page that crashed or
/// hangs never answers, so a request after this closes the window.
const EDITOR_CLOSE_ANSWER: Duration = Duration::from_secs(2);

/// What a native close, or opening another clip, does with the open editor.
#[derive(Debug, PartialEq, Eq)]
enum EditorClose {
  /// The page holds unsaved changes and asks about them.
  Ask,
  Now,
}

/// Whether closing the editor would drop something typed, drawn or chosen in
/// it, as its page says.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EditorDraft {
  Clean,
  Unsaved,
}

/// The open editor's clip, with the open latency on the first read of each
/// session only.
pub struct EditorRead {
  pub item_id: String,
  pub first_read: Option<(Duration, ClipboardOpenKind)>,
}

/// What the editor webview shows; sent on every open and close.
#[derive(Clone, serde::Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum EditorSessionEvent {
  Open { session: u64 },
  Idle,
}

pub const EDITOR_SESSION_EVENT: &str = "clipboard-editor-session";
/// Asks the editor page to close, so it can ask about unsaved changes.
const EDITOR_CLOSE_EVENT: &str = "clipboard-editor-close-requested";
const EDITOR_SESSIONS_UNAVAILABLE: &str = "clipboard editor state is unavailable";

impl ClipboardEditorSessions {
  /// Starts a session timed from now: the open latency runs from here until
  /// the editor first reads its clip.
  fn begin(
    &self,
    item_id: String,
    open_kind: ClipboardOpenKind,
  ) -> Result<u64, String> {
    let mut sessions = self.0.lock().map_err(crate::logging::with_cause_logged(
      EDITOR_SESSIONS_UNAVAILABLE,
    ))?;
    sessions.last += 1;
    let session = sessions.last;
    sessions.open = Some(OpenEditor {
      item_id,
      requested: Instant::now(),
      open_kind,
      read: false,
      draft: EditorDraft::Clean,
      asked_to_close: None,
    });
    drop(sessions);
    Ok(session)
  }

  /// Records the open editor's draft state; nothing while none is open.
  pub fn set_draft(&self, draft: EditorDraft) -> Result<(), String> {
    let mut sessions = self.0.lock().map_err(crate::logging::with_cause_logged(
      EDITOR_SESSIONS_UNAVAILABLE,
    ))?;
    if let Some(open) = sessions.open.as_mut() {
      open.draft = draft;
      open.asked_to_close = None;
    }
    drop(sessions);
    Ok(())
  }

  /// Decides a close requested at `now`, and records that the page is asked.
  fn request_close(&self, now: Instant) -> EditorClose {
    let mut sessions = self.0.lock().unwrap_or_else(PoisonError::into_inner);
    let asked = sessions
      .open
      .as_mut()
      .filter(|open| open.draft == EditorDraft::Unsaved)
      .map(|open| *open.asked_to_close.get_or_insert(now));
    drop(sessions);
    match asked {
      Some(asked) if now.duration_since(asked) < EDITOR_CLOSE_ANSWER => {
        EditorClose::Ask
      }
      _ => EditorClose::Now,
    }
  }

  /// Whether `item_id` is open with changes not saved yet.
  fn holds_draft_of(&self, item_id: &str) -> bool {
    self
      .0
      .lock()
      .unwrap_or_else(PoisonError::into_inner)
      .open
      .as_ref()
      .is_some_and(|open| open.draft == EditorDraft::Unsaved && open.item_id == item_id)
  }

  fn end(&self) -> Result<(), String> {
    self
      .0
      .lock()
      .map_err(crate::logging::with_cause_logged(
        EDITOR_SESSIONS_UNAVAILABLE,
      ))?
      .open = None;
    Ok(())
  }

  #[cfg(target_os = "macos")]
  fn remember_return_app(&self, process_id: i32) {
    if let Ok(mut sessions) = self.0.lock() {
      sessions.return_app = Some(process_id);
    }
  }

  /// The app recorded when the editor opened, left in place for the close.
  #[cfg(target_os = "macos")]
  fn return_app(&self) -> Option<i32> {
    self.0.lock().ok()?.return_app
  }

  #[cfg(target_os = "macos")]
  fn take_return_app(&self) -> Option<i32> {
    self.0.lock().ok()?.return_app.take()
  }

  fn is_open(&self) -> bool {
    self.0.lock().is_ok_and(|sessions| sessions.open.is_some())
  }

  /// `None` while no clip is open: a prewarmed window reads before any open.
  pub fn read(&self) -> Result<Option<EditorRead>, String> {
    let mut sessions = self.0.lock().map_err(crate::logging::with_cause_logged(
      EDITOR_SESSIONS_UNAVAILABLE,
    ))?;
    let read = sessions.open.as_mut().map(|open| {
      let first_read = (!open.read).then(|| (open.requested.elapsed(), open.open_kind));
      open.read = true;
      EditorRead {
        item_id: open.item_id.clone(),
        first_read,
      }
    });
    drop(sessions);
    Ok(read)
  }
}

/// Opens the editor on `item_id`, reusing the window when it exists. A new
/// window shows itself once its page has loaded.
pub fn open_editor(
  app: &AppHandle,
  item_id: String,
  content: EditorContent,
) -> Result<(), String> {
  // The editor takes key status from the panel; that hand-off is the user's
  // own action, not an outside click.
  end_window_session(app, HideReason::Requested);
  let sessions = app.state::<ClipboardEditorSessions>();
  let Some(window) = app.get_webview_window(CLIPBOARD_EDITOR_WINDOW_LABEL) else {
    sessions.begin(item_id, ClipboardOpenKind::FirstOpen)?;
    return build_editor(app, content);
  };
  // Another clip never replaces unsaved changes: the editor asks first, and
  // the clip already open just comes to the front.
  if sessions.holds_draft_of(&item_id) {
    return present_open_editor(app, &window);
  }
  if sessions.request_close(Instant::now()) == EditorClose::Ask {
    request_editor_close(app, Some(&item_id));
    return present_open_editor(app, &window);
  }
  let session = sessions.begin(item_id, ClipboardOpenKind::Reopen)?;
  announce_session(app, &EditorSessionEvent::Open { session });
  place_editor(app, &window, content);
  present_open_editor(app, &window)
}

fn present_open_editor(app: &AppHandle, window: &WebviewWindow) -> Result<(), String> {
  present_editor(window).map_err(|error| {
    capture_window_error(
      app,
      DesktopTelemetryOperation::ClipboardWindowOpen,
      DesktopTelemetryWindow::ClipboardEditor,
    );
    format!("clipboard editor could not be shown: {error}")
  })
}

/// Ends the session and hides the window for the next open; the webview drops
/// the closed clip before it is shown again. Every close (Escape, the close
/// buttons, save) ends here and hands activation back to the app the editor
/// opened over.
pub fn close_editor(window: &WebviewWindow) -> Result<(), String> {
  window.state::<ClipboardEditorSessions>().end()?;
  announce_session(window.app_handle(), &EditorSessionEvent::Idle);
  #[cfg(target_os = "macos")]
  return_activation(window);
  window.hide().map_err(|error| {
    tracing::warn!(error = %error, "clipboard editor could not be hidden");
    format!("clipboard editor could not be closed: {error}")
  })
}

/// Asks the page to close, or to open the clip `next` in its place, once its
/// unsaved changes may go.
fn request_editor_close(app: &AppHandle, next: Option<&str>) {
  if app
    .emit_to(CLIPBOARD_EDITOR_WINDOW_LABEL, EDITOR_CLOSE_EVENT, next)
    .is_err()
  {
    tracing::warn!("clipboard editor could not be asked to close");
  }
}

fn announce_session(app: &AppHandle, event: &EditorSessionEvent) {
  if app
    .emit_to(CLIPBOARD_EDITOR_WINDOW_LABEL, EDITOR_SESSION_EVENT, event)
    .is_err()
  {
    tracing::warn!("clipboard editor session could not be announced");
  }
}

/// Loads the editor hidden a short delay after the panel first paints its
/// clips for an open, so the first edit can skip creating a WebView.
fn prewarm_editor(app: &AppHandle) {
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    tokio::time::sleep(EDITOR_PREWARM_DELAY).await;
    if app
      .get_webview_window(CLIPBOARD_EDITOR_WINDOW_LABEL)
      .is_some()
    {
      return;
    }
    if build_editor(&app, EditorContent::Text).is_err() {
      tracing::warn!("clipboard editor could not be prewarmed");
    }
  });
}

const EDITOR_PREWARM_DELAY: Duration = Duration::from_secs(2);

fn build_editor(app: &AppHandle, content: EditorContent) -> Result<(), String> {
  let size = editor_size(content, window_placement::target_work_area(app));
  let builder = crate::app_window::builder(
    app,
    CLIPBOARD_EDITOR_WINDOW_LABEL,
    "index.html",
    crate::app_window::WindowKind::Panel,
  )
  .title("stella")
  .inner_size(size.width, size.height)
  .min_inner_size(MIN_EDITOR_SIZE.width, MIN_EDITOR_SIZE.height)
  .always_on_top(true)
  .content_protected(content_protected(app))
  .resizable(true)
  // A panel over another app's work: closing already hides it and keeps the
  // WebView, so a minimise button only adds a second way to lose it.
  .minimizable(false);
  let builder = crate::app_window::hidden(builder);
  let builder = window_placement::centered_on_target_screen(app, builder, size);
  // A prewarmed window stays hidden until an open request arrives.
  let builder = builder.on_page_load(|window, payload| {
    if payload.event() != PageLoadEvent::Finished
      || !window.state::<ClipboardEditorSessions>().is_open()
    {
      return;
    }
    if present_editor(&window).is_err() {
      capture_window_error(
        window.app_handle(),
        DesktopTelemetryOperation::ClipboardWindowOpen,
        DesktopTelemetryWindow::ClipboardEditor,
      );
    }
  });

  #[cfg(target_os = "macos")]
  let builder = builder
    .title_bar_style(tauri::TitleBarStyle::Overlay)
    .hidden_title(true);

  let window = builder.build().map_err(|error| {
    capture_window_error(
      app,
      DesktopTelemetryOperation::ClipboardWindowOpen,
      DesktopTelemetryWindow::ClipboardEditor,
    );
    format!("clipboard editor could not be opened: {error}")
  })?;
  // The close button hides the window like Escape does, keeping the WebView
  // for the next open.
  let window_to_close = window.clone();
  window.on_window_event(move |event| {
    let tauri::WindowEvent::CloseRequested { api, .. } = event else {
      return;
    };
    api.prevent_close();
    let sessions = window_to_close.state::<ClipboardEditorSessions>();
    if sessions.request_close(Instant::now()) == EditorClose::Ask {
      request_editor_close(window_to_close.app_handle(), None);
      return;
    }
    if close_editor(&window_to_close).is_err() {
      capture_window_error(
        window_to_close.app_handle(),
        DesktopTelemetryOperation::ClipboardWindowHide,
        DesktopTelemetryWindow::ClipboardEditor,
      );
    }
  });
  Ok(())
}

/// Default size, centred on the target screen: where a new window opens.
fn place_editor(app: &AppHandle, window: &WebviewWindow, content: EditorContent) {
  let work_area = window_placement::target_work_area(app);
  let size = editor_size(content, work_area);
  let placed = match work_area {
    Some(work_area) => window_placement::place_window(
      window,
      work_area,
      window_placement::centered_origin(work_area, size),
      size,
    ),
    None => window.set_size(size),
  };
  crate::logging::best_effort(placed, "place clipboard editor");
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn a_prepared_window_stays_hidden_until_it_is_asked_for() {
    let mut stage = WindowStage::default();
    assert!(stage.prepare());
    assert_eq!(
      stage.page_loaded(SetupWindow::Closed),
      LoadedStep::KeepReady
    );
    // A reload while hidden does not show it either.
    assert_eq!(stage.page_loaded(SetupWindow::Closed), LoadedStep::Leave);
    // A first open that failed is tried again as one.
    assert_eq!(
      stage.open(AskedBy::Person),
      OpenStep::Present(ClipboardOpenKind::Prepared)
    );
    assert_eq!(
      stage.open(AskedBy::Person),
      OpenStep::Present(ClipboardOpenKind::Prepared)
    );
    stage.presented();
    assert_eq!(
      stage.open(AskedBy::Person),
      OpenStep::Present(ClipboardOpenKind::Reopen)
    );
  }

  #[test]
  fn a_window_asked_for_while_it_loads_is_shown_once_by_its_page() {
    let mut stage = WindowStage::default();
    assert!(stage.prepare());
    assert_eq!(stage.open(AskedBy::Person), OpenStep::TakeOver);
    // Impatient presses neither show it blank nor create a second one.
    assert_eq!(stage.open(AskedBy::Person), OpenStep::Wait);
    assert_eq!(stage.page_loaded(SetupWindow::Closed), LoadedStep::Present);
    stage.presented();
    // A reload never brings a hidden window up.
    assert_eq!(stage.page_loaded(SetupWindow::Closed), LoadedStep::Leave);
    assert_eq!(
      stage.open(AskedBy::Person),
      OpenStep::Present(ClipboardOpenKind::Reopen)
    );
  }

  #[test]
  fn a_start_never_brings_the_window_over_an_open_setup() {
    let mut stage = WindowStage::default();
    assert_eq!(stage.open(AskedBy::Launch), OpenStep::Create);
    // It waits, ready, for the person's own request.
    assert_eq!(stage.page_loaded(SetupWindow::Open), LoadedStep::KeepReady);
    assert_eq!(
      stage.open(AskedBy::Person),
      OpenStep::Present(ClipboardOpenKind::Prepared)
    );

    let mut stage = WindowStage::default();
    assert_eq!(stage.open(AskedBy::Launch), OpenStep::Create);
    assert_eq!(stage.page_loaded(SetupWindow::Closed), LoadedStep::Present);
  }

  #[test]
  fn the_person_asking_brings_the_window_over_an_open_setup() {
    let mut stage = WindowStage::default();
    assert_eq!(stage.open(AskedBy::Person), OpenStep::Create);
    assert_eq!(stage.page_loaded(SetupWindow::Open), LoadedStep::Present);

    // Asked for while the start was still opening it.
    let mut stage = WindowStage::default();
    assert_eq!(stage.open(AskedBy::Launch), OpenStep::Create);
    assert_eq!(stage.open(AskedBy::Person), OpenStep::Wait);
    assert_eq!(stage.page_loaded(SetupWindow::Open), LoadedStep::Present);
  }

  #[test]
  fn a_window_asked_for_first_is_never_prepared() {
    let mut stage = WindowStage::default();
    assert_eq!(stage.open(AskedBy::Person), OpenStep::Create);
    assert!(!stage.prepare());
    assert_eq!(stage.open(AskedBy::Person), OpenStep::Wait);
    assert_eq!(stage.page_loaded(SetupWindow::Closed), LoadedStep::Present);
    assert!(!stage.prepare());
  }

  #[test]
  fn a_destroyed_window_is_created_again() {
    let mut stage = WindowStage::default();
    assert_eq!(stage.open(AskedBy::Person), OpenStep::Create);
    assert_eq!(stage.page_loaded(SetupWindow::Closed), LoadedStep::Present);
    stage.presented();
    assert!(!stage.gone());
    // Its page answering late does not count as a window.
    assert_eq!(stage.page_loaded(SetupWindow::Closed), LoadedStep::Leave);
    assert_eq!(stage.open(AskedBy::Person), OpenStep::Create);
  }

  #[test]
  fn a_failed_creation_can_be_tried_again() {
    let mut stage = WindowStage::default();
    assert!(stage.prepare());
    assert!(!stage.gone());
    assert!(stage.prepare());
    assert_eq!(stage.open(AskedBy::Person), OpenStep::TakeOver);
    assert!(stage.gone());
    assert_eq!(stage.open(AskedBy::Person), OpenStep::Create);
  }

  #[test]
  fn only_the_first_painted_open_per_window_prewarms_the_editor() {
    let mut stage = WindowStage::default();
    for _ in 0..2 {
      assert_eq!(stage.open(AskedBy::Person), OpenStep::Create);
      assert_eq!(stage.page_loaded(SetupWindow::Closed), LoadedStep::Present);
      stage.presented();
      assert!(stage.claim_editor_prewarm());
      // Reopening during the delay cannot schedule another build.
      assert_eq!(
        stage.open(AskedBy::Person),
        OpenStep::Present(ClipboardOpenKind::Reopen)
      );
      stage.presented();
      assert!(!stage.claim_editor_prewarm());
      assert!(!stage.gone());
    }
  }

  #[test]
  fn hiding_before_paint_leaves_the_prewarm_for_the_next_open() {
    let mut stage = WindowStage::default();
    let mut presence = WindowPresence::default();
    assert!(stage.prepare());
    assert_eq!(
      stage.page_loaded(SetupWindow::Closed),
      LoadedStep::KeepReady
    );
    assert_eq!(presence.painted(), None);
    assert!(!stage.claim_editor_prewarm());

    assert_eq!(
      stage.open(AskedBy::Person),
      OpenStep::Present(ClipboardOpenKind::Prepared)
    );
    stage.presented();
    presence.open(Some("first"));
    presence.hide(HideReason::Requested);
    assert_eq!(presence.painted(), None);

    assert_eq!(
      stage.open(AskedBy::Person),
      OpenStep::Present(ClipboardOpenKind::Reopen)
    );
    stage.presented();
    presence.open(Some("later"));
    assert_eq!(presence.painted(), Some("later"));
    assert!(stage.claim_editor_prewarm());
  }

  #[test]
  fn a_wait_ends_with_the_first_paint_of_the_window_it_brought_up() {
    let request = "first";
    let later = "later";
    let mut presence = WindowPresence::default();
    // A page kept ready paints while nobody waits for it.
    assert_eq!(presence.painted(), None);
    presence.open(Some(request));
    // Asked for again while it is up: the first request is still the wait.
    presence.open(Some(later));
    assert_eq!(presence.painted(), Some(request));
    assert_eq!(presence.painted(), None);

    // An open given up before its first frame leaves nothing behind.
    presence.hide(HideReason::Requested);
    presence.open(Some(request));
    presence.hide(HideReason::Requested);
    assert_eq!(presence.painted(), None);
    presence.open(Some(later));
    assert_eq!(presence.painted(), Some(later));
  }

  #[test]
  fn only_the_first_snapshot_read_is_reported() {
    let mut spans = StartupSpans::new(ClipboardOpenKind::FirstOpen);
    assert_eq!(spans.claim_snapshot(), Some(ClipboardOpenKind::FirstOpen));
    assert_eq!(spans.claim_snapshot(), None);
  }

  #[test]
  fn only_a_recent_open_counts_as_use() {
    let today = chrono::NaiveDate::from_ymd_opt(2026, 3, 15).unwrap();
    assert!(used_recently(Some("2026-03-15"), today));
    assert!(used_recently(Some("2026-03-01"), today));
    assert!(!used_recently(Some("2026-02-28"), today));
    assert!(!used_recently(Some("2026-03-16"), today));
    assert!(!used_recently(Some("not a day"), today));
    assert!(!used_recently(None, today));
  }

  #[test]
  fn an_image_opens_larger_and_every_editor_fits_a_small_screen() {
    let screen = |width, height| {
      Some(window_placement::WorkArea {
        x: 0.0,
        y: 0.0,
        width,
        height,
        scale_factor: 1.0,
      })
    };
    let large = screen(1920.0, 1040.0);
    assert_eq!(editor_size(EditorContent::Text, large), TEXT_EDITOR_SIZE);
    assert_eq!(editor_size(EditorContent::Image, large), IMAGE_EDITOR_SIZE);
    assert_eq!(editor_size(EditorContent::Image, None), IMAGE_EDITOR_SIZE);
    assert_eq!(
      editor_size(EditorContent::Image, screen(1280.0, 680.0)),
      LogicalSize::new(1000.0, 616.0)
    );
    for content in [EditorContent::Text, EditorContent::Image] {
      assert_eq!(
        editor_size(content, screen(640.0, 500.0)),
        LogicalSize::new(576.0, 436.0)
      );
      assert_eq!(editor_size(content, screen(500.0, 400.0)), MIN_EDITOR_SIZE);
    }
  }

  #[test]
  fn frontend_event_contract_matches_native_names() {
    let contract: serde_json::Value =
      serde_json::from_str(include_str!("../../fixtures/clipboard-contract.json"))
        .unwrap();
    assert_eq!(contract["editorSessionEvent"], EDITOR_SESSION_EVENT);
    assert_eq!(contract["editorCloseEvent"], EDITOR_CLOSE_EVENT);
    assert_eq!(contract["windowSessionEvent"], WINDOW_SESSION_EVENT);
    assert_eq!(
      contract["historyChangedEvent"],
      crate::clipboard::HISTORY_EVENT
    );
  }

  #[cfg(target_os = "macos")]
  #[test]
  fn a_decline_counts_only_while_the_app_the_editor_opened_over_is_in_front() {
    assert_eq!(
      declined_frontmost(Some(42), Some(42)),
      DeclinedFrontmost::ReturnApp
    );
    assert_eq!(
      declined_frontmost(Some(42), Some(7)),
      DeclinedFrontmost::PersonMovedOn
    );
    assert_eq!(
      declined_frontmost(None, Some(42)),
      DeclinedFrontmost::Unknown
    );
    assert_eq!(
      declined_frontmost(Some(42), None),
      DeclinedFrontmost::Unknown
    );
  }

  #[test]
  fn each_editor_session_reports_its_open_latency_once() {
    let sessions = ClipboardEditorSessions::default();
    assert!(sessions.read().unwrap().is_none());

    let first = sessions
      .begin("a".to_string(), ClipboardOpenKind::FirstOpen)
      .unwrap();
    let read = sessions.read().unwrap().unwrap();
    assert_eq!(read.item_id, "a");
    assert!(matches!(
      read.first_read,
      Some((_, ClipboardOpenKind::FirstOpen))
    ));
    assert!(sessions.read().unwrap().unwrap().first_read.is_none());

    let second = sessions
      .begin("b".to_string(), ClipboardOpenKind::Reopen)
      .unwrap();
    assert!(second > first);
    let read = sessions.read().unwrap().unwrap();
    assert_eq!(read.item_id, "b");
    assert!(matches!(
      read.first_read,
      Some((_, ClipboardOpenKind::Reopen))
    ));

    sessions.end().unwrap();
    assert!(!sessions.is_open());
    assert!(sessions.read().unwrap().is_none());
  }

  fn opened_at(sessions: &ClipboardEditorSessions) -> Instant {
    sessions.0.lock().unwrap().open.as_ref().unwrap().requested
  }

  #[test]
  fn an_unsaved_draft_belongs_to_the_open_session_only() {
    let sessions = ClipboardEditorSessions::default();
    sessions
      .begin("closed".to_string(), ClipboardOpenKind::FirstOpen)
      .unwrap();
    let now = opened_at(&sessions);
    sessions.end().unwrap();
    sessions.set_draft(EditorDraft::Unsaved).unwrap();
    assert_eq!(sessions.request_close(now), EditorClose::Now);

    sessions
      .begin("first".to_string(), ClipboardOpenKind::FirstOpen)
      .unwrap();
    assert_eq!(sessions.request_close(now), EditorClose::Now);
    sessions.set_draft(EditorDraft::Unsaved).unwrap();
    assert!(sessions.holds_draft_of("first"));
    assert!(!sessions.holds_draft_of("second"));
    assert_eq!(sessions.request_close(now), EditorClose::Ask);
    sessions.set_draft(EditorDraft::Clean).unwrap();
    assert_eq!(sessions.request_close(now), EditorClose::Now);

    sessions.set_draft(EditorDraft::Unsaved).unwrap();
    sessions.end().unwrap();
    assert_eq!(sessions.request_close(now), EditorClose::Now);
  }

  #[test]
  fn an_editor_page_that_never_answers_can_still_be_closed() {
    let sessions = ClipboardEditorSessions::default();
    sessions
      .begin("first".to_string(), ClipboardOpenKind::FirstOpen)
      .unwrap();
    let now = opened_at(&sessions);
    sessions.set_draft(EditorDraft::Unsaved).unwrap();
    assert_eq!(sessions.request_close(now), EditorClose::Ask);
    let later = now + EDITOR_CLOSE_ANSWER;

    // An answer keeps the question open however long it stands.
    sessions.set_draft(EditorDraft::Unsaved).unwrap();
    assert_eq!(sessions.request_close(later), EditorClose::Ask);
    assert_eq!(
      sessions.request_close(later + EDITOR_CLOSE_ANSWER),
      EditorClose::Now
    );
  }

  #[test]
  fn editor_session_events_match_the_frontend_union() {
    assert_eq!(
      serde_json::to_value(EditorSessionEvent::Open { session: 3 }).unwrap(),
      serde_json::json!({ "type": "open", "session": 3 })
    );
    assert_eq!(
      serde_json::to_value(EditorSessionEvent::Idle).unwrap(),
      serde_json::json!({ "type": "idle" })
    );
  }

  #[test]
  fn window_session_events_match_the_frontend_union() {
    assert_eq!(
      serde_json::to_value(WindowSessionEvent::Opened).unwrap(),
      serde_json::json!({ "type": "opened" })
    );
    assert_eq!(
      serde_json::to_value(WindowSessionEvent::Hidden {
        reason: HideReason::Deactivated,
      })
      .unwrap(),
      serde_json::json!({ "type": "hidden", "reason": "deactivated" })
    );
    assert_eq!(
      serde_json::to_value(WindowSessionEvent::Hidden {
        reason: HideReason::Requested,
      })
      .unwrap(),
      serde_json::json!({ "type": "hidden", "reason": "requested" })
    );
  }

  #[test]
  fn each_window_session_ends_once_whichever_signal_reports_it_first() {
    let reasons = [HideReason::Requested, HideReason::Deactivated];
    for first in reasons {
      for second in reasons {
        let mut presence: WindowPresence = WindowPresence::default();
        assert_eq!(presence.hide(first), None, "nothing to end before an open");
        assert_eq!(presence.open(None), Some(WindowSessionEvent::Opened));
        assert_eq!(presence.open(None), None, "showing an open window keeps it");
        assert_eq!(
          presence.hide(first),
          Some(WindowSessionEvent::Hidden { reason: first })
        );
        assert_eq!(presence.hide(second), None);
        assert_eq!(presence.open(None), Some(WindowSessionEvent::Opened));
      }
    }
  }

  #[test]
  fn docks_to_the_bottom_of_a_secondary_screen_above_the_primary() {
    // External 2560x1440 display arranged above a 1728x1117 laptop screen,
    // with a 25pt menu bar and no dock: its work area sits entirely above the
    // primary origin in logical coordinates.
    let frame = docked_frame(WorkArea {
      x: -416.0,
      y: -1415.0,
      width: 2560.0,
      height: 1415.0,
      scale_factor: 1.0,
    });

    assert_eq!(
      frame,
      DockedRect {
        x: -398.0,
        y: -18.0 - CLIPBOARD_WINDOW_HEIGHT,
        width: 2524.0,
        height: CLIPBOARD_WINDOW_HEIGHT,
      }
    );
  }

  #[test]
  fn docks_to_the_bottom_of_the_primary_screen_above_the_dock() {
    // 1117pt screen, 25pt menu bar, 70pt dock.
    let frame = docked_frame(WorkArea {
      x: 0.0,
      y: 25.0,
      width: 1728.0,
      height: 1022.0,
      scale_factor: 1.0,
    });

    assert_eq!(frame.x, 18.0);
    assert_eq!(frame.height, CLIPBOARD_WINDOW_HEIGHT);
    assert_eq!(frame.y + frame.height, 1117.0 - 70.0 - 18.0);
  }

  #[test]
  fn shrinks_on_a_short_work_area() {
    let frame = docked_frame(WorkArea {
      x: 0.0,
      y: 0.0,
      width: 400.0,
      height: 200.0,
      scale_factor: 1.0,
    });

    assert_eq!(frame.height, 200.0 - 36.0);
    assert_eq!(frame.y, 18.0);
  }
}
