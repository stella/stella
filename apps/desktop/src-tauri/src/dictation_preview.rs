//! The live dictation preview. A held bar accepts pointer input only for
//! a microphone warning. The destination keeps key focus and the engine owns delivery.
//! A password field suppresses the transcript until this recording ends.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine show previews")
)]

use std::sync::{
  Mutex, OnceLock,
  atomic::{AtomicBool, AtomicU8, Ordering},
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
/// Logical window bounds. The device menu expands upward where space permits.
const WIDTH: f64 = 380.0;
const HEIGHT: f64 = 176.0;
const MENU_HEIGHT: f64 = 280.0;
/// Between the status icon and the panel.
const GAP: f64 = 6.0;
/// Between the panel and the edge of the screen.
const MARGIN: f64 = 8.0;
/// Grace window before showing the calm waiting row on a new recording.
/// Awake built-in/USB microphones deliver their first real sound in ~10–40 ms
/// (well under 120 ms), so they appear directly in the listening strip without
/// flashing the calm row; waking Bluetooth headsets (1.1–1.7 s) show the calm
/// row after 120 ms until real sound arrives.
pub(crate) const SOUND_WAIT_GRACE: Duration = Duration::from_millis(120);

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SwitchFailure {
  /// The chosen microphone could not be opened or saved.
  Microphone,
  /// The lid is closed, cutting off the built-in microphone.
  LidClosed,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSnapshot {
  pub floating: bool,
  pub menu_open: bool,
  pub switch_failure: Option<SwitchFailure>,
  pub active_choice: Option<String>,
  pub id: Option<DictationId>,
  pub paused: bool,
  pub icon: Option<String>,
  pub stage: Stage,
  pub text: String,
  pub anchor: Anchor,
  /// The key named in the single-tap or hands-free instructions.
  pub finish_key: Option<String>,
  /// The input device that is currently producing no sound.
  pub no_sound_device: Option<String>,
  /// Waiting for the first real sound of this recording (or after a microphone
  /// switch or resume from pause). While true, the bar and card show the calm
  /// single row of dots and no listening label.
  pub awaiting_sound: bool,
  /// Whether stella AI is currently not answering and audio waits.
  pub cloud_waiting: bool,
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

/// Progress of the active dictation's first-sound wait when reported by the
/// capture thread before `dictation_preview::start` runs for the same id.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EarlySound {
  Revealed,
  Heard,
}

/// What the panel shows for the dictation in progress. Pure: the engine and
/// the transcription thread drive it, and the window follows `visible`.
#[derive(Debug, Default)]
pub struct Preview {
  snapshot: PreviewSnapshot,
  menu_pointer: u64,
  regions: Vec<PanelRegion>,
  /// On the hint clock: until when the whole window follows a drag. Each
  /// movement renews it, so a page that stops answering gives clicks back.
  dragging_until: Option<Duration>,
  presentation: u64,
  switching: bool,
  floating_position: Option<FloatingPosition>,
  /// Reserved on the gesture thread, before the engine discards the audio.
  /// A new press invalidates both a pending focus check and a visible hint.
  hint: Option<TapHint>,
  password: PasswordBlock,
  /// The cleanup the panel shows, and whose Escape it may offer.
  cleanup: Option<CleanupId>,
  /// True during [`SOUND_WAIT_GRACE`] at the start of a recording while
  /// `awaiting_sound` is still true, so an awake microphone never flashes the
  /// calm row before its first real sound arrives.
  sound_grace: bool,
  /// First-sound progress that arrived from the capture thread before
  /// `start_session` ran for the same dictation id.
  early_sound: Option<(DictationId, EarlySound)>,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Transition {
  changed: bool,
  place: bool,
  follow: bool,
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

  fn transition(
    &mut self,
    has_window: bool,
    change: impl FnOnce(&mut Self) -> bool,
  ) -> Transition {
    let menu_open = self.snapshot.menu_open;
    let was_interactive = self.interactive();
    let before = self.ready().then(|| self.accepts_pointer());
    let changed = change(self);
    let after = self.ready().then(|| self.accepts_pointer());
    if after != Some(true)
      || menu_open != self.snapshot.menu_open
      || was_interactive != self.interactive()
    {
      self.regions.clear();
      self.dragging_until = None;
    } else if !self.hands_free() {
      self.dragging_until = None;
    }
    let retry_window = after.is_some() && !has_window;
    Transition {
      changed,
      place: retry_window
        || (after.is_some()
          && (before.is_none() || menu_open != self.snapshot.menu_open)),
      follow: retry_window || before != after,
    }
  }

  pub(crate) fn start_session(&mut self, id: DictationId, floating: bool) -> bool {
    let same_hint = self.hint.filter(|hint| hint.id == id);
    self.start();
    self.hint = same_hint;
    self.snapshot.floating = floating;
    self.snapshot.id = Some(id);
    self.snapshot.icon = None;
    self.floating_position = None;
    true
  }

  /// Marks this recording as waiting for its first real sound, applying any
  /// early progress the capture thread already reported for `id`, or holding
  /// the window back during [`SOUND_WAIT_GRACE`] otherwise.
  fn await_sound(&mut self, id: DictationId) -> bool {
    if !matches!(self.snapshot.stage, Stage::Listening | Stage::Locked) {
      return false;
    }
    let early = self
      .early_sound
      .take()
      .filter(|(early_id, _)| *early_id == id)
      .map(|(_, progress)| progress);
    let (awaiting, grace) = match early {
      Some(EarlySound::Heard) => (false, false),
      Some(EarlySound::Revealed) => (true, false),
      None => (true, true),
    };
    let changed = self.snapshot.awaiting_sound != awaiting || self.sound_grace != grace;
    self.snapshot.awaiting_sound = awaiting;
    self.sound_grace = grace;
    changed
  }

  /// Ends the startup grace window while still awaiting sound so the calm row
  /// becomes visible for a waking microphone. If `start_session` has not run
  /// yet for `id`, records `Revealed` so `await_sound` applies it on arrival.
  fn reveal_sound_wait(&mut self, id: DictationId) -> bool {
    if self.snapshot.id != Some(id) {
      if !matches!(self.early_sound, Some((early_id, EarlySound::Heard)) if early_id == id)
      {
        self.early_sound = Some((id, EarlySound::Revealed));
      }
      return false;
    }
    if !self.sound_grace {
      return false;
    }
    self.sound_grace = false;
    true
  }

  /// First real sound arrived on the active stream: leave the calm row and
  /// show the live listening strip. If `start_session` has not run yet for
  /// `id`, records `Heard` so `await_sound` skips the calm row on arrival.
  fn sound_heard(&mut self, id: DictationId) -> bool {
    if self.snapshot.id != Some(id) {
      self.early_sound = Some((id, EarlySound::Heard));
      return false;
    }
    let changed = self.snapshot.awaiting_sound || self.sound_grace;
    self.snapshot.awaiting_sound = false;
    self.sound_grace = false;
    changed
  }

  /// The status-icon preview waits for text. The floating meter starts immediately.
  pub fn start(&mut self) -> bool {
    self.hint = None;
    self.password = PasswordBlock::Clear;
    self.snapshot.finish_key = None;
    self.snapshot.cancel = CancelPrompt::Hidden;
    let waiting = std::mem::replace(&mut self.snapshot.cloud_waiting, false);
    let warning = self.no_sound(None);
    self.set(Stage::Listening, String::new()) || warning || waiting
  }

  /// Whether stella AI is not answering and audio waits (`true` from the first
  /// failed BUSY/AWAY attempt to the next OK or end).
  pub fn cloud_waiting(&mut self, waiting: bool) -> bool {
    if waiting
      && matches!(
        self.snapshot.stage,
        Stage::Hidden | Stage::TapHint | Stage::CleaningUp
      )
    {
      return false;
    }
    if self.snapshot.cloud_waiting == waiting {
      return false;
    }
    self.snapshot.cloud_waiting = waiting;
    true
  }

  /// `cloud_waiting`, blocked first when a password field has focus: waiting
  /// may open the card, and one never opens beside such a field. The floating
  /// bar is open already and says only that it waits.
  fn wait_for_cloud(&mut self, waiting: bool, on_password: bool) -> bool {
    let blocked = waiting && on_password && !self.snapshot.floating && self.block();
    self.cloud_waiting(waiting) || blocked
  }

  fn no_sound(&mut self, device: Option<String>) -> bool {
    if device.is_some() && (self.snapshot.paused || !self.can_warn_about_sound()) {
      return false;
    }
    if device.is_none() {
      self.snapshot.active_choice = None;
      self.snapshot.menu_open = false;
      self.snapshot.switch_failure = None;
      self.switching = false;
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

  /// A reused window must not flash on its previous display while the
  /// new recording resolves its destination.
  fn ready(&self) -> bool {
    if self.sound_grace
      && self.snapshot.awaiting_sound
      && self.snapshot.no_sound_device.is_none()
      && self.snapshot.cancel == CancelPrompt::Hidden
      && matches!(self.snapshot.stage, Stage::Listening | Stage::Locked)
    {
      return false;
    }
    self.visible() && (!self.snapshot.floating || self.floating_position.is_some())
  }

  fn hands_free(&self) -> bool {
    self.snapshot.floating && self.snapshot.stage == Stage::Locked
  }

  fn interactive(&self) -> bool {
    self.hands_free()
      || (self.snapshot.floating && self.snapshot.no_sound_device.is_some())
  }

  /// Whether the preview currently shows transcript text that may overflow and
  /// accept wheel/thumb scrolling.
  fn can_scroll_text(&self) -> bool {
    self.password == PasswordBlock::Clear
      && !self.snapshot.text.is_empty()
      && matches!(
        self.snapshot.stage,
        Stage::Listening | Stage::Locked | Stage::Finishing | Stage::CleaningUp
      )
  }

  /// Whether any part of the panel may take pointer events (controls or an
  /// overflowing transcript card).
  fn accepts_pointer(&self) -> bool {
    self.interactive() || self.can_scroll_text()
  }

  fn menu(&mut self, id: DictationId, open: bool, pointer: u64) -> bool {
    if self.snapshot.id != Some(id)
      || !self.snapshot.floating
      || self.snapshot.no_sound_device.is_none()
      || self.switching
      || open == self.snapshot.menu_open
    {
      return false;
    }
    self.snapshot.menu_open = open;
    self.menu_pointer = pointer;
    true
  }

  fn begin_switch(&mut self, id: DictationId) -> bool {
    if !self.menu(id, false, 0) {
      return false;
    }
    self.switching = true;
    self.snapshot.switch_failure = None;
    true
  }

  fn switched(&mut self, id: DictationId, outcome: Result<(), SwitchFailure>) -> bool {
    if self.snapshot.id != Some(id) || !self.switching {
      return false;
    }
    self.switching = false;
    match outcome {
      Ok(()) => {
        let cleared = self.no_sound(None);
        let awaiting = !self.snapshot.awaiting_sound || self.sound_grace;
        self.snapshot.awaiting_sound = true;
        self.sound_grace = false;
        cleared || awaiting
      }
      Err(failure) => {
        self.snapshot.switch_failure = Some(failure);
        true
      }
    }
  }

  fn paused(&mut self, paused: bool) -> bool {
    if !self.hands_free() || self.snapshot.paused == paused {
      return false;
    }
    self.snapshot.paused = paused;
    self.snapshot.awaiting_sound = !paused;
    self.sound_grace = false;
    self.no_sound(None);
    true
  }

  /// Resuming while a pause was still closing (`paused` was never announced):
  /// show the calm row until the reopened microphone delivers real sound.
  pub(crate) fn resuming(&mut self) -> bool {
    if !self.hands_free() {
      return false;
    }
    let changed =
      self.snapshot.paused || !self.snapshot.awaiting_sound || self.sound_grace;
    self.snapshot.paused = false;
    self.snapshot.awaiting_sound = true;
    self.sound_grace = false;
    let cleared = self.no_sound(None);
    changed || cleared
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

  /// The dictation goes on hands-free until `key` is pressed again; `None`
  /// when no key finishes it.
  pub fn lock(&mut self, key: Option<String>) -> bool {
    if self.snapshot.stage != Stage::Listening {
      return false;
    }
    self.snapshot.finish_key = key;
    let text = self.snapshot.text.clone();
    self.set(Stage::Locked, text)
  }

  /// What finishes a hands-free dictation changed while it goes on.
  pub fn rekey(&mut self, key: Option<String>) -> bool {
    if self.snapshot.stage != Stage::Locked || self.snapshot.finish_key == key {
      return false;
    }
    self.snapshot.finish_key = key;
    true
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
    if self.password != PasswordBlock::Clear && !self.snapshot.floating {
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
    let waiting = std::mem::replace(&mut self.snapshot.cloud_waiting, false);
    let changed = self.set(Stage::CleaningUp, text);
    self.cleanup = Some(id);
    changed || waiting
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
    if self.snapshot.floating
      && matches!(self.snapshot.stage, Stage::Listening | Stage::Locked)
    {
      return self.set(self.snapshot.stage, String::new());
    }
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
    self.snapshot.id = None;
    self.snapshot.icon = None;
    self.hint = None;
    self.password = PasswordBlock::Clear;
    self.snapshot.finish_key = None;
    self.snapshot.awaiting_sound = false;
    self.sound_grace = false;
    self.early_sound = None;
    let waiting = std::mem::replace(&mut self.snapshot.cloud_waiting, false);
    let prompt = self.set_cancel(CancelPrompt::Hidden);
    self.set(Stage::Hidden, String::new()) || prompt || waiting
  }

  /// The floating meter starts immediately, including before the first words.
  pub fn visible(&self) -> bool {
    if self.snapshot.cancel == CancelPrompt::PressAgain
      || self.snapshot.no_sound_device.is_some()
    {
      return true;
    }
    match self.snapshot.stage {
      Stage::Hidden => false,
      Stage::TapHint | Stage::Locked | Stage::CleaningUp => true,
      Stage::Listening | Stage::Finishing => {
        self.snapshot.floating
          || self.snapshot.cloud_waiting
          || !self.snapshot.text.is_empty()
      }
    }
  }

  /// Whether the panel is showing a live microphone stage that renders
  /// reactive audio levels.
  pub fn accepts_level(&self) -> bool {
    !self.snapshot.paused
      && !self.snapshot.awaiting_sound
      && self.visible()
      && matches!(self.snapshot.stage, Stage::Listening | Stage::Locked)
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
    if stage != Stage::Locked {
      self.snapshot.paused = false;
    }
    if !matches!(stage, Stage::Listening | Stage::Locked) {
      self.snapshot.awaiting_sound = false;
      self.sound_grace = false;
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
fn apply(app: &AppHandle, change: impl FnOnce(&mut Preview) -> bool) -> bool {
  let Some(state) = app.try_state::<PreviewState>() else {
    return false;
  };
  let has_window = app.get_webview_window(PREVIEW_WINDOW_LABEL).is_some();
  let step = state.update(|preview| preview.transition(has_window, change));
  if !step.changed {
    return false;
  }
  if step.place {
    place(app);
  }
  if step.follow {
    follow(app);
  }
  crate::logging::best_effort(
    app.emit_to(PREVIEW_WINDOW_LABEL, CHANGED_EVENT, ()),
    "dictation preview change was not announced",
  );
  true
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

/// How long a drag that stopped moving keeps clicks off the app underneath.
const DRAG_HOLD: Duration = Duration::from_secs(5);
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
          if panel
            .state::<PreviewState>()
            .update(|preview| preview.snapshot.stage == Stage::TapHint)
          {
            return Some(());
          }
          // A quick tap may never start a recording, so it has no bar yet.
          let floating = dictation::floating(&panel);
          let position = floating
            .then(|| FloatingPosition::load(&panel, Some(focus.process_id())))
            .flatten();
          apply(&panel, |preview| {
            if !preview.show_hint(
              id,
              key.named(),
              hint_clock(Instant::now()),
              pointer_now(),
            ) {
              return false;
            }
            preview.snapshot.floating = floating;
            preview.floating_position = position;
            true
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

const POSITION_LOAD_ATTEMPTS: usize = 5;
const POSITION_LOAD_RETRY_DELAY: Duration = Duration::from_millis(150);

fn load_floating_position<P>(
  attempts: usize,
  mut still_active: impl FnMut() -> bool,
  mut load: impl FnMut() -> Option<P>,
  mut wait: impl FnMut(Duration),
) -> Option<P> {
  for attempt in 0..attempts {
    if !still_active() {
      return None;
    }
    if let Some(position) = load() {
      return Some(position);
    }
    if attempt + 1 < attempts {
      wait(POSITION_LOAD_RETRY_DELAY);
    }
  }
  None
}

pub fn start(
  app: &AppHandle,
  focus: Option<&dictation_focus::FocusTarget>,
  id: DictationId,
) {
  let floating = dictation::floating(app);
  apply(app, |preview| {
    let started = preview.start_session(id, floating);
    let awaiting = preview.await_sound(id);
    started || awaiting
  });
  if !floating {
    return;
  }
  // Creating a webview and decoding an icon must never delay audio capture.
  let pid = focus.map(dictation_focus::FocusTarget::process_id);
  #[cfg(any(target_os = "macos", target_os = "windows"))]
  let source = focus.and_then(dictation_focus::FocusTarget::source_app);
  let app = app.clone();
  tauri::async_runtime::spawn_blocking(move || {
    let still_active = || {
      app
        .state::<PreviewState>()
        .update(|preview| preview.snapshot.id == Some(id))
    };
    if let Some(position) = load_floating_position(
      POSITION_LOAD_ATTEMPTS,
      still_active,
      || FloatingPosition::load(&app, pid),
      std::thread::sleep,
    ) {
      apply(&app, |preview| {
        if preview.snapshot.id != Some(id) {
          return false;
        }
        preview.floating_position = Some(position);
        true
      });
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    if let Some(icon) = source
      .as_ref()
      .and_then(crate::foreground_app_visual::foreground_app_visual)
      .and_then(|visual| visual.icon_data_url)
    {
      apply(&app, |preview| {
        if preview.snapshot.id != Some(id) {
          return false;
        }
        preview.snapshot.icon = Some(icon);
        true
      });
    }
  });
}

pub(crate) fn reveal_sound_wait(
  app: &AppHandle,
  id: DictationId,
  cancelled: &AtomicBool,
) {
  if cancelled.load(Ordering::SeqCst) {
    return;
  }
  apply(app, |preview| preview.reveal_sound_wait(id));
}

pub(crate) fn sound_heard(app: &AppHandle, id: DictationId, cancelled: &AtomicBool) {
  if cancelled.load(Ordering::SeqCst) {
    return;
  }
  apply(app, |preview| preview.sound_heard(id));
}

pub(crate) fn no_sound(
  app: &AppHandle,
  device: Option<String>,
  active_choice: Option<String>,
  cancelled: &AtomicBool,
) {
  apply(app, |preview| {
    if !preview.no_sound_unless(device, cancelled) {
      return false;
    }
    if preview.snapshot.no_sound_device.is_some() {
      preview.snapshot.active_choice = active_choice;
    }
    true
  });
}

/// Shows `text` unless its dictation was cancelled. Checked under the lock
/// that ends one dictation's panel and starts the next, so a cancelled
/// dictation still winding down never writes into the next one's.
pub fn text(app: &AppHandle, text: &str, cancelled: &AtomicBool) {
  apply(app, |preview| {
    !cancelled.load(Ordering::SeqCst) && preview.text(text)
  });
}

pub(crate) fn cloud_waiting(
  app: &AppHandle,
  waiting: bool,
  on_password: bool,
  cancelled: &AtomicBool,
) {
  apply(app, |preview| {
    !cancelled.load(Ordering::SeqCst) && preview.wait_for_cloud(waiting, on_password)
  });
}

pub fn release(app: &AppHandle) {
  apply(app, Preview::release);
}

pub fn lock(app: &AppHandle, key: Option<String>, id: DictationId) {
  apply(app, |preview| {
    preview.snapshot.id == Some(id) && preview.lock(key)
  });
}

/// The key that finishes a dictation changed, or stopped or started working.
pub fn finish_key(app: &AppHandle, key: Option<String>) {
  apply(app, |preview| preview.rekey(key));
}

pub fn paused(app: &AppHandle, paused: bool) {
  apply(app, |preview| preview.paused(paused));
}

pub fn resuming(app: &AppHandle) {
  apply(app, Preview::resuming);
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
/// [`PASSWORD_CHECK_INTERVAL`] while the panel shows, regardless of engine
/// tick rate (10 ms while awaiting audio/access vs 100 ms normally), and
/// never while it is hidden, since reading focus waits on the main thread.
#[derive(Debug, Default)]
pub struct PasswordWatch {
  /// The first tick; the times below count from it.
  first_tick: Option<Instant>,
  next_check: Option<Duration>,
}

/// From the tick that first sees the panel to the first check.
const PASSWORD_FIRST_CHECK: Duration = Duration::from_millis(200);
/// Between checks while the panel shows.
const PASSWORD_CHECK_INTERVAL: Duration = Duration::from_millis(300);

impl PasswordWatch {
  /// Called once per tick; whether to check now. `Instant` never goes back.
  /// Time asleep may count or not, by system: a check then comes at the next
  /// tick or after what was left of the wait, never later than that.
  pub fn due(&mut self, showing: bool) -> bool {
    let first_tick = *self.first_tick.get_or_insert_with(Instant::now);
    self.due_at(showing, first_tick.elapsed())
  }

  fn due_at(&mut self, showing: bool, now: Duration) -> bool {
    if !showing {
      self.next_check = None;
      return false;
    }
    let next_check = *self.next_check.get_or_insert(now + PASSWORD_FIRST_CHECK);
    if now < next_check {
      return false;
    }
    self.next_check = Some(now + PASSWORD_CHECK_INTERVAL);
    true
  }
}

#[tauri::command]
pub fn dictation_preview_get_snapshot(
  state: State<'_, PreviewState>,
) -> PreviewSnapshot {
  state.update(|preview| preview.snapshot())
}

#[tauri::command]
pub fn dictation_preview_control(
  app: AppHandle,
  state: State<'_, PreviewState>,
  id: DictationId,
  action: dictation::Control,
) {
  if state.update(|preview| {
    preview.hands_free()
      && preview.snapshot.id == Some(id)
      && !(preview.switching && action == dictation::Control::Pause)
  }) {
    dictation::control(&app, id, action);
  }
}

#[tauri::command]
pub fn dictation_preview_menu(app: AppHandle, id: DictationId, open: bool) {
  let pointer = if open { pointer_at_press() } else { 0 };
  apply(&app, |preview| preview.menu(id, open, pointer));
}

#[derive(Debug, serde::Deserialize)]
pub struct PanelRegion {
  x: f64,
  y: f64,
  width: f64,
  height: f64,
  radius: f64,
}

impl PanelRegion {
  fn contains(&self, (x, y): (f64, f64)) -> bool {
    if self.width <= 0. || self.height <= 0. {
      return false;
    }
    let r = self
      .radius
      .max(0.)
      .min(self.width / 2.)
      .min(self.height / 2.);
    let dx = ((x - self.x - self.width / 2.).abs() - (self.width / 2. - r)).max(0.);
    let dy = ((y - self.y - self.height / 2.).abs() - (self.height / 2. - r)).max(0.);
    dx * dx + dy * dy <= r * r
  }
}

/// At most the capsule, the microphone menu, and an overflowing speech card.
const MAX_REGIONS: usize = 3;

#[tauri::command]
pub fn dictation_preview_regions(
  state: State<'_, PreviewState>,
  id: DictationId,
  regions: Vec<PanelRegion>,
  dragging: bool,
) {
  state.update(|preview| {
    let _ = preview.set_regions(id, regions, dragging, hint_clock(Instant::now()));
  });
}

impl Preview {
  fn set_regions(
    &mut self,
    id: DictationId,
    regions: Vec<PanelRegion>,
    dragging: bool,
    now: Duration,
  ) -> bool {
    if self.snapshot.id != Some(id)
      || !self.accepts_pointer()
      || regions.len() > MAX_REGIONS
    {
      return false;
    }
    self.regions = regions;
    self.dragging_until = (dragging && self.hands_free() && !self.snapshot.menu_open)
      .then(|| now + DRAG_HOLD);
    true
  }

  fn pointer_target(&self, point: Option<(f64, f64)>, now: Duration) -> bool {
    self.dragging_until.is_some_and(|until| now < until)
      || point.is_some_and(|p| self.regions.iter().any(|region| region.contains(p)))
  }
}

// An ignored webview receives no pointer-enter events. Sample the global
// cursor only while a surface can take pointer events, with at most one
// main-thread task queued.
fn track_pointer(window: tauri::WebviewWindow, presentation: u64, accepting: bool) {
  let app = window.app_handle().clone();
  tauri::async_runtime::spawn(async move {
    tokio::time::sleep(Duration::from_millis(8)).await;
    crate::logging::best_effort(
      app.run_on_main_thread(move || {
        let app = window.app_handle();
        let point = crate::window_placement::panel_pointer(&window);
        let result = app.state::<PreviewState>().update(|preview| {
          if presentation != preview.presentation
            || !preview.ready()
            || !preview.accepts_pointer()
          {
            return None;
          }
          let hit = preview.pointer_target(point, hint_clock(Instant::now()));
          let mut close = None;
          if preview.snapshot.menu_open {
            let now = pointer_now();
            if now != preview.menu_pointer {
              #[cfg(target_os = "macos")]
              {
                preview.menu_pointer = now;
              }
              if !hit {
                close = preview.snapshot.id;
              }
            }
          }
          Some((hit, close))
        });
        let Some((hit, close)) = result else { return };
        if let Some(id) = close {
          apply(app, |preview| preview.menu(id, false, 0));
        }
        let mut current = accepting;
        if hit != accepting && set_ignore_cursor_events(&window, !hit) {
          current = hit;
          if !hit {
            crate::logging::best_effort(
              app.emit_to(PREVIEW_WINDOW_LABEL, "dictation-preview-pointer-left", ()),
              "preview pointer exit was not announced",
            );
          }
        }
        track_pointer(window, presentation, current);
      }),
      "preview cursor tracking stopped",
    );
  });
}

#[tauri::command]
pub fn dictation_preview_switch(
  app: AppHandle,
  id: DictationId,
  device_id: Option<String>,
) {
  // Release the preview lock before entering the recording owner.
  if apply(&app, |preview| preview.begin_switch(id)) {
    dictation::send_command(&app, dictation::Command::SwitchMicrophone(id, device_id));
  }
}

pub fn switched(app: &AppHandle, id: DictationId, outcome: Result<(), SwitchFailure>) {
  apply(app, |preview| preview.switched(id, outcome));
}

#[derive(Debug)]
struct FloatingPosition {
  area: WorkArea,
  origin: LogicalPosition<f64>,
  file: String,
}

impl FloatingPosition {
  fn load(app: &AppHandle, pid: Option<i64>) -> Option<Self> {
    use sha2::{Digest, Sha256};
    let (screen, area) = pid
      .and_then(|pid| crate::window_placement::typing_display(app, pid))
      .or_else(|| {
        let area = crate::window_placement::target_work_area(app)?;
        Some((format!("fallback-{}-{}", area.x, area.y), area))
      })?;
    let file = format!(
      "dictation-bar-{}.json",
      hex::encode(Sha256::digest(screen.as_bytes()))
    );
    let stored = crate::device_preference::DevicePreference::in_app_data(&file)
      .read_stored()
      .and_then(|raw| {
        raw
          .map(|json| {
            serde_json::from_str::<[f64; 2]>(&json).map_err(|error| error.to_string())
          })
          .transpose()
      });
    let [x, y] = match stored {
      Ok(Some(offset)) => offset,
      Ok(None) => [0.5, 1.0],
      Err(_) => {
        tracing::warn!("dictation bar position could not be read");
        [0.5, 1.0]
      }
    };
    let mut position = Self {
      area,
      file,
      origin: LogicalPosition::new(area.x, area.y),
    };
    position.shift(x * (area.width - WIDTH), y * (area.height - HEIGHT));
    Some(position)
  }

  fn shift(&mut self, dx: f64, dy: f64) {
    let area = self.area;
    self.origin.x = clamped(self.origin.x + dx, area.x, area.x + area.width - WIDTH);
    self.origin.y = clamped(self.origin.y + dy, area.y, area.y + area.height - HEIGHT);
  }

  fn frame(&self, menu: bool) -> (WorkArea, LogicalPosition<f64>, Anchor, f64) {
    let extra = if menu {
      (self.origin.y - self.area.y).clamp(0.0, MENU_HEIGHT - HEIGHT)
    } else {
      0.0
    };
    (
      self.area,
      LogicalPosition::new(self.origin.x, self.origin.y - extra),
      Anchor::Bottom,
      HEIGHT + extra,
    )
  }

  fn relative(&self) -> [f64; 2] {
    [
      (self.origin.x - self.area.x) / (self.area.width - WIDTH).max(1.0),
      (self.origin.y - self.area.y) / (self.area.height - HEIGHT).max(1.0),
    ]
  }
}

struct DragMovement {
  area: WorkArea,
  origin: LogicalPosition<f64>,
  save: Option<(String, [f64; 2])>,
}

impl Preview {
  fn drag(
    &mut self,
    id: DictationId,
    dx: f64,
    dy: f64,
    end: bool,
    now: Duration,
  ) -> Option<DragMovement> {
    if !self.hands_free()
      || self.snapshot.menu_open
      || self.snapshot.id != Some(id)
      || !dx.is_finite()
      || !dy.is_finite()
    {
      return None;
    }
    if end {
      self.dragging_until = None;
    } else if let Some(until) = self.dragging_until.as_mut() {
      *until = now + DRAG_HOLD;
    }
    let position = self.floating_position.as_mut()?;
    position.shift(dx, dy);
    let save = end.then(|| (position.file.clone(), position.relative()));
    Some(DragMovement {
      area: position.area,
      origin: position.origin,
      save,
    })
  }
}

#[tauri::command]
pub fn dictation_preview_drag(
  window: tauri::WebviewWindow,
  state: State<'_, PreviewState>,
  id: DictationId,
  dx: f64,
  dy: f64,
  end: bool,
) -> Result<(), String> {
  let movement =
    state.update(|preview| preview.drag(id, dx, dy, end, hint_clock(Instant::now())));
  if let Some(DragMovement { area, origin, save }) = movement {
    place_panel(
      &window,
      area,
      origin,
      tauri::LogicalSize::new(WIDTH, HEIGHT),
    )
    .inspect_err(|error| {
      tracing::warn!(%error, "dictation preview could not be moved");
    })?;
    if let Some((file, offset)) = save {
      let json = serde_json::to_string(&offset).map_err(|error| error.to_string())?;
      crate::device_preference::DevicePreference::in_app_data(&file).write(&json)?;
    }
  }
  Ok(())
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

/// Serializes off-main-thread creation of the preview window so a warm-up
/// and a concurrent key press never build two windows for the same label.
/// Main-thread code only finds the window that exists: a menu opens on a
/// panel already shown, so it never waits for this lock.
static WINDOW_BUILD: Mutex<()> = Mutex::new(());

const WARM_IDLE: u8 = 0;
const WARM_IN_FLIGHT: u8 = 1;
const WARM_FAILED: u8 = 2;

static WARM_STATE: AtomicU8 = AtomicU8::new(WARM_IDLE);

fn try_begin_warm(state: &AtomicU8, exists: bool) -> bool {
  if exists {
    return false;
  }
  state
    .compare_exchange(
      WARM_IDLE,
      WARM_IN_FLIGHT,
      Ordering::AcqRel,
      Ordering::Acquire,
    )
    .is_ok()
}

fn finish_warm(state: &AtomicU8, created: bool) {
  state.store(
    if created { WARM_IDLE } else { WARM_FAILED },
    Ordering::Release,
  );
}

fn ensure_window_with<W>(
  gate: &Mutex<()>,
  mut existing: impl FnMut() -> Option<W>,
  build: impl FnOnce() -> Option<W>,
) -> Option<W> {
  if let Some(window) = existing() {
    return Some(window);
  }
  let _guard = gate.lock().unwrap_or_else(|error| error.into_inner());
  if let Some(window) = existing() {
    return Some(window);
  }
  build()
}

fn build_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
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
  .accept_first_mouse(true)
  .skip_taskbar(true);
  match crate::app_window::hidden(builder).build() {
    Ok(window) => Some(window),
    Err(error) => {
      tracing::warn!(%error, "dictation preview could not be created");
      None
    }
  }
}

/// Creates the panel the first time it is needed; it is hidden, not closed,
/// between dictations.
fn window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
  ensure_window_with(
    &WINDOW_BUILD,
    || app.get_webview_window(PREVIEW_WINDOW_LABEL),
    || build_window(app),
  )
}

/// Pre-creates the hidden preview window off the main thread so the first
/// shortcut press does not stall the main thread building WebView2.
pub fn warm_window(app: &AppHandle) {
  if !try_begin_warm(
    &WARM_STATE,
    app.get_webview_window(PREVIEW_WINDOW_LABEL).is_some(),
  ) {
    return;
  }
  let app = app.clone();
  tauri::async_runtime::spawn_blocking(move || {
    let created = window(&app).is_some();
    finish_warm(&WARM_STATE, created);
  });
}

/// Places the panel, creating it the first time. Called off the main thread:
/// building a window waits for the event loop. The anchor is stored first, so
/// the page reads it with the text.
fn place(app: &AppHandle) {
  let placement = app
    .state::<PreviewState>()
    .update(|preview| {
      preview.snapshot.floating.then(|| {
        preview
          .floating_position
          .as_ref()
          .map(|pos| pos.frame(preview.snapshot.menu_open))
      })
    })
    .unwrap_or_else(|| {
      position(app).map(|(area, origin, anchor)| (area, origin, anchor, HEIGHT))
    });
  let Some((screen, origin, anchor, height)) = placement else {
    return;
  };
  app
    .state::<PreviewState>()
    .update(|preview| preview.set_anchor(anchor));
  let Some(window) = window(app) else {
    return;
  };
  crate::logging::best_effort(
    place_panel(
      &window,
      screen,
      origin,
      tauri::LogicalSize::new(WIDTH, height),
    ),
    "dictation preview could not be placed",
  );
}

fn place_panel(
  window: &tauri::WebviewWindow,
  screen: WorkArea,
  origin: LogicalPosition<f64>,
  size: tauri::LogicalSize<f64>,
) -> Result<(), String> {
  #[cfg(target_os = "windows")]
  {
    let position: tauri::PhysicalPosition<i32> =
      origin.to_physical(screen.scale_factor);
    let physical: tauri::PhysicalSize<u32> = size.to_physical(screen.scale_factor);
    let hwnd = window.hwnd().map_err(|error| error.to_string())?;
    let width = i32::try_from(physical.width).map_err(|error| error.to_string())?;
    let height = i32::try_from(physical.height).map_err(|error| error.to_string())?;
    if stella_desktop_macos::place_dictation_panel(
      hwnd.0 as isize,
      position.x,
      position.y,
      width,
      height,
    ) {
      Ok(())
    } else {
      Err("SetWindowPos failed for dictation preview".to_owned())
    }
  }
  #[cfg(not(target_os = "windows"))]
  crate::window_placement::place_window(window, screen, origin, size)
    .map_err(|error| error.to_string())
}

fn set_ignore_cursor_events(window: &tauri::WebviewWindow, ignore: bool) -> bool {
  #[cfg(target_os = "windows")]
  return window.hwnd().is_ok_and(|hwnd| {
    stella_desktop_macos::set_dictation_panel_ignore_cursor_events(
      hwnd.0 as isize,
      ignore,
    )
  });
  #[cfg(not(target_os = "windows"))]
  window.set_ignore_cursor_events(ignore).is_ok()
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
    let (visible, accepts_pointer, presentation) =
      panel.state::<PreviewState>().update(|preview| {
        preview.presentation = preview.presentation.wrapping_add(1);
        (
          preview.ready(),
          preview.accepts_pointer(),
          preview.presentation,
        )
      });
    if visible {
      if present(&window) && accepts_pointer {
        track_pointer(window, presentation, false);
      }
    } else {
      #[cfg(target_os = "windows")]
      if let Ok(hwnd) = window.hwnd() {
        stella_desktop_macos::hide_dictation_panel(hwnd.0 as isize);
      }
      #[cfg(not(target_os = "windows"))]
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

/// Keep the entire surface transparent to input until the native
/// nonactivation policy is installed and the cursor hits a visible control.
#[cfg(target_os = "macos")]
fn present(window: &tauri::WebviewWindow) -> bool {
  stella_desktop_macos::present_dictation_panel(window)
}

#[cfg(any(not(target_os = "macos"), test))]
fn present_ignoring(
  ignore: impl FnOnce() -> bool,
  show: impl FnOnce() -> bool,
) -> bool {
  ignore() && show()
}

#[cfg(not(target_os = "macos"))]
fn present(window: &tauri::WebviewWindow) -> bool {
  present_ignoring(
    || set_ignore_cursor_events(window, true),
    || {
      #[cfg(target_os = "windows")]
      return window.hwnd().is_ok_and(|hwnd| {
        stella_desktop_macos::present_dictation_panel(hwnd.0 as isize)
      });
      #[cfg(not(target_os = "windows"))]
      window.show().is_ok()
    },
  )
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
  fn a_held_warning_accepts_only_microphone_choices_until_recovery() {
    let id = DictationId::for_tests(8);
    let stale = DictationId::for_tests(7);
    let mut preview = Preview::default();
    preview.snapshot.floating = true;
    preview.snapshot.id = Some(id);
    preview.start();
    assert!(!preview.interactive());
    assert!(!preview.menu(id, true, 0));
    preview.text("earlier words");
    preview.no_sound(Some("Headset".into()));
    assert!(preview.interactive());
    assert!(!preview.hands_free());
    assert!(!preview.begin_switch(id));
    assert!(!preview.menu(stale, true, 0));
    assert!(preview.menu(id, true, 0));
    assert!(preview.begin_switch(id));
    assert!(!preview.snapshot.menu_open);
    assert!(!preview.menu(id, true, 0));
    assert!(!preview.switched(stale, Ok(())));
    assert!(preview.switched(id, Err(SwitchFailure::Microphone)));
    assert_eq!(
      preview.snapshot.switch_failure,
      Some(SwitchFailure::Microphone)
    );
    assert!(preview.interactive());
    assert!(preview.menu(id, true, 0));
    assert!(preview.begin_switch(id));
    assert_eq!(preview.snapshot.switch_failure, None);
    assert!(preview.switched(id, Err(SwitchFailure::LidClosed)));
    assert_eq!(
      preview.snapshot.switch_failure,
      Some(SwitchFailure::LidClosed)
    );
    assert!(preview.interactive());
    assert!(preview.menu(id, true, 0));
    assert!(preview.begin_switch(id));
    assert!(preview.switched(id, Ok(())));
    assert_eq!(preview.snapshot.text, "earlier words");
    assert_eq!(preview.snapshot.switch_failure, None);
    assert!(!preview.interactive());
    for end in [Preview::release, Preview::end] {
      preview.start();
      preview.no_sound(Some("Headset".into()));
      assert!(preview.menu(id, true, 0));
      end(&mut preview);
      assert!(!preview.snapshot.menu_open);
      assert!(!preview.interactive());
    }
  }

  #[test]
  fn floating_start_retires_the_hint_before_capture_can_fail() {
    let mut preview = Preview::default();
    preview.snapshot.floating = true;
    preview.snapshot.stage = Stage::TapHint;
    preview.floating_position = Some(FloatingPosition {
      area: area(0., 0., 800., 600.),
      origin: LogicalPosition::new(0., 0.),
      file: String::new(),
    });
    assert!(preview.ready());
    let step =
      preview.transition(true, |p| p.start_session(DictationId::for_tests(9), true));
    assert!(step.follow && !preview.ready());
    let step = preview.transition(true, Preview::end);
    assert!(!step.follow && !preview.ready());
  }

  #[test]
  fn status_icon_text_update_retries_window_creation_until_window_exists() {
    let mut preview = Preview::default();
    let start = preview.transition(false, |p| {
      p.start_session(DictationId::for_tests(12), false)
    });
    assert!(!start.place && !start.follow);

    // First text update tries to create and present the window; suppose build_window returned None.
    let first = preview.transition(false, |p| p.text("first"));
    assert_eq!(
      first,
      Transition {
        changed: true,
        place: true,
        follow: true,
      }
    );

    // Unchanged text does not retry.
    let duplicate = preview.transition(false, |p| p.text("first"));
    assert!(!duplicate.changed);

    // Later text update while the window is still missing retries creation and presentation.
    let retry = preview.transition(false, |p| p.text("first second"));
    assert_eq!(
      retry,
      Transition {
        changed: true,
        place: true,
        follow: true,
      }
    );

    // Once the window exists, further text updates do not re-place or re-present it.
    let steady = preview.transition(true, |p| p.text("first second third"));
    assert_eq!(
      steady,
      Transition {
        changed: true,
        place: false,
        follow: false,
      }
    );
  }

  #[test]
  fn floating_position_retries_while_session_matches_and_stops_when_ended() {
    let id = DictationId::for_tests(13);
    let mut preview = Preview::default();
    preview.start_session(id, true);
    assert!(!preview.ready());

    // Fails twice, then succeeds on the third attempt: hidden until placed.
    let mut tries = 0;
    let mut waits = Vec::new();
    let placed = load_floating_position(
      POSITION_LOAD_ATTEMPTS,
      || preview.snapshot.id == Some(id),
      || {
        tries += 1;
        (tries == 3).then(|| FloatingPosition {
          area: area(0., 0., 800., 600.),
          origin: LogicalPosition::new(100., 200.),
          file: String::new(),
        })
      },
      |delay| {
        assert!(!preview.ready());
        waits.push(delay);
      },
    );
    assert_eq!(tries, 3);
    assert_eq!(waits, vec![POSITION_LOAD_RETRY_DELAY; 2]);
    let step = preview.transition(true, |p| {
      p.floating_position = placed;
      p.floating_position.is_some()
    });
    assert!(step.place && step.follow && preview.ready());

    // If the session ends during a retry wait, no further loads or placement happen.
    let id2 = DictationId::for_tests(14);
    preview.start_session(id2, true);
    let mut tries = 0;
    let ended = std::cell::Cell::new(false);
    let placed = load_floating_position(
      POSITION_LOAD_ATTEMPTS,
      || !ended.get(),
      || {
        tries += 1;
        None::<FloatingPosition>
      },
      |_| {
        ended.set(true);
        preview.end();
      },
    );
    assert!(placed.is_none());
    assert_eq!(tries, 1);
    assert!(!preview.ready());
  }

  #[test]
  fn failed_presentation_never_enables_clicks() {
    let mut ignoring = false;
    assert!(!present_ignoring(
      || {
        ignoring = true;
        true
      },
      || false
    ));
    assert!(ignoring);
    assert!(!present_ignoring(|| false, || panic!("must stay hidden")));
  }

  #[test]
  fn transparent_margins_and_rounded_corners_pass_through_until_drag_capture() {
    let mut preview = Preview::default();
    preview.regions.push(PanelRegion {
      x: 130.,
      y: 224.,
      width: 120.,
      height: 44.,
      radius: 22.,
    });
    preview.regions.push(PanelRegion {
      x: 40.,
      y: 26.,
      width: 300.,
      height: 190.,
      radius: 16.,
    });
    for p in [
      (0., 0.),
      (131., 225.),
      (41., 27.),
      (190., 220.),
      (300., 240.),
    ] {
      assert!(!preview.pointer_target(Some(p), Duration::ZERO));
    }
    for p in [(190., 245.), (190., 120.), (131., 246.)] {
      assert!(preview.pointer_target(Some(p), Duration::ZERO));
    }
    preview.dragging_until = Some(DRAG_HOLD);
    assert!(preview.pointer_target(Some((-10., 0.)), Duration::ZERO));
    assert!(!preview.pointer_target(Some((-10., 0.)), DRAG_HOLD));
    assert!(preview.pointer_target(Some((190., 245.)), DRAG_HOLD));
    let id = DictationId::for_tests(10);
    preview.start_session(id, true);
    preview.lock(Some("fn".into()));
    preview.floating_position = Some(FloatingPosition {
      area: area(0., 0., 800., 600.),
      origin: LogicalPosition::new(0., 0.),
      file: String::new(),
    });
    let at = Duration::from_secs(2);
    preview.dragging_until = Some(DRAG_HOLD);
    assert!(preview.drag(id, 10., 0., false, at).is_some());
    assert_eq!(preview.dragging_until, Some(at + DRAG_HOLD));
    assert!(
      preview
        .drag(id, 0., 0., true, at + Duration::from_secs(1))
        .is_some()
    );
    assert_eq!(preview.dragging_until, None);
    assert!(!preview.pointer_target(Some((-10., 0.)), at));
  }

  #[test]
  fn menu_growth_keeps_the_capsule_anchored_even_at_the_top_edge() {
    let screen = area(-900.0, -600.0, 900.0, 600.0);
    for y in [-600.0, -570.0, -300.0] {
      let pos = FloatingPosition {
        area: screen,
        origin: LogicalPosition::new(-700.0, y),
        file: String::new(),
      };
      let (_, origin, _, height) = pos.frame(true);
      assert!(origin.y >= screen.y);
      assert_eq!(origin.y + height, y + HEIGHT);
    }
  }

  #[test]
  fn floating_controls_follow_recording_and_never_restore_blocked_text() {
    let mut preview = Preview::default();
    preview.snapshot.floating = true;
    preview.start();
    assert!(preview.visible() && preview.accepts_level());
    assert!(!preview.interactive());
    assert!(!preview.paused(true));
    preview.text("before");
    preview.lock(Some("Option".into()));
    assert!(preview.interactive());
    preview.no_sound(Some("Headset".into()));
    assert!(preview.paused(true));
    assert_eq!(preview.snapshot.text, "before");
    assert!(!preview.accepts_level());
    assert_eq!(preview.snapshot.no_sound_device, None);
    assert!(!preview.no_sound(Some("Headset".into())));
    preview.block();
    assert!(preview.interactive());
    assert!(preview.paused(false));
    assert!(!preview.text("after"));
    assert!(preview.snapshot.text.is_empty());
    preview.release();
    assert!(!preview.interactive());
    assert!(!preview.accepts_level());
    preview.end();
    assert!(!preview.visible());
  }

  #[test]
  fn floating_offsets_stay_in_the_work_area_at_any_scale() {
    for mut screen in [
      area(-1440.0, 40.0, 1440.0, 900.0),
      area(0.0, -900.0, 800.0, 600.0),
      area(0.0, 0.0, 320.0, 120.0),
    ] {
      screen.scale_factor = 2.0;
      let mut pos = FloatingPosition {
        area: screen,
        origin: LogicalPosition::new(screen.x, screen.y),
        file: String::new(),
      };
      for delta in [0.0, 33.25, 10000.0, -10000.0] {
        pos.shift(delta, delta);
        assert!(pos.relative().iter().all(|v| (0.0..=1.0).contains(v)));
        assert!(
          (screen.x..=screen.x + (screen.width - WIDTH).max(0.0))
            .contains(&pos.origin.x)
        );
        assert!(
          (screen.y..=screen.y + (screen.height - HEIGHT).max(0.0))
            .contains(&pos.origin.y)
        );
      }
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
    preview.lock(Some("Right ⌘".into()));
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
        ..PreviewSnapshot::default()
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
    // Even at 10 ms ticks (while awaiting audio or access), checks stay paced at 300 ms.
    let checks = (0..61)
      .filter(|tick| watch.due_at(preview.visible(), Duration::from_millis(tick * 10)))
      .count();
    assert_eq!(checks, 2);
    assert!(preview.block());
    assert!(!preview.visible());
    // Hidden, the watch stops asking, and later text stays hidden.
    assert!(!(0..10).any(|tick| {
      watch.due_at(preview.visible(), Duration::from_millis(700 + tick * 100))
    }));
    assert!(!preview.text("dear sir, my password"));
    assert!(!preview.visible());
  }

  /// When the watch checks, for looks at these milliseconds with the panel shown.
  fn checks_at(watch: &mut PasswordWatch, looks: &[u64]) -> Vec<u64> {
    looks
      .iter()
      .copied()
      .filter(|at| watch.due_at(true, Duration::from_millis(*at)))
      .collect()
  }

  #[test]
  fn the_watch_checks_at_the_same_times_as_every_third_100_ms_tick() {
    let ticks: Vec<u64> = (0..12).map(|tick| tick * 100).collect();
    assert_eq!(
      checks_at(&mut PasswordWatch::default(), &ticks),
      [200, 500, 800, 1_100]
    );
  }

  #[test]
  fn the_watch_checks_at_the_edge_and_not_before() {
    let mut watch = PasswordWatch::default();
    assert_eq!(checks_at(&mut watch, &[0, 199, 200, 201]), [200]);
    assert_eq!(checks_at(&mut watch, &[499, 500, 501]), [500]);
    // A look just over the edge checks too, and the next wait counts from it.
    assert_eq!(
      checks_at(&mut watch, &[799, 801, 1_100, 1_101]),
      [801, 1_101]
    );
  }

  #[test]
  fn a_late_first_look_waits_no_longer_and_a_long_gap_checks_at_once() {
    let mut watch = PasswordWatch::default();
    assert_eq!(checks_at(&mut watch, &[5_000, 5_199, 5_200]), [5_200]);
    // A busy or sleeping computer: one check at the next look, then the usual pace.
    assert_eq!(
      checks_at(&mut watch, &[3_600_000, 3_600_299, 3_600_300]),
      [3_600_000, 3_600_300]
    );
  }

  #[test]
  fn the_watch_starts_over_each_time_the_panel_appears() {
    let mut watch = PasswordWatch::default();
    assert!(checks_at(&mut watch, &[0, 190]).is_empty());
    assert!(!watch.due_at(false, Duration::from_millis(195)));
    assert_eq!(checks_at(&mut watch, &[300, 499, 500]), [500]);
    // Hidden right after a check, it starts over the same way.
    assert!(!watch.due_at(false, Duration::from_millis(510)));
    assert_eq!(checks_at(&mut watch, &[900, 1_099, 1_100]), [1_100]);
  }

  #[test]
  fn a_locked_dictation_shows_how_to_finish_before_any_text() {
    let mut preview = Preview::default();
    preview.start();
    assert!(preview.lock(Some("fn".to_string())));
    assert!(preview.visible());
    assert_eq!(preview.snapshot().stage, Stage::Locked);
    assert_eq!(preview.snapshot().finish_key.as_deref(), Some("fn"));
    assert!(preview.text("a long memo"));
    assert_eq!(preview.snapshot().stage, Stage::Locked);
    assert!(preview.release());
    assert_eq!(preview.snapshot().stage, Stage::Finishing);
    assert_eq!(preview.snapshot().finish_key, None);
    preview.end();
    assert!(
      !preview.lock(Some("fn".to_string())),
      "no dictation to lock"
    );
    assert!(!preview.visible());
  }

  #[test]
  fn a_locked_dictation_with_a_taken_shortcut_carries_no_finish_key() {
    let mut preview = Preview::default();
    preview.start();
    assert!(preview.lock(None));
    assert!(preview.visible());
    assert_eq!(preview.snapshot().stage, Stage::Locked);
    assert_eq!(preview.snapshot().finish_key, None);
  }

  #[test]
  fn a_locked_dictation_follows_the_key_that_works() {
    let mut preview = Preview::default();
    preview.start();
    assert!(!preview.rekey(Some("fn".to_string())), "not locked yet");
    assert_eq!(preview.snapshot().finish_key, None);
    preview.lock(Some("fn".to_string()));
    assert!(!preview.rekey(Some("fn".to_string())));
    assert!(preview.rekey(None));
    assert_eq!(preview.snapshot().finish_key, None);
    assert!(preview.rekey(Some("Right ⌘".to_string())));
    assert_eq!(preview.snapshot().finish_key.as_deref(), Some("Right ⌘"));
    preview.release();
    assert!(!preview.rekey(Some("fn".to_string())));
    assert_eq!(preview.snapshot().finish_key, None);
  }

  #[test]
  fn a_password_field_hides_a_locked_dictation_too() {
    let mut preview = Preview::default();
    preview.start();
    preview.block();
    assert!(!preview.lock(Some("fn".to_string())));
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
    preview.lock(Some("fn".to_string()));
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

  #[test]
  fn concurrent_window_calls_build_once_and_share_the_result() {
    use std::sync::{Arc, Condvar, atomic::AtomicUsize};

    let gate = Arc::new(Mutex::new(()));
    let slot = Arc::new(Mutex::new(None::<u32>));
    let builds = Arc::new(AtomicUsize::new(0));
    let entered = Arc::new((Mutex::new(false), Condvar::new()));
    let release = Arc::new((Mutex::new(false), Condvar::new()));

    let first = {
      let gate = Arc::clone(&gate);
      let slot = Arc::clone(&slot);
      let builds = Arc::clone(&builds);
      let entered = Arc::clone(&entered);
      let release = Arc::clone(&release);
      std::thread::spawn(move || {
        ensure_window_with(
          &gate,
          || *slot.lock().unwrap(),
          || {
            builds.fetch_add(1, Ordering::SeqCst);
            *entered.0.lock().unwrap() = true;
            entered.1.notify_all();
            drop(
              release
                .1
                .wait_while(release.0.lock().unwrap(), |go| !*go)
                .unwrap(),
            );
            *slot.lock().unwrap() = Some(42);
            Some(42)
          },
        )
      })
    };

    // Wait until the first caller is inside `build`, holding `gate`.
    drop(
      entered
        .1
        .wait_while(entered.0.lock().unwrap(), |started| !*started)
        .unwrap(),
    );

    let second = {
      let gate = Arc::clone(&gate);
      let slot = Arc::clone(&slot);
      let builds = Arc::clone(&builds);
      std::thread::spawn(move || {
        ensure_window_with(
          &gate,
          || *slot.lock().unwrap(),
          || {
            builds.fetch_add(1, Ordering::SeqCst);
            *slot.lock().unwrap() = Some(99);
            Some(99)
          },
        )
      })
    };

    // Let the first builder finish and release the gate.
    *release.0.lock().unwrap() = true;
    release.1.notify_all();

    assert_eq!(first.join().unwrap(), Some(42));
    assert_eq!(second.join().unwrap(), Some(42));
    assert_eq!(builds.load(Ordering::SeqCst), 1);
  }

  #[test]
  fn failed_warm_does_not_retry_while_a_press_still_builds() {
    let state = AtomicU8::new(WARM_IDLE);
    let gate = Mutex::new(());
    assert!(try_begin_warm(&state, false));
    assert!(!try_begin_warm(&state, false));
    finish_warm(&state, false);
    assert!(!try_begin_warm(&state, false));
    assert!(!try_begin_warm(&state, true));

    // A real press calls `ensure_window_with` directly and still builds.
    let created = std::cell::Cell::new(None);
    let built = ensure_window_with(
      &gate,
      || created.get(),
      || {
        created.set(Some(7));
        created.get()
      },
    );
    assert_eq!(built, Some(7));
  }

  #[test]
  fn cloud_waiting_snapshot_tracks_wait_and_clears_on_ok_cleanup_and_end() {
    let mut preview = Preview::default();
    assert!(!preview.snapshot().cloud_waiting);
    // Ignored while hidden.
    assert!(!preview.cloud_waiting(true));
    assert!(!preview.snapshot().cloud_waiting);

    preview.start();
    assert!(preview.cloud_waiting(true));
    assert!(preview.snapshot().cloud_waiting);
    let json = serde_json::to_value(preview.snapshot()).unwrap();
    assert_eq!(json["cloudWaiting"], true);
    // Redundant true does not emit a change.
    assert!(!preview.cloud_waiting(true));

    // OK clears it.
    assert!(preview.cloud_waiting(false));
    assert!(!preview.snapshot().cloud_waiting);

    // Waiting stays set into Finishing, then clears on clean_up or end.
    assert!(preview.cloud_waiting(true));
    preview.release();
    assert!(preview.snapshot().cloud_waiting);
    assert!(preview.clean_up(CleanupId::next()));
    assert!(!preview.snapshot().cloud_waiting);
    assert!(!preview.cloud_waiting(true));

    // Restarting or ending clears it.
    preview.start();
    assert!(preview.cloud_waiting(true));
    assert!(preview.end());
    assert!(!preview.snapshot().cloud_waiting);
  }

  #[test]
  fn waiting_before_the_first_words_opens_the_card() {
    let mut preview = Preview::default();
    preview.start();
    assert!(!preview.visible());

    assert!(preview.cloud_waiting(true));
    assert!(preview.visible());
    preview.release();
    assert!(preview.visible());

    assert!(preview.cloud_waiting(false));
    assert!(!preview.visible());
  }

  #[test]
  fn waiting_keeps_the_floating_bar_beside_a_password_field() {
    for released in [false, true] {
      let mut preview = Preview::default();
      preview.start();
      preview.snapshot.floating = true;
      preview.block();
      if released {
        preview.release();
      }
      let stage = preview.snapshot.stage;
      assert!(preview.visible(), "released: {released}");
      assert!(preview.wait_for_cloud(true, true));
      assert!(preview.visible(), "released: {released}");
      assert_eq!(preview.snapshot.stage, stage);
      assert!(preview.snapshot.text.is_empty());
    }
  }

  #[test]
  fn waiting_never_opens_the_card_beside_a_password_field() {
    // Focus is on the field when the wait starts, while speaking or after.
    for released in [false, true] {
      let mut preview = Preview::default();
      preview.start();
      if released {
        preview.release();
      }
      preview.wait_for_cloud(true, true);
      assert!(!preview.visible(), "released: {released}");
      assert!(!preview.wait_for_cloud(true, false));
      assert!(!preview.visible(), "released: {released}");
    }

    // Focus reaches the field during the wait.
    let mut preview = Preview::default();
    preview.start();
    assert!(preview.wait_for_cloud(true, false));
    assert!(preview.visible());
    assert!(preview.block());
    assert!(!preview.visible());
  }

  #[test]
  fn awake_microphone_skips_calm_row_and_waking_headset_shows_it_until_sound() {
    let id = DictationId::for_tests(21);
    let make_pos = || FloatingPosition {
      area: area(0., 0., 800., 600.),
      origin: LogicalPosition::new(0., 0.),
      file: String::new(),
    };

    // 1. Start before heard (awake mic): never shows calm row.
    let mut awake = Preview::default();
    awake.start_session(id, true);
    awake.floating_position = Some(make_pos());
    assert!(awake.await_sound(id));
    assert!(!awake.ready(), "held back during grace window");
    assert!(awake.snapshot.awaiting_sound);
    assert!(!awake.accepts_level());
    assert!(awake.sound_heard(id));
    assert!(awake.ready());
    assert!(!awake.snapshot.awaiting_sound);
    assert!(awake.accepts_level());

    // 2. Heard BEFORE start_session (capture thread raced ahead of preview::start).
    let mut early_heard = Preview::default();
    assert!(!early_heard.sound_heard(id));
    early_heard.start_session(id, true);
    early_heard.floating_position = Some(make_pos());
    early_heard.await_sound(id);
    assert!(
      early_heard.ready(),
      "already heard before start -> ready immediately"
    );
    assert!(!early_heard.snapshot.awaiting_sound);
    assert!(early_heard.accepts_level());

    // 3. Grace over (reveal) BEFORE start_session.
    let mut early_reveal = Preview::default();
    assert!(!early_reveal.reveal_sound_wait(id));
    early_reveal.start_session(id, true);
    early_reveal.floating_position = Some(make_pos());
    assert!(early_reveal.await_sound(id));
    assert!(
      early_reveal.ready(),
      "grace already over before start -> calm row visible"
    );
    assert!(early_reveal.snapshot.awaiting_sound);
    assert!(!early_reveal.accepts_level());
    assert!(early_reveal.sound_heard(id));
    assert!(!early_reveal.snapshot.awaiting_sound);

    // 4. Start before reveal (cold Bluetooth headset): grace expires -> calm row -> sound.
    let mut headset = Preview::default();
    headset.start_session(id, true);
    headset.floating_position = Some(make_pos());
    assert!(headset.await_sound(id));
    assert!(!headset.ready());
    assert!(headset.reveal_sound_wait(id));
    assert!(headset.ready(), "calm row becomes visible after grace");
    assert!(headset.snapshot.awaiting_sound);
    assert!(!headset.accepts_level());
    assert!(headset.sound_heard(id));
    assert!(headset.ready());
    assert!(!headset.snapshot.awaiting_sound);
    assert!(headset.accepts_level());

    // 5. Headset that never sends sound: warning still appears.
    let mut silent = Preview::default();
    silent.start_session(id, true);
    silent.floating_position = Some(make_pos());
    silent.await_sound(id);
    silent.reveal_sound_wait(id);
    assert!(silent.no_sound(Some("Headset".to_string())));
    assert_eq!(silent.snapshot.no_sound_device.as_deref(), Some("Headset"));
    assert!(silent.ready());

    // 6. Pause -> resume, resume while pause was still closing (L5), and switch
    //    all enter awaiting_sound without hiding the bar, then sound_heard clears it.
    headset.lock(Some("fn".to_string()));
    assert!(headset.paused(true));
    assert!(!headset.snapshot.awaiting_sound);
    assert!(headset.paused(false));
    assert!(headset.snapshot.awaiting_sound);
    assert!(headset.ready(), "bar stays visible while resumed mic wakes");
    assert!(headset.sound_heard(id));
    assert!(!headset.snapshot.awaiting_sound);

    // L5: resume queued while pause was still closing (paused was still false).
    assert!(!headset.snapshot.paused);
    assert!(headset.resuming());
    assert!(headset.snapshot.awaiting_sound);
    assert!(headset.ready());
    assert!(headset.sound_heard(id));
    assert!(!headset.snapshot.awaiting_sound);

    headset.switching = true;
    assert!(headset.switched(id, Ok(())));
    assert!(headset.snapshot.awaiting_sound);
    assert!(
      headset.ready(),
      "bar stays visible while switched mic wakes"
    );
    assert!(headset.sound_heard(id));
    assert!(!headset.snapshot.awaiting_sound);
  }

  #[test]
  fn start_session_keeps_tap_hint_reserved_for_same_dictation_id_and_retires_older() {
    let id1 = DictationId::for_tests(31);
    let id2 = DictationId::for_tests(32);

    let mut preview = Preview::default();
    preview.prepare_hint(TapHint {
      id: id1,
      due: Duration::from_millis(100),
      pointer: 7,
    });
    // Starting the same dictation preserves its reserved single-tap hint.
    preview.start_session(id1, true);
    preview.discard(id1);
    assert!(preview.show_hint(id1, "fn".to_string(), Duration::from_millis(120), 7));
    assert_eq!(preview.snapshot.stage, Stage::TapHint);

    // Starting a different dictation retires the older hint.
    let mut preview2 = Preview::default();
    preview2.prepare_hint(TapHint {
      id: id1,
      due: Duration::from_millis(100),
      pointer: 7,
    });
    preview2.start_session(id2, true);
    preview2.discard(id2);
    assert!(!preview2.show_hint(id1, "fn".to_string(), Duration::from_millis(120), 7));
  }

  #[test]
  fn preview_pointer_regions_only_accept_overflowing_text_card_and_block_when_hidden_or_password()
   {
    let id = DictationId::for_tests(41);
    let speech = || PanelRegion {
      x: 40.,
      y: 20.,
      width: 260.,
      height: 72.,
      radius: 16.,
    };
    let capsule = || PanelRegion {
      x: 110.,
      y: 100.,
      width: 120.,
      height: 44.,
      radius: 22.,
    };
    let menu = || PanelRegion {
      x: 40.,
      y: 10.,
      width: 220.,
      height: 80.,
      radius: 16.,
    };

    // 1. Floating listening: no overflow (no regions) -> clicks pass through.
    let mut preview = Preview::default();
    preview.start_session(id, true);
    preview.floating_position = Some(FloatingPosition {
      area: area(0., 0., 800., 600.),
      origin: LogicalPosition::new(0., 0.),
      file: String::new(),
    });
    preview.text("Short text");
    assert!(!preview.interactive());
    assert!(preview.accepts_pointer());
    assert!(!preview.pointer_target(Some((170., 56.)), Duration::ZERO));

    // 2. Overflowing text card in listening: only inside the card's rounded shape
    //    takes pointer events; corners & outside pass through; drag stays disabled.
    assert!(preview.set_regions(id, vec![speech()], true, Duration::ZERO));
    assert!(preview.pointer_target(Some((170., 56.)), Duration::ZERO));
    assert!(!preview.pointer_target(Some((41., 21.)), Duration::ZERO));
    assert!(!preview.pointer_target(Some((10., 10.)), Duration::ZERO));
    assert!(!preview.pointer_target(Some((170., 122.)), Duration::ZERO));
    assert_eq!(preview.dragging_until, None);

    // 3. Locked (hands-free): capsule + menu + speech card (3 regions) accepted,
    //    4 rejected; drag still works only in hands-free.
    preview.lock(Some("fn".into()));
    assert!(preview.interactive());
    assert!(preview.set_regions(
      id,
      vec![capsule(), menu(), speech()],
      true,
      Duration::from_secs(1),
    ));
    assert!(preview.dragging_until.is_some());
    assert!(!preview.set_regions(
      id,
      vec![capsule(), menu(), speech(), speech()],
      false,
      Duration::from_secs(1),
    ));

    // 4. Transition from locked -> finishing clears stale capsule/drag regions,
    //    and still allows the overflowing speech card to take pointer events.
    let step = preview.transition(true, Preview::release);
    assert!(step.changed);
    assert!(!preview.interactive());
    assert!(preview.accepts_pointer());
    assert!(preview.regions.is_empty());
    assert_eq!(preview.dragging_until, None);
    assert!(preview.set_regions(id, vec![speech()], false, Duration::ZERO));
    assert!(preview.pointer_target(Some((170., 56.)), Duration::ZERO));
    assert!(!preview.pointer_target(Some((170., 122.)), Duration::ZERO));

    // 5. CleaningUp still allows scrolling the speech card.
    preview.clean_up(CleanupId::next());
    assert!(preview.accepts_pointer());
    assert!(preview.set_regions(id, vec![speech()], false, Duration::ZERO));
    assert!(preview.pointer_target(Some((170., 56.)), Duration::ZERO));

    // 6. Password block clears text and regions; clicks pass through.
    let step = preview.transition(true, Preview::block);
    assert!(step.changed);
    assert!(!preview.accepts_pointer());
    assert!(preview.regions.is_empty());
    assert!(!preview.pointer_target(Some((170., 56.)), Duration::ZERO));
    assert!(!preview.set_regions(id, vec![speech()], false, Duration::ZERO));

    // 7. Hidden stage clears regions and rejects new ones.
    let mut hidden = Preview::default();
    hidden.start_session(id, true);
    hidden.text("Some long dictated text");
    assert!(hidden.set_regions(id, vec![speech()], false, Duration::ZERO));
    let step = hidden.transition(true, Preview::end);
    assert!(step.changed);
    assert!(!hidden.accepts_pointer());
    assert!(hidden.regions.is_empty());
    assert!(!hidden.pointer_target(Some((170., 56.)), Duration::ZERO));
    assert!(!hidden.set_regions(id, vec![speech()], false, Duration::ZERO));

    // 8. Status-icon card (!floating) also accepts an overflowing card region
    //    when text is shown, and blocks when password-blocked or hidden.
    let mut card = Preview::default();
    card.start_session(id, false);
    card.text("Long dictated text under the status icon");
    assert!(!card.interactive());
    assert!(card.accepts_pointer());
    assert!(card.set_regions(id, vec![speech()], false, Duration::ZERO));
    assert!(card.pointer_target(Some((170., 56.)), Duration::ZERO));
    assert!(!card.pointer_target(Some((10., 10.)), Duration::ZERO));
    let _ = card.transition(true, Preview::block);
    assert!(!card.accepts_pointer());
    assert!(card.regions.is_empty());
  }

  #[test]
  fn status_icon_card_keeps_interactive_false_and_preserves_regions_across_stages() {
    let id = DictationId::for_tests(42);
    let card_region = PanelRegion {
      x: 8.,
      y: 8.,
      width: 364.,
      height: 160.,
      radius: 12.,
    };
    let mut card = Preview::default();
    card.start_session(id, false);
    card.text("Long dictated text under the status icon");
    assert!(!card.interactive());
    assert!(card.accepts_pointer());
    assert!(card.set_regions(id, vec![card_region], false, Duration::ZERO));
    assert!(card.pointer_target(Some((190., 90.)), Duration::ZERO));

    // interactive() is always false when !floating (even in Locked or with a
    // no-sound warning), so native transitions across all text-showing stages
    // keep the card's reported region intact.
    let _ = card.transition(true, |preview| preview.lock(Some("fn".into())));
    assert!(!card.interactive());
    assert!(card.accepts_pointer());
    assert_eq!(card.regions.len(), 1);
    assert!(card.pointer_target(Some((190., 90.)), Duration::ZERO));

    let _ = card.transition(true, |preview| preview.no_sound(Some("Mic".into())));
    assert!(!card.interactive());
    assert_eq!(card.regions.len(), 1);

    let _ = card.transition(true, Preview::release);
    assert!(!card.interactive());
    assert!(card.accepts_pointer());
    assert_eq!(card.regions.len(), 1);
    assert!(card.pointer_target(Some((190., 90.)), Duration::ZERO));

    let _ = card.transition(true, |preview| preview.clean_up(CleanupId::next()));
    assert!(!card.interactive());
    assert!(card.accepts_pointer());
    assert_eq!(card.regions.len(), 1);
    assert!(card.pointer_target(Some((190., 90.)), Duration::ZERO));
  }
}
