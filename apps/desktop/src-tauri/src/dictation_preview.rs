//! The running transcript while the speaker talks, in a small panel under
//! stella's status icon, which already shows that dictation records.
//! `dictation_live` hands it the joined text of every stretch answered so
//! far: this computer's model per stretch, stella AI per request.
//!
//! The panel only shows. It never takes focus or clicks, so the app the
//! speaker dictates into keeps its caret and stays the one text is typed
//! into, and nothing in it is ever typed: on release the final text, after
//! cleanup, is typed as before. Transcript text is suppressed when a
//! password field has focus and cleared when dictation ends. Neither the
//! text nor the panel is logged or stored.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine show previews")
)]

use std::sync::{
  Mutex, OnceLock,
  atomic::{AtomicBool, Ordering},
};

use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, LogicalPosition, Manager, State};

use crate::{
  dictation,
  dictation_audio::SILENT_DBFS,
  dictation_cleanup_skip::{CleanupId, SkipKey},
  dictation_focus,
  dictation_gesture::DictationId,
  window_placement::WorkArea,
};

pub const PREVIEW_WINDOW_LABEL: &str = "dictation-preview";
/// Payload-free: the panel reads the text through the snapshot command.
const CHANGED_EVENT: &str = "dictation-preview-changed";
/// Live microphone loudness for the preview visualizer: a single scalar in
/// dBFS, never transcript text.
const LEVEL_EVENT: &str = "dictation-preview-level";
/// The panel's window. The page draws a card that grows with the text from
/// the edge nearest the status icon; the rest of the window is transparent
/// and lets clicks through.
const WIDTH: f64 = 380.0;
const HEIGHT: f64 = 176.0;
/// Between the status icon and the panel.
const GAP: f64 = 6.0;
/// Between the panel and the edge of the screen.
const MARGIN: f64 = 8.0;

/// Where a dictation is, as the panel shows it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Stage {
  /// No dictation, or nothing to show.
  #[default]
  Hidden,
  /// A single tap timed out. No microphone or transcript.
  TapHint,
  /// The key is down; the text grows as stretches are answered.
  Listening,
  /// Hands-free: the key is up, and its next press finishes. Shown before
  /// any text, so the speaker sees how to finish.
  Locked,
  /// The key is up; the last stretch is on its way.
  Finishing,
  /// AI cleanup runs. Shown without any text too, beside a password field
  /// as well, so the speaker sees what they wait for and, while Escape is
  /// taken for it, how to skip it.
  CleaningUp,
}

/// Whether the panel asks the speaker to cancel again: a long dictation's
/// first cancel only asks (`dictation_cancel_confirm`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CancelPrompt {
  #[default]
  Hidden,
  /// Cancelling again discards the dictation; otherwise it goes on.
  PressAgain,
}

/// The edge of the window the card sits against: the one nearest the
/// status icon.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Anchor {
  #[default]
  Top,
  Bottom,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewLevel {
  /// Instantaneous microphone loudness in dBFS, clamped to `[SILENT_DBFS, 0.0]`.
  pub loudness: f32,
}

/// Bounds a raw loudness sample to `[SILENT_DBFS, 0.0]`, treating non-finite
/// values as digital silence.
pub fn clamp_loudness(dbfs: f32) -> f32 {
  if dbfs.is_finite() {
    dbfs.clamp(SILENT_DBFS, 0.0)
  } else {
    SILENT_DBFS
  }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSnapshot {
  pub stage: Stage,
  pub text: String,
  pub anchor: Anchor,
  /// The key named in the single-tap or hands-free instructions.
  pub finish_key: Option<String>,
  /// The input device that is currently producing no sound.
  pub no_sound_device: Option<String>,
  pub cancel: CancelPrompt,
  /// Whether Escape skips the cleanup that runs.
  pub skip_key: SkipKey,
}

/// Allow normal teardown and focus lookup, never a hint delayed behind transcription.
const HINT_GRACE: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, Copy)]
struct TapHint {
  id: DictationId,
  /// On the hint clock, which starts with the first tap.
  due: Duration,
  pointer: u64,
}

/// What the panel shows for the dictation in progress. Pure: the engine and
/// the transcription thread drive it, and the window follows `visible`.
#[derive(Debug, Default)]
pub struct Preview {
  snapshot: PreviewSnapshot,
  /// Reserved on the gesture thread, before the engine discards the audio.
  /// A new press invalidates both a pending focus check and a visible hint.
  hint: Option<TapHint>,
  password: PasswordBlock,
  /// The cleanup the panel shows, and whose Escape it may offer.
  cleanup: Option<CleanupId>,
}

/// A password field was focused during this dictation: transcript text
/// stays hidden until the next one.
#[derive(Debug, Default, PartialEq, Eq)]
enum PasswordBlock {
  #[default]
  Clear,
  Listening,
  Finishing,
}

impl Preview {
  fn prepare_hint(&mut self, hint: TapHint) {
    if self.password == PasswordBlock::Clear
      && matches!(self.snapshot.stage, Stage::Hidden | Stage::Listening)
    {
      self.hint = Some(hint);
    }
  }

  fn show_hint(
    &mut self,
    id: DictationId,
    key: String,
    now: Duration,
    pointer: u64,
  ) -> bool {
    let Some(hint) = self.hint else {
      return false;
    };
    if hint.id != id
      || self.password != PasswordBlock::Clear
      || self.snapshot.stage != Stage::Hidden
      || self.snapshot.cancel != CancelPrompt::Hidden
    {
      return false;
    }
    if pointer != hint.pointer || now > hint.due + HINT_GRACE {
      self.hint = None;
      return false;
    }
    self.snapshot.finish_key = Some(key);
    self.set(Stage::TapHint, String::new())
  }

  fn dismiss_hint(&mut self) -> bool {
    self.hint = None;
    self.snapshot.stage == Stage::TapHint && self.end()
  }

  fn expire_hint(&mut self, id: DictationId) -> bool {
    self.hint.is_some_and(|hint| hint.id == id) && self.dismiss_hint()
  }

  /// A dictation started: nothing to show until its first text.
  pub fn start(&mut self) -> bool {
    self.hint = None;
    self.password = PasswordBlock::Clear;
    self.snapshot.finish_key = None;
    self.snapshot.cancel = CancelPrompt::Hidden;
    let warning = self.no_sound(None);
    self.set(Stage::Listening, String::new()) || warning
  }

  fn no_sound(&mut self, device: Option<String>) -> bool {
    if device.is_some() && !self.can_warn_about_sound() {
      return false;
    }
    let changed = self.snapshot.no_sound_device != device;
    self.snapshot.no_sound_device = device;
    changed
  }

  fn no_sound_unless(
    &mut self,
    device: Option<String>,
    cancelled: &AtomicBool,
  ) -> bool {
    !cancelled.load(Ordering::SeqCst) && self.no_sound(device)
  }

  fn can_warn_about_sound(&self) -> bool {
    match self.snapshot.stage {
      Stage::Listening | Stage::Locked => true,
      Stage::Hidden => self.password == PasswordBlock::Listening,
      Stage::TapHint | Stage::Finishing | Stage::CleaningUp => false,
    }
  }

  /// A long dictation's first cancel: the panel asks for a second. Shown
  /// beside a password field too, as it holds no text.
  pub fn ask_cancel(&mut self) -> bool {
    self.set_cancel(CancelPrompt::PressAgain)
  }

  /// The ask to cancel again lapsed.
  pub fn keep_recording(&mut self) -> bool {
    self.set_cancel(CancelPrompt::Hidden)
  }

  /// The dictation goes on hands-free until `key` is pressed again.
  pub fn lock(&mut self, key: String) -> bool {
    if self.password != PasswordBlock::Clear || self.snapshot.stage != Stage::Listening
    {
      return false;
    }
    self.snapshot.finish_key = Some(key);
    let text = self.snapshot.text.clone();
    self.set(Stage::Locked, text)
  }

  /// The text so far, in recording order. Empty when a fallback or a
  /// failure discarded what was shown.
  pub fn text(&mut self, text: &str) -> bool {
    if self.password != PasswordBlock::Clear
      || matches!(self.snapshot.stage, Stage::Hidden | Stage::TapHint)
    {
      return false;
    }
    self.set(self.snapshot.stage, text.trim().to_string())
  }

  /// The key is up.
  pub fn release(&mut self) -> bool {
    let prompt = self.set_cancel(CancelPrompt::Hidden);
    if self.password != PasswordBlock::Clear {
      self.password = PasswordBlock::Finishing;
      return self.no_sound(None) || prompt;
    }
    if matches!(self.snapshot.stage, Stage::Hidden | Stage::TapHint) {
      return prompt;
    }
    let text = self.snapshot.text.clone();
    self.snapshot.finish_key = None;
    self.set(Stage::Finishing, text) || prompt
  }

  /// AI cleanup `id` started.
  pub fn clean_up(&mut self, id: CleanupId) -> bool {
    let text = self.snapshot.text.clone();
    let changed = self.set(Stage::CleaningUp, text);
    self.cleanup = Some(id);
    changed
  }

  /// Whether Escape is taken to skip cleanup `id`; nothing once another runs
  /// or none does.
  pub fn skip_key(&mut self, id: CleanupId, key: SkipKey) -> bool {
    if self.cleanup != Some(id) || self.snapshot.skip_key == key {
      return false;
    }
    self.snapshot.skip_key = key;
    true
  }

  /// AI cleanup is over, and the text is about to be typed: the panel is as
  /// it was before.
  pub fn cleaned_up(&mut self) -> bool {
    if self.snapshot.stage != Stage::CleaningUp {
      return false;
    }
    let stage = if self.password != PasswordBlock::Clear {
      Stage::Hidden
    } else {
      Stage::Finishing
    };
    let text = self.snapshot.text.clone();
    self.set(stage, text)
  }

  /// A password field has focus: no transcript is shown for this dictation.
  pub fn block(&mut self) -> bool {
    self.hint = None;
    self.password = if self.can_warn_about_sound() {
      PasswordBlock::Listening
    } else {
      PasswordBlock::Finishing
    };
    self.set(Stage::Hidden, String::new())
  }

  /// Only the tapped recording may hand its reservation across teardown.
  fn discard(&mut self, id: DictationId) -> bool {
    let hint = self.hint.filter(|hint| hint.id == id);
    let changed = self.end();
    self.hint = hint;
    changed
  }

  /// The dictation ended: typed, failed or cancelled.
  pub fn end(&mut self) -> bool {
    self.hint = None;
    self.password = PasswordBlock::Clear;
    self.snapshot.finish_key = None;
    let prompt = self.set_cancel(CancelPrompt::Hidden);
    self.set(Stage::Hidden, String::new()) || prompt
  }

  /// Whether the panel is on screen: during a dictation, once it has text,
  /// is locked, is cleaned up, has no sound or asks to cancel again.
  pub fn visible(&self) -> bool {
    if self.snapshot.cancel == CancelPrompt::PressAgain
      || self.snapshot.no_sound_device.is_some()
    {
      return true;
    }
    match self.snapshot.stage {
      Stage::Hidden => false,
      Stage::TapHint | Stage::Locked | Stage::CleaningUp => true,
      Stage::Listening | Stage::Finishing => !self.snapshot.text.is_empty(),
    }
  }

  /// Whether the panel is showing a live microphone stage that renders
  /// reactive audio levels.
  pub fn accepts_level(&self) -> bool {
    self.visible() && matches!(self.snapshot.stage, Stage::Listening | Stage::Locked)
  }

  pub fn snapshot(&self) -> PreviewSnapshot {
    self.snapshot.clone()
  }

  fn set_anchor(&mut self, anchor: Anchor) {
    self.snapshot.anchor = anchor;
  }

  fn set_cancel(&mut self, cancel: CancelPrompt) -> bool {
    let changed = self.snapshot.cancel != cancel;
    self.snapshot.cancel = cancel;
    changed
  }

  /// Whether anything the panel shows changed.
  fn set(&mut self, stage: Stage, text: String) -> bool {
    let changed = self.snapshot.stage != stage || self.snapshot.text != text;
    if self.snapshot.stage == Stage::TapHint && stage != Stage::TapHint {
      self.hint = None;
      self.snapshot.finish_key = None;
    }
    self.snapshot.stage = stage;
    self.snapshot.text = text;
    if stage != Stage::CleaningUp {
      self.cleanup = None;
      self.snapshot.skip_key = SkipKey::NotTaken;
    }
    let cleared_warning = !self.can_warn_about_sound() && self.no_sound(None);
    changed || cleared_warning
  }
}

pub struct PreviewState(Mutex<Preview>);

impl PreviewState {
  pub fn new() -> Self {
    Self(Mutex::new(Preview::default()))
  }

  fn update<T>(&self, apply: impl FnOnce(&mut Preview) -> T) -> T {
    let mut preview = self.0.lock().unwrap_or_else(|error| error.into_inner());
    apply(&mut preview)
  }
}

/// Applies `change` and brings the panel in line with it.
fn apply(app: &AppHandle, change: impl FnOnce(&mut Preview) -> bool) {
  let Some(state) = app.try_state::<PreviewState>() else {
    return;
  };
  let (changed, visible) = state.update(|preview| {
    let changed = change(preview);
    (changed, preview.visible())
  });
  if !changed {
    return;
  }
  if visible {
    place(app);
  }
  follow(app);
  crate::logging::best_effort(
    app.emit_to(PREVIEW_WINDOW_LABEL, CHANGED_EVENT, ()),
    "dictation preview change was not announced",
  );
}

pub fn pointer_at_press() -> u64 {
  #[cfg(target_os = "macos")]
  return stella_desktop_macos::pointer_count();
  // Clear earlier button presses before checking again at display time.
  #[cfg(target_os = "windows")]
  stella_desktop_macos::mouse_pressed();
  #[cfg(not(target_os = "macos"))]
  0
}

fn pointer_now() -> u64 {
  #[cfg(target_os = "windows")]
  return u64::from(stella_desktop_macos::mouse_pressed());
  #[cfg(not(target_os = "windows"))]
  pointer_at_press()
}

/// Times on the hint clock count from the first tap, which no later one precedes.
fn hint_clock(at: Instant) -> Duration {
  static FIRST: OnceLock<Instant> = OnceLock::new();
  at.saturating_duration_since(*FIRST.get_or_init(|| at))
}

pub fn prepare_hint(app: &AppHandle, id: DictationId, due: Instant, pointer: u64) {
  let due = hint_clock(due);
  app
    .state::<PreviewState>()
    .update(|preview| preview.prepare_hint(TapHint { id, due, pointer }));
}

pub fn discard(app: &AppHandle, id: DictationId) {
  apply(app, |preview| preview.discard(id));
}

pub fn dismiss_hint(app: &AppHandle) {
  apply(app, Preview::dismiss_hint);
}

const HINT_DURATION: Duration = Duration::from_secs(3);
const HINT_FOCUS_INTERVAL: Duration = Duration::from_millis(250);

/// No recording ticks remain to watch focus. Keep these reads off both the
/// gesture and recording threads, and stop if a newer press won the race.
pub fn show_hint(app: &AppHandle, id: DictationId) {
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    let watch = async {
      while app
        .state::<PreviewState>()
        .update(|preview| preview.hint.is_some_and(|hint| hint.id == id))
      {
        let panel = app.clone();
        let Ok(Some(())) = tauri::async_runtime::spawn_blocking(move || {
          let key = dictation::tap_hint_key(&panel)?;
          let focus = dictation_focus::current(&panel)?;
          if dictation_focus::in_password_field(Some(&focus)) {
            return None;
          }
          apply(&panel, |preview| {
            preview.snapshot.stage != Stage::TapHint
              && preview.show_hint(
                id,
                key.named(),
                hint_clock(Instant::now()),
                pointer_now(),
              )
          });
          Some(())
        })
        .await
        else {
          break;
        };
        tokio::time::sleep(HINT_FOCUS_INTERVAL).await;
      }
    };
    let _elapsed_or_dismissed = tokio::time::timeout(HINT_DURATION, watch).await;
    tauri::async_runtime::spawn_blocking(move || {
      apply(&app, |preview| preview.expire_hint(id));
    });
  });
}

pub fn start(app: &AppHandle) {
  apply(app, Preview::start);
}

pub(crate) fn no_sound(
  app: &AppHandle,
  device: Option<String>,
  cancelled: &AtomicBool,
) {
  apply(app, |preview| preview.no_sound_unless(device, cancelled));
}

/// Shows `text` unless its dictation was cancelled. Checked under the lock
/// that ends one dictation's panel and starts the next, so a cancelled
/// dictation still winding down never writes into the next one's.
pub fn text(app: &AppHandle, text: &str, cancelled: &AtomicBool) {
  apply(app, |preview| {
    !cancelled.load(Ordering::SeqCst) && preview.text(text)
  });
}

pub fn release(app: &AppHandle) {
  apply(app, Preview::release);
}

pub fn lock(app: &AppHandle, key: String) {
  apply(app, |preview| preview.lock(key));
}

pub fn ask_cancel(app: &AppHandle) {
  apply(app, Preview::ask_cancel);
}

pub fn keep_recording(app: &AppHandle) {
  apply(app, Preview::keep_recording);
}

pub fn clean_up(app: &AppHandle, id: CleanupId) {
  apply(app, |preview| preview.clean_up(id));
}

pub fn skip_key(app: &AppHandle, id: CleanupId, key: SkipKey) {
  apply(app, |preview| preview.skip_key(id, key));
}

pub fn cleaned_up(app: &AppHandle) {
  apply(app, Preview::cleaned_up);
}

pub fn block(app: &AppHandle) {
  apply(app, Preview::block);
}

/// [`block`] from a dictation's transcription, under the same check as
/// [`text`].
pub fn block_unless(app: &AppHandle, cancelled: &AtomicBool) {
  apply(app, |preview| {
    !cancelled.load(Ordering::SeqCst) && preview.block()
  });
}

pub fn end(app: &AppHandle) {
  apply(app, Preview::end);
}

/// Whether the panel is on screen now.
pub fn showing(app: &AppHandle) -> bool {
  app
    .try_state::<PreviewState>()
    .is_some_and(|state| state.update(|preview| preview.visible()))
}

/// Whether the panel is currently showing an active listening stage.
pub fn accepts_level(app: &AppHandle) -> bool {
  app
    .try_state::<PreviewState>()
    .is_some_and(|state| state.update(|preview| preview.accepts_level()))
}

/// Forwards a bounded loudness reading to the preview window only while it is
/// visible and actively listening.
pub fn level(app: &AppHandle, dbfs: f32) {
  if !accepts_level(app) {
    return;
  }
  crate::logging::best_effort(
    app.emit_to(
      PREVIEW_WINDOW_LABEL,
      LEVEL_EVENT,
      PreviewLevel {
        loudness: clamp_loudness(dbfs),
      },
    ),
    "dictation preview level was not sent",
  );
}

/// Paces the password-field check between transcription results: every
/// [`PASSWORD_CHECK_TICKS`] ticks of the recording loop while the panel
/// shows, and never while it is hidden, since reading focus waits on the
/// main thread.
#[derive(Debug, Default)]
pub struct PasswordWatch {
  ticks: u32,
}

/// At the recording loop's 100 ms tick, a check every 300 ms.
const PASSWORD_CHECK_TICKS: u32 = 3;

impl PasswordWatch {
  /// Called once per tick; whether to check now.
  pub fn due(&mut self, showing: bool) -> bool {
    if !showing {
      self.ticks = 0;
      return false;
    }
    self.ticks += 1;
    if self.ticks >= PASSWORD_CHECK_TICKS {
      self.ticks = 0;
      true
    } else {
      false
    }
  }
}

#[tauri::command]
pub fn dictation_preview_get_snapshot(
  state: State<'_, PreviewState>,
) -> PreviewSnapshot {
  state.update(|preview| preview.snapshot())
}

/// Under the status icon, centred on it and kept on its screen; above it
/// when the icon sits in the lower half of the screen (a Windows taskbar).
pub fn placement(icon: WorkArea, screen: WorkArea) -> (LogicalPosition<f64>, Anchor) {
  let x = clamped(
    icon.x + icon.width / 2.0 - WIDTH / 2.0,
    screen.x + MARGIN,
    screen.x + screen.width - WIDTH - MARGIN,
  );
  if icon.y + icon.height / 2.0 < screen.y + screen.height / 2.0 {
    let y = (icon.y + icon.height + GAP).max(screen.y);
    (LogicalPosition::new(x, y), Anchor::Top)
  } else {
    let y = (icon.y - GAP - HEIGHT).min(screen.y + screen.height - HEIGHT);
    (LogicalPosition::new(x, y), Anchor::Bottom)
  }
}

/// Without a status icon to stand under: the corner of the work area where
/// the system keeps its status icons.
pub fn corner_placement(area: WorkArea) -> (LogicalPosition<f64>, Anchor) {
  let x = (area.x + area.width - WIDTH - MARGIN).max(area.x);
  if cfg!(target_os = "macos") {
    (LogicalPosition::new(x, area.y + MARGIN), Anchor::Top)
  } else {
    let y = (area.y + area.height - HEIGHT - MARGIN).max(area.y);
    (LogicalPosition::new(x, y), Anchor::Bottom)
  }
}

/// `value` within `low..=high`, or `low` when the range is empty.
fn clamped(value: f64, low: f64, high: f64) -> f64 {
  value.min(high).max(low)
}

fn position(app: &AppHandle) -> Option<(WorkArea, LogicalPosition<f64>, Anchor)> {
  let (screen, (origin, anchor)) = match crate::tray::status_icon_placement(app) {
    Some(icon) => (icon.screen, placement(icon.frame, icon.screen)),
    None => {
      let area = crate::window_placement::target_work_area(app)?;
      (area, corner_placement(area))
    }
  };
  Some((screen, origin, anchor))
}

/// Creates the panel the first time it is needed; it is hidden, not closed,
/// between dictations.
fn window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
  if let Some(window) = app.get_webview_window(PREVIEW_WINDOW_LABEL) {
    return Some(window);
  }
  let builder = crate::app_window::builder(
    app,
    PREVIEW_WINDOW_LABEL,
    "index.html",
    crate::app_window::WindowKind::Panel,
  )
  .title("stella desktop")
  .inner_size(WIDTH, HEIGHT)
  .resizable(false)
  .decorations(false)
  .transparent(true)
  .shadow(false)
  .always_on_top(true)
  .visible_on_all_workspaces(true)
  .focusable(false)
  .skip_taskbar(true);
  match crate::app_window::hidden(builder).build() {
    Ok(window) => Some(window),
    Err(error) => {
      tracing::warn!(%error, "dictation preview could not be created");
      None
    }
  }
}

/// Places the panel, creating it the first time. Called off the main thread:
/// building a window waits for the event loop. The anchor is stored first, so
/// the page reads it with the text.
fn place(app: &AppHandle) {
  let placement = position(app);
  if let (Some((_, _, anchor)), Some(state)) =
    (placement, app.try_state::<PreviewState>())
  {
    state.update(|preview| preview.set_anchor(anchor));
  }
  let Some(window) = window(app) else {
    return;
  };
  if let Some((screen, origin, _)) = placement {
    crate::logging::best_effort(
      crate::window_placement::place_window(
        &window,
        screen,
        origin,
        tauri::LogicalSize::new(WIDTH, HEIGHT),
      ),
      "dictation preview could not be placed",
    );
  }
}

/// Shows or hides the window, on the main thread and by what the panel shows
/// by then: changes come from several threads, and the last one counts
/// whichever of them gets here last.
fn follow(app: &AppHandle) {
  let Some(window) = app.get_webview_window(PREVIEW_WINDOW_LABEL) else {
    return;
  };
  let panel = app.clone();
  let bring_in_line = move || {
    if showing(&panel) {
      present(&window);
    } else {
      crate::logging::best_effort(
        window.hide(),
        "dictation preview could not be hidden",
      );
    }
  };
  if app.run_on_main_thread(bring_in_line).is_err() {
    tracing::warn!("dictation preview skipped: the event loop is gone");
  }
}

/// Orders the panel in front without making it key or activating stella.
#[cfg(target_os = "macos")]
fn present(window: &tauri::WebviewWindow) {
  if !stella_desktop_macos::present_passive_overlay(window) {
    tracing::warn!("dictation preview could not be shown");
  }
}

/// The window cannot take focus, so showing it leaves focus where it is.
#[cfg(not(target_os = "macos"))]
fn present(window: &tauri::WebviewWindow) {
  // A panel that would catch clicks meant for the app underneath stays
  // hidden.
  if window.set_ignore_cursor_events(true).is_err() {
    tracing::warn!("dictation preview could not let clicks through");
    return;
  }
  crate::logging::best_effort(window.show(), "dictation preview could not be shown");
}

#[cfg(test)]
mod tests {
  use super::*;

  fn area(x: f64, y: f64, width: f64, height: f64) -> WorkArea {
    WorkArea {
      x,
      y,
      width,
      height,
      scale_factor: 1.0,
    }
  }

  #[test]
  fn queued_stale_or_pointer_assisted_taps_never_show() {
    let id = DictationId::for_tests(1);
    let due = Duration::ZERO;
    let hint = TapHint {
      id,
      due,
      pointer: 7,
    };
    let mut preview = Preview::default();
    for (now, pointer) in [(due, 8), (due + HINT_GRACE + Duration::from_millis(1), 7)] {
      preview.prepare_hint(hint);
      assert!(!preview.show_hint(id, "fn".into(), now, pointer));
      assert!(preview.hint.is_none());
    }
    preview.prepare_hint(hint);
    preview.start();
    assert!(preview.hint.is_none());
    preview.prepare_hint(hint);
    preview.end();
    assert!(preview.hint.is_none());
    preview.start();
    preview.release();
    preview.prepare_hint(hint);
    assert!(preview.hint.is_none());
    preview.clean_up(CleanupId::next());
    preview.prepare_hint(hint);
    assert!(preview.hint.is_none());
    preview.end();
    assert!(!preview.show_hint(id, "fn".into(), due, 7));
  }

  #[test]
  fn a_hint_has_no_speech_and_only_its_own_timeout_can_hide_it() {
    let mut preview = Preview::default();
    let due = Duration::ZERO;
    let first = DictationId::for_tests(1);
    let next = DictationId::for_tests(2);
    preview.start();
    preview.text("earlier words");
    preview.prepare_hint(TapHint {
      id: first,
      due,
      pointer: 0,
    });
    assert!(!preview.show_hint(first, "fn".into(), due, 0));
    preview.discard(first);
    assert!(preview.show_hint(first, "fn".into(), due, 0));
    assert!(preview.visible());
    assert!(!preview.accepts_level());
    assert!(!preview.text("late words"));
    assert!(preview.snapshot().text.is_empty());
    assert_eq!(preview.snapshot().finish_key.as_deref(), Some("fn"));
    assert!(preview.start());
    preview.lock("Right ⌘".into());
    assert!(!preview.expire_hint(first));
    assert_eq!(preview.snapshot().stage, Stage::Locked);
    preview.end();
    preview.prepare_hint(TapHint {
      id: next,
      due,
      pointer: 0,
    });
    assert!(preview.show_hint(next, "Right ⌘".into(), due, 0));
    assert!(!preview.expire_hint(first));
    assert!(preview.visible());
    assert!(preview.expire_hint(next));
    assert!(!preview.visible());
    assert_eq!(preview.snapshot().finish_key, None);
  }

  #[test]
  fn a_press_or_password_field_invalidates_even_a_pending_hint() {
    let mut preview = Preview::default();
    let due = Duration::ZERO;
    let id = DictationId::for_tests(1);
    preview.prepare_hint(TapHint {
      id,
      due,
      pointer: 0,
    });
    preview.dismiss_hint();
    assert!(!preview.show_hint(id, "fn".into(), due, 0));
    preview.prepare_hint(TapHint {
      id,
      due,
      pointer: 0,
    });
    assert!(preview.show_hint(id, "fn".into(), due, 0));
    assert!(preview.block());
    assert!(!preview.visible());
    preview.prepare_hint(TapHint {
      id,
      due,
      pointer: 0,
    });
    assert!(!preview.show_hint(id, "fn".into(), due, 0));
  }

  #[test]
  fn the_panel_appears_with_the_first_text_and_follows_the_transcript() {
    let mut preview = Preview::default();
    assert!(preview.start());
    assert!(!preview.visible());
    assert!(preview.text("Dear colleagues,"));
    assert!(preview.visible());
    assert!(
      !preview.text("Dear colleagues,"),
      "an unchanged text is no change"
    );
    assert!(preview.text(" Dear colleagues, thank you "));
    assert_eq!(
      preview.snapshot(),
      PreviewSnapshot {
        stage: Stage::Listening,
        text: "Dear colleagues, thank you".to_string(),
        anchor: Anchor::Top,
        finish_key: None,
        no_sound_device: None,
        cancel: CancelPrompt::Hidden,
        skip_key: SkipKey::NotTaken,
      }
    );
  }

  #[test]
  fn a_cancelled_capture_cannot_set_or_clear_the_next_warning() {
    let mut preview = Preview::default();
    let old = AtomicBool::new(false);
    preview.start();
    old.store(true, Ordering::SeqCst);
    preview.end();
    preview.start();
    assert!(!preview.no_sound_unless(Some("Old".to_owned()), &old));
    assert!(
      preview.no_sound_unless(Some("Current".to_owned()), &AtomicBool::new(false))
    );
    assert!(!preview.no_sound_unless(None, &old));
    assert_eq!(
      preview.snapshot().no_sound_device.as_deref(),
      Some("Current")
    );
  }

  #[test]
  fn no_sound_shows_the_device_before_the_first_text_and_clears_on_recovery() {
    let mut preview = Preview::default();
    preview.start();
    assert!(!preview.visible());
    assert!(preview.no_sound(Some("Built-in Microphone".to_string())));
    assert!(preview.visible());
    assert_eq!(
      preview.snapshot().no_sound_device.as_deref(),
      Some("Built-in Microphone")
    );
    assert_eq!(preview.snapshot().text, "");
    assert!(!preview.no_sound(Some("Built-in Microphone".to_string())));
    assert!(preview.no_sound(None));
    assert!(!preview.visible());
    assert_eq!(preview.snapshot().no_sound_device, None);
  }

  #[test]
  fn no_sound_is_cleared_on_exit_and_cannot_reopen_the_preview() {
    for stop in [Preview::release, Preview::end] {
      let mut preview = Preview::default();
      preview.start();
      preview.no_sound(Some("Built-in Microphone".to_string()));
      assert!(stop(&mut preview));
      assert_eq!(preview.snapshot().no_sound_device, None);
      assert!(!preview.no_sound(Some("Built-in Microphone".to_string())));
      assert!(!preview.visible());
    }
  }

  #[test]
  fn beside_a_password_field_the_warning_shows_without_transcript_text() {
    let mut preview = Preview::default();
    preview.start();
    preview.text("my account");
    preview.block();
    assert!(preview.no_sound(Some("Built-in Microphone".to_string())));
    assert!(preview.visible());
    assert!(!preview.text("my password"));
    assert_eq!(preview.snapshot().text, "");
    assert!(preview.release());
    assert_eq!(preview.snapshot().no_sound_device, None);
    assert!(!preview.no_sound(Some("Built-in Microphone".to_string())));
    assert!(!preview.visible());
  }

  #[test]
  fn release_keeps_the_text_until_the_dictation_ends() {
    let mut preview = Preview::default();
    preview.start();
    preview.text("first");
    assert!(preview.release());
    assert_eq!(preview.snapshot().stage, Stage::Finishing);
    assert_eq!(preview.snapshot().text, "first");
    // The last stretch arrives after the release.
    assert!(preview.text("first second"));
    assert!(preview.end());
    assert!(!preview.visible());
    assert_eq!(preview.snapshot().text, "");
  }

  #[test]
  fn a_cancelled_or_failed_dictation_leaves_nothing_on_screen() {
    let mut preview = Preview::default();
    preview.start();
    preview.text("half a sentence");
    assert!(preview.end());
    assert_eq!(preview.snapshot().stage, Stage::Hidden);
    // A late text from the dictation that ended shows nothing.
    assert!(!preview.text("half a sentence more"));
    assert!(!preview.visible());
  }

  #[test]
  fn a_discarded_text_hides_the_panel_until_new_text_arrives() {
    let mut preview = Preview::default();
    preview.start();
    preview.text("from stella AI");
    // A fallback to this computer drops stella AI's texts.
    assert!(preview.text(""));
    assert!(!preview.visible());
    assert!(preview.text("from this computer"));
    assert!(preview.visible());
  }

  #[test]
  fn a_password_field_shows_nothing_for_the_rest_of_the_dictation() {
    let mut preview = Preview::default();
    preview.start();
    preview.text("my account");
    assert!(preview.block());
    assert!(!preview.visible());
    assert!(!preview.text("my account number"));
    assert!(!preview.release());
    assert!(!preview.visible());
    // The next dictation shows again.
    preview.end();
    preview.start();
    assert!(preview.text("next"));
    assert!(preview.visible());
  }

  #[test]
  fn a_password_field_seen_between_results_hides_the_panel_for_good() {
    let mut preview = Preview::default();
    let mut watch = PasswordWatch::default();
    preview.start();
    preview.text("dear sir");
    // No new result arrives; the watch checks while the panel shows.
    let checks = (0..6).filter(|_| watch.due(preview.visible())).count();
    assert_eq!(checks, 2);
    assert!(preview.block());
    assert!(!preview.visible());
    // Hidden, the watch stops asking, and later text stays hidden.
    assert!(!(0..10).any(|_| watch.due(preview.visible())));
    assert!(!preview.text("dear sir, my password"));
    assert!(!preview.visible());
  }

  #[test]
  fn the_watch_starts_over_each_time_the_panel_appears() {
    let mut watch = PasswordWatch::default();
    assert!(!watch.due(true));
    assert!(!watch.due(false));
    assert!(!watch.due(true));
    assert!(!watch.due(true));
    assert!(watch.due(true));
  }

  #[test]
  fn a_locked_dictation_shows_how_to_finish_before_any_text() {
    let mut preview = Preview::default();
    preview.start();
    assert!(preview.lock("fn".to_string()));
    assert!(preview.visible());
    assert_eq!(preview.snapshot().stage, Stage::Locked);
    assert_eq!(preview.snapshot().finish_key.as_deref(), Some("fn"));
    assert!(preview.text("a long memo"));
    assert_eq!(preview.snapshot().stage, Stage::Locked);
    assert!(preview.release());
    assert_eq!(preview.snapshot().stage, Stage::Finishing);
    assert_eq!(preview.snapshot().finish_key, None);
    preview.end();
    assert!(!preview.lock("fn".to_string()), "no dictation to lock");
    assert!(!preview.visible());
  }

  #[test]
  fn a_password_field_hides_a_locked_dictation_too() {
    let mut preview = Preview::default();
    preview.start();
    preview.block();
    assert!(!preview.lock("fn".to_string()));
    assert!(!preview.visible());
  }

  #[test]
  fn a_cancel_to_confirm_shows_until_it_lapses_or_the_dictation_ends() {
    let mut preview = Preview::default();
    preview.start();
    assert!(!preview.visible());
    assert!(preview.ask_cancel());
    assert!(preview.visible(), "asks before any text");
    assert_eq!(preview.snapshot().cancel, CancelPrompt::PressAgain);
    assert!(!preview.ask_cancel());
    assert!(preview.keep_recording());
    assert!(!preview.visible());
    preview.ask_cancel();
    assert!(preview.release());
    assert_eq!(preview.snapshot().cancel, CancelPrompt::Hidden);
    preview.ask_cancel();
    assert!(preview.end());
    assert!(!preview.visible());
  }

  #[test]
  fn beside_a_password_field_the_ask_shows_without_text() {
    let mut preview = Preview::default();
    preview.start();
    preview.text("my account");
    preview.block();
    assert!(preview.ask_cancel());
    assert!(preview.visible());
    assert_eq!(preview.snapshot().stage, Stage::Hidden);
    assert_eq!(preview.snapshot().text, "");
    assert!(preview.release());
    assert!(!preview.visible());
  }

  #[test]
  fn cleanup_shows_with_or_without_a_preview_before_it() {
    let mut preview = Preview::default();
    for text in ["", "the hearing is on thursday"] {
      preview.start();
      preview.text(text);
      preview.release();
      assert!(preview.clean_up(CleanupId::next()));
      assert!(preview.visible());
      assert_eq!(preview.snapshot().stage, Stage::CleaningUp);
      assert_eq!(preview.snapshot().text, text);
      assert!(!preview.accepts_level());
      assert!(preview.cleaned_up());
      assert_eq!(preview.visible(), !text.is_empty());
      assert!(!preview.cleaned_up());
      preview.end();
      assert!(!preview.visible());
    }
  }

  #[test]
  fn cleanup_after_a_password_field_shows_no_text() {
    let mut preview = Preview::default();
    preview.start();
    preview.text("my account");
    preview.block();
    preview.release();
    assert!(preview.clean_up(CleanupId::next()));
    assert!(preview.visible());
    assert_eq!(preview.snapshot().text, "");
    assert!(preview.cleaned_up());
    assert!(!preview.visible());
  }

  #[test]
  fn the_skip_is_on_offer_only_while_its_own_cleanup_runs() {
    let mut preview = Preview::default();
    let (first, second) = (CleanupId::next(), CleanupId::next());
    preview.start();
    preview.clean_up(first);
    assert_eq!(preview.snapshot().skip_key, SkipKey::NotTaken);
    assert!(preview.skip_key(first, SkipKey::Taken));
    assert_eq!(preview.snapshot().skip_key, SkipKey::Taken);
    // The key's listener went away.
    assert!(preview.skip_key(first, SkipKey::NotTaken));
    assert!(preview.visible(), "cleanup still runs");
    preview.skip_key(first, SkipKey::Taken);
    preview.cleaned_up();
    assert_eq!(preview.snapshot().skip_key, SkipKey::NotTaken);
    preview.end();

    // A report about the first one arrives late.
    preview.start();
    assert!(!preview.skip_key(first, SkipKey::Taken));
    preview.clean_up(second);
    assert!(!preview.skip_key(first, SkipKey::Taken));
    assert_eq!(preview.snapshot().skip_key, SkipKey::NotTaken);
  }

  #[test]
  fn nothing_shows_outside_a_dictation() {
    let mut preview = Preview::default();
    assert!(!preview.text("stray"));
    assert!(!preview.release());
    assert!(!preview.visible());
  }

  #[test]
  fn the_panel_hangs_under_a_menu_bar_icon_and_stays_on_its_screen() {
    let screen = area(0.0, 0.0, 1512.0, 982.0);
    let (origin, anchor) = placement(area(1200.0, 0.0, 24.0, 24.0), screen);
    assert_eq!(anchor, Anchor::Top);
    assert_eq!(origin.y, 24.0 + GAP);
    assert_eq!(origin.x, 1212.0 - WIDTH / 2.0);
    // An icon near the right edge pulls the panel inside the screen.
    let (origin, _) = placement(area(1490.0, 0.0, 20.0, 24.0), screen);
    assert_eq!(origin.x, 1512.0 - WIDTH - MARGIN);
    // On a second screen to the left, the panel stays on that screen.
    let left = area(-1920.0, 0.0, 1920.0, 1080.0);
    let (origin, _) = placement(area(-1910.0, 0.0, 20.0, 24.0), left);
    assert_eq!(origin.x, -1920.0 + MARGIN);
  }

  #[test]
  fn the_panel_stands_above_a_taskbar_icon() {
    let screen = area(0.0, 0.0, 1920.0, 1040.0);
    let (origin, anchor) = placement(area(1700.0, 1048.0, 24.0, 24.0), screen);
    assert_eq!(anchor, Anchor::Bottom);
    assert_eq!(origin.y, 1040.0 - HEIGHT);
    let (origin, _) = placement(area(1700.0, 900.0, 24.0, 24.0), screen);
    assert_eq!(origin.y, 900.0 - GAP - HEIGHT);
  }

  #[test]
  fn a_screen_narrower_than_the_panel_pins_it_to_the_left_edge() {
    let screen = area(0.0, 0.0, 300.0, 600.0);
    let (origin, _) = placement(area(150.0, 0.0, 20.0, 20.0), screen);
    assert_eq!(origin.x, MARGIN);
  }

  #[test]
  fn accepts_level_only_when_visible_and_actively_listening() {
    let mut preview = Preview::default();
    assert!(!preview.accepts_level());

    preview.start();
    assert!(
      !preview.accepts_level(),
      "hidden listening panel takes no meter events"
    );

    preview.text("hello");
    assert!(preview.accepts_level());

    preview.release();
    assert!(
      !preview.accepts_level(),
      "finishing stage does not take live mic levels"
    );

    preview.end();
    assert!(!preview.accepts_level());

    preview.start();
    preview.lock("fn".to_string());
    assert!(
      preview.accepts_level(),
      "locked panel is visible before text and accepts levels"
    );

    preview.block();
    assert!(!preview.accepts_level());
  }

  #[test]
  fn clamp_loudness_bounds_extreme_and_non_finite_values() {
    assert_eq!(clamp_loudness(-42.5), -42.5);
    assert_eq!(clamp_loudness(12.0), 0.0);
    assert_eq!(clamp_loudness(-200.0), SILENT_DBFS);
    assert_eq!(clamp_loudness(f32::NAN), SILENT_DBFS);
    assert_eq!(clamp_loudness(f32::INFINITY), SILENT_DBFS);
    assert_eq!(clamp_loudness(f32::NEG_INFINITY), SILENT_DBFS);
  }
}
