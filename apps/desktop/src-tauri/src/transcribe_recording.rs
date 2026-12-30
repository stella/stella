//! Transcribes a recording the user chose: a dictaphone file, a voice memo,
//! a meeting recording or a video's sound. The file is read on this
//! computer, decoded to one channel and cut into pieces of under a minute at
//! the speaker's pauses; each piece is transcribed on this computer or, when
//! the user chose stella AI, by the model dictation uses, a few at a time.
//! The text of each piece reaches the window as soon as it and every piece
//! before it are done. Stopping cancels what is still outstanding and keeps
//! the text so far.
//!
//! The file is only read, never copied, and no audio is ever written to
//! disk. The text is written nowhere here either: the window keeps each
//! finished or stopped transcript in the account's encrypted history on
//! this computer (`transcribe_history`, 30 days unless the user chose
//! otherwise, or nothing at all), and the user may copy it, save it as a
//! file or save it to a matter. The history holds the recording's name,
//! format and length, never its audio. A file is only ever chosen through
//! the native picker or dropped on the window, so the webview never names a
//! path this code reads.

use std::{
  path::{Path, PathBuf},
  sync::{
    Arc, Mutex, PoisonError,
    atomic::{AtomicBool, AtomicU64, Ordering},
  },
  time::Duration,
};

use futures_util::{StreamExt, stream};
use serde::{Deserialize, Serialize};
use stella_desktop_recording::{
  self as recording, Detected, Format, MonoSource, PIECE_SAMPLE_RATE, Piece,
  PieceRules, Pieces, Refusal,
};
use tauri::{AppHandle, Emitter, Manager, State, Window};
use tauri_plugin_dialog::DialogExt;

#[cfg(dictation)]
use crate::dictation_worker::LocalProcess;
use crate::{
  dictation, dictation_cloud,
  dictation_cloud::RecordingModel,
  dictation_worker::{LocalWorkers, Seat},
};

pub(crate) const TRANSCRIBE_WINDOW_LABEL: &str = "transcribe";

const FILE_EVENT: &str = "transcribe-file";
const PIECE_EVENT: &str = "transcribe-piece";
const FINISHED_EVENT: &str = "transcribe-finished";
const LIVE_LEVEL_EVENT: &str = "transcribe-live-level";
/// Sent to an already-open Transcribe window when the user asks to start live
/// dictation from the tray menu.
pub(crate) const LIVE_REQUEST_EVENT: &str = "transcribe-live-requested";
/// Floor dBFS emitted while live recording is paused so the level meter settles.
#[cfg(dictation)]
const LIVE_PAUSED_LEVEL_DBFS: f32 = -60.0;
/// How often the live microphone loop drains captured audio into the pause
/// segmenter and updates the window's loudness meter.
const LIVE_POLL_INTERVAL: Duration = Duration::from_millis(90);
/// Pieces sent to stella AI at once. Every request holds the one account
/// lease while it runs, so more would only queue behind each other, and a
/// live dictation started meanwhile would wait behind all of them.
const CLOUD_PIECES_AT_ONCE: usize = 1;
/// Pieces decoded ahead of the transcription, so it never waits on the disk.
const PIECES_AHEAD: usize = 4;
/// One piece's upload and transcription; a piece is under a minute.
const PIECE_TIMEOUT: Duration = Duration::from_secs(90);
/// Room for a header the container rounds up.
const DURATION_TOLERANCE_MS: u64 = 2_000;
const MAX_FILE_NAME_CHARS: usize = 200;
const MAX_SAVED_TEXT_BYTES: usize = 8 * 1024 * 1024;
const MAX_TITLE_CHARS: usize = 200;
const MAX_QUERY_BYTES: usize = 200;

/// Extensions the picker offers. Anything else can still be dropped; its
/// bytes decide.
const PICKER_EXTENSIONS: &[&str] = &[
  "wav", "mp3", "m4a", "aac", "flac", "ogg", "oga", "opus", "aif", "aiff", "aifc",
  "wma", "amr", "3gp", "mp4", "m4v", "mov", "webm", "mkv", "caf", "dss", "ds2",
];

/// Where a recording is transcribed: the same choice dictation offers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Destination {
  Local,
  Cloud,
}

/// Why a chosen file is not transcribed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Refused {
  /// Olympus or Philips DSS or DS2: export WAV first.
  Dictaphone,
  /// Not a recording, or one no decoder on this computer reads.
  Unsupported,
  /// Longer than four hours.
  TooLong,
  /// Damaged, or not what its header says.
  Unreadable,
}

/// A chosen file, as the window shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
  rename_all = "camelCase",
  rename_all_fields = "camelCase",
  tag = "status"
)]
pub enum FileChoice {
  Ready {
    /// Which choice this is: a start names it, so it never transcribes a
    /// file chosen after the window last heard, and the window leaves out a
    /// choice announced after a newer one.
    selection: u64,
    name: String,
    format: &'static str,
    duration_ms: Option<u64>,
  },
  Refused {
    selection: u64,
    name: String,
    reason: Refused,
  },
}

/// What a transcription can do on this computer right now.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscribeSnapshot {
  /// The window has anything to offer: a build that transcribes, for an
  /// account the server enabled dictation for.
  available: bool,
  /// The speech model is on this computer.
  local_ready: bool,
  /// Whether stella AI can be chosen, and when not, whether the
  /// organization keeps transcription on this computer.
  cloud_access: dictation::DictationAccess,
  /// Where dictation transcribes; the window starts there.
  destination: Destination,
  file: Option<FileChoice>,
  /// A transcription is running.
  running: Option<u64>,
  /// The window was opened with a request to start live microphone dictation.
  auto_start_live: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRequest {
  destination: Destination,
  matter_id: Option<String>,
  /// The chosen file the window announced.
  selection: u64,
  /// The ticket of the stella AI model the window showed, with its warning
  /// where its provider keeps the audio.
  model_ticket: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartLiveRequest {
  destination: Destination,
  matter_id: Option<String>,
  /// The ticket of the stella AI model the window showed, with its warning
  /// where its provider keeps the audio.
  model_ticket: Option<u64>,
}

/// The stella AI model as the window shows it, with the ticket a start
/// names it back by: native code keeps what the ticket stands for, model
/// and account both, so the webview never holds the account.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShownModel {
  #[serde(flatten)]
  model: RecordingModel,
  ticket: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
  job: u64,
  /// The stella AI model, when the recording goes there.
  model: Option<RecordingModel>,
  /// Whether the window cleans the text up with AI on its own: when the
  /// audio already goes to stella AI, or the speaker turned AI cleanup on.
  /// A recording kept on this computer with cleanup off waits for the
  /// speaker to ask.
  auto_cleanup: bool,
}

/// One transcribed piece, in the order spoken.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PieceText {
  job: u64,
  index: usize,
  start_ms: u64,
  end_ms: u64,
  /// The quiet between this piece and the one before it.
  pause_before_ms: u64,
  text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Failure {
  /// The speech model is not on this computer.
  ModelMissing,
  /// The model on this computer failed.
  Local,
  /// stella AI failed twice on the same piece, or is no longer enabled.
  Cloud,
  /// The file stopped decoding.
  Unreadable,
  /// The file runs past four hours after all.
  TooLong,
}

#[derive(Debug, Clone, Serialize)]
#[serde(
  rename_all = "camelCase",
  rename_all_fields = "camelCase",
  tag = "outcome"
)]
enum Finished {
  Done {
    job: u64,
    duration_ms: u64,
    recording: bool,
  },
  Stopped {
    job: u64,
  },
  Failed {
    job: u64,
    failure: Failure,
    recording: bool,
  },
}

struct Chosen {
  path: PathBuf,
  format: Format,
  choice: FileChoice,
}

struct LiveControl {
  stop: Arc<AtomicBool>,
  paused: Arc<AtomicBool>,
  #[cfg(dictation)]
  capture: crate::dictation_engine::CaptureStop,
}

impl LiveControl {
  /// Stops microphone capture immediately and returns `true` on the first call.
  fn trigger_stop(&self) -> bool {
    #[cfg(dictation)]
    self.capture.stop();
    !self.stop.swap(true, Ordering::SeqCst)
  }

  fn set_paused(&self, paused: bool) -> Result<(), String> {
    if self.stop.load(Ordering::SeqCst) {
      return Err("recording has already finished".to_string());
    }
    self.paused.store(paused, Ordering::SeqCst);
    Ok(())
  }
}

struct Job {
  id: u64,
  stop: Arc<AtomicBool>,
  /// For live microphone recording: pauses or stops capture cleanly so the
  /// final spoken stretch still finishes transcribing and emits `Finished::Done`.
  recording_stop: Option<LiveControl>,
  workers: Arc<LocalWorkers>,
  task: tauri::async_runtime::JoinHandle<()>,
}

impl Job {
  /// Ends the job now, the speech model's child included even while it is
  /// in the middle of a piece.
  fn end_now(&self) {
    if let Some(recording_stop) = &self.recording_stop {
      recording_stop.trigger_stop();
    }
    self.stop.store(true, Ordering::SeqCst);
    self.task.abort();
    self.workers.kill();
  }
}

#[derive(Default)]
struct Inner {
  file: Option<Chosen>,
  /// Temporary WAV file written during the most recent live session,
  /// kept until the next choice, clear, live session, or window close.
  live_audio: Option<PathBuf>,
  /// Omitted-span markers alone are not a transcript.
  has_transcript: bool,
  job: Option<Job>,
  /// Counts choices, clears and closes: a file inspected under an older
  /// count is stale and is dropped.
  selection: u64,
  /// The window shows a transcript of `file` until the user asks for
  /// another; a newly chosen file does not replace it meanwhile.
  holds_result: bool,
  /// The stella AI model the window was last shown, under its ticket.
  shown_model: Option<(u64, RecordingModel)>,
  /// The job the window shows, with the dictation account it started for:
  /// its text is cleaned up only for that account.
  result_account: Option<(u64, String)>,
  /// The window exists.
  window_open: bool,
  /// How far into the recording the running job has transcribed.
  transcribed_ms: u64,
  /// The job the window shows transcribed the whole recording.
  finished: bool,
}

/// The Transcribe window as the tray shows it, while the window exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TrayTranscription {
  /// A recording is being transcribed; its length, when the file says it.
  Working {
    transcribed_ms: u64,
    duration_ms: Option<u64>,
  },
  /// The whole recording is transcribed.
  Ready,
  /// Anything else: a file to choose, a transcript stopped or failed.
  Open,
}

pub(crate) const MS_PER_MINUTE: u64 = 60_000;

/// Whether the transcribed part reached another whole minute: the tray
/// counts in minutes, so it is rebuilt at most once per minute of audio.
fn whole_minute_passed(before_ms: u64, after_ms: u64) -> bool {
  after_ms / MS_PER_MINUTE > before_ms / MS_PER_MINUTE
}

impl Inner {
  fn close_window(&mut self) -> Option<Job> {
    self.clear();
    self.shown_model = None;
    self.window_open = false;
    self.job.take()
  }

  fn tray(&self) -> Option<TrayTranscription> {
    if !self.window_open {
      return None;
    }
    if self.job.is_some() {
      let duration_ms = match self.file.as_ref().map(|chosen| &chosen.choice) {
        Some(FileChoice::Ready { duration_ms, .. }) => *duration_ms,
        _ => None,
      };
      return Some(TrayTranscription::Working {
        transcribed_ms: self.transcribed_ms,
        duration_ms,
      });
    }
    if self.finished && self.holds_result {
      return Some(TrayTranscription::Ready);
    }
    Some(TrayTranscription::Open)
  }

  /// A piece of `job` ending at `end_ms` was delivered; whether the tray's
  /// minutes moved.
  fn progressed(&mut self, job: u64, end_ms: u64) -> bool {
    if !self.job.as_ref().is_some_and(|running| running.id == job) {
      return false;
    }
    let before = self.transcribed_ms;
    self.transcribed_ms = before.max(end_ms);
    whole_minute_passed(before, self.transcribed_ms)
  }

  /// A cloud start goes only to the model, and for the account, the window
  /// was last shown under `ticket`; anything else is shown again first.
  fn acknowledged(
    &self,
    ticket: Option<u64>,
    current: &RecordingModel,
  ) -> Result<(), String> {
    let shown = self
      .shown_model
      .as_ref()
      .filter(|(shown, _)| Some(*shown) == ticket)
      .map(|(_, model)| model)
      .ok_or_else(|| {
        "the stella AI model shown is out of date; check it again".to_string()
      })?;
    if shown.id != current.id {
      return Err("the stella AI model changed; check it again".to_string());
    }
    if shown.account != current.account {
      return Err("the stella AI account changed; check the model again".to_string());
    }
    Ok(())
  }

  fn refuse_change(&self) -> Result<(), String> {
    if self.job.is_some() {
      return Err("a recording is being transcribed".to_string());
    }
    if self.holds_result {
      return Err("the last transcript is still open".to_string());
    }
    Ok(())
  }

  /// Starts a choice; its file is inspected outside the lock.
  fn begin_choice(&mut self) -> Result<u64, String> {
    self.refuse_change()?;
    self.selection += 1;
    Ok(self.selection)
  }

  fn drop_live_audio(&mut self) {
    if let Some(path) = self.live_audio.take() {
      drop(crate::local_store::remove_private(&path));
    }
  }

  /// Keeps an inspected file, unless the choice went stale meanwhile.
  fn commit_choice(&mut self, selection: u64, chosen: Option<Chosen>) -> bool {
    if self.selection != selection || self.refuse_change().is_err() {
      return false;
    }
    self.drop_live_audio();
    self.file = chosen;
    true
  }

  /// Forgets the file and whatever was being inspected.
  fn clear(&mut self) {
    self.selection += 1;
    self.file = None;
    self.drop_live_audio();
    self.holds_result = false;
    self.result_account = None;
    self.has_transcript = false;
    self.transcribed_ms = 0;
    self.finished = false;
  }

  /// The file a start names, if it is still the chosen one.
  fn startable(&self, selection: u64) -> Result<&Chosen, String> {
    self.refuse_change()?;
    self
      .file
      .as_ref()
      .filter(|chosen| {
        matches!(
          chosen.choice,
          FileChoice::Ready { selection: current, .. } if current == selection
        )
      })
      .ok_or_else(|| "choose a recording first".to_string())
  }
}

#[derive(Default)]
pub struct TranscribeState {
  inner: Mutex<Inner>,
  next_job: AtomicU64,
  next_ticket: AtomicU64,
  pending_live_start: AtomicBool,
}

impl TranscribeState {
  fn update<T>(&self, apply: impl FnOnce(&mut Inner) -> T) -> T {
    apply(&mut self.inner.lock().unwrap_or_else(PoisonError::into_inner))
  }

  /// Marks that the Transcribe window should start live dictation on load.
  pub(crate) fn request_live_start(&self) {
    self.pending_live_start.store(true, Ordering::SeqCst);
  }

  /// Drops a pending live-start request that no window will consume.
  pub(crate) fn cancel_live_start(&self) {
    self.pending_live_start.store(false, Ordering::SeqCst);
  }
}

/// The recording the window holds, while no transcription of it runs: the
/// file the user chose (or the recorded live WAV), never a path the webview
/// names.
pub(crate) fn chosen_recording(app: &AppHandle) -> Option<PathBuf> {
  app.state::<TranscribeState>().update(|inner| {
    if inner.job.is_some() {
      return None;
    }
    inner
      .file
      .as_ref()
      .map(|chosen| chosen.path.clone())
      .or_else(|| {
        inner
          .live_audio
          .clone()
          .filter(|_| inner.finished || inner.has_transcript)
      })
  })
}

/// Whether this computer offers the window: dictation is on its way here.
pub(crate) fn available(app: &AppHandle) -> bool {
  dictation::available(app)
}

pub(crate) fn require_window(window: &Window) -> Result<(), String> {
  if window.label() == TRANSCRIBE_WINDOW_LABEL {
    Ok(())
  } else {
    Err("recording transcription is not available here".to_string())
  }
}

pub(crate) fn require_available(app: &AppHandle) -> Result<(), String> {
  if available(app) {
    Ok(())
  } else {
    Err("recording transcription is not available".to_string())
  }
}

pub(crate) fn file_name(path: &Path) -> String {
  path
    .file_name()
    .map(|name| {
      name
        .to_string_lossy()
        .chars()
        .take(MAX_FILE_NAME_CHARS)
        .collect()
    })
    .unwrap_or_default()
}

pub(crate) fn extension(path: &Path) -> Option<String> {
  path
    .extension()
    .and_then(|extension| extension.to_str())
    .map(str::to_ascii_lowercase)
}

/// Looks at a file without decoding it: its format from the first bytes,
/// its length from the header where the decoder can read one.
fn inspect(path: &Path, selection: u64) -> (Option<Format>, FileChoice) {
  let name = file_name(path);
  let refused = |reason| {
    (
      None,
      FileChoice::Refused {
        selection,
        name: name.clone(),
        reason,
      },
    )
  };
  let extension = extension(path);
  let mut head = [0_u8; recording::HEAD_BYTES];
  let read = match std::fs::File::open(path).and_then(|mut file| {
    use std::io::Read;
    file.read(&mut head)
  }) {
    Ok(read) => read,
    Err(_error) => return refused(Refused::Unreadable),
  };
  let format = match recording::detect(&head[..read], extension.as_deref()) {
    Detected::Recording(format) => format,
    Detected::Refused(Refusal::Ds2 | Refusal::Dss) => {
      return refused(Refused::Dictaphone);
    }
    Detected::Refused(Refusal::Unknown) => return refused(Refused::Unsupported),
  };
  let source = match open_source(path, format, extension.as_deref()) {
    Ok(source) => source,
    Err(reason) => return refused(reason),
  };
  let duration_ms = source.duration_ms();
  if duration_ms.is_some_and(|duration| {
    duration > recording::MAX_RECORDING_MS + DURATION_TOLERANCE_MS
  }) {
    return refused(Refused::TooLong);
  }
  (
    Some(format),
    FileChoice::Ready {
      selection,
      name,
      format: format.label(),
      duration_ms,
    },
  )
}

/// The decoder for `format`: Symphonia where it reads the codec, the
/// operating system's for the rest and for what Symphonia turns down.
fn open_source(
  path: &Path,
  format: Format,
  extension: Option<&str>,
) -> Result<Box<dyn MonoSource>, Refused> {
  if !format.needs_system_decoder() {
    match recording::open(path, extension) {
      Ok(source) => return Ok(Box::new(source)),
      Err(recording::DecodeError::Io(_)) => return Err(Refused::Unreadable),
      Err(_unsupported_or_damaged) => {}
    }
  }
  system_source(path)
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn system_source(path: &Path) -> Result<Box<dyn MonoSource>, Refused> {
  stella_desktop_macos::SystemAudioReader::open(path)
    .map(|reader| Box::new(SystemSource(reader)) as Box<dyn MonoSource>)
    .map_err(|error| match error {
      stella_desktop_macos::SystemAudioError::Unsupported => Refused::Unsupported,
      stella_desktop_macos::SystemAudioError::Unreadable => Refused::Unreadable,
    })
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn system_source(_path: &Path) -> Result<Box<dyn MonoSource>, Refused> {
  Err(Refused::Unsupported)
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
struct SystemSource(stella_desktop_macos::SystemAudioReader);

#[cfg(any(target_os = "macos", target_os = "windows"))]
impl MonoSource for SystemSource {
  fn sample_rate(&self) -> u32 {
    self.0.sample_rate()
  }

  fn duration_ms(&self) -> Option<u64> {
    self.0.duration_ms()
  }

  fn read(&mut self, out: &mut Vec<f32>) -> Result<bool, recording::DecodeError> {
    self
      .0
      .read_mono(out)
      .map_err(|_error| recording::DecodeError::Unreadable)
  }
}

/// Keeps a chosen file and tells the window. A file chosen while a
/// transcription runs, or while the window shows its transcript, is not
/// taken: the transcript keeps its file until the user asks for another.
/// An inspection that a newer choice, a clear or the window's close
/// overtook is dropped.
fn choose(app: &AppHandle, path: PathBuf) -> Result<FileChoice, String> {
  let state = app.state::<TranscribeState>();
  let selection = state.update(Inner::begin_choice)?;
  let (format, choice) = inspect(&path, selection);
  let chosen = format.map(|format| Chosen {
    path,
    format,
    choice: choice.clone(),
  });
  if !state.update(|inner| inner.commit_choice(selection, chosen)) {
    return Err("a newer choice replaced this recording".to_string());
  }
  crate::logging::best_effort(
    app.emit_to(TRANSCRIBE_WINDOW_LABEL, FILE_EVENT, &choice),
    "chosen recording was not announced",
  );
  Ok(choice)
}

/// A file dropped on the window. Only the first is taken.
pub(crate) fn dropped(app: &AppHandle, paths: &[PathBuf]) {
  let Some(path) = paths.first().cloned() else {
    return;
  };
  let app = app.clone();
  tauri::async_runtime::spawn_blocking(move || {
    if let Err(error) = choose(&app, path) {
      tracing::info!(%error, "dropped recording was not taken");
    }
  });
}

/// The window was built; the tray offers to bring it back.
pub(crate) fn window_opened(app: &AppHandle) {
  app
    .state::<TranscribeState>()
    .update(|inner| inner.window_open = true);
  crate::activity::refresh_tray(app);
}

/// Ends any transcription when the window closes, and forgets the file.
pub(crate) fn window_closed(app: &AppHandle) {
  // A tray start declined in this window must not start a later window.
  app.state::<TranscribeState>().cancel_live_start();
  let job = app.state::<TranscribeState>().update(Inner::close_window);
  if let Some(job) = job {
    job.end_now();
  }
  crate::activity::refresh_tray(app);
}

/// The Transcribe window for the tray; `None` while it is closed.
pub(crate) fn tray_state(app: &AppHandle) -> Option<TrayTranscription> {
  app
    .try_state::<TranscribeState>()?
    .update(|inner| inner.tray())
}

#[tauri::command]
pub fn transcribe_get_snapshot(
  app: AppHandle,
  window: Window,
  state: State<'_, TranscribeState>,
) -> Result<TranscribeSnapshot, String> {
  require_window(&window)?;
  let available = available(&app);
  let cloud_access = dictation::cloud_access(&app);
  let destination = match dictation::destination(&app).0 {
    dictation_cloud::Destination::Cloud
      if cloud_access == dictation::DictationAccess::Available =>
    {
      Destination::Cloud
    }
    _ => Destination::Local,
  };
  let (file, running) = state.update(|inner| {
    (
      inner.file.as_ref().map(|chosen| chosen.choice.clone()),
      inner.job.as_ref().map(|job| job.id),
    )
  });
  let auto_start_live = state.pending_live_start.swap(false, Ordering::SeqCst);
  Ok(TranscribeSnapshot {
    available,
    local_ready: dictation::installed_model().is_some(),
    cloud_access,
    destination,
    file,
    running,
    auto_start_live,
  })
}

/// The stella AI model a recording goes to, as the window shows it before
/// a file can be chosen for it; a start names it back by its ticket.
#[tauri::command]
pub async fn transcribe_get_model(
  app: AppHandle,
  window: Window,
) -> Result<ShownModel, String> {
  require_window(&window)?;
  require_available(&app)?;
  if !dictation::cloud_available(&app) {
    return Err("stella AI transcription is not available".to_string());
  }
  let model = dictation_cloud::recording_model(&app).await?;
  let state = app.state::<TranscribeState>();
  let ticket = state.next_ticket.fetch_add(1, Ordering::SeqCst) + 1;
  state.update(|inner| inner.shown_model = Some((ticket, model.clone())));
  Ok(ShownModel { model, ticket })
}

/// Opens the native picker; `None` when the user closes it.
#[tauri::command]
pub async fn transcribe_choose_file(
  app: AppHandle,
  window: Window,
) -> Result<Option<FileChoice>, String> {
  require_window(&window)?;
  require_available(&app)?;
  let (picked, answer) = tokio::sync::oneshot::channel();
  let mut dialog = app
    .dialog()
    .file()
    .add_filter("Recording", PICKER_EXTENSIONS);
  if let Some(parent) = app.get_webview_window(TRANSCRIBE_WINDOW_LABEL) {
    dialog = dialog.set_parent(&parent);
  }
  dialog.pick_file(move |file| {
    if picked.send(file).is_err() {
      tracing::debug!("recording pick finished after its command ended");
    }
  });
  let Ok(Some(file)) = answer.await else {
    return Ok(None);
  };
  let path = file
    .into_path()
    .map_err(|_unreadable| "the chosen file has no path".to_string())?;
  tauri::async_runtime::spawn_blocking(move || choose(&app, path).map(Some))
    .await
    .map_err(|error| format!("the recording could not be read: {error}"))?
}

#[tauri::command]
pub fn transcribe_clear_file(
  window: Window,
  state: State<'_, TranscribeState>,
) -> Result<(), String> {
  require_window(&window)?;
  state.update(|inner| {
    if inner.job.is_none() {
      inner.clear();
    }
  });
  crate::activity::refresh_tray(window.app_handle());
  Ok(())
}

#[tauri::command]
pub async fn transcribe_start(
  app: AppHandle,
  window: Window,
  request: StartRequest,
) -> Result<Started, String> {
  require_window(&window)?;
  require_available(&app)?;
  let matter_id = request
    .matter_id
    .filter(|id| !id.is_empty())
    .map(|id| valid_id(&id).map(|()| id))
    .transpose()?;
  let model = match request.destination {
    Destination::Cloud => {
      if !dictation::cloud_available(&app) {
        return Err("stella AI transcription is not available".to_string());
      }
      let model = dictation_cloud::recording_model(&app).await?;
      // The recording goes only to the model, its warning and the account
      // the window showed; anything changed since then is shown again first.
      app
        .state::<TranscribeState>()
        .update(|inner| inner.acknowledged(request.model_ticket, &model))?;
      Some(model)
    }
    Destination::Local => None,
  };
  let account = crate::dictation_words::dictation_namespace(&app)
    .ok_or_else(|| "recording transcription has no linked account".to_string())?;
  let auto_cleanup =
    request.destination == Destination::Cloud || dictation::cleanup_enabled(&app);
  let state = app.state::<TranscribeState>();
  let job = state.next_job.fetch_add(1, Ordering::SeqCst) + 1;
  let stop = Arc::new(AtomicBool::new(false));
  let workers = Arc::new(LocalWorkers::new(Seat::Recording));
  let plan = Plan {
    job,
    destination: request.destination,
    model: model.clone(),
    account: account.clone(),
    matter_id,
    language: dictation::language(&app).hint,
    vocabulary: crate::dictation_words::local_vocabulary(
      &crate::dictation_words::stored_for(&account),
    )
    .into(),
    workers: Arc::clone(&workers),
  };
  state.update(|inner| {
    let chosen = inner.startable(request.selection)?;
    let task = tauri::async_runtime::spawn(run(
      app.clone(),
      chosen.path.clone(),
      chosen.format,
      plan,
      Arc::clone(&stop),
    ));
    inner.job = Some(Job {
      id: job,
      stop,
      recording_stop: None,
      workers,
      task,
    });
    inner.holds_result = true;
    inner.result_account = Some((job, account));
    inner.has_transcript = false;
    inner.transcribed_ms = 0;
    inner.finished = false;
    Ok::<(), String>(())
  })?;
  crate::activity::refresh_tray(&app);
  Ok(Started {
    job,
    model,
    auto_cleanup,
  })
}

/// Starts a live microphone dictation inside the Transcribe window, streaming
/// each pause-bounded stretch through the same transcription pipeline.
#[tauri::command]
pub async fn transcribe_start_live(
  app: AppHandle,
  window: Window,
  request: StartLiveRequest,
) -> Result<Started, String> {
  require_window(&window)?;
  require_available(&app)?;
  #[cfg(not(dictation))]
  {
    let _ = request;
    return Err("live recording is not available in this build".to_string());
  }
  #[cfg(dictation)]
  {
    let matter_id = request
      .matter_id
      .filter(|id| !id.is_empty())
      .map(|id| valid_id(&id).map(|()| id))
      .transpose()?;
    let model = match request.destination {
      Destination::Cloud => {
        if !dictation::cloud_available(&app) {
          return Err("stella AI transcription is not available".to_string());
        }
        let model = dictation_cloud::recording_model(&app).await?;
        app
          .state::<TranscribeState>()
          .update(|inner| inner.acknowledged(request.model_ticket, &model))?;
        Some(model)
      }
      Destination::Local => {
        if dictation::installed_model().is_none() {
          return Err("the speech model is not on this computer".to_string());
        }
        None
      }
    };
    let account = crate::dictation_words::dictation_namespace(&app)
      .ok_or_else(|| "recording transcription has no linked account".to_string())?;
    let auto_cleanup =
      request.destination == Destination::Cloud || dictation::cleanup_enabled(&app);

    let recorder =
      crate::dictation_engine::Recorder::start(dictation::microphone_choice())
        .map_err(|failure| match failure {
          crate::dictation_engine::OpenFailure::LidClosed => "lidClosed".to_string(),
          crate::dictation_engine::OpenFailure::Microphone => {
            "the microphone could not be opened".to_string()
          }
        })?;
    let state = app.state::<TranscribeState>();
    state.pending_live_start.store(false, Ordering::SeqCst);
    let job = state.next_job.fetch_add(1, Ordering::SeqCst) + 1;
    let stop = Arc::new(AtomicBool::new(false));
    let recording_stop = Arc::new(AtomicBool::new(false));
    let recording_paused = Arc::new(AtomicBool::new(false));
    let workers = Arc::new(LocalWorkers::new(Seat::Recording));
    let plan = Plan {
      job,
      destination: request.destination,
      model: model.clone(),
      account: account.clone(),
      matter_id,
      language: dictation::language(&app).hint,
      vocabulary: crate::dictation_words::local_vocabulary(
        &crate::dictation_words::stored_for(&account),
      )
      .into(),
      workers: Arc::clone(&workers),
    };
    state.update(|inner| {
      if inner.job.is_some() {
        return Err("another transcription is already running".to_string());
      }
      // Clear any previous file or live WAV so saving to a matter does not
      // attach an unrelated recording from an earlier run.
      inner.file = None;
      inner.drop_live_audio();
      let capture_stop = recorder.stop_handle();
      let task = tauri::async_runtime::spawn(run_live(
        app.clone(),
        recorder,
        plan,
        Arc::clone(&recording_stop),
        Arc::clone(&recording_paused),
        Arc::clone(&stop),
      ));
      inner.job = Some(Job {
        id: job,
        stop,
        recording_stop: Some(LiveControl {
          stop: recording_stop,
          paused: recording_paused,
          capture: capture_stop,
        }),
        workers,
        task,
      });
      inner.holds_result = true;
      inner.result_account = Some((job, account));
      inner.has_transcript = false;
      inner.transcribed_ms = 0;
      inner.finished = false;
      Ok::<(), String>(())
    })?;
    crate::activity::refresh_tray(&app);
    Ok(Started {
      job,
      model,
      auto_cleanup,
    })
  }
}

/// Pauses microphone capture for an active live recording without ending it.
#[tauri::command]
pub fn transcribe_pause(
  window: Window,
  state: State<'_, TranscribeState>,
  job: u64,
) -> Result<(), String> {
  require_window(&window)?;
  state.update(|inner| {
    let Some(running) = inner.job.as_ref().filter(|running| running.id == job) else {
      return Err("no matching live recording is running".to_string());
    };
    let Some(live) = running.recording_stop.as_ref() else {
      return Err("only live recordings can be paused".to_string());
    };
    live.set_paused(true)
  })
}

/// Resumes a paused live recording.
#[tauri::command]
pub fn transcribe_resume(
  window: Window,
  state: State<'_, TranscribeState>,
  job: u64,
) -> Result<(), String> {
  require_window(&window)?;
  state.update(|inner| {
    let Some(running) = inner.job.as_ref().filter(|running| running.id == job) else {
      return Err("no matching live recording is running".to_string());
    };
    let Some(live) = running.recording_stop.as_ref() else {
      return Err("only live recordings can be resumed".to_string());
    };
    live.set_paused(false)
  })
}

/// Stops a transcription; the text so far stays in the window. For a live
/// microphone recording, the first stop ends capture cleanly so the final
/// spoken stretch still transcribes and finishes; a second stop aborts now.
#[tauri::command]
pub fn transcribe_stop(
  app: AppHandle,
  window: Window,
  state: State<'_, TranscribeState>,
  job: u64,
) -> Result<(), String> {
  require_window(&window)?;
  let running = state.update(|inner| {
    if inner.job.as_ref().is_some_and(|running| running.id == job) {
      if let Some(recording_stop) = inner
        .job
        .as_ref()
        .and_then(|running| running.recording_stop.as_ref())
        && recording_stop.trigger_stop()
      {
        return None;
      }
      inner.job.take()
    } else {
      None
    }
  });
  if let Some(running) = running {
    running.end_now();
    announce(&app, &Finished::Stopped { job });
    crate::activity::refresh_tray(&app);
  }
  Ok(())
}

/// Which Settings view the Transcribe window asks to open.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SettingsTarget {
  /// The General tab, where the account lives.
  General,
  /// Dictation, focused on the microphone choice.
  Microphone,
}

impl SettingsTarget {
  const fn view(self) -> crate::SettingsView {
    match self {
      Self::General => crate::SettingsView::Tab(crate::PreferencesTab::General),
      Self::Microphone => crate::SettingsView::Microphone,
    }
  }
}

/// Opens the Settings window from the Transcribe window: on General for the
/// account in the sidebar footer, or on Dictation's microphone choice.
#[tauri::command]
pub fn transcribe_open_settings(
  app: AppHandle,
  window: Window,
  target: SettingsTarget,
) -> Result<(), String> {
  require_window(&window)?;
  crate::show_settings(&app, target.view());
  Ok(())
}

/// Saves a word or short-phrase correction made in the Transcribe editor into
/// the account's learned fixes so future dictations and transcriptions apply it.
#[tauri::command]
pub fn transcribe_teach_fix(
  app: AppHandle,
  window: Window,
  from: String,
  to: String,
) -> Result<(), String> {
  require_window(&window)?;
  require_available(&app)?;
  crate::dictation_learned::teach(&app, &from, &to).map_err(|failure| match failure {
    crate::dictation_learned::TeachFailure::Refused(_) => {
      "this fix cannot be saved".to_string()
    }
    crate::dictation_learned::TeachFailure::NotSaved => {
      "the fix could not be saved".to_string()
    }
  })
}

pub(crate) fn valid_id(id: &str) -> Result<(), String> {
  if id.len() <= 200
    && id.chars().all(|character| {
      character.is_ascii_alphanumeric() || character == '-' || character == '_'
    })
  {
    Ok(())
  } else {
    Err("this matter cannot be used".to_string())
  }
}

struct Plan {
  job: u64,
  destination: Destination,
  /// The stella AI model, and the account the recording started for.
  model: Option<RecordingModel>,
  /// The dictation account the recording started for: its learned fixes
  /// spell every piece, even if another account is linked meanwhile.
  account: String,
  matter_id: Option<String>,
  language: Option<&'static str>,
  /// The account's custom words the speech model on this computer favours.
  vocabulary: Arc<[String]>,
  workers: Arc<LocalWorkers>,
}

fn announce(app: &AppHandle, finished: &Finished) {
  crate::logging::best_effort(
    app.emit_to(TRANSCRIBE_WINDOW_LABEL, FINISHED_EVENT, finished),
    "transcription end was not announced",
  );
}

async fn run(
  app: AppHandle,
  path: PathBuf,
  format: Format,
  plan: Plan,
  stop: Arc<AtomicBool>,
) {
  let job = plan.job;
  let finished = match transcribe(&app, path, format, &plan, &stop).await {
    Ok(duration_ms) => Finished::Done {
      job,
      duration_ms,
      recording: false,
    },
    Err(failure) => Finished::Failed {
      job,
      failure,
      recording: false,
    },
  };
  let done = matches!(finished, Finished::Done { .. });
  let current = app.state::<TranscribeState>().update(|inner| {
    let current = inner.job.as_ref().is_some_and(|running| running.id == job);
    if current {
      inner.job = None;
      inner.finished = done;
    }
    current
  });
  // A stopped job was announced by the stop itself.
  if current && !stop.load(Ordering::SeqCst) {
    announce(&app, &finished);
  }
  if current {
    crate::activity::refresh_tray(&app);
  }
}

/// What the decoding thread hands on.
enum Decoded {
  Piece(Ready),
  End { duration_ms: u64 },
  Failed(Failure),
}

/// A piece at 16 kHz with where it sits in the recording.
struct Ready {
  index: usize,
  start_ms: u64,
  end_ms: u64,
  pause_before_ms: u64,
  speech: bool,
  samples: Vec<f32>,
}

/// Positional metadata of a piece, kept even if transcribing its audio fails.
#[derive(Debug, Clone, Copy)]
struct PieceMeta {
  index: usize,
  start_ms: u64,
  end_ms: u64,
  pause_before_ms: u64,
  speech: bool,
}

impl PieceMeta {
  const fn of(piece: &Ready) -> Self {
    Self {
      index: piece.index,
      start_ms: piece.start_ms,
      end_ms: piece.end_ms,
      pause_before_ms: piece.pause_before_ms,
      speech: piece.speech,
    }
  }
}

/// Whether a cloud transcription error applies only to one piece or stops the
/// whole recording (such as cloud being turned off or the account changing).
enum CloudError {
  Piece(Failure),
  Fatal(Failure),
}

async fn transcribe(
  app: &AppHandle,
  path: PathBuf,
  format: Format,
  plan: &Plan,
  stop: &Arc<AtomicBool>,
) -> Result<u64, Failure> {
  let (sender, receiver) = tokio::sync::mpsc::channel(PIECES_AHEAD);
  let decoding = Arc::clone(stop);
  std::thread::Builder::new()
    .name("transcribe-decode".to_string())
    .spawn(move || decode(&path, format, &sender, &decoding))
    .map_err(|_error| Failure::Unreadable)?;
  transcribe_stream(app, receiver, plan).await
}

#[cfg(dictation)]
struct LiveWavWriter {
  path: PathBuf,
  writer: std::io::BufWriter<std::fs::File>,
  data_bytes: u32,
  failed: bool,
}

#[cfg(dictation)]
impl LiveWavWriter {
  fn create(app: &AppHandle, job: u64) -> Option<Self> {
    use std::io::Write;
    let dir = app.path().app_cache_dir().ok()?.join("transcribe-live");
    crate::local_store::create_private_dir(&dir).ok()?;
    let path = dir.join(format!("live-{job}-{}.wav", uuid::Uuid::new_v4()));
    let file =
      crate::local_store::open_private(crate::local_store::OpenMode::CreateNew, &path)
        .ok()?;
    let mut writer = std::io::BufWriter::new(file);
    if writer.write_all(&wav_header(PIECE_SAMPLE_RATE, 0)).is_err() {
      drop(writer);
      drop(crate::local_store::remove_private(&path));
      return None;
    }
    Some(Self {
      path,
      writer,
      data_bytes: 0,
      failed: false,
    })
  }

  fn write_mono(&mut self, mono: &[f32], rate: u32) {
    use std::io::Write;
    if self.failed || mono.is_empty() {
      return;
    }
    let samples = crate::dictation_audio::resample(mono, rate, PIECE_SAMPLE_RATE);
    for sample in samples {
      let Some(next_bytes) = self.data_bytes.checked_add(2) else {
        self.failed = true;
        return;
      };
      if next_bytes > u32::MAX - 36 {
        self.failed = true;
        return;
      }
      let scaled = (sample.clamp(-1.0, 1.0) * f32::from(i16::MAX)) as i16;
      if self.writer.write_all(&scaled.to_le_bytes()).is_err() {
        self.failed = true;
        return;
      }
      self.data_bytes = next_bytes;
    }
  }

  fn finalize(mut self) -> Option<PathBuf> {
    use std::io::{Seek, SeekFrom, Write};
    if self.failed || self.data_bytes == 0 {
      self.discard();
      return None;
    }
    let ok = self.writer.flush().is_ok()
      && self.writer.seek(SeekFrom::Start(0)).is_ok()
      && self
        .writer
        .write_all(&wav_header(PIECE_SAMPLE_RATE, self.data_bytes))
        .is_ok()
      && self.writer.flush().is_ok();
    if ok {
      // Prefer a durable copy, but keep a readable WAV even on a volume
      // that cannot confirm a sync.
      drop(crate::local_store::sync_file(self.writer.get_ref()));
      Some(self.path)
    } else {
      self.discard();
      None
    }
  }

  fn discard(self) {
    let path = self.path;
    drop(self.writer);
    drop(crate::local_store::remove_private(&path));
  }
}

#[cfg(dictation)]
fn wav_header(rate: u32, data_bytes: u32) -> [u8; 44] {
  let mut header = [0u8; 44];
  let byte_rate = rate.saturating_mul(2);
  header[0..4].copy_from_slice(b"RIFF");
  header[4..8].copy_from_slice(&36u32.saturating_add(data_bytes).to_le_bytes());
  header[8..12].copy_from_slice(b"WAVE");
  header[12..16].copy_from_slice(b"fmt ");
  header[16..20].copy_from_slice(&16u32.to_le_bytes());
  header[20..22].copy_from_slice(&1u16.to_le_bytes()); // PCM
  header[22..24].copy_from_slice(&1u16.to_le_bytes()); // mono
  header[24..28].copy_from_slice(&rate.to_le_bytes());
  header[28..32].copy_from_slice(&byte_rate.to_le_bytes());
  header[32..34].copy_from_slice(&2u16.to_le_bytes()); // block align
  header[34..36].copy_from_slice(&16u16.to_le_bytes()); // bits per sample
  header[36..40].copy_from_slice(b"data");
  header[40..44].copy_from_slice(&data_bytes.to_le_bytes());
  header
}

/// Owns a finalized temporary live WAV file until ownership transfers into
/// `Inner.live_audio`, deleting it automatically if the job is aborted or superseded.
#[cfg(dictation)]
struct TempLiveAudio(Option<PathBuf>);

#[cfg(dictation)]
impl TempLiveAudio {
  fn into_path(mut self) -> Option<PathBuf> {
    self.0.take()
  }
}

#[cfg(dictation)]
impl Drop for TempLiveAudio {
  fn drop(&mut self) {
    if let Some(path) = self.0.take() {
      drop(crate::local_store::remove_private(&path));
    }
  }
}

#[cfg(dictation)]
async fn run_live(
  app: AppHandle,
  recorder: crate::dictation_engine::Recorder,
  plan: Plan,
  recording_stop: Arc<AtomicBool>,
  recording_paused: Arc<AtomicBool>,
  stop: Arc<AtomicBool>,
) {
  let job = plan.job;
  let (result, audio) = transcribe_live(
    &app,
    recorder,
    &plan,
    &recording_stop,
    &recording_paused,
    &stop,
  )
  .await;
  let finished = app.state::<TranscribeState>().update(|inner| {
    if inner.job.as_ref().is_some_and(|running| running.id == job) {
      Some(inner.finish_live(job, result, audio))
    } else {
      None
    }
  });
  if let Some(finished) = finished {
    if !stop.load(Ordering::SeqCst) {
      announce(&app, &finished);
    }
    crate::activity::refresh_tray(&app);
  }
}

#[cfg(dictation)]
impl Inner {
  fn finish_live(
    &mut self,
    job: u64,
    result: Result<u64, Failure>,
    audio: Option<TempLiveAudio>,
  ) -> Finished {
    self.job = None;
    self.drop_live_audio();
    self.live_audio = audio.and_then(TempLiveAudio::into_path);
    // Only stretches that passed holds_speech advance live progress. Keep
    // silence and accidental presses out of the manual save offer.
    let recording = self.live_audio.is_some()
      && !self.has_transcript
      && match result {
        Ok(duration_ms) => duration_ms >= 1_000 && self.transcribed_ms > 0,
        Err(_) => true,
      };
    self.finished = result.is_ok() && !recording;
    match result {
      Ok(duration_ms) => Finished::Done {
        job,
        duration_ms,
        recording,
      },
      Err(failure) => Finished::Failed {
        job,
        failure,
        recording,
      },
    }
  }
}

#[cfg(dictation)]
struct LiveFlags {
  stop: Arc<AtomicBool>,
  paused: Arc<AtomicBool>,
  abort: Arc<AtomicBool>,
}

#[cfg(dictation)]
async fn transcribe_live(
  app: &AppHandle,
  recorder: crate::dictation_engine::Recorder,
  plan: &Plan,
  recording_stop: &Arc<AtomicBool>,
  recording_paused: &Arc<AtomicBool>,
  stop: &Arc<AtomicBool>,
) -> (Result<u64, Failure>, Option<TempLiveAudio>) {
  let (sender, receiver) = tokio::sync::mpsc::channel(PIECES_AHEAD);
  let flags = LiveFlags {
    stop: Arc::clone(recording_stop),
    paused: Arc::clone(recording_paused),
    abort: Arc::clone(stop),
  };
  let meter_app = app.clone();
  let capture_stop = recorder.stop_handle();
  let saved_audio: Arc<Mutex<Option<TempLiveAudio>>> = Arc::new(Mutex::new(None));
  let saved_audio_out = Arc::clone(&saved_audio);
  let job = plan.job;
  let Ok(capture_thread) = std::thread::Builder::new()
    .name("transcribe-live-mic".to_string())
    .spawn(move || {
      let wav_writer = LiveWavWriter::create(&meter_app, job);
      capture_live_mic(
        &meter_app,
        recorder,
        wav_writer,
        &sender,
        &flags,
        &saved_audio_out,
      );
    })
  else {
    return (Err(Failure::Unreadable), None);
  };
  let result = transcribe_stream(app, receiver, plan).await;
  if result.is_err() {
    // End capture immediately and wait for the capture thread to drop its
    // writer before claiming the finalized WAV. Leave `stop` untouched so
    // `run_live` still announces `Finished::Failed` to the window.
    capture_stop.stop();
    recording_stop.store(true, Ordering::SeqCst);
    drop(tokio::task::spawn_blocking(move || capture_thread.join()).await);
  }
  let audio = saved_audio
    .lock()
    .unwrap_or_else(PoisonError::into_inner)
    .take();
  (result, audio)
}

#[cfg(dictation)]
fn capture_live_mic(
  app: &AppHandle,
  recorder: crate::dictation_engine::Recorder,
  mut wav_writer: Option<LiveWavWriter>,
  sender: &tokio::sync::mpsc::Sender<Decoded>,
  flags: &LiveFlags,
  saved_audio: &Mutex<Option<TempLiveAudio>>,
) {
  let recording_stop = &flags.stop;
  let recording_paused = &flags.paused;
  let abort = &flags.abort;
  let rate = recorder.rate.max(1);
  let mut mixer = crate::dictation_audio::ChannelMixer::new(recorder.channels, rate);
  let mut segmenter = crate::dictation_pauses::Segmenter::new(rate);
  let mut total_frames: u64 = 0;
  let mut index: usize = 0;
  let mut last_end_ms: u64 = 0;

  let send_stretch = |stretch: &[f32],
                      index: &mut usize,
                      start_ms: u64,
                      end_ms: u64,
                      last_end_ms: &mut u64,
                      speech: crate::dictation_audio::Speech|
   -> bool {
    let samples = crate::dictation_audio::resample(stretch, rate, PIECE_SAMPLE_RATE);
    if !crate::dictation_audio::holds_speech(&samples, speech) {
      return true;
    }
    let pause_before_ms = if *index == 0 {
      0
    } else {
      start_ms.saturating_sub(*last_end_ms)
    };
    *last_end_ms = end_ms;
    let piece = Ready {
      index: *index,
      start_ms,
      end_ms,
      pause_before_ms,
      speech: true,
      samples,
    };
    *index += 1;
    sender.blocking_send(Decoded::Piece(piece)).is_ok()
  };

  let sample_ms = |sample: u64| sample.saturating_mul(1_000) / u64::from(rate);

  'capture: while !recording_stop.load(Ordering::SeqCst)
    && !abort.load(Ordering::SeqCst)
    && !sender.is_closed()
    && !recorder.has_ended()
  {
    std::thread::sleep(LIVE_POLL_INTERVAL);
    if let Some(fallback) = recorder.take_fallback() {
      dictation::report_missing_microphone(app, &fallback.missing, fallback.using);
    }
    if recording_paused.load(Ordering::SeqCst) {
      let _ = recorder.take_level();
      // The mix goes nowhere; the levels follow what is heard meanwhile.
      drop(mixer.mix(&recorder.take()));
      drop(app.emit_to(
        TRANSCRIBE_WINDOW_LABEL,
        LIVE_LEVEL_EVENT,
        LIVE_PAUSED_LEVEL_DBFS,
      ));
      continue;
    }
    if let Some(dbfs) = recorder.take_level() {
      drop(app.emit_to(TRANSCRIBE_WINDOW_LABEL, LIVE_LEVEL_EVENT, dbfs));
    }
    let raw = recorder.take();
    if raw.is_empty() {
      continue;
    }
    let mono = mixer.mix(&raw);
    if let Some(writer) = wav_writer.as_mut() {
      writer.write_mono(&mono, rate);
    }
    total_frames = total_frames.saturating_add(mono.len() as u64);
    for stretch in segmenter.push_spanned(&mono) {
      let start_ms = sample_ms(stretch.start_sample);
      let end_ms = sample_ms(stretch.end_sample);
      if !send_stretch(
        &stretch.samples,
        &mut index,
        start_ms,
        end_ms,
        &mut last_end_ms,
        crate::dictation_audio::Speech::Sustained,
      ) {
        break 'capture;
      }
    }
  }

  let device = recorder.device_now();
  let (tail_raw, lost) = recorder.finish_capture();
  if abort.load(Ordering::SeqCst) {
    if let Some(writer) = wav_writer {
      writer.discard();
    }
    return;
  }
  let ending = LiveEnding::of(lost, total_frames > 0 || !tail_raw.is_empty());
  if ending == LiveEnding::Unreadable {
    if let Some(writer) = wav_writer {
      writer.discard();
    }
    drop(sender.blocking_send(Decoded::Failed(Failure::Unreadable)));
    return;
  }
  if !tail_raw.is_empty() && !recording_paused.load(Ordering::SeqCst) {
    let mono = mixer.mix(&tail_raw);
    if let Some(writer) = wav_writer.as_mut() {
      writer.write_mono(&mono, rate);
    }
    total_frames = total_frames.saturating_add(mono.len() as u64);
    for stretch in segmenter.push_spanned(&mono) {
      let start_ms = sample_ms(stretch.start_sample);
      let end_ms = sample_ms(stretch.end_sample);
      if !send_stretch(
        &stretch.samples,
        &mut index,
        start_ms,
        end_ms,
        &mut last_end_ms,
        crate::dictation_audio::Speech::Sustained,
      ) {
        break;
      }
    }
  }
  let rest = segmenter.finish();
  let duration_ms = sample_ms(total_frames);
  if !rest.samples.is_empty() {
    let start_ms = sample_ms(rest.start_sample);
    let end_ms = sample_ms(rest.start_sample.saturating_add(rest.samples.len() as u64));
    let _ = send_stretch(
      &rest.samples,
      &mut index,
      start_ms,
      end_ms,
      &mut last_end_ms,
      rest.speech(),
    );
  }
  let finalized = wav_writer
    .and_then(LiveWavWriter::finalize)
    .map(|path| TempLiveAudio(Some(path)));
  *saved_audio.lock().unwrap_or_else(PoisonError::into_inner) = finalized;
  drop(sender.blocking_send(Decoded::End { duration_ms }));
  if ending == LiveEnding::CutShort {
    crate::dictation_notice::on_failure(app, dictation::Failure::Microphone, device);
  }
}

/// How a live recording ended.
#[cfg(dictation)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LiveEnding {
  /// The user stopped it, or it reached its length limit.
  Complete,
  /// The microphone went away midway: what it recorded is transcribed and
  /// kept, and the user is told.
  CutShort,
  /// The microphone went away before it recorded anything.
  Unreadable,
}

#[cfg(dictation)]
impl LiveEnding {
  const fn of(lost: bool, recorded: bool) -> Self {
    match (lost, recorded) {
      (false, _) => Self::Complete,
      (true, true) => Self::CutShort,
      (true, false) => Self::Unreadable,
    }
  }
}

async fn transcribe_stream(
  app: &AppHandle,
  receiver: tokio::sync::mpsc::Receiver<Decoded>,
  plan: &Plan,
) -> Result<u64, Failure> {
  let decoded = stream::unfold(receiver, |mut receiver| async move {
    receiver.recv().await.map(|item| (item, receiver))
  });
  match plan.destination {
    Destination::Cloud => {
      let model = plan.model.as_ref().ok_or(Failure::Cloud)?;
      let texts = decoded
        .map(|item| async move {
          match item {
            Decoded::Piece(piece) => {
              let meta = PieceMeta::of(&piece);
              match cloud_text(app, &piece, model, plan).await {
                Ok(text) => Step::from_piece(meta, Ok(text)),
                Err(CloudError::Piece(failure)) => Step::from_piece(meta, Err(failure)),
                Err(CloudError::Fatal(failure)) => Step::Fatal(failure),
              }
            }
            other => Step::Other(other),
          }
        })
        .buffered(CLOUD_PIECES_AT_ONCE);
      deliver(app, plan.job, &plan.account, texts).await
    }
    Destination::Local => {
      let model = dictation::installed_model().ok_or(Failure::ModelMissing)?;
      let worker = Arc::new(Mutex::new(None::<LocalWorker>));
      let texts = decoded
        .map(|item| {
          let model = model.clone();
          let worker = Arc::clone(&worker);
          let workers = Arc::clone(&plan.workers);
          async move {
            match item {
              Decoded::Piece(piece) => {
                let meta = PieceMeta::of(&piece);
                let language = plan.language;
                let vocabulary = Arc::clone(&plan.vocabulary);
                let result = tauri::async_runtime::spawn_blocking(move || {
                  local_text(
                    &worker,
                    &workers,
                    &model,
                    &piece.samples,
                    crate::dictation_worker::Run {
                      language,
                      vocabulary: &vocabulary,
                      prewarm: false,
                    },
                    piece.speech,
                  )
                })
                .await;
                match result {
                  Ok(text) => Step::from_piece(meta, text),
                  Err(_join) => Step::from_piece(meta, Err(Failure::Local)),
                }
              }
              other => Step::Other(other),
            }
          }
        })
        .buffered(1);
      deliver(app, plan.job, &plan.account, texts).await
    }
  }
}

/// A piece's outcome, or what else the decoder said.
enum Step {
  Text { piece: PieceText, speech: bool },
  PieceFailed { meta: PieceMeta, failure: Failure },
  Fatal(Failure),
  Other(Decoded),
}

impl Step {
  fn from_piece(meta: PieceMeta, text: Result<String, Failure>) -> Self {
    match text {
      Ok(text) => Self::Text {
        piece: PieceText {
          job: 0,
          index: meta.index,
          start_ms: meta.start_ms,
          end_ms: meta.end_ms,
          pause_before_ms: meta.pause_before_ms,
          text,
        },
        speech: meta.speech,
      },
      Err(failure) => Self::PieceFailed { meta, failure },
    }
  }
}

fn format_span_timestamp(ms: u64) -> String {
  let total_seconds = ms / 1_000;
  let hours = total_seconds / 3_600;
  let minutes = (total_seconds % 3_600) / 60;
  let seconds = total_seconds % 60;
  if hours > 0 {
    format!("{hours}:{minutes:02}:{seconds:02}")
  } else {
    format!("{minutes:02}:{seconds:02}")
  }
}

/// Explicit marker emitted in place of a chunk whose transcription failed, so
/// an incomplete transcript is never mistaken for a complete verbatim record.
fn format_omitted_span(start_ms: u64, end_ms: u64) -> String {
  format!(
    "[inaudible / transcription failed {}-{}]",
    format_span_timestamp(start_ms),
    format_span_timestamp(end_ms)
  )
}

/// Hands each piece's text to the window in order. A single piece failure
/// emits an omitted-span marker and continues so successfully transcribed
/// chunks are preserved; if every speech piece fails, the recording still
/// fails.
async fn deliver(
  app: &AppHandle,
  job: u64,
  account: &str,
  steps: impl futures_util::Stream<Item = Step>,
) -> Result<u64, Failure> {
  deliver_with(
    job,
    steps,
    |text| {
      // The speaker's learned fixes and misheard forms, as dictation
      // applies them, so a recording spells their words the way they
      // write them.
      crate::dictation_spelling::rewrite_misheard(
        &crate::dictation_learned::apply_for(account, &text),
        &crate::dictation_words::custom_words_for(account),
      )
    },
    |piece, has_text| {
      crate::logging::best_effort(
        app.emit_to(TRANSCRIBE_WINDOW_LABEL, PIECE_EVENT, &piece),
        "transcribed piece was not delivered",
      );
      if app.state::<TranscribeState>().update(|inner| {
        if has_text && inner.job.as_ref().is_some_and(|active| active.id == job) {
          inner.has_transcript = true;
        }
        inner.progressed(job, piece.end_ms)
      }) {
        crate::activity::refresh_tray(app);
      }
    },
  )
  .await
}

async fn deliver_with(
  job: u64,
  steps: impl futures_util::Stream<Item = Step>,
  mut format_text: impl FnMut(String) -> String,
  mut emit: impl FnMut(PieceText, bool),
) -> Result<u64, Failure> {
  futures_util::pin_mut!(steps);
  let mut succeeded_speech_pieces = 0usize;
  let mut first_piece_failure: Option<Failure> = None;
  while let Some(step) = steps.next().await {
    match step {
      Step::Text { mut piece, speech } => {
        piece.job = job;
        piece.text = format_text(piece.text);
        let has_text = !piece.text.trim().is_empty();
        if speech && has_text {
          succeeded_speech_pieces += 1;
        }
        emit(piece, has_text);
      }
      Step::PieceFailed { meta, failure } => {
        tracing::warn!(
          index = meta.index,
          start_ms = meta.start_ms,
          end_ms = meta.end_ms,
          ?failure,
          "recording chunk transcription failed; marking omitted span"
        );
        first_piece_failure.get_or_insert(failure);
        emit(
          PieceText {
            job,
            index: meta.index,
            start_ms: meta.start_ms,
            end_ms: meta.end_ms,
            pause_before_ms: meta.pause_before_ms,
            text: format_omitted_span(meta.start_ms, meta.end_ms),
          },
          false,
        );
      }
      Step::Fatal(failure) | Step::Other(Decoded::Failed(failure)) => {
        return Err(failure);
      }
      Step::Other(Decoded::End { duration_ms }) => {
        if let Some(failure) = first_piece_failure
          && succeeded_speech_pieces == 0
        {
          return Err(failure);
        }
        return Ok(duration_ms);
      }
      Step::Other(Decoded::Piece(_)) => {}
    }
  }
  // The decoder ended without saying how: it was stopped.
  Err(Failure::Unreadable)
}

/// One piece through stella AI, tried again once before that piece is marked
/// failed. A piece without speech is not sent. Both attempts name the piece
/// the same way, so stella counts it once. Once the dictation account is
/// another than the one the recording started for, no piece is sent and
/// the recording fails, keeping the text so far.
async fn cloud_text(
  app: &AppHandle,
  piece: &Ready,
  model: &RecordingModel,
  plan: &Plan,
) -> Result<String, CloudError> {
  if !piece.speech {
    return Ok(String::new());
  }
  let wav = dictation_cloud::wav(&piece.samples, PIECE_SAMPLE_RATE);
  let piece_id = uuid::Uuid::new_v4().to_string();
  for attempt in 0..2 {
    // Read before every request: stella AI may have been turned off.
    if !dictation::cloud_available(app) {
      return Err(CloudError::Fatal(Failure::Cloud));
    }
    match dictation_cloud::transcribe_recording_piece(
      app,
      wav.clone(),
      dictation_cloud::RecordingPiece {
        model,
        piece_id: &piece_id,
        language: plan.language,
        matter_id: plan.matter_id.as_deref(),
        timeout: PIECE_TIMEOUT,
      },
    )
    .await
    {
      Ok(text) => return Ok(text.trim().to_string()),
      Err(dictation_cloud::PieceFailure::AccountChanged) => {
        tracing::info!("the dictation account changed during a recording");
        return Err(CloudError::Fatal(Failure::Cloud));
      }
      Err(dictation_cloud::PieceFailure::ModelRefused) => {
        tracing::warn!("stella AI refused the recording model; stopping recording");
        return Err(CloudError::Fatal(Failure::Cloud));
      }
      Err(dictation_cloud::PieceFailure::Failed(error)) => {
        tracing::info!(%error, attempt, "a recording piece was not transcribed");
      }
    }
  }
  Err(CloudError::Piece(Failure::Cloud))
}

/// Decodes on its own thread, handing pieces on as they are cut. Ends when
/// the recording does, when it fails, or when the job is stopped.
fn decode(
  path: &Path,
  format: Format,
  sender: &tokio::sync::mpsc::Sender<Decoded>,
  stop: &AtomicBool,
) {
  let send = |item| sender.blocking_send(item).is_ok();
  let extension = extension(path);
  let mut source = match open_source(path, format, extension.as_deref()) {
    Ok(source) => source,
    Err(_refused) => {
      send(Decoded::Failed(Failure::Unreadable));
      return;
    }
  };
  let rate = source.sample_rate();
  let mut cutter = Pieces::new(rate, PieceRules::default());
  let mut block = Vec::new();
  let mut decoded = 0_u64;
  let mut previous_trailing_ms = 0_u64;
  let hand_on = |piece: Piece, previous_trailing_ms: &mut u64| {
    let start_ms = recording::millis(piece.start, rate);
    let end_ms = recording::millis(piece.start + piece.samples.len() as u64, rate);
    let pause_before_ms = *previous_trailing_ms + u64::from(piece.leading_quiet_ms);
    *previous_trailing_ms = u64::from(piece.trailing_quiet_ms);
    send(Decoded::Piece(Ready {
      index: piece.index,
      start_ms,
      end_ms,
      pause_before_ms: if piece.index == 0 { 0 } else { pause_before_ms },
      speech: piece.speech,
      samples: recording::resample(&piece.samples, rate, PIECE_SAMPLE_RATE),
    }))
  };
  loop {
    if stop.load(Ordering::SeqCst) {
      return;
    }
    block.clear();
    let more = match source.read(&mut block) {
      Ok(more) => more,
      Err(_error) => {
        // Salvage any audio already decoded into the cutter before reporting
        // the truncated or unreadable tail.
        if decoded > 0
          && let Some(piece) = cutter.finish()
          && !hand_on(piece, &mut previous_trailing_ms)
        {
          return;
        }
        send(Decoded::Failed(Failure::Unreadable));
        return;
      }
    };
    decoded += block.len() as u64;
    if recording::millis(decoded, rate)
      > recording::MAX_RECORDING_MS + DURATION_TOLERANCE_MS
    {
      send(Decoded::Failed(Failure::TooLong));
      return;
    }
    for piece in cutter.push(&block) {
      if !hand_on(piece, &mut previous_trailing_ms) {
        return;
      }
    }
    if !more {
      break;
    }
  }
  if let Some(piece) = cutter.finish()
    && !hand_on(piece, &mut previous_trailing_ms)
  {
    return;
  }
  send(Decoded::End {
    duration_ms: recording::millis(decoded, rate),
  });
}

/// The speech model on this computer, in a child process kept warm for the
/// whole recording, as dictation runs it.
#[cfg(dictation)]
struct LocalWorker {
  process: LocalProcess,
}

#[cfg(not(dictation))]
struct LocalWorker;

#[cfg(dictation)]
impl LocalWorker {
  fn start(workers: &LocalWorkers) -> std::io::Result<Self> {
    use std::process::{Command, Stdio};
    let (process, ()) = workers.start(|| {
      let mut process = Command::new(std::env::current_exe()?);
      process
        .arg(crate::dictation_worker::WORKER_ARG)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
      // A console window must not flash up for a background process.
      #[cfg(target_os = "windows")]
      std::os::windows::process::CommandExt::creation_flags(&mut process, 0x0800_0000);
      #[cfg(target_os = "windows")]
      crate::dictation_gpu::configure_worker(
        &mut process,
        crate::dictation_gpu::backend(),
      );
      Ok((process.spawn()?, ()))
    })?;
    Ok(Self { process })
  }

  fn transcribe(
    &mut self,
    model: &Path,
    samples: &[f32],
    run: crate::dictation_worker::Run<'_>,
  ) -> std::io::Result<Option<String>> {
    let reply = self.process.ask(model, samples, run)?;
    Ok(match reply.response {
      crate::dictation_worker::Response::Text(text) => Some(text),
      crate::dictation_worker::Response::Failed => None,
    })
  }
}

/// One piece through the speech model on this computer.
#[cfg(dictation)]
fn local_text(
  worker: &Mutex<Option<LocalWorker>>,
  workers: &LocalWorkers,
  model: &Path,
  samples: &[f32],
  run: crate::dictation_worker::Run<'_>,
  speech: bool,
) -> Result<String, Failure> {
  if !speech {
    return Ok(String::new());
  }
  // Pieces run one at a time, so the warm worker is taken out of its slot
  // for the request and put back when it still answers.
  let warm = worker.lock().unwrap_or_else(PoisonError::into_inner).take();
  let mut running = match warm {
    Some(running) => running,
    None => LocalWorker::start(workers).map_err(|_error| Failure::Local)?,
  };
  let text = match running.transcribe(model, samples, run) {
    Ok(Some(text)) => Ok(text.trim().to_string()),
    Ok(None) => Err(Failure::Local),
    // A worker that stopped answering is dropped, and the next piece starts
    // another.
    Err(_error) => return Err(Failure::Local),
  };
  *worker.lock().unwrap_or_else(PoisonError::into_inner) = Some(running);
  text
}

#[cfg(not(dictation))]
fn local_text(
  _worker: &Mutex<Option<LocalWorker>>,
  _workers: &LocalWorkers,
  _model: &Path,
  _samples: &[f32],
  _run: crate::dictation_worker::Run<'_>,
  _speech: bool,
) -> Result<String, Failure> {
  Err(Failure::ModelMissing)
}

/// Copies the transcript, as the window lays it out.
#[tauri::command]
pub fn transcribe_copy_text(window: Window, text: String) -> Result<(), String> {
  require_window(&window)?;
  if text.trim().is_empty() || text.len() > MAX_SAVED_TEXT_BYTES {
    return Err("the transcript is empty or too large to copy".to_string());
  }
  crate::clipboard::write_plain_text(text)
}

/// Copies text with its formatting: the plain text and the same text as
/// HTML, which word processors and mail clients paste with headings, bold
/// and lists.
#[tauri::command]
pub fn transcribe_copy_rich(
  window: Window,
  text: String,
  html: String,
) -> Result<(), String> {
  require_window(&window)?;
  if text.trim().is_empty()
    || text.len() > MAX_SAVED_TEXT_BYTES
    || html.len() > 2 * MAX_SAVED_TEXT_BYTES
  {
    return Err("the text is empty or too large to copy".to_string());
  }
  crate::clipboard::write_text_and_html(text, html)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanUpRequest {
  job: u64,
  transcript: String,
  previous_text: Option<String>,
  style: Option<crate::dictation_cleanup::CleanupStyle>,
  translate_to: Option<String>,
}

/// Cleans up one part of the transcript with the organization's AI model,
/// only for the account the recording started for.
#[tauri::command]
pub async fn transcribe_clean_up(
  app: AppHandle,
  window: Window,
  state: State<'_, TranscribeState>,
  request: CleanUpRequest,
) -> Result<crate::recording_cleanup::CleanedPart, String> {
  require_window(&window)?;
  require_available(&app)?;
  let account = state
    .update(|inner| inner.result_account.clone())
    .filter(|(job, _)| *job == request.job)
    .map(|(_, account)| account)
    .ok_or_else(|| "this transcript is no longer shown".to_string())?;
  crate::recording_cleanup::clean_up(
    &app,
    &account,
    &request.transcript,
    request.previous_text.as_deref(),
    request.style,
    request.translate_to.as_deref(),
  )
  .await
}

/// The kind of text file a transcript is saved as.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SavedFormat {
  #[default]
  Text,
  Markdown,
}

impl SavedFormat {
  fn filter(self) -> (&'static str, &'static [&'static str]) {
    match self {
      Self::Text => ("Text", &["txt"]),
      Self::Markdown => ("Markdown", &["md"]),
    }
  }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveTextRequest {
  text: String,
  file_name: String,
  #[serde(default)]
  format: SavedFormat,
}

impl Inner {
  fn unsaved_recording(&self, job: u64, namespace: &str) -> Option<&Path> {
    let (owner_job, owner) = self.result_account.as_ref()?;
    if self.job.is_some()
      || !self.window_open
      || self.finished
      || self.has_transcript
      || *owner_job != job
      || owner != namespace
    {
      return None;
    }
    self.live_audio.as_deref()
  }
}

const SAVE_FAILED: &str = "the recording could not be saved";

/// Keep the session's file on cancellation or any failed write. A switch
/// while the dialog is open or while copying invalidates this choice.
fn save_recording(
  source: &Path,
  destination: Option<&crate::local_store::PickedSavePath>,
  authorize: &crate::local_store::PublishGuard<'_>,
) -> Result<bool, String> {
  let Some(destination) = destination else {
    return Ok(false);
  };
  authorize(&|| Ok(())).map_err(|_error| SAVE_FAILED.to_string())?;
  let mut audio =
    crate::local_store::open_private(crate::local_store::OpenMode::Read, source)
      .map_err(|_error| SAVE_FAILED.to_string())?;
  crate::local_store::stream_user_picked_atomic(
    destination,
    |file| {
      std::io::copy(&mut audio, file)?;
      Ok(())
    },
    authorize,
  )
  .map_err(|_error| SAVE_FAILED.to_string())?;
  Ok(true)
}

/// Save only the current window's failed live recording. Neither path
/// comes from the window and the recording never goes through IPC.
#[tauri::command]
pub async fn transcribe_save_recording(
  app: AppHandle,
  window: Window,
  job: u64,
) -> Result<bool, String> {
  require_window(&window)?;
  let binding = app
    .state::<crate::feature_gate::FeatureGates>()
    .local_binding()
    .ok_or(SAVE_FAILED)?;
  let source = app
    .state::<TranscribeState>()
    .update(|inner| {
      inner
        .unsaved_recording(job, &binding.1)
        .map(Path::to_path_buf)
    })
    .ok_or(SAVE_FAILED)?;
  let suggested = chrono::Local::now()
    .format("%Y-%m-%d %H-%M-%S.wav")
    .to_string();
  let dialog = app
    .dialog()
    .file()
    .set_parent(&window)
    .set_file_name(&suggested)
    .add_filter("WAV", &["wav"]);
  let destination = crate::local_store::pick_save_path(dialog)
    .await
    .map_err(|_error| SAVE_FAILED.to_string())?;
  tauri::async_runtime::spawn_blocking(move || {
    save_recording(&source, destination.as_ref(), &|publish| {
      let refused = || std::io::Error::from(std::io::ErrorKind::Interrupted);
      app
        .state::<crate::feature_gate::FeatureGates>()
        .with_access_at(
          crate::feature_gate::DesktopFeature::Dictation,
          chrono::Utc::now(),
          |_access, current| {
            if current.as_ref() != Some(&binding) {
              return Err(refused());
            }
            app.state::<TranscribeState>().update(|inner| {
              if inner.unsaved_recording(job, &binding.1) != Some(source.as_path()) {
                return Err(refused());
              }
              publish()
            })
          },
        )
        .ok_or_else(refused)?
    })
  })
  .await
  .map_err(|_error| SAVE_FAILED.to_string())?
}

/// Saves the transcript where the user picks; `false` when they cancel.
#[tauri::command]
pub async fn transcribe_save_text(
  app: AppHandle,
  window: Window,
  request: SaveTextRequest,
) -> Result<bool, String> {
  require_window(&window)?;
  if request.text.trim().is_empty() || request.text.len() > MAX_SAVED_TEXT_BYTES {
    return Err("the transcript is empty or too large to save".to_string());
  }
  let suggested = safe_file_name(&request.file_name);
  let mut dialog = app
    .dialog()
    .file()
    .set_file_name(&suggested)
    .add_filter(request.format.filter().0, request.format.filter().1);
  if let Some(parent) = app.get_webview_window(TRANSCRIBE_WINDOW_LABEL) {
    dialog = dialog.set_parent(&parent);
  }
  let Some(destination) = crate::local_store::pick_save_path(dialog)
    .await
    .map_err(|_unusable| "the chosen place has no path".to_string())?
  else {
    return Ok(false);
  };
  let bytes = request.text.into_bytes();
  tauri::async_runtime::spawn_blocking(move || {
    crate::local_store::write_user_picked_atomic(&destination, &bytes)
  })
  .await
  .map_err(|error| format!("the transcript could not be saved: {error}"))?
  .map_err(|error| format!("the transcript could not be saved: {error}"))?;
  Ok(true)
}

/// A file name the window suggested, without path separators or characters
/// file systems refuse.
fn safe_file_name(name: &str) -> String {
  let cleaned = name
    .chars()
    .filter(|character| !character.is_control())
    .map(|character| match character {
      '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
      other => other,
    })
    .take(MAX_TITLE_CHARS)
    .collect::<String>();
  let cleaned = cleaned.trim().trim_start_matches('.').trim();
  if cleaned.is_empty() {
    "Transcript.txt".to_string()
  } else {
    cleaned.to_string()
  }
}

#[tauri::command]
pub async fn transcribe_search_matters(
  app: AppHandle,
  window: Window,
  query: String,
) -> Result<Vec<crate::time_entry_submit::Matter>, String> {
  require_window(&window)?;
  require_available(&app)?;
  if query.len() > MAX_QUERY_BYTES {
    return Err("the search is too long".to_string());
  }
  let account = crate::dictation_cleanup::dictation_account(&app).await?;
  let matters = crate::time_entry_submit::search_matters(&account, &query).await;
  drop(account);
  matters
}

/// Opens the window, from the tray, the Settings window or the clipboard
/// window.
#[tauri::command]
pub fn transcribe_open(
  app: AppHandle,
  window: tauri::WebviewWindow,
) -> Result<(), String> {
  require_available(&app)?;
  crate::clipboard_window::hand_off(&window);
  crate::transcribe_window::show(&app);
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  #[cfg(dictation)]
  #[test]
  fn a_live_job_keeps_its_wav_on_every_failure_and_on_partial_success() {
    let source = std::env::temp_dir().join(format!("{}.wav", uuid::Uuid::new_v4()));
    let mut inner = Inner {
      window_open: true,
      result_account: Some((7, "owner".into())),
      ..Inner::default()
    };
    for failure in [
      Failure::Cloud,
      Failure::Local,
      Failure::ModelMissing,
      Failure::Unreadable,
      Failure::TooLong,
    ] {
      crate::local_store::write_test_fixture(&source, b"RIFF").unwrap();
      assert!(matches!(
        inner.finish_live(7, Err(failure), Some(TempLiveAudio(Some(source.clone())))),
        Finished::Failed {
          recording: true,
          ..
        }
      ));
      assert_eq!(inner.unsaved_recording(7, "owner"), Some(source.as_path()));
      assert!(inner.unsaved_recording(8, "owner").is_none());
      assert!(inner.unsaved_recording(7, "another").is_none());
      inner.window_open = false;
      assert!(inner.unsaved_recording(7, "owner").is_none());
      inner.window_open = true;
      assert!(matches!(
        inner.finish_live(7, Err(Failure::Cloud), None),
        Finished::Failed {
          recording: false,
          ..
        }
      ));
      assert!(!source.exists());
    }
    crate::local_store::write_test_fixture(&source, b"RIFF").unwrap();
    assert!(matches!(
      inner.finish_live(7, Ok(1000), Some(TempLiveAudio(Some(source.clone())))),
      Finished::Done { .. }
    ));
    assert_eq!(inner.live_audio.as_deref(), Some(source.as_path()));
    assert!(inner.unsaved_recording(7, "owner").is_none());
    inner.clear();
    assert!(!source.exists());
  }

  #[test]
  fn recording_save_keeps_the_source_through_cancel_write_error_and_account_change() {
    use crate::local_store::PickedSavePath;
    let folder = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    crate::local_store::create_private_dir(&folder).unwrap();
    let source = folder.join("source.wav");
    let output = folder.join("copy.wav");
    crate::local_store::write_test_fixture(&source, b"RIFF audio").unwrap();
    let destination = PickedSavePath::for_test(output.clone());
    let missing = PickedSavePath::for_test(folder.join("missing").join("copy.wav"));
    assert_eq!(
      save_recording(&source, None, &|publish| publish()),
      Ok(false)
    );
    assert!(save_recording(&source, Some(&missing), &|publish| publish()).is_err());
    assert!(
      save_recording(&source, Some(&destination), &|_| Err(
        std::io::ErrorKind::Interrupted.into()
      ))
      .is_err()
    );
    let current = std::cell::Cell::new(true);
    assert!(
      save_recording(
        &source,
        Some(&destination),
        &|publish| if current.replace(false) {
          publish()
        } else {
          Err(std::io::ErrorKind::Interrupted.into())
        }
      )
      .is_err()
    );
    assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 1);
    assert_eq!(
      save_recording(&source, Some(&destination), &|publish| publish()),
      Ok(true)
    );
    assert_eq!(std::fs::read(&output).unwrap(), b"RIFF audio");
    assert_eq!(std::fs::read(&source).unwrap(), b"RIFF audio");
    std::fs::remove_dir_all(&folder).unwrap();
  }

  #[cfg(dictation)]
  #[test]
  fn blank_live_speech_offers_saving_but_silence_and_short_presses_do_not() {
    for (duration, speech_end, has_text, offer) in [
      (5_000, 0, false, false),
      (999, 999, false, false),
      (5_000, 2_000, true, false),
      (1_000, 1_000, false, true),
    ] {
      let source = std::env::temp_dir().join(format!("{}.wav", uuid::Uuid::new_v4()));
      crate::local_store::write_test_fixture(&source, b"RIFF").unwrap();
      let mut inner = Inner {
        window_open: true,
        job: Some(running(7)),
        result_account: Some((7, "owner".into())),
        has_transcript: has_text,
        ..Inner::default()
      };
      if speech_end > 0 {
        inner.progressed(7, speech_end);
      }
      let result =
        inner.finish_live(7, Ok(duration), Some(TempLiveAudio(Some(source.clone()))));
      assert!(matches!(result, Finished::Done { .. }));
      let event = serde_json::to_value(result).unwrap();
      assert_eq!(event["recording"] == true, offer);
      assert_eq!(inner.unsaved_recording(7, "owner").is_some(), offer);
      assert!(inner.unsaved_recording(7, "another").is_none());
      inner.clear();
      assert!(!source.exists());
    }
  }

  #[cfg(dictation)]
  #[test]
  fn a_live_recording_keeps_what_its_microphone_recorded_before_it_went_away() {
    assert_eq!(LiveEnding::of(true, true), LiveEnding::CutShort);
    assert_eq!(LiveEnding::of(true, false), LiveEnding::Unreadable);
    assert_eq!(LiveEnding::of(false, true), LiveEnding::Complete);
    assert_eq!(LiveEnding::of(false, false), LiveEnding::Complete);
  }

  #[test]
  fn suggested_file_names_never_name_another_folder() {
    assert_eq!(safe_file_name("Memo to file.txt"), "Memo to file.txt");
    assert_eq!(safe_file_name("../../etc/passwd"), "-..-etc-passwd");
    assert_eq!(safe_file_name("a\\b:c*d?.txt"), "a-b-c-d-.txt");
    assert_eq!(safe_file_name("  \u{0}\n "), "Transcript.txt");
    assert_eq!(safe_file_name(".hidden"), "hidden");
  }

  fn chosen(selection: u64) -> Chosen {
    Chosen {
      path: PathBuf::from("Hearing.m4a"),
      format: Format::M4a,
      choice: FileChoice::Ready {
        selection,
        name: "Hearing.m4a".to_string(),
        format: "M4A",
        duration_ms: None,
      },
    }
  }

  #[test]
  fn an_inspection_overtaken_by_a_newer_choice_or_a_clear_is_dropped() {
    let mut inner = Inner::default();
    let first = inner.begin_choice().unwrap();
    let second = inner.begin_choice().unwrap();
    assert!(inner.commit_choice(second, Some(chosen(second))));
    assert!(!inner.commit_choice(first, Some(chosen(first))));
    assert!(inner.startable(second).is_ok());

    let late = inner.begin_choice().unwrap();
    inner.clear();
    assert!(!inner.commit_choice(late, Some(chosen(late))));
    assert!(inner.file.is_none());
  }

  #[test]
  fn a_start_takes_only_the_file_the_window_announced() {
    let mut inner = Inner::default();
    let announced = inner.begin_choice().unwrap();
    assert!(inner.commit_choice(announced, Some(chosen(announced))));
    let newer = inner.begin_choice().unwrap();
    assert!(inner.commit_choice(newer, Some(chosen(newer))));
    assert!(inner.startable(announced).is_err());
    assert!(inner.startable(newer).is_ok());
  }

  fn recording_model(id: &str, account: &str) -> RecordingModel {
    RecordingModel {
      id: id.to_string(),
      display_name: "Scribe v3".to_string(),
      provider: Some("ElevenLabs".to_string()),
      retains_data: true,
      takes_vocabulary: false,
      account: account.to_string(),
    }
  }

  #[test]
  fn a_cloud_start_refuses_an_account_changed_after_the_model_was_shown() {
    // The window reads the model for one account…
    let inner = Inner {
      shown_model: Some((1, recording_model("scribe", "account-a"))),
      ..Inner::default()
    };
    assert!(
      inner
        .acknowledged(Some(1), &recording_model("scribe", "account-a"))
        .is_ok()
    );
    // …and the dictation account is relinked before the start: same model,
    // another account.
    assert!(
      inner
        .acknowledged(Some(1), &recording_model("scribe", "account-b"))
        .is_err()
    );
    assert!(
      inner
        .acknowledged(Some(1), &recording_model("chirp", "account-a"))
        .is_err()
    );
    // A ticket the window was not last shown, or none, is no acknowledgement.
    assert!(
      inner
        .acknowledged(Some(2), &recording_model("scribe", "account-a"))
        .is_err()
    );
    assert!(
      inner
        .acknowledged(None, &recording_model("scribe", "account-a"))
        .is_err()
    );
  }

  #[test]
  fn the_window_names_a_shown_model_by_its_ticket_and_never_sees_the_account() {
    let shown = ShownModel {
      model: recording_model("scribe", "account-a"),
      ticket: 7,
    };
    assert_eq!(
      serde_json::to_value(&shown).unwrap(),
      serde_json::json!({
        "id": "scribe",
        "displayName": "Scribe v3",
        "provider": "ElevenLabs",
        "retainsData": true,
        "ticket": 7
      })
    );
  }

  #[test]
  fn a_transcript_keeps_its_file_until_the_user_asks_for_another() {
    let mut inner = Inner::default();
    let selection = inner.begin_choice().unwrap();
    assert!(inner.commit_choice(selection, Some(chosen(selection))));
    inner.holds_result = true;
    assert!(inner.begin_choice().is_err());
    assert!(inner.startable(selection).is_err());
    inner.clear();
    assert!(inner.begin_choice().is_ok());
  }

  fn running(id: u64) -> Job {
    Job {
      id,
      stop: Arc::new(AtomicBool::new(false)),
      recording_stop: None,
      workers: Arc::new(LocalWorkers::new(Seat::Recording)),
      task: tauri::async_runtime::spawn(async {}),
    }
  }

  #[test]
  fn renewal_keeps_live_and_file_jobs_and_unsaved_audio_in_the_open_window() {
    use crate::account::AccountNotice;
    for file in [None, Some(chosen(1))] {
      let mut inner = Inner {
        window_open: true,
        file,
        job: Some(running(7)),
        ..Inner::default()
      };
      AccountNotice::CredentialRenewed.deliver(|| drop(inner.close_window()));
      assert!(inner.progressed(7, 61_000));
      assert_eq!(inner.transcribed_ms, 61_000);
      assert!(inner.window_open);
      AccountNotice::AccountChanged.deliver(|| drop(inner.close_window()));
      assert!(!inner.window_open);
      assert!(!inner.progressed(7, 62_000));
    }
    let path = std::env::temp_dir().join(format!("{}.wav", uuid::Uuid::new_v4()));
    let mut inner = Inner {
      window_open: true,
      live_audio: Some(path.clone()),
      ..Inner::default()
    };
    AccountNotice::CredentialRenewed.deliver(|| drop(inner.close_window()));
    assert!(inner.window_open);
    assert_eq!(inner.live_audio.take(), Some(path));
  }

  #[test]
  fn the_tray_follows_the_window_from_choice_to_finished_transcript() {
    let mut inner = Inner::default();
    assert_eq!(inner.tray(), None, "no window, no tray item");

    inner.window_open = true;
    assert_eq!(inner.tray(), Some(TrayTranscription::Open));

    let selection = inner.begin_choice().unwrap();
    let forty_minutes = Chosen {
      choice: FileChoice::Ready {
        selection,
        name: "Hearing.m4a".to_string(),
        format: "M4A",
        duration_ms: Some(40 * MS_PER_MINUTE),
      },
      ..chosen(selection)
    };
    assert!(inner.commit_choice(selection, Some(forty_minutes)));
    assert_eq!(inner.tray(), Some(TrayTranscription::Open));

    inner.job = Some(running(7));
    inner.holds_result = true;
    assert!(inner.progressed(7, 12 * MS_PER_MINUTE + 5_000));
    assert_eq!(
      inner.tray(),
      Some(TrayTranscription::Working {
        transcribed_ms: 12 * MS_PER_MINUTE + 5_000,
        duration_ms: Some(40 * MS_PER_MINUTE),
      })
    );

    inner.job = None;
    inner.finished = true;
    assert_eq!(inner.tray(), Some(TrayTranscription::Ready));
    inner.clear();
    assert_eq!(inner.tray(), Some(TrayTranscription::Open));

    inner.window_open = false;
    inner.job = Some(running(8));
    assert_eq!(inner.tray(), None, "a closed window has no tray item");
  }

  #[test]
  fn the_tray_is_rebuilt_once_per_minute_transcribed_never_per_piece() {
    let mut inner = Inner {
      job: Some(running(3)),
      ..Inner::default()
    };
    let rebuilds = (1..=200_u64)
      .filter(|piece| inner.progressed(3, piece * 20_000))
      .count();
    // 200 pieces of 20 s are 66 whole minutes and a bit.
    assert_eq!(rebuilds, 66);
    assert!(
      !inner.progressed(4, 90 * MS_PER_MINUTE),
      "an older job's piece moves nothing"
    );
    assert!(
      !inner.progressed(3, MS_PER_MINUTE),
      "progress never goes back"
    );
    assert!(!whole_minute_passed(59_999, 60_000 - 1));
    assert!(whole_minute_passed(59_999, 60_000));
  }

  #[test]
  fn matter_ids_are_plain_identifiers() {
    assert!(valid_id("0198c5e2-7c1f-7a6e-9a3b-2f4d5e6f7a8b").is_ok());
    assert!(valid_id("a/b").is_err());
    assert!(valid_id(&"a".repeat(201)).is_err());
  }

  #[test]
  fn a_refused_choice_keeps_its_number() {
    let (format, choice) = inspect(Path::new("no-such-folder/Memo.m4a"), 7);
    assert!(format.is_none());
    assert_eq!(
      choice,
      FileChoice::Refused {
        selection: 7,
        name: "Memo.m4a".to_string(),
        reason: Refused::Unreadable,
      }
    );
  }

  #[test]
  fn the_window_reads_choices_and_outcomes_by_name() {
    let refused = FileChoice::Refused {
      selection: 3,
      name: "Memo.ds2".to_string(),
      reason: Refused::Dictaphone,
    };
    assert_eq!(
      serde_json::to_value(&refused).unwrap(),
      serde_json::json!({ "status": "refused", "selection": 3, "name": "Memo.ds2", "reason": "dictaphone" })
    );
    let ready = FileChoice::Ready {
      selection: 4,
      name: "Hearing.m4a".to_string(),
      format: "M4A",
      duration_ms: Some(1_000),
    };
    assert_eq!(
      serde_json::to_value(&ready).unwrap(),
      serde_json::json!({ "status": "ready", "selection": 4, "name": "Hearing.m4a", "format": "M4A", "durationMs": 1_000 })
    );
    assert_eq!(
      serde_json::to_value(Finished::Done {
        job: 3,
        duration_ms: 5,
        recording: false,
      })
      .unwrap(),
      serde_json::json!({ "outcome": "done", "job": 3, "durationMs": 5, "recording":false })
    );
    assert_eq!(
      serde_json::to_value(Finished::Failed {
        job: 2,
        failure: Failure::TooLong,
        recording: false
      })
      .unwrap(),
      serde_json::json!({ "outcome": "failed", "job": 2, "failure": "tooLong", "recording":false })
    );
  }

  fn meta(index: usize, start_ms: u64, end_ms: u64, speech: bool) -> PieceMeta {
    PieceMeta {
      index,
      start_ms,
      end_ms,
      pause_before_ms: 0,
      speech,
    }
  }

  #[test]
  fn omitted_span_marker_formats_minutes_and_hours() {
    assert_eq!(
      format_omitted_span(0, 30_000),
      "[inaudible / transcription failed 00:00-00:30]"
    );
    assert_eq!(
      format_omitted_span(65_000, 95_000),
      "[inaudible / transcription failed 01:05-01:35]"
    );
    assert_eq!(
      format_omitted_span(3_725_000, 3_755_000),
      "[inaudible / transcription failed 1:02:05-1:02:35]"
    );
  }

  #[test]
  fn partial_transcript_preserves_succeeded_chunks_and_marks_failed_span() {
    let steps = vec![
      Step::from_piece(meta(0, 0, 30_000, true), Ok("Opening remarks.".to_string())),
      Step::from_piece(meta(1, 30_000, 60_000, true), Err(Failure::Cloud)),
      Step::from_piece(
        meta(2, 60_000, 90_000, true),
        Ok("Closing remarks.".to_string()),
      ),
      Step::Other(Decoded::End {
        duration_ms: 90_000,
      }),
    ];
    let mut emitted = Vec::new();
    let result = tauri::async_runtime::block_on(deliver_with(
      9,
      futures_util::stream::iter(steps),
      |text| format!("REWRITTEN:{text}"),
      |piece, _has_text| emitted.push(piece),
    ));
    assert_eq!(result, Ok(90_000));
    assert_eq!(emitted.len(), 3);
    assert_eq!(emitted[0].job, 9);
    assert_eq!(emitted[0].text, "REWRITTEN:Opening remarks.");
    // The omitted-span marker is emitted verbatim without spelling rewrites.
    assert_eq!(
      emitted[1].text,
      "[inaudible / transcription failed 00:30-01:00]"
    );
    assert_eq!(emitted[1].start_ms, 30_000);
    assert_eq!(emitted[1].end_ms, 60_000);
    assert_eq!(emitted[2].text, "REWRITTEN:Closing remarks.");
  }

  #[test]
  fn recording_still_fails_when_every_speech_chunk_fails() {
    let steps = vec![
      Step::from_piece(meta(0, 0, 20_000, false), Ok(String::new())),
      Step::from_piece(meta(1, 20_000, 50_000, true), Err(Failure::Local)),
      Step::from_piece(meta(2, 50_000, 80_000, true), Err(Failure::Cloud)),
      Step::Other(Decoded::End {
        duration_ms: 80_000,
      }),
    ];
    let mut emitted = Vec::new();
    let result = tauri::async_runtime::block_on(deliver_with(
      4,
      futures_util::stream::iter(steps),
      |text| text,
      |piece, _has_text| emitted.push(piece),
    ));
    assert_eq!(result, Err(Failure::Local));
  }

  #[test]
  fn fatal_failure_stops_immediately_while_keeping_earlier_emitted_chunks() {
    let steps = vec![
      Step::from_piece(meta(0, 0, 30_000, true), Ok("First chunk.".to_string())),
      Step::Fatal(Failure::Cloud),
      Step::from_piece(meta(1, 30_000, 60_000, true), Ok("Unreached.".to_string())),
      Step::Other(Decoded::End {
        duration_ms: 60_000,
      }),
    ];
    let mut emitted = Vec::new();
    let result = tauri::async_runtime::block_on(deliver_with(
      5,
      futures_util::stream::iter(steps),
      |text| text,
      |piece, _has_text| emitted.push(piece),
    ));
    assert_eq!(result, Err(Failure::Cloud));
    assert_eq!(emitted.len(), 1);
    assert_eq!(emitted[0].text, "First chunk.");
  }

  #[test]
  fn settings_target_opens_the_requested_view() {
    let general: SettingsTarget = serde_json::from_str("\"general\"").unwrap();
    let microphone: SettingsTarget = serde_json::from_str("\"microphone\"").unwrap();
    assert_eq!(
      general.view(),
      crate::SettingsView::Tab(crate::PreferencesTab::General)
    );
    assert_eq!(microphone.view(), crate::SettingsView::Microphone);
    assert!(serde_json::from_str::<SettingsTarget>("\"other\"").is_err());
  }
}
