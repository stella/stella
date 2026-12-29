//! The "Transcribe a recording" window: a regular app window that takes a
//! dropped file or one chosen in the native picker.
//!
//! The window closes, and the app exits, only once the page has finished
//! writing the speaker's changes to the transcript history: a close, or an
//! exit asked through `app_exit`, asks the page first (`CLOSE_EVENT`) and
//! waits in `finish_writes` until the page answers
//! `transcribe_close_answer`. A page that does not say it heard within
//! `UNHEARD` holds nothing. One that heard but never answers holds what the
//! speaker asked for only until they ask again after `UNANSWERED`, and an
//! update only `UNANSWERED` long; an update leaves a window the speaker
//! kept open alone until it closes.

use std::{
  sync::{Mutex, OnceLock, PoisonError},
  time::{Duration, Instant},
};

use tauri::{
  AppHandle, DragDropEvent, Emitter, LogicalSize, Manager, Window, WindowEvent,
  webview::PageLoadEvent,
};
use tokio::sync::oneshot;

use crate::{
  app_exit::Asker, transcribe_recording, transcribe_recording::TRANSCRIBE_WINDOW_LABEL,
  window_placement,
};

const WINDOW_WIDTH: f64 = 1120.0;
const WINDOW_HEIGHT: f64 = 720.0;

/// Asks the page to finish its writes before the window closes.
const CLOSE_EVENT: &str = "transcribe-close-requested";

/// How long the page may take to answer: after it, the speaker's next ask
/// goes through, and an update stops waiting.
const UNANSWERED: Duration = Duration::from_secs(15);

/// How long a close waits for the page to say it heard: a page still
/// loading, or gone, holds nothing.
const UNHEARD: Duration = Duration::from_secs(2);

/// Whether a close or an exit asked for goes through now.
#[derive(Debug)]
enum Request {
  /// Nothing holds it.
  Proceed,
  /// The speaker kept the window open: an update waits until it closes.
  Held,
  /// Held until `answer` says whether it goes on. `first` when the page is
  /// asked now; the ask is `id`, for the wait on its acknowledgement.
  Ask {
    id: u64,
    first: bool,
    answer: oneshot::Receiver<bool>,
  },
}

/// The page's answer to `CLOSE_EVENT`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CloseAnswer {
  /// Heard: the page is finishing its writes.
  Writing,
  /// A recording awaits an explicit choice in the open window.
  Confirming,
  /// Every change is written, or the speaker chose to close anyway.
  Close,
  /// The speaker keeps the window open.
  Stay,
}

#[derive(Debug)]
struct Asking {
  id: u64,
  at: Duration,
  /// When the speaker first asked while this ask waits; an update's ask
  /// never cuts the speaker's wait short.
  speaker_at: Option<Duration>,
  acknowledged: bool,
  confirming: bool,
  /// Everything held by this ask, told whether it goes on.
  waiters: Vec<oneshot::Sender<bool>>,
}

/// Holds a close of the window, or an exit of the app, until the page has
/// finished writing the speaker's changes.
#[derive(Debug, Default)]
struct CloseGate {
  asking: Option<Asking>,
  /// The speaker chose to keep the window open.
  kept_open: bool,
  asks: u64,
  /// Raised for each window opened, so a close waits for its own window.
  opened: u64,
}

impl CloseGate {
  fn request(&mut self, now: Duration, asker: Asker) -> Request {
    if asker == Asker::Update && self.kept_open {
      return Request::Held;
    }
    let (waiter, answer) = oneshot::channel();
    if let Some(asking) = &mut self.asking {
      let unanswered = |since: Duration| now.saturating_sub(since) >= UNANSWERED;
      match asker {
        // A page that heard but never answered holds the speaker only so
        // long.
        Asker::Speaker => {
          if !asking.confirming && asking.speaker_at.is_some_and(unanswered) {
            self.settle(true);
            return Request::Proceed;
          }
          asking.speaker_at.get_or_insert(now);
        }
        // Nor does an update wait again on it.
        Asker::Update => {
          if asking.acknowledged && unanswered(asking.at) {
            return Request::Held;
          }
        }
      }
      asking.waiters.retain(|waiter| !waiter.is_closed());
      asking.waiters.push(waiter);
      return Request::Ask {
        id: asking.id,
        first: false,
        answer,
      };
    }
    self.asks += 1;
    self.asking = Some(Asking {
      id: self.asks,
      at: now,
      speaker_at: (asker == Asker::Speaker).then_some(now),
      acknowledged: false,
      confirming: false,
      waiters: vec![waiter],
    });
    Request::Ask {
      id: self.asks,
      first: true,
      answer,
    }
  }

  /// Tells everything the ask holds whether it goes on.
  fn settle(&mut self, go_on: bool) {
    let Some(asking) = self.asking.take() else {
      return;
    };
    for waiter in asking.waiters {
      if waiter.send(go_on).is_err() {
        tracing::debug!("an update stopped waiting for the transcribe window");
      }
    }
  }

  /// A page that never heard ask `id` (still loading, or gone) holds
  /// nothing.
  fn unheard(&mut self, id: u64) {
    if self
      .asking
      .as_ref()
      .is_some_and(|asking| asking.id == id && !asking.acknowledged)
    {
      self.settle(true);
    }
  }

  /// The page's answer; one nothing asked for changes nothing.
  fn answer(&mut self, answer: CloseAnswer) {
    let Some(asking) = self.asking.as_mut() else {
      return;
    };
    match answer {
      CloseAnswer::Writing => asking.acknowledged = true,
      CloseAnswer::Confirming => {
        asking.acknowledged = true;
        asking.confirming = true;
      }
      CloseAnswer::Close => {
        self.kept_open = false;
        self.settle(true);
      }
      CloseAnswer::Stay => {
        self.kept_open = true;
        self.settle(false);
      }
    }
  }

  /// The window is gone: nothing waits on its writes any more.
  fn gone(&mut self) {
    self.kept_open = false;
    self.settle(true);
  }

  /// A new window has written nothing yet.
  fn opened(&mut self) {
    self.gone();
    self.opened += 1;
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

/// Whether the window may close, or the app exit, now that the page has
/// finished writing the speaker's changes. Asks the page the first time,
/// and goes on if the page does not hear it in time. Only `app_exit` and
/// the window's own close ask.
pub(crate) async fn finish_writes(app: &AppHandle, asker: Asker) -> bool {
  if app.get_webview_window(TRANSCRIBE_WINDOW_LABEL).is_none() {
    return true;
  }
  let answer = match with_gate(|gate| gate.request(since_start(), asker)) {
    Request::Proceed => return true,
    Request::Held => return false,
    Request::Ask { id, first, answer } => {
      if first {
        ask_page(app, id);
      }
      answer
    }
  };
  // An ask dropped without an answer was for a window that is gone.
  match asker {
    Asker::Speaker => answer.await.unwrap_or(true),
    Asker::Update => tokio::time::timeout(UNANSWERED, answer)
      .await
      .is_ok_and(|answered| answered.unwrap_or(true)),
  }
}

fn ask_page(app: &AppHandle, id: u64) {
  if app
    .emit_to(TRANSCRIBE_WINDOW_LABEL, CLOSE_EVENT, ())
    .is_err()
  {
    tracing::warn!("transcribe window could not be asked to finish its writes");
  }
  tauri::async_runtime::spawn(async move {
    tokio::time::sleep(UNHEARD).await;
    with_gate(|gate| gate.unheard(id));
  });
}

/// The page's answer to `CLOSE_EVENT`.
#[tauri::command]
pub fn transcribe_close_answer(
  window: Window,
  answer: CloseAnswer,
) -> Result<(), String> {
  transcribe_recording::require_window(&window)?;
  with_gate(|gate| gate.answer(answer));
  Ok(())
}

fn destroy(app: &AppHandle) {
  if let Some(window) = app.get_webview_window(TRANSCRIBE_WINDOW_LABEL)
    && window.destroy().is_err()
  {
    tracing::warn!("transcribe window could not be closed");
  }
}

/// Opens or focuses the Transcribe window and immediately asks it to start a
/// live microphone dictation session.
pub fn show_live(app: &AppHandle) {
  if !transcribe_recording::available(app) {
    tracing::info!("transcribe window refused: dictation is not available");
    return;
  }
  let already_open = app.get_webview_window(TRANSCRIBE_WINDOW_LABEL).is_some();
  // Always retain the pending request until the webview consumes it via
  // `transcribe_get_snapshot` or starts live recording via `LIVE_REQUEST_EVENT`,
  // so an already-created webview that is still loading never misses it.
  app
    .state::<transcribe_recording::TranscribeState>()
    .request_live_start();
  show(app);
  if already_open {
    drop(app.emit_to(
      TRANSCRIBE_WINDOW_LABEL,
      transcribe_recording::LIVE_REQUEST_EVENT,
      (),
    ));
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
  .resizable(true);
  let builder = crate::app_window::hidden(builder);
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
    app
      .state::<transcribe_recording::TranscribeState>()
      .cancel_live_start();
    crate::transcribe_history::window_closed(app);
    tracing::error!("transcribe window could not be created");
    return;
  };
  transcribe_recording::window_opened(app);
  let opened = with_gate(|gate| {
    gate.opened();
    gate.opened
  });
  // The dropped path is read here, natively; the page only learns the
  // file's name.
  let handle = app.clone();
  window.on_window_event(move |event| match event {
    WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
      transcribe_recording::dropped(&handle, paths);
    }
    WindowEvent::CloseRequested { api, .. } => {
      api.prevent_close();
      let handle = handle.clone();
      tauri::async_runtime::spawn(async move {
        if finish_writes(&handle, Asker::Speaker).await
          && with_gate(|gate| gate.opened) == opened
        {
          destroy(&handle);
        }
      });
    }
    WindowEvent::Destroyed => {
      with_gate(CloseGate::gone);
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

  struct Asked {
    id: u64,
    first: bool,
    answer: oneshot::Receiver<bool>,
  }

  impl Asked {
    /// What the ask was told so far: go on, hold, or nothing yet.
    fn told(&mut self) -> Option<bool> {
      self.answer.try_recv().ok()
    }
  }

  fn asked(request: Request) -> Asked {
    match request {
      Request::Ask { id, first, answer } => Asked { id, first, answer },
      other => panic!("expected the page to be asked, got {other:?}"),
    }
  }

  const NOW: Duration = Duration::ZERO;

  #[test]
  fn a_close_waits_for_the_page_to_finish_its_writes() {
    let mut gate = CloseGate::default();
    let mut close = asked(gate.request(NOW, Asker::Speaker));
    assert_eq!((close.id, close.first), (1, true));
    gate.answer(CloseAnswer::Writing);
    // Heard: the wait for a page that never heard lets nothing through.
    gate.unheard(1);
    assert_eq!(close.told(), None);
    // Asked again while the page writes: still held, not asked twice.
    let mut again = asked(gate.request(NOW + Duration::from_secs(5), Asker::Speaker));
    assert_eq!((again.id, again.first), (1, false));
    gate.answer(CloseAnswer::Close);
    assert_eq!(close.told(), Some(true));
    assert_eq!(again.told(), Some(true));
    // The answer is for that ask only: edits made after it are asked for
    // again.
    let next = asked(gate.request(NOW + Duration::from_secs(6), Asker::Speaker));
    assert_eq!((next.id, next.first), (2, true));
  }

  #[test]
  fn everything_asked_while_the_page_writes_goes_on_with_its_answer() {
    let mut gate = CloseGate::default();
    let mut close = asked(gate.request(NOW, Asker::Speaker));
    let mut update = asked(gate.request(NOW, Asker::Update));
    assert!(!update.first);
    gate.answer(CloseAnswer::Close);
    assert_eq!(close.told(), Some(true));
    assert_eq!(update.told(), Some(true));
  }

  #[test]
  fn keep_open_holds_an_update_until_the_window_closes_but_asks_the_speaker_again() {
    let mut gate = CloseGate::default();
    let mut quit = asked(gate.request(NOW, Asker::Speaker));
    gate.answer(CloseAnswer::Writing);
    gate.answer(CloseAnswer::Stay);
    assert_eq!(quit.told(), Some(false));
    gate.unheard(1);
    // An update leaves the window alone; the page is not asked.
    assert!(matches!(gate.request(NOW, Asker::Update), Request::Held));
    // The speaker is asked again.
    let mut close = asked(gate.request(NOW, Asker::Speaker));
    assert_eq!((close.id, close.first), (2, true));
    gate.answer(CloseAnswer::Close);
    assert_eq!(close.told(), Some(true));
    assert!(asked(gate.request(NOW, Asker::Update)).first);
    // Kept open again, then the window goes away.
    gate.answer(CloseAnswer::Stay);
    gate.gone();
    assert!(asked(gate.request(NOW, Asker::Update)).first);
  }

  #[test]
  fn a_page_that_never_heard_holds_nothing() {
    let mut gate = CloseGate::default();
    let mut exit = asked(gate.request(NOW, Asker::Speaker));
    gate.unheard(exit.id);
    assert_eq!(exit.told(), Some(true));
    // A late answer changes nothing.
    gate.answer(CloseAnswer::Stay);
    assert!(asked(gate.request(NOW, Asker::Update)).first);
  }

  #[test]
  fn a_second_close_does_not_confirm_deletion_and_an_update_still_yields() {
    let mut gate = CloseGate::default();
    let mut first = asked(gate.request(NOW, Asker::Speaker));
    gate.answer(CloseAnswer::Writing);
    gate.answer(CloseAnswer::Confirming);
    let mut second = asked(gate.request(NOW + UNANSWERED, Asker::Speaker));
    assert!(!second.first);
    assert!(matches!(
      gate.request(NOW + UNANSWERED, Asker::Update),
      Request::Held
    ));
    gate.answer(CloseAnswer::Stay);
    assert_eq!(first.told(), Some(false));
    assert_eq!(second.told(), Some(false));
  }

  #[test]
  fn a_page_that_heard_but_never_answers_holds_the_speaker_only_so_long() {
    let mut gate = CloseGate::default();
    let mut close = asked(gate.request(NOW, Asker::Speaker));
    gate.answer(CloseAnswer::Writing);
    let early = NOW + UNANSWERED - Duration::from_millis(1);
    assert!(!asked(gate.request(early, Asker::Speaker)).first);
    assert_eq!(close.told(), None);
    assert!(matches!(
      gate.request(NOW + UNANSWERED, Asker::Speaker),
      Request::Proceed
    ));
    assert_eq!(close.told(), Some(true));
  }

  #[test]
  fn an_update_that_stopped_waiting_never_cuts_the_speakers_wait_short() {
    let mut gate = CloseGate::default();
    let update = asked(gate.request(NOW, Asker::Update));
    gate.answer(CloseAnswer::Writing);
    // The update gave up after its own wait.
    drop(update);
    // Nor does it wait again on a page that heard but never answered.
    assert!(matches!(
      gate.request(NOW + UNANSWERED, Asker::Update),
      Request::Held
    ));
    // The speaker's first close, long after, still waits for the answer.
    let later = NOW + UNANSWERED * 2;
    let mut close = asked(gate.request(later, Asker::Speaker));
    assert!(!close.first);
    assert_eq!(close.told(), None);
    assert_eq!(
      gate.asking.as_ref().map(|asking| asking.waiters.len()),
      Some(1)
    );
    assert!(matches!(
      gate.request(later + UNANSWERED, Asker::Speaker),
      Request::Proceed
    ));
    assert_eq!(close.told(), Some(true));
  }

  #[test]
  fn an_answer_nothing_asked_for_changes_nothing() {
    let mut gate = CloseGate::default();
    gate.answer(CloseAnswer::Close);
    gate.answer(CloseAnswer::Stay);
    let update = asked(gate.request(NOW, Asker::Update));
    assert_eq!((update.id, update.first), (1, true));
  }

  #[test]
  fn a_window_that_goes_away_lets_what_waits_on_it_go_on() {
    let mut gate = CloseGate::default();
    let mut exit = asked(gate.request(NOW, Asker::Speaker));
    gate.answer(CloseAnswer::Writing);
    gate.opened();
    assert_eq!(exit.told(), Some(true));
    assert_eq!(gate.opened, 1);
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
