//! The "Transcribe a recording" window: a regular app window that takes a
//! dropped file or one chosen in the native picker.
//!
//! The window closes, and the app exits, only once the page has finished
//! writing the speaker's changes to the transcript history: a close or an
//! exit asks the page first (`CLOSE_EVENT`), and goes on when the page
//! answers `transcribe_close_answer`. A page that does not say it heard
//! within `UNHEARD` holds nothing; one that heard but never answers holds
//! a close only until the next close asked for after `UNANSWERED`.

use std::{
  sync::{Mutex, OnceLock, PoisonError},
  time::{Duration, Instant},
};

use tauri::{
  AppHandle, DragDropEvent, Emitter, LogicalSize, Manager, Window, WindowEvent,
  webview::PageLoadEvent,
};

use crate::{
  transcribe_recording, transcribe_recording::TRANSCRIBE_WINDOW_LABEL, window_placement,
};

const WINDOW_WIDTH: f64 = 1120.0;
const WINDOW_HEIGHT: f64 = 720.0;

/// Asks the page to finish its writes before the window closes.
const CLOSE_EVENT: &str = "transcribe-close-requested";

/// How long a close waits on a page that does not answer before another
/// close goes through.
const UNANSWERED: Duration = Duration::from_secs(15);

/// How long a close waits for the page to say it heard: a page still
/// loading, or gone, holds nothing.
const UNHEARD: Duration = Duration::from_secs(2);

/// What a close or an exit goes on with once the page answers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Then {
  Close,
  Exit(i32),
  Restart,
}

impl Then {
  /// An exit asked for while a close waits is what follows the answer.
  fn stronger(self, other: Self) -> Self {
    if other == Self::Close { self } else { other }
  }
}

/// Whether a close asked for goes through now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Request {
  /// Nothing holds it: the page answered, or did not answer in time.
  Proceed,
  /// Held until the page answers. `first` when the page is asked now; the
  /// ask is `id`, for the wait on its acknowledgement.
  Ask { id: u64, first: bool },
}

/// The page's answer to `CLOSE_EVENT`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CloseAnswer {
  /// Heard: the page is finishing its writes.
  Writing,
  /// Every change is written, or the speaker chose to close anyway.
  Close,
  /// The speaker keeps the window open.
  Stay,
}

#[derive(Debug, Clone, Copy)]
struct Asking {
  id: u64,
  at: Duration,
  acknowledged: bool,
  then: Then,
}

/// Holds a close of the window, or an exit of the app, until the page has
/// finished writing the speaker's changes.
#[derive(Debug, Default)]
struct CloseGate {
  asking: Option<Asking>,
  /// The page answered that the window may close.
  released: bool,
  asks: u64,
}

impl CloseGate {
  fn request(&mut self, now: Duration, then: Then) -> Request {
    if self.released {
      return Request::Proceed;
    }
    if let Some(asking) = &mut self.asking {
      // A page that heard but never answered holds a close only so long.
      if now.saturating_sub(asking.at) >= UNANSWERED {
        self.asking = None;
        self.released = true;
        return Request::Proceed;
      }
      asking.then = asking.then.stronger(then);
      return Request::Ask {
        id: asking.id,
        first: false,
      };
    }
    self.asks += 1;
    self.asking = Some(Asking {
      id: self.asks,
      at: now,
      acknowledged: false,
      then,
    });
    Request::Ask {
      id: self.asks,
      first: true,
    }
  }

  /// A page that never heard ask `id` (still loading, or gone) holds
  /// nothing: what was asked for goes on.
  fn unheard(&mut self, id: u64) -> Option<Then> {
    let asking = self
      .asking
      .filter(|asking| asking.id == id && !asking.acknowledged)?;
    self.asking = None;
    self.released = true;
    Some(asking.then)
  }

  /// The page's answer. Returns what to go on with; an answer nothing
  /// asked for changes nothing.
  fn answer(&mut self, answer: CloseAnswer) -> Option<Then> {
    let asking = self.asking.as_mut()?;
    match answer {
      CloseAnswer::Writing => {
        asking.acknowledged = true;
        None
      }
      CloseAnswer::Close => {
        let then = asking.then;
        self.asking = None;
        self.released = true;
        Some(then)
      }
      CloseAnswer::Stay => {
        self.asking = None;
        None
      }
    }
  }
}

/// The gate's clock: time since it was first read, which never goes back.
fn since_start() -> Duration {
  static START: OnceLock<Instant> = OnceLock::new();
  START.get_or_init(Instant::now).elapsed()
}

fn gate() -> &'static Mutex<CloseGate> {
  static GATE: OnceLock<Mutex<CloseGate>> = OnceLock::new();
  GATE.get_or_init(Mutex::default)
}

fn with_gate<T>(apply: impl FnOnce(&mut CloseGate) -> T) -> T {
  apply(&mut gate().lock().unwrap_or_else(PoisonError::into_inner))
}

/// Holds what was asked for until the page answers: asks the page first
/// time, and goes on if the page does not hear it in time. Returns whether
/// it may go on now.
fn hold(app: &AppHandle, then: Then) -> bool {
  let Request::Ask { id, first } = with_gate(|gate| gate.request(since_start(), then))
  else {
    return true;
  };
  if first {
    if app
      .emit_to(TRANSCRIBE_WINDOW_LABEL, CLOSE_EVENT, ())
      .is_err()
    {
      tracing::warn!("transcribe window could not be asked to finish its writes");
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
      tokio::time::sleep(UNHEARD).await;
      if let Some(then) = with_gate(|gate| gate.unheard(id)) {
        go_on(&app, then);
      }
    });
  }
  false
}

/// Whether an exit of the app goes on now. While the window is open, it
/// waits until the page has finished its writes, then goes on from
/// `transcribe_close_answer`.
pub fn exit_may_proceed(app: &AppHandle, code: i32) -> bool {
  if app.get_webview_window(TRANSCRIBE_WINDOW_LABEL).is_none() {
    return true;
  }
  hold(
    app,
    if code == tauri::RESTART_EXIT_CODE {
      Then::Restart
    } else {
      Then::Exit(code)
    },
  )
}

/// The page's answer to `CLOSE_EVENT`.
#[tauri::command]
pub fn transcribe_close_answer(
  app: AppHandle,
  window: Window,
  answer: CloseAnswer,
) -> Result<(), String> {
  transcribe_recording::require_window(&window)?;
  if let Some(then) = with_gate(|gate| gate.answer(answer)) {
    go_on(&app, then);
  }
  Ok(())
}

/// Closes the window, then exits the app if that was asked for.
fn go_on(app: &AppHandle, then: Then) {
  destroy(app);
  match then {
    Then::Close => {}
    Then::Exit(code) => app.exit(code),
    Then::Restart => app.request_restart(),
  }
}

fn destroy(app: &AppHandle) {
  if let Some(window) = app.get_webview_window(TRANSCRIBE_WINDOW_LABEL)
    && window.destroy().is_err()
  {
    tracing::warn!("transcribe window could not be closed");
  }
}

pub fn show(app: &AppHandle) {
  if !transcribe_recording::available(app) {
    tracing::info!("transcribe window refused: dictation is not available");
    return;
  }
  // Expired transcripts go before the window lists any.
  crate::transcribe_history::window_opened(app);
  #[cfg(target_os = "macos")]
  crate::logging::best_effort(app.show(), "app could not be shown");
  if let Some(window) = app.get_webview_window(TRANSCRIBE_WINDOW_LABEL) {
    if window.show().and_then(|()| window.set_focus()).is_err() {
      tracing::warn!("transcribe window could not be focused");
    }
    return;
  }
  let builder = crate::app_window::builder(
    app,
    TRANSCRIBE_WINDOW_LABEL,
    "index.html",
    crate::app_window::WindowKind::App,
  )
  .title("stella")
  .inner_size(WINDOW_WIDTH, WINDOW_HEIGHT)
  .min_inner_size(760.0, 520.0)
  .resizable(true)
  .visible(false);
  let builder = window_placement::centered_on_target_screen(
    app,
    builder,
    LogicalSize::new(WINDOW_WIDTH, WINDOW_HEIGHT),
  );
  let builder = builder.on_page_load(|window, payload| {
    if payload.event() != PageLoadEvent::Finished {
      return;
    }
    if window.show().and_then(|()| window.set_focus()).is_err() {
      tracing::warn!("transcribe window could not be shown");
    }
  });
  #[cfg(target_os = "macos")]
  let builder = builder
    .title_bar_style(tauri::TitleBarStyle::Overlay)
    .hidden_title(true);
  // Bound before the page can ask for its history.
  crate::transcribe_history::window_created(app);
  let Ok(window) = builder.build() else {
    crate::transcribe_history::window_closed(app);
    tracing::error!("transcribe window could not be created");
    return;
  };
  transcribe_recording::window_opened(app);
  // A new window has written nothing yet.
  with_gate(|gate| *gate = CloseGate::default());
  // The dropped path is read here, natively; the page only learns the
  // file's name.
  let handle = app.clone();
  window.on_window_event(move |event| match event {
    WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
      transcribe_recording::dropped(&handle, paths);
    }
    WindowEvent::CloseRequested { api, .. } => {
      if !hold(&handle, Then::Close) {
        api.prevent_close();
      }
    }
    WindowEvent::Destroyed => {
      crate::transcribe_history::window_closed(&handle);
      transcribe_recording::window_closed(&handle);
    }
    _ => {}
  });
}

/// Closes the window when the linked account changes: what it shows and
/// holds belongs to the account it was opened for.
pub fn close(app: &AppHandle) {
  crate::transcribe_history::window_closed(app);
  destroy(app);
}

#[cfg(test)]
mod tests {
  use super::*;

  const FIRST: Request = Request::Ask { id: 1, first: true };
  const AGAIN: Request = Request::Ask {
    id: 1,
    first: false,
  };

  #[test]
  fn a_close_waits_for_the_page_to_finish_its_writes() {
    let now = Duration::ZERO;
    let mut gate = CloseGate::default();
    assert_eq!(gate.request(now, Then::Close), FIRST);
    assert_eq!(gate.answer(CloseAnswer::Writing), None);
    // Heard: the wait for a page that never heard lets nothing through.
    assert_eq!(gate.unheard(1), None);
    // Asked again while the page writes: still held, not asked twice.
    assert_eq!(
      gate.request(now + Duration::from_secs(5), Then::Close),
      AGAIN
    );
    assert_eq!(gate.answer(CloseAnswer::Close), Some(Then::Close));
    // What follows the answer goes through.
    assert_eq!(
      gate.request(now + Duration::from_secs(6), Then::Exit(0)),
      Request::Proceed
    );
  }

  #[test]
  fn keep_open_drops_what_was_asked_and_holds_the_next_close_again() {
    let now = Duration::ZERO;
    let mut gate = CloseGate::default();
    assert_eq!(gate.request(now, Then::Exit(0)), FIRST);
    gate.answer(CloseAnswer::Writing);
    assert_eq!(gate.answer(CloseAnswer::Stay), None);
    assert_eq!(gate.unheard(1), None);
    assert_eq!(
      gate.request(now + Duration::from_secs(1), Then::Close),
      Request::Ask { id: 2, first: true }
    );
    assert_eq!(gate.answer(CloseAnswer::Close), Some(Then::Close));
  }

  #[test]
  fn an_exit_asked_while_a_close_waits_goes_on_after_the_answer() {
    let now = Duration::ZERO;
    let mut gate = CloseGate::default();
    assert_eq!(gate.request(now, Then::Close), FIRST);
    assert_eq!(gate.request(now, Then::Restart), AGAIN);
    // A later close never weakens the exit waiting.
    assert_eq!(gate.request(now, Then::Close), AGAIN);
    assert_eq!(gate.answer(CloseAnswer::Close), Some(Then::Restart));
  }

  #[test]
  fn a_page_that_never_heard_holds_nothing() {
    let now = Duration::ZERO;
    let mut gate = CloseGate::default();
    assert_eq!(gate.request(now, Then::Exit(0)), FIRST);
    assert_eq!(gate.unheard(1), Some(Then::Exit(0)));
    assert_eq!(gate.request(now, Then::Exit(0)), Request::Proceed);
    // A late answer changes nothing.
    assert_eq!(gate.answer(CloseAnswer::Stay), None);
  }

  #[test]
  fn a_page_that_heard_but_never_answers_holds_a_close_only_so_long() {
    let now = Duration::ZERO;
    let mut gate = CloseGate::default();
    assert_eq!(gate.request(now, Then::Close), FIRST);
    gate.answer(CloseAnswer::Writing);
    assert_eq!(
      gate.request(now + UNANSWERED - Duration::from_millis(1), Then::Close),
      AGAIN
    );
    assert_eq!(
      gate.request(now + UNANSWERED, Then::Close),
      Request::Proceed
    );
  }

  #[test]
  fn an_answer_nothing_asked_for_changes_nothing() {
    let now = Duration::ZERO;
    let mut gate = CloseGate::default();
    assert_eq!(gate.answer(CloseAnswer::Close), None);
    assert_eq!(gate.request(now, Then::Close), FIRST);
  }

  #[test]
  fn the_page_answers_in_camel_case() {
    assert_eq!(
      serde_json::from_str::<CloseAnswer>("\"writing\"").unwrap(),
      CloseAnswer::Writing
    );
    assert!(serde_json::from_str::<CloseAnswer>("\"Close\"").is_err());
  }
}
