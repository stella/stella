//! One thread owns a dictation from key press to inserted text. While it
//! records (the key held, or a dictation locked hands-free) it hands every
//! stretch of speech to a background thread that transcribes it at once;
//! once the key says so, or recording reaches its length limit, it waits
//! for the last stretch, cleans up the joined text once and types it. The
//! key's gesture (`dictation_gesture`) decides what the key did; commands
//! wait in a channel meanwhile, so two dictations never overlap. A
//! hands-free dictation also ends on a stop phrase: once the speaker said
//! one and stayed quiet, as if the key were pressed again.

use std::{
  cell::Cell,
  io,
  path::{Path, PathBuf},
  process::{Command as Process, Stdio},
  sync::{
    Arc, Mutex, MutexGuard,
    atomic::{AtomicBool, Ordering},
    mpsc::{self, Receiver, RecvTimeoutError, Sender},
  },
  thread::{self, JoinHandle},
  time::{Duration, Instant, SystemTime},
};

use cpal::{
  FromSample, SizedSample,
  traits::{DeviceTrait, HostTrait, StreamTrait},
};
use tauri::{AppHandle, Manager};

use crate::{
  clipboard,
  dictation::{self, Command, Failed, Failure, Phase, SpeakerLanguage},
  dictation_audio::{ChannelMixer, level_dbfs, level_dbfs_from},
  dictation_citations,
  dictation_cleanup::{self, CleanedUp},
  dictation_cloud::{self, CaptureAccess, CloudSession, Destination},
  dictation_context::{self, CleanupContext, Sharing},
  dictation_continuation,
  dictation_focus::{self, FocusTarget, Insertion},
  dictation_format::{AppClass, Segment, Stroke},
  dictation_gesture::DictationId,
  dictation_gpu::{self, Attempt as GpuAttempt, Backend as GpuBackend, Settled},
  dictation_hold_key::{Action, GlobeKey, HoldChoice},
  dictation_input,
  dictation_live::{Ended, Live, Transcribe, Transcription},
  dictation_live_input::{LiveInput, Pause},
  dictation_local_cleanup,
  dictation_media::{self, MediaGuard},
  dictation_microphone::{self, Choice, InputDevice},
  dictation_pauses::Segmenter,
  dictation_preview,
  dictation_retype::{LastDictation, LastSource},
  dictation_sounds::{self, Cue},
  dictation_spelling,
  dictation_stall::{FIRST_BUFFER_WITHIN, Flow, Moment, StallWatch},
  dictation_stream_format::{
    self, Candidate, Candidates, Format, Heard, Platform, Sample, SilenceProbe,
  },
  dictation_trace::{
    self, BluetoothOutcome, BluetoothStart, Cleanup, ConnectionKind, InsertionTrace,
    Line, Method, Outcome, Trace,
  },
  dictation_voice_commands::{self, Instructed},
  dictation_worker::{self, LocalProcess, LocalWorkers, Response, Seat},
  dictation_worker_slot::{KeepsWorker, WorkerSlot},
  permissions::PermissionStatus,
};

/// A warm model answers at once but holds about a gigabyte of memory.
const WORKER_IDLE: Duration = Duration::from_secs(300);
/// Pre-warm a cold or idle worker on dictation start so evicted weights reload
/// while the speaker talks instead of after key release.
const PREWARM_IDLE: Duration = Duration::from_secs(60);
/// How often captured audio is checked for a pause while the key is down.
const LISTEN: Duration = Duration::from_millis(100);
const MAX_RECORDING_SECONDS: usize = 600;
/// A shorter hold that heard nothing is a tap, not a dictation that failed.
const MIN_NOTICED_HOLD: Duration = Duration::from_millis(500);
/// Recording goes on after the key comes up, as speakers often let go while
/// still saying the last word: at least this long, so every frame up to the
/// release has arrived,
const TAIL_SHORTEST: Duration = Duration::from_millis(40);
/// until the end of the audio has been quiet this long,
const TAIL_QUIET: Duration = Duration::from_millis(60);
/// and at most this long, while speech goes on.
const TAIL_LONGEST: Duration = Duration::from_millis(600);
/// How often the tail looks at the audio.
const TAIL_POLL: Duration = Duration::from_millis(20);
/// The quiet after a stop phrase that finishes a hands-free dictation: past
/// the pause that cuts a stretch, so the phrase is never mid-sentence.
const STOP_PAUSE: Duration = Duration::from_millis(800);
/// The longest a fresh stream is listened to for a second of audio before it
/// is used as it is: a cold device may take a moment to deliver.
const PROBE_WAIT: Duration = Duration::from_millis(1_500);
/// How often a fresh stream's audio is looked at while it is listened to.
const PROBE_POLL: Duration = Duration::from_millis(10);
/// A reopened stream with nothing but zeros for this long is silent in its
/// format, and the device's next format is tried.
const REOPENED_SILENCE: Duration = Duration::from_secs(1);
/// How often the capture thread forwards the latest loudness reading to the
/// dictation preview visualizer (~30 Hz), only while the preview is visible
/// and listening.
const METER_INTERVAL: Duration = Duration::from_millis(33);
/// How often the capture thread looks whether its stream still delivers when
/// no preview needs a reading.
const WATCH_INTERVAL: Duration = Duration::from_millis(250);
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// The speaker waits on every request, so a busy machine must not starve it.
#[cfg(target_os = "windows")]
const ABOVE_NORMAL_PRIORITY_CLASS: u32 = 0x0000_8000;

pub fn spawn(app: AppHandle) -> Option<Sender<Command>> {
  let (sender, receiver) = mpsc::channel();
  match thread::Builder::new()
    .name("dictation".to_string())
    .spawn(move || run(&app, &receiver))
  {
    Ok(_) => Some(sender),
    Err(error) => {
      tracing::warn!(%error, "dictation thread failed to start");
      None
    }
  }
}

/// A dictation while it records.
struct Active {
  id: DictationId,
  capture: Capture,
  focus: Option<FocusTarget>,
  /// The dictation typed before, when this one may continue it.
  continues: Option<dictation_continuation::Previous>,
  context: CleanupContext,
  trace: Trace,
  /// How often the panel checks for a password field between results.
  password_watch: dictation_preview::PasswordWatch,
  /// When cleanup on this computer was last asked to be ready for the end.
  warmed: Option<Instant>,
  /// Temporary-retention epoch captured at dictation start.
  temporary_epoch: u64,
}

impl Active {
  /// Has cleanup on this computer ready for the end of the dictation, if it
  /// began with cleanup on, is no longer waiting on an access check, and
  /// cleanup is still on.
  fn warm_up(&mut self, app: &AppHandle) {
    if self.capture.cleanup && !self.capture.live.is_pending() {
      self.warmed = Some(Instant::now());
      let identifier = self
        .focus
        .as_ref()
        .and_then(|target| target.identifier.clone());
      dictation_local_cleanup::warm_up(app, identifier);
    }
  }

  /// Moves the press on towards a dictation that began, and begins it the
  /// one time the opening gets there.
  fn open(&mut self, app: &AppHandle, event: OpeningEvent) {
    let before = self.capture.opening;
    let rec = &self.capture.recorder;
    let step = {
      let tape = lock(&rec.tape);
      let elapsed = tape
        .stream_started
        .map_or(Duration::ZERO, |at| at.elapsed());
      let step = open_step(
        before,
        event,
        &tape,
        rec.limit,
        self.capture.keying,
        elapsed,
        CUE_TIMING,
        self.capture.media_started,
      );
      drop(tape);
      step
    };
    self.capture.opening = step.after;
    if self.capture.bluetooth_start.is_none() {
      self.capture.bluetooth_start = step.bt_start;
    }
    if step.notify_sound_heard {
      dictation_preview::sound_heard(app, self.id, &self.capture.cancelled);
    }
    match step.action {
      StartAction::SoundAndMedia => self.sound_start(app, true),
      StartAction::MediaOnly => self.sound_start(app, false),
      StartAction::None => {}
    }
  }

  /// Once the dictation began: the start sound when wanted (unless retired),
  /// then whatever the speaker chose for other sound, after the start sound so
  /// it is heard in full.
  fn sound_start(&mut self, app: &AppHandle, with_cue: bool) {
    let delay = if with_cue && dictation::sounds_enabled(app) {
      self.capture.sounded = true;
      dictation_sounds::play(Cue::Start);
      dictation_sounds::CUE_LENGTH
    } else {
      Duration::ZERO
    };
    self.capture.media_started = true;
    let (choice, speakers_only) = dictation::while_dictating(app);
    self.capture.media = dictation_media::begin(choice, speakers_only, delay);
  }
}

/// When the start sound may open its output.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CueTiming {
  /// As soon as the press is a dictation.
  AtHold,
  /// Once the microphone also delivered its first audio. On macOS an
  /// output opened while a cold input starts (a Bluetooth headset that
  /// switches profile above all) holds back the input's first audio, and
  /// with it the speaker's first word.
  AfterFirstAudio,
}

const CUE_TIMING: CueTiming = if cfg!(target_os = "macos") {
  CueTiming::AfterFirstAudio
} else {
  CueTiming::AtHold
};

/// How often a dictation that waits for the microphone's first audio
/// looks for it, so the start sound follows close behind.
const FIRST_AUDIO_POLL: Duration = Duration::from_millis(10);
/// Poll step while `finish()` waits for an in-flight access check after key
/// release, so Escape, sign-out, or quit interrupts it promptly.
const ACCESS_WAIT_POLL_STEP: Duration = Duration::from_millis(5);
/// Bluetooth chunks below this still count as profile-switch silence (~-86 dBFS).
const BLUETOOTH_FIRST_AUDIO_DBFS: f32 = -70.0;
/// Maximum wait for Bluetooth sound before playing the start cue anyway.
const BLUETOOTH_FIRST_AUDIO_CAP: Duration = Duration::from_millis(2_500);

/// How far a press came towards a dictation that began.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Opening {
  /// The key is down, not long enough yet to be a dictation.
  Pressed,
  /// A dictation whose start sound waits for the microphone's first audio.
  AwaitingAudio,
  /// The dictation began: the start sound played when wanted, and other
  /// sound was dealt with.
  Begun,
  /// Retired before it could sound (paused, ended, or no-sound warning shown):
  /// never plays a late or second start sound after resume.
  Retired,
}

/// What moves an opening on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OpeningEvent {
  /// The press became a dictation: held long enough, or locked.
  HoldReached,
  /// A tick looked at the microphone.
  Listened,
}

/// Whether the microphone delivered any audio yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FirstAudio {
  Pending,
  Arrived,
}

/// The opening after `event`. Only a press that became a dictation
/// begins, and with [`CueTiming::AfterFirstAudio`] only once the
/// microphone delivered audio too; a dictation that began stays begun.
const fn next_opening(
  opening: Opening,
  event: OpeningEvent,
  audio: FirstAudio,
  timing: CueTiming,
) -> Opening {
  match (opening, event) {
    (Opening::Begun, _) => Opening::Begun,
    (Opening::Retired, _) => Opening::Retired,
    (Opening::Pressed, OpeningEvent::Listened) => Opening::Pressed,
    (Opening::Pressed, OpeningEvent::HoldReached) | (Opening::AwaitingAudio, _) => {
      match (timing, audio) {
        (CueTiming::AtHold, _) | (CueTiming::AfterFirstAudio, FirstAudio::Arrived) => {
          Opening::Begun
        }
        (CueTiming::AfterFirstAudio, FirstAudio::Pending) => Opening::AwaitingAudio,
      }
    }
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StartAction {
  None,
  SoundAndMedia,
  MediaOnly,
}

const fn start_action(
  before: Opening,
  after: Opening,
  keying: Keying,
  ended: bool,
  media_started: bool,
) -> StartAction {
  match (before, after) {
    (Opening::Pressed | Opening::AwaitingAudio, Opening::Begun) => {
      StartAction::SoundAndMedia
    }
    (_, Opening::Retired)
      if !media_started
        && !ended
        && matches!(keying, Keying::Held | Keying::Locked) =>
    {
      StartAction::MediaOnly
    }
    _ => StartAction::None,
  }
}

fn opening_from_tape(
  opening: Opening,
  event: OpeningEvent,
  tape: &Tape,
  limit: usize,
  keying: Keying,
  elapsed: Duration,
  timing: CueTiming,
) -> (Opening, Option<BluetoothStart>) {
  let bt = tape.input.as_ref().is_some_and(|i| i.bluetooth);
  let delivered = tape.taken + tape.samples.len() > 0;
  if timing != CueTiming::AfterFirstAudio || !bt {
    let audio = if delivered {
      FirstAudio::Arrived
    } else {
      FirstAudio::Pending
    };
    return (next_opening(opening, event, audio, timing), None);
  }
  if matches!(opening, Opening::Begun | Opening::Retired) {
    return (opening, None);
  }
  if opening == Opening::Pressed && event == OpeningEvent::Listened {
    return (Opening::Pressed, None);
  }
  let record = |outcome| {
    Some(BluetoothStart {
      waited_ms: elapsed.as_millis(),
      outcome,
      silence_dbfs: tape.silence_dbfs.map(|db| db.round() as i32),
    })
  };
  if !matches!(keying, Keying::Held | Keying::Locked)
    || capture_end(tape, limit).is_some()
    || tape.no_sound_warned
  {
    return (Opening::Retired, record(BluetoothOutcome::Retired));
  }
  let capped = tape.stream_signal && elapsed >= BLUETOOTH_FIRST_AUDIO_CAP;
  let audio = if delivered && (tape.audible || capped) {
    FirstAudio::Arrived
  } else {
    FirstAudio::Pending
  };
  let after = next_opening(opening, event, audio, timing);
  let start = (after == Opening::Begun).then(|| {
    let outcome = if !tape.audible && capped {
      BluetoothOutcome::Cap
    } else {
      BluetoothOutcome::Sound
    };
    BluetoothStart {
      waited_ms: elapsed.as_millis(),
      outcome,
      silence_dbfs: tape.silence_dbfs.map(|db| db.round() as i32),
    }
  });
  (after, start)
}

/// Result of advancing `Opening` under `tape`'s lock: keeps the start cue
/// (`action`, which follows `timing`) separate from whether the microphone
/// actually hears real sound (`notify_sound_heard`, which always requires
/// [`stream_hearing_sound`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct OpenStep {
  after: Opening,
  bt_start: Option<BluetoothStart>,
  action: StartAction,
  notify_sound_heard: bool,
}

#[expect(
  clippy::too_many_arguments,
  reason = "pure step mirroring Active::open under one tape lock"
)]
fn open_step(
  before: Opening,
  event: OpeningEvent,
  tape: &Tape,
  limit: usize,
  keying: Keying,
  elapsed: Duration,
  timing: CueTiming,
  media_started: bool,
) -> OpenStep {
  let ended = capture_end(tape, limit).is_some();
  let (after, bt_start) =
    opening_from_tape(before, event, tape, limit, keying, elapsed, timing);
  let action = start_action(before, after, keying, ended, media_started);
  let notify_sound_heard =
    action == StartAction::SoundAndMedia && stream_hearing_sound(tape, elapsed);
  OpenStep {
    after,
    bt_start,
    action,
    notify_sound_heard,
  }
}

/// Whether the current stream has delivered real sound yet: for Bluetooth,
/// matches [`opening_from_tape`] (audible sound or the profile-switch cap
/// after non-zero signal); for every other microphone, `stream_signal`.
fn stream_hearing_sound(tape: &Tape, elapsed: Duration) -> bool {
  let bt = tape.input.as_ref().is_some_and(|i| i.bluetooth);
  if bt {
    let delivered = tape.taken + tape.samples.len() > 0;
    let capped = tape.stream_signal && elapsed >= BLUETOOTH_FIRST_AUDIO_CAP;
    delivered && (tape.audible || capped)
  } else {
    tape.stream_signal
  }
}

/// Preview state for whether the active microphone stream has delivered real
/// sound yet, kept in step with [`opening_from_tape`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamSoundState {
  /// New recording still inside `SOUND_WAIT_GRACE` with no real sound yet.
  Awaiting,
  /// Grace elapsed (or switched/resumed) with no real sound yet: calm row shown.
  Revealed,
  /// First real sound arrived on this stream: live listening strip shown.
  Heard,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamSoundAction {
  RevealWait,
  SoundHeard,
}

impl StreamSoundState {
  fn step(
    &mut self,
    heard: bool,
    elapsed: Duration,
    grace: Duration,
  ) -> Option<StreamSoundAction> {
    match *self {
      Self::Awaiting => {
        if heard {
          *self = Self::Heard;
          Some(StreamSoundAction::SoundHeard)
        } else if elapsed >= grace {
          *self = Self::Revealed;
          Some(StreamSoundAction::RevealWait)
        } else {
          None
        }
      }
      Self::Revealed => {
        if heard {
          *self = Self::Heard;
          Some(StreamSoundAction::SoundHeard)
        } else {
          None
        }
      }
      Self::Heard => None,
    }
  }
}

/// How long the dictation thread waits for a command before it ticks.
const fn listen_every(opening: Opening) -> Duration {
  match opening {
    Opening::AwaitingAudio => FIRST_AUDIO_POLL,
    Opening::Pressed | Opening::Begun | Opening::Retired => LISTEN,
  }
}

/// While a background access check is still running beside the open
/// microphone, tick at [`FIRST_AUDIO_POLL`] so its answer starts
/// transcription promptly without blocking key commands.
const fn engine_wait(opening: Opening, access_pending: bool) -> Duration {
  if access_pending {
    FIRST_AUDIO_POLL
  } else {
    listen_every(opening)
  }
}

/// What a dictation that did not fail came to.
enum Delivered {
  Inserted {
    method: Method,
    /// The microphone stopped while the key was down. The speaker is
    /// told even when everything heard before it stopped went through.
    cut_short: Option<Failed>,
  },
  /// No words to type.
  Empty,
  Cancelled,
}

/// Why recording stopped and the dictation is transcribed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ending {
  /// The key said so: released after a hold, or pressed while locked.
  Key,
  /// Recording cannot go on: it reached its length limit, or the
  /// microphone went away.
  Capture(CaptureEnd),
  /// A hands-free dictation's last words were a stop phrase.
  StopPhrase,
  /// stella AI failed permanently during recording with no local model.
  CloudFailed,
}

/// Whether the speaker holds the key or locked the dictation hands-free.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Keying {
  Held,
  Locked,
  Pausing,
  Paused,
  Resuming,
}

/// Desired pause/resume state queued while a transition is already in flight.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PauseRequest {
  Pause,
  Resume,
}

/// Applies a Pause or Resume click to `(keying, pending)`. The last click wins
/// while a transition is already in flight.
fn apply_pause_action(
  keying: &mut Keying,
  pending: &mut Option<PauseRequest>,
  action: Action,
) -> Option<CaptureSignal> {
  match (*keying, action) {
    (Keying::Locked, Action::Pause) => {
      *keying = Keying::Pausing;
      *pending = None;
      Some(CaptureSignal::Pause)
    }
    (Keying::Paused, Action::Resume) => {
      *keying = Keying::Resuming;
      *pending = None;
      Some(CaptureSignal::Resume)
    }
    (Keying::Resuming, Action::Pause) => {
      *pending = Some(PauseRequest::Pause);
      None
    }
    (Keying::Resuming, Action::Resume) => {
      *pending = None;
      None
    }
    (Keying::Pausing, Action::Resume) => {
      *pending = Some(PauseRequest::Resume);
      None
    }
    (Keying::Pausing, Action::Pause) => {
      *pending = None;
      None
    }
    _ => None,
  }
}

/// Retires a pending Bluetooth start-cue wait when a pause starts, whether
/// directly in `act()` or from a queued `pending_pause` in `tick()`.
fn retire_opening_on_pause(
  signal: &CaptureSignal,
  opening: &mut Opening,
  bluetooth_start: &mut Option<BluetoothStart>,
  tape: &Shared,
  timing: CueTiming,
) {
  if matches!(signal, CaptureSignal::Pause)
    && timing == CueTiming::AfterFirstAudio
    && *opening == Opening::AwaitingAudio
  {
    let tape = lock(tape);
    if tape.input.as_ref().is_some_and(|i| i.bluetooth) {
      *opening = Opening::Retired;
      bluetooth_start
        .get_or_insert_with(|| tape.bluetooth_summary(BluetoothOutcome::Retired));
    }
  }
}

/// Summary of a Bluetooth recording that ended while still awaiting audio.
fn bluetooth_ended_from_tape(
  opening: Opening,
  tape: &Tape,
  timing: CueTiming,
) -> Option<BluetoothStart> {
  if timing != CueTiming::AfterFirstAudio || opening != Opening::AwaitingAudio {
    return None;
  }
  tape
    .input
    .as_ref()
    .is_some_and(|i| i.bluetooth)
    .then(|| tape.bluetooth_summary(BluetoothOutcome::Ended))
}

/// Advances `keying` on a recording tick once the capture thread finishes a
/// pause or resume, firing any queued request so the last click wins, and
/// retires any pending Bluetooth start-cue wait when a queued pause begins.
fn advance_pause_and_opening(
  keying: &mut Keying,
  pending: &mut Option<PauseRequest>,
  tape_paused: bool,
  opening: &mut Opening,
  bluetooth_start: &mut Option<BluetoothStart>,
  tape: &Shared,
  timing: CueTiming,
) -> (Option<CaptureSignal>, Option<bool>) {
  let (signal, preview_paused) = advance_pause_state(keying, pending, tape_paused);
  if let Some(signal) = signal.as_ref() {
    retire_opening_on_pause(signal, opening, bluetooth_start, tape, timing);
  }
  (signal, preview_paused)
}

/// Advances `keying` on a recording tick once the capture thread finishes a
/// pause or resume, firing any queued request so the last click wins.
/// Returns `(signal_to_send, preview_paused_update)`.
fn advance_pause_state(
  keying: &mut Keying,
  pending: &mut Option<PauseRequest>,
  tape_paused: bool,
) -> (Option<CaptureSignal>, Option<bool>) {
  match *keying {
    Keying::Pausing if tape_paused => {
      if pending.take() == Some(PauseRequest::Resume) {
        *keying = Keying::Resuming;
        (Some(CaptureSignal::Resume), None)
      } else {
        *keying = Keying::Paused;
        (None, Some(true))
      }
    }
    Keying::Resuming if !tape_paused => {
      if pending.take() == Some(PauseRequest::Pause) {
        *keying = Keying::Pausing;
        (Some(CaptureSignal::Pause), None)
      } else {
        *keying = Keying::Locked;
        (None, None)
      }
    }
    _ => (None, None),
  }
}

/// What a tick of a dictation listening for a stop phrase does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StopStep {
  /// Nothing: held, nothing listened for, or not quiet long enough.
  Wait,
  /// Ask whether the text so far ends with a stop phrase.
  Ask,
  /// It did at the last answer, with nothing new recorded since.
  Finish,
}

/// What a tick of a dictation knows about its stop phrases.
#[derive(Debug, Clone, Copy)]
struct StopSignals {
  keying: Keying,
  /// Whether any stop phrase is listened for.
  listening: bool,
  /// How long the audio has been quiet at its end.
  quiet: Duration,
  /// Whether the background thread answered that the text ends with one,
  /// with no stretch queued since.
  heard: bool,
  /// Whether speech since the last cut is still held, without text.
  speech_held: bool,
}

/// Only a hands-free dictation listens, so a held key never loses words
/// the speaker chose to say before letting go; and only once the speaker
/// stayed quiet, so a phrase that goes on is no stop.
const fn stop_step(signals: StopSignals) -> StopStep {
  let StopSignals {
    keying,
    listening,
    quiet,
    heard,
    speech_held,
  } = signals;
  match keying {
    Keying::Held | Keying::Pausing | Keying::Paused | Keying::Resuming => {
      StopStep::Wait
    }
    Keying::Locked if !listening || quiet.as_nanos() < STOP_PAUSE.as_nanos() => {
      StopStep::Wait
    }
    Keying::Locked if heard && !speech_held => StopStep::Finish,
    Keying::Locked => StopStep::Ask,
  }
}

/// Flushes any held pre-pause speech as an earlier stretch and advances the
/// stop-phrase boundary on resume; a no-op when no stop phrases are listened for.
fn resume_stop_phrases<T: crate::dictation_live::Transcribe + Send + 'static>(
  segmenter: &mut Segmenter,
  live: &mut Live<T>,
  listening: bool,
) {
  if !listening {
    return;
  }
  if let Some(rest) = segmenter.cut_for_resume() {
    live.send_rest(rest);
  }
  live.resume();
}

/// Evaluates stop-phrase progress on a recording tick, draining any stale
/// answer while paused.
fn check_stop_phrase<T: crate::dictation_live::Transcribe + Send + 'static>(
  segmenter: &mut Segmenter,
  live: &mut Live<T>,
  keying: Keying,
  listening: bool,
  recorded: Duration,
) -> bool {
  // Drain any outstanding answer even when paused. The next stream must
  // not act on a stop phrase heard before the microphone closed.
  let step = stop_step(StopSignals {
    keying,
    listening,
    quiet: segmenter.quiet_for(),
    heard: live.stop_heard(),
    speech_held: segmenter.holds_speech(),
  });
  match step {
    StopStep::Wait => false,
    StopStep::Ask => {
      if let Some(stretch) = segmenter.cut_at_pause() {
        live.send(stretch);
      }
      live.pause(recorded);
      false
    }
    StopStep::Finish => true,
  }
}

/// The speech worker between dictations, and the way to end it from outside
/// the thread that uses it.
struct LocalSpeech {
  slot: WorkerSlot<Engines>,
  workers: Arc<LocalWorkers>,
}

fn run(app: &AppHandle, commands: &Receiver<Command>) {
  let mut worker = LocalSpeech {
    slot: WorkerSlot::Absent,
    workers: Arc::new(LocalWorkers::new(Seat::Dictation)),
  };
  let mut active: Option<Active> = None;
  loop {
    let wait = active.as_ref().map_or(WORKER_IDLE, |current| {
      engine_wait(current.capture.opening, current.capture.live.is_pending())
    });
    if !step_engine_event(
      commands.recv_timeout(wait),
      &mut active,
      &mut worker,
      |active| active.id,
      |worker, active, end| match end {
        RecordingEnd::Complete(ending) => complete(app, active, worker, ending),
        RecordingEnd::Cancel => cancel(app, active, worker),
      },
      |_worker, id| dictation::ended_without_key(app, id),
      |worker, active, id, action, account| match active.take() {
        Some(current) if current.id == id => act(app, current, action, worker),
        None if action == Action::UnrecordedTap => {
          dictation_preview::show_hint(app, id);
          None
        }
        None if action == Action::Start => press(app, id, account, worker),
        Some(current) if action == Action::Start => {
          // The key's gesture is the one source of what the key did: a
          // dictation it no longer knows goes.
          tracing::warn!("dictation started while another was recording");
          end_recording(app, &mut Some(current), worker, RecordingEnd::Cancel);
          press(app, id, account, worker)
        }
        // An action for a dictation that already ended.
        other => other,
      },
      |_worker, active, id, device| {
        if let Some(recording) = active.as_ref().filter(|recording| {
          recording.id == id
            && matches!(recording.capture.keying, Keying::Held | Keying::Locked)
        }) {
          lock(&recording.capture.recorder.tape).switch = Some((id, device));
        } else {
          dictation_preview::switched(
            app,
            id,
            Err(dictation_preview::SwitchFailure::Microphone),
          );
        }
      },
      |_worker, active, focus, generation| {
        // A dictation recording now has the keyboard to itself.
        if active.is_none() {
          retype(app, focus.as_ref(), generation);
        }
      },
      |worker, active| match active.take() {
        Some(current) => tick(app, current, worker),
        None => {
          worker.slot.unload();
          None
        }
      },
    ) {
      break;
    }
  }
  // A load still running for a cancelled dictation ends too: dictation
  // turned on again waits for it.
  worker.workers.kill();
}

/// Processes one command or timeout event for the engine loop, routing
/// `Command::Discard` and `RecvTimeoutError::Disconnected` through
/// `end_recording_with`. Returns `false` when the command channel closed.
#[expect(
  clippy::too_many_arguments,
  reason = "engine event dispatch shares one testable loop step without a one-off trait"
)]
fn step_engine_event<A, C>(
  event: Result<Command, RecvTimeoutError>,
  active: &mut Option<A>,
  ctx: &mut C,
  id_of: impl Fn(&A) -> DictationId,
  run_end: impl FnOnce(&mut C, A, RecordingEnd),
  ended_without_key: impl FnOnce(&mut C, DictationId),
  on_key: impl FnOnce(
    &mut C,
    &mut Option<A>,
    DictationId,
    Action,
    Option<crate::dictation_ai::Binding>,
  ) -> Option<A>,
  on_switch: impl FnOnce(&mut C, &mut Option<A>, DictationId, Option<String>),
  on_retype: impl FnOnce(&mut C, &mut Option<A>, Option<FocusTarget>, Option<u64>),
  on_timeout: impl FnOnce(&mut C, &mut Option<A>) -> Option<A>,
) -> bool {
  match event {
    Ok(Command::Key(id, action, account)) => {
      *active = on_key(ctx, active, id, action, account);
      true
    }
    Ok(Command::SwitchMicrophone(id, device)) => {
      on_switch(ctx, active, id, device);
      true
    }
    Ok(Command::Retype { focus, generation }) => {
      on_retype(ctx, active, focus, generation);
      true
    }
    Ok(Command::Discard) => {
      if let Some(active_val) = active.take() {
        let id = id_of(&active_val);
        run_end(ctx, active_val, RecordingEnd::Cancel);
        ended_without_key(ctx, id);
      }
      true
    }
    Err(RecvTimeoutError::Timeout) => {
      *active = on_timeout(ctx, active);
      true
    }
    Err(RecvTimeoutError::Disconnected) => {
      if let Some(active_val) = active.take() {
        let id = id_of(&active_val);
        run_end(ctx, active_val, RecordingEnd::Cancel);
        ended_without_key(ctx, id);
      }
      false
    }
  }
}

/// Maps key actions that end an active recording to their [`RecordingEnd`].
const fn action_recording_end(action: Action) -> Option<RecordingEnd> {
  match action {
    Action::Finish => Some(RecordingEnd::Complete(Ending::Key)),
    Action::Cancel | Action::Discard | Action::SingleTap => Some(RecordingEnd::Cancel),
    Action::Start
    | Action::UnrecordedTap
    | Action::Confirm
    | Action::Lock
    | Action::Pause
    | Action::Resume
    | Action::AskCancel
    | Action::KeepRecording => None,
  }
}

/// Starts dictation `id`; `None` when it cannot record, and then the key's
/// gesture is told it ended.
fn press(
  app: &AppHandle,
  id: DictationId,
  account: Option<crate::dictation_ai::Binding>,
  worker: &mut LocalSpeech,
) -> Option<Active> {
  let trace = Trace::pressed();
  // Read first, closest to the press.
  let continues = dictation_continuation::at_press();
  // Any temporary in-memory dictation from a prior refusal ends on the next start.
  dictation::drop_temporary_last(app);
  let temporary_epoch = dictation::temporary_epoch(app);
  // The microphone belongs to the dictation, not to a test of it.
  dictation_microphone::stop_test(app);
  // Read before capture starts: the microphone never opens for a password
  // field that already has focus.
  let focus = dictation_focus::current(app);
  if dictation_focus::in_password_field(focus.as_ref()) {
    dictation::report_failure(app, Failure::PasswordField);
    dictation::ended_without_key(app, id);
    end(
      app,
      &trace,
      Outcome::Failed(Failure::PasswordField.into()),
      None,
    );
    return None;
  }
  let model = dictation::start_recording(app);
  match begin(app, id, model, focus.as_ref(), account, worker) {
    Ok(capture) => {
      dictation::clear_failure(app);
      dictation_preview::start(app, focus.as_ref(), id);
      // Read once recording runs, so it never delays capture; the context
      // is where the speaker pressed the shortcut.
      let context = dictation_context::read(focus.as_ref(), capture.sharing);
      Some(Active {
        id,
        capture,
        focus,
        continues,
        context,
        trace,
        password_watch: dictation_preview::PasswordWatch::default(),
        warmed: None,
        temporary_epoch,
      })
    }
    Err(failure) => {
      let device = (failure == Failure::Microphone)
        .then(|| default_input().map(|device| device.name))
        .flatten();
      dictation::report_input_failure(app, failure, device);
      dictation::set_phase(app, Phase::Idle);
      dictation::ended_without_key(app, id);
      end(app, &trace, Outcome::Failed(failure.into()), None);
      None
    }
  }
}

/// What the key did to the dictation recording now; `None` once it ended.
fn act(
  app: &AppHandle,
  mut active: Active,
  action: Action,
  worker: &mut LocalSpeech,
) -> Option<Active> {
  match action {
    // A repeated start of this dictation.
    Action::Start | Action::UnrecordedTap => Some(active),
    Action::Confirm => {
      active.open(app, OpeningEvent::HoldReached);
      active.warm_up(app);
      Some(active)
    }
    Action::Lock => {
      active.open(app, OpeningEvent::HoldReached);
      active.capture.keying = Keying::Locked;
      active.warm_up(app);
      dictation_preview::lock(app, dictation::finish_key(app), active.id);
      Some(active)
    }
    Action::Pause | Action::Resume => {
      let capture = &mut active.capture;
      let previous = capture.keying;
      let Some(signal) =
        apply_pause_action(&mut capture.keying, &mut capture.pending_pause, action)
      else {
        return Some(active);
      };
      if capture.keying != Keying::Resuming {
        retire_opening_on_pause(
          &signal,
          &mut capture.opening,
          &mut capture.bluetooth_start,
          &capture.recorder.tape,
          CUE_TIMING,
        );
      }
      // Before the owner can open the microphone, never after.
      let stop_tx = capture.recorder.stop.0.clone();
      if !dispatch_pause_signal(
        capture.keying,
        signal,
        || capture.on_resume(),
        || dictation_preview::paused(app, false),
        |signal| stop_tx.send(signal).is_ok(),
      ) {
        capture.keying = previous;
        lock(&capture.recorder.tape).lost = true;
      }
      Some(active)
    }
    Action::AskCancel => {
      dictation_preview::ask_cancel(app);
      Some(active)
    }
    Action::KeepRecording => {
      dictation_preview::keep_recording(app);
      Some(active)
    }
    Action::Finish | Action::Cancel | Action::Discard | Action::SingleTap => {
      let id = active.id;
      let mut slot = Some(active);
      let ended = finish_key_action(&mut slot, action, |slot, end| {
        end_recording(app, slot, worker, end);
      });
      if ended && action == Action::SingleTap {
        dictation_preview::show_hint(app, id);
      }
      slot
    }
  }
}

/// Shared refusal cleanup for `tick()` and unit tests: marks `cancelled`
/// before dropping the recorder (`StopOnDrop`), logs `Line::Start` once,
/// recovers the worker slot, and reports the refusal.
#[expect(
  clippy::too_many_arguments,
  reason = "keeps the tick refusal teardown testable without a one-off wrapper"
)]
fn refuse_pending_in_tick_with<R, M, S>(
  cancelled: &AtomicBool,
  recorder: R,
  media: M,
  setup: Option<S>,
  failure: Failure,
  recover_setup: impl FnOnce(S),
  log_start_once: impl FnOnce(&R),
  clear_active_cancelled: impl FnOnce(),
  report_failure: impl FnOnce(Failure),
  finish_ui: impl FnOnce(Failure),
) {
  cancelled.store(true, Ordering::SeqCst);
  if let Some(setup) = setup {
    recover_setup(setup);
  }
  log_start_once(&recorder);
  clear_active_cancelled();
  drop(recorder);
  drop(media);
  report_failure(failure);
  finish_ui(failure);
}

/// Polls `live` on a `tick()` and runs the real refusal teardown when the
/// background access check refused without a local model.
#[expect(
  clippy::too_many_arguments,
  reason = "keeps the tick access poll + refusal teardown testable without a one-off wrapper"
)]
fn poll_tick_access_with<T, S, R, M>(
  live: LiveGate<T, S>,
  cancelled: &AtomicBool,
  recorder: R,
  media: M,
  start_live: impl FnOnce(S, Destination) -> Result<Live<T>, Failure>,
  recover_setup: impl FnOnce(S),
  log_start_once: impl FnOnce(&R),
  clear_active_cancelled: impl FnOnce(),
  report_failure: impl FnOnce(Failure),
  finish_ui: impl FnOnce(Failure),
) -> Option<(LiveGate<T, S>, R, M)>
where
  T: Transcribe + Send + 'static,
{
  match live.poll_access(cancelled, start_live) {
    Ok(live) => Some((live, recorder, media)),
    Err((failure, setup)) => {
      refuse_pending_in_tick_with(
        cancelled,
        recorder,
        media,
        setup,
        failure,
        recover_setup,
        log_start_once,
        clear_active_cancelled,
        report_failure,
        finish_ui,
      );
      None
    }
  }
}

/// Dispatches a pause/resume signal to the capture thread. Used by both
/// `act()` and `tick()` so the ordering rule exists in one place: on resume,
/// `on_resume_capture` (draining the pre-pause tape and advancing the
/// stop-phrase boundary) and `on_preview_resuming` always run BEFORE the
/// signal can wake the capture thread to open the microphone.
fn dispatch_pause_signal(
  keying: Keying,
  signal: CaptureSignal,
  on_resume_capture: impl FnOnce(),
  on_preview_resuming: impl FnOnce(),
  send_signal: impl FnOnce(CaptureSignal) -> bool,
) -> bool {
  if keying == Keying::Resuming {
    on_resume_capture();
    on_preview_resuming();
  }
  send_signal(signal)
}

/// A tick while recording: the audio so far goes on to transcription, and a
/// recording that cannot go on is transcribed now.
fn tick(
  app: &AppHandle,
  mut active: Active,
  worker: &mut LocalSpeech,
) -> Option<Active> {
  // Poll any in-flight access check before draining audio or starting cues:
  // on refusal without a local model, stop recording and drop buffered audio.
  let was_pending = active.capture.live.is_pending();
  let id = active.id;
  let mic_ready_at = active.capture.mic_ready_at;
  let (live, recorder, media) = poll_tick_access_with(
    active.capture.live,
    &active.capture.cancelled,
    active.capture.recorder,
    active.capture.media,
    PendingLive::start_resolved,
    |setup| worker.slot = setup.worker,
    |recorder| {
      log_start(
        &active.trace,
        mic_ready_at,
        recorder.first_buffer_at(),
        recorder.first_sound_at(),
        recorder.connection_kind(),
      );
    },
    || dictation::clear_active_cancelled(app, &active.capture.cancelled),
    |failure| dictation::report_input_failure(app, failure, None),
    |failure| {
      dictation::set_phase(app, Phase::Idle);
      dictation::ended_without_key(app, id);
      end(app, &active.trace, Outcome::Failed(failure.into()), None);
    },
  )?;
  active.capture.live = live;
  active.capture.recorder = recorder;
  active.capture.media = media;
  if was_pending
    && !active.capture.live.is_pending()
    && active.capture.opening != Opening::Pressed
    && active.warmed.is_none()
  {
    active.warm_up(app);
  }
  // Read pause state before draining the tape: once `pause.is_on()` is true
  // the capture thread has already dropped the microphone, so `listen()`
  // drains the complete pre-pause tail before any resume snapshot.
  let tape_paused = lock(&active.capture.recorder.tape).pause.is_on();
  active.open(app, OpeningEvent::Listened);
  active.capture.listen();
  if let Some(Fallback { missing, using }) = active.capture.recorder.take_fallback() {
    dictation::report_missing_microphone(app, &missing, using);
  }
  if active
    .warmed
    .is_some_and(|warmed| warmed.elapsed() >= dictation_local_cleanup::REFRESH)
  {
    active.warm_up(app);
  }
  let ending = match &active.capture.live {
    LiveGate::Running(live) => tick_ending(active.capture.recorder.ended(), live),
    LiveGate::Pending { .. } => active.capture.recorder.ended().map(Ending::Capture),
  };
  if let Some(ending) = ending {
    let mut slot = Some(active);
    finish_tick_ending(&mut slot, Some(ending), |slot, end| {
      end_recording(app, slot, worker, end);
    });
    return slot;
  }
  // Only announce a pause once the owner has dropped the microphone.
  let capture = &mut active.capture;
  let (signal, preview_paused) = advance_pause_and_opening(
    &mut capture.keying,
    &mut capture.pending_pause,
    tape_paused,
    &mut capture.opening,
    &mut capture.bluetooth_start,
    &capture.recorder.tape,
    CUE_TIMING,
  );
  if let Some(paused) = preview_paused {
    dictation_preview::paused(app, paused);
  }
  if let Some(signal) = signal {
    let stop_tx = capture.recorder.stop.0.clone();
    if !dispatch_pause_signal(
      capture.keying,
      signal,
      || capture.on_resume(),
      || dictation_preview::resuming(app),
      |signal| stop_tx.send(signal).is_ok(),
    ) {
      lock(&capture.recorder.tape).lost = true;
    }
  }
  if active.capture.stop_phrase_heard() {
    let mut slot = Some(active);
    finish_tick_ending(&mut slot, Some(Ending::StopPhrase), |slot, end| {
      end_recording(app, slot, worker, end);
    });
    return slot;
  }
  // Between transcription results too: a password field that takes focus
  // while the panel shows hides it at once.
  if active.password_watch.due(dictation_preview::showing(app))
    && focused_on_password(app, active.focus.as_ref())
  {
    dictation_preview::block(app);
  }
  Some(active)
}

struct StopRecordingHooks<
  SetPhase,
  ReleaseTrace,
  ReleasePreview,
  RunTail,
  CloseRecorder,
  RestoreMedia,
  PlayStop,
> {
  set_phase: SetPhase,
  release_trace: ReleaseTrace,
  release_preview: ReleasePreview,
  run_tail: RunTail,
  close_recorder: CloseRecorder,
  restore_media: RestoreMedia,
  play_stop: PlayStop,
}

/// Shared stop-recording transition between `complete()` and `finish()`:
/// leaves recording immediately, skips the key-release tail for non-key endings
/// (including `Ending::CloudFailed`), closes the microphone, restores media,
/// and plays `Cue::Stop` when `sounded` is true.
fn stop_recording_for_finish<S, R>(
  state: S,
  ending: Ending,
  keying: Keying,
  sounded: bool,
  hooks: StopRecordingHooks<
    impl FnOnce(Phase),
    impl FnOnce(&mut S),
    impl FnOnce(),
    impl FnOnce(&mut S),
    impl FnOnce(S) -> R,
    impl FnOnce(&mut R),
    impl FnOnce(Cue),
  >,
) -> R {
  let mut state = state;
  (hooks.set_phase)(Phase::Transcribing);
  (hooks.release_trace)(&mut state);
  (hooks.release_preview)();
  // Only a key lets go while the speaker may still say the last word.
  if ending == Ending::Key && matches!(keying, Keying::Locked | Keying::Held) {
    (hooks.run_tail)(&mut state);
  }
  let mut stopped = (hooks.close_recorder)(state);
  // Recording stopped: other sound comes back, before the stop sound.
  (hooks.restore_media)(&mut stopped);
  // Only once the microphone is closed, so the transcript cannot hear it.
  if sounded {
    (hooks.play_stop)(Cue::Stop);
  }
  stopped
}

/// Stops recording, transcribes and types the dictation.
fn complete(app: &AppHandle, active: Active, worker: &mut LocalSpeech, ending: Ending) {
  let Active {
    capture,
    focus,
    continues,
    context,
    trace,
    temporary_epoch,
    ..
  } = active;
  let keying = capture.keying;
  let sounded = capture.sounded;
  let (device, stopped_capture, trace, _media) = stop_recording_for_finish(
    (capture, trace),
    ending,
    keying,
    sounded,
    StopRecordingHooks {
      set_phase: |phase| dictation::set_phase(app, phase),
      release_trace: |(_, trace): &mut (Capture, Trace)| {
        let _ = trace.release();
      },
      release_preview: || dictation_preview::release(app),
      run_tail: |(capture, trace): &mut (Capture, Trace)| {
        let released = Instant::now();
        record_tail(
          trace.held(),
          || {
            capture.listen();
            capture.segmenter.quiet_tail()
          },
          || released.elapsed(),
          thread::sleep,
        );
      },
      close_recorder: |(capture, trace): (Capture, Trace)| {
        let device = capture.recorder.device_now();
        let channels = capture.recorder.channels;
        let rate = capture.recorder.rate;
        let bluetooth_start = capture
          .bluetooth_start
          .or_else(|| capture.recorder.bluetooth_ended(capture.opening));
        let finished = capture.recorder.finish();
        let stopped = StoppedCapture {
          finished,
          channels,
          rate,
          recorded: capture.recorded,
          mic_ready_at: capture.mic_ready_at,
          bluetooth_start,
          mixer: capture.mixer,
          segmenter: capture.segmenter,
          live: capture.live,
          cancelled: capture.cancelled,
          language: capture.language,
          cleanup: capture.cleanup,
          stop_phrases: capture.stop_phrases,
          account: capture.account,
          custom_words: capture.custom_words,
        };
        (device, stopped, trace, capture.media)
      },
      restore_media: |(_, _, _, media): &mut (_, _, _, Option<MediaGuard>)| {
        drop(media.take());
      },
      play_stop: dictation_sounds::play,
    },
  );
  let mut moved = None;
  let finish_result = finish(
    app,
    stopped_capture,
    Delivery {
      focus: focus.as_ref(),
      continues: continues.as_ref(),
      context: &context,
      trace: &trace,
      ending,
      temporary_epoch,
    },
    worker,
    &mut moved,
  );
  let outcome = apply_complete_outcome(
    ending,
    finish_result,
    |failed| dictation::report_input_failure(app, failed, device.clone()),
    |failed, retype_generation| {
      dictation::report_input_failure_with_retype(
        app,
        failed,
        device.clone(),
        retype_generation,
      )
    },
    || crate::dictation_notice::on_cloud_partial(app),
    || crate::dictation_notice::on_length_limit(app),
  );
  dictation::set_phase(app, Phase::Idle);
  end(app, &trace, outcome, moved);
}

fn apply_complete_outcome(
  ending: Ending,
  finish_result: Result<Delivered, DeliveryFailure>,
  on_cut_short: impl FnOnce(Failed),
  on_failure: impl FnOnce(Failed, Option<u64>),
  on_cloud_partial: impl FnOnce(),
  on_length_limit: impl FnOnce(),
) -> Outcome {
  let mut cloud_partial = false;
  let outcome = match finish_result {
    Ok(Delivered::Inserted { method, cut_short }) => {
      if let Some(failed) = cut_short {
        on_cut_short(failed);
        if failed.failure == Failure::CloudTranscription {
          cloud_partial = true;
          on_cloud_partial();
        }
      }
      match method {
        Method::Typed(_) => Outcome::Typed,
        Method::Pasted { .. } => Outcome::Pasted,
        Method::Refused => unreachable!("a successful insertion has a method"),
      }
    }
    Ok(Delivered::Empty) => Outcome::Empty,
    Ok(Delivered::Cancelled) => Outcome::Cancelled,
    Err(DeliveryFailure {
      failed,
      retype_generation,
    }) => {
      on_failure(failed, retype_generation);
      Outcome::Failed(failed)
    }
  };
  // Told after the text, which matters more; a lost microphone is told by
  // its own failure.
  if show_length_limit_notice(ending, outcome, cloud_partial) {
    on_length_limit();
  }
  outcome
}

/// Logs startup timing from key press to the microphone running, to the first
/// audio buffer, and to the first real sound (`stream_signal`), with
/// connection kind only (never a device or app name).
fn log_start(
  trace: &Trace,
  mic_ready_at: Instant,
  first_buffer_at: Option<Instant>,
  first_sound_at: Option<Instant>,
  connection: ConnectionKind,
) {
  let pressed = trace.pressed_at();
  Line::Start {
    mic_ready: mic_ready_at.saturating_duration_since(pressed),
    first_buffer: first_buffer_at.map(|at| at.saturating_duration_since(pressed)),
    first_sound: first_sound_at.map(|at| at.saturating_duration_since(pressed)),
    connection,
  }
  .log();
}

/// Logs the hold: how long, how much audio, how many stretches were cut
/// while the key was down, and on fn what the system itself does with that
/// key.
fn log_hold(
  app: &AppHandle,
  held: Duration,
  frames: usize,
  rate: u32,
  stretches: usize,
  bluetooth_start: Option<BluetoothStart>,
) {
  let globe_key = (dictation::hold_key(app) == HoldChoice::Fn).then(GlobeKey::read);
  Line::Hold {
    duration: held,
    audio: Duration::from_secs_f64(frames as f64 / f64::from(rate.max(1))),
    stretches,
    globe_key,
    bluetooth_start,
  }
  .log();
}

enum CancelledLive<T, S> {
  Running(Live<T>),
  Pending(S),
}

/// Shared cancel teardown for `cancel()` and unit tests: marks `cancelled`
/// before dropping the recorder (`StopOnDrop`), logs `Line::Start` and
/// `Line::Hold` once, aborts or discards transcription, and finishes UI state.
fn cancel_capture_with<R, T, S>(
  cancelled: &AtomicBool,
  recorder: R,
  live: LiveGate<T, S>,
  log_start_and_hold: impl FnOnce(&R, usize),
  clear_active_cancelled: impl FnOnce(),
  release_live: impl FnOnce(CancelledLive<T, S>),
  finish_ui: impl FnOnce(),
) where
  T: Transcribe + Send + 'static,
{
  cancelled.store(true, Ordering::SeqCst);
  let stretches = live.stretches_count();
  log_start_and_hold(&recorder, stretches);
  clear_active_cancelled();
  drop(recorder);
  let released = match live {
    LiveGate::Running(live) => CancelledLive::Running(live),
    LiveGate::Pending { check, setup, .. } => {
      drop(check);
      CancelledLive::Pending(setup)
    }
  };
  release_live(released);
  finish_ui();
}

/// Discards a dictation in progress and logs it as cancelled.
fn cancel(app: &AppHandle, active: Active, worker: &mut LocalSpeech) {
  let Active {
    id,
    capture,
    mut trace,
    ..
  } = active;
  let held = trace.release();
  let Capture {
    recorder,
    live,
    cancelled,
    recorded,
    mic_ready_at,
    opening,
    bluetooth_start,
    media,
    ..
  } = capture;
  cancel_capture_with(
    &cancelled,
    recorder,
    live,
    |recorder, stretches| {
      let frames = recorded + recorder.waiting_frames();
      let bluetooth_start =
        bluetooth_start.or_else(|| recorder.bluetooth_ended(opening));
      log_start(
        &trace,
        mic_ready_at,
        recorder.first_buffer_at(),
        recorder.first_sound_at(),
        recorder.connection_kind(),
      );
      log_hold(app, held, frames, recorder.rate, stretches, bluetooth_start);
    },
    || dictation::clear_active_cancelled(app, &cancelled),
    |released| match released {
      CancelledLive::Running(live) => discard(live, worker),
      CancelledLive::Pending(setup) => worker.slot = setup.worker,
    },
    || {
      drop(media);
      dictation::set_phase(app, Phase::Idle);
      dictation_preview::discard(app, id);
      log_end(&trace, Outcome::Cancelled, None);
    },
  );
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RecordingEnd {
  Complete(Ending),
  Cancel,
}

fn end_recording(
  app: &AppHandle,
  active: &mut Option<Active>,
  worker: &mut LocalSpeech,
  end: RecordingEnd,
) {
  end_recording_with(
    active,
    end,
    |a| a.id,
    |a, end| match end {
      RecordingEnd::Complete(ending) => complete(app, a, worker, ending),
      RecordingEnd::Cancel => cancel(app, a, worker),
    },
    |id| dictation::ended_without_key(app, id),
  );
}

fn finish_key_action<A>(
  active: &mut Option<A>,
  action: Action,
  end: impl FnOnce(&mut Option<A>, RecordingEnd),
) -> bool {
  let Some(recording_end) = action_recording_end(action) else {
    return false;
  };
  end(active, recording_end);
  true
}

fn finish_tick_ending<A>(
  active: &mut Option<A>,
  ending: Option<Ending>,
  end: impl FnOnce(&mut Option<A>, RecordingEnd),
) {
  if let Some(ending) = ending {
    end(active, RecordingEnd::Complete(ending));
  }
}

fn end_recording_with<A>(
  active: &mut Option<A>,
  end: RecordingEnd,
  id_of: impl Fn(&A) -> DictationId,
  run: impl FnOnce(A, RecordingEnd),
  ended_without_key: impl FnOnce(DictationId),
) {
  let Some(active) = active.take() else {
    return;
  };
  let id = id_of(&active);
  match end {
    RecordingEnd::Complete(_) => {
      // Tell the gesture first, before transcription blocks.
      ended_without_key(id);
      run(active, end);
    }
    RecordingEnd::Cancel => {
      run(active, end);
      ended_without_key(id);
    }
  }
}

fn tick_ending<T: Transcribe + Send + 'static>(
  capture_ended: Option<CaptureEnd>,
  live: &Live<T>,
) -> Option<Ending> {
  if let Some(ended) = capture_ended {
    return Some(Ending::Capture(ended));
  }
  live.cloud_failed().then_some(Ending::CloudFailed)
}

fn show_length_limit_notice(
  ending: Ending,
  outcome: Outcome,
  cloud_partial: bool,
) -> bool {
  ending == Ending::Capture(CaptureEnd::Full)
    && !cloud_partial
    && !matches!(
      outcome,
      Outcome::Cancelled
        | Outcome::Failed(Failed {
          failure: Failure::PasteUnread
            | Failure::PasteUnreadInsert
            | Failure::PasteReplaced,
          ..
        })
    )
}

/// Keeps `active_cancelled` registered through transcription, AI cleanup,
/// and `wait_for_released_modifiers()` until right before keeping history or
/// sending the first key or paste (or any early return).
struct ClearActiveCancelOnDrop<'a> {
  state: &'a dictation::DictationState,
  cancelled: Arc<AtomicBool>,
}

impl Drop for ClearActiveCancelOnDrop<'_> {
  fn drop(&mut self) {
    self.state.clear_active_cancelled(&self.cancelled);
  }
}

impl ClearActiveCancelOnDrop<'_> {
  /// Clears the registration right before keeping history or sending the first
  /// key or paste and reports whether cancellation was requested up to that moment.
  fn into_cancelled(self) -> bool {
    let cancelled = Arc::clone(&self.cancelled);
    drop(self);
    cancelled.load(Ordering::SeqCst)
  }
}

/// Logs how the dictation ended; whatever the end, the preview goes.
fn end(
  app: &AppHandle,
  trace: &Trace,
  outcome: Outcome,
  moved: Option<dictation_focus::Moved>,
) {
  dictation_preview::end(app);
  log_end(trace, outcome, moved);
}

fn log_end(trace: &Trace, outcome: Outcome, moved: Option<dictation_focus::Moved>) {
  Line::End {
    duration: trace.since_press(),
    outcome,
    moved,
  }
  .log();
}

/// Background access check running beside an open microphone when
/// `AiUse::Unknown`. Dropping it aborts the refresh wait immediately.
struct AccessCheck {
  receiver: Receiver<Result<Destination, Failure>>,
  local_fallback: bool,
  on_drop: Option<Box<dyn FnOnce() + Send>>,
}

impl AccessCheck {
  fn spawn(
    app: AppHandle,
    account: Option<crate::dictation_ai::Binding>,
    local_fallback: bool,
  ) -> Self {
    let (tx, receiver) = mpsc::channel();
    let task = tauri::async_runtime::spawn(async move {
      let gates = app.state::<crate::feature_gate::FeatureGates>();
      let decision =
        dictation_cloud::before_capture(&gates, account.as_ref(), local_fallback).await;
      if tx.send(decision).is_err() {
        tracing::debug!("dictation ended before access check answered");
      }
    });
    Self {
      receiver,
      local_fallback,
      on_drop: Some(Box::new(move || task.abort())),
    }
  }

  #[cfg(test)]
  fn from_receiver(
    receiver: Receiver<Result<Destination, Failure>>,
    local_fallback: bool,
    on_drop: impl FnOnce() + Send + 'static,
  ) -> Self {
    Self {
      receiver,
      local_fallback,
      on_drop: Some(Box::new(on_drop)),
    }
  }

  const fn disconnected_decision(&self) -> Result<Destination, Failure> {
    if self.local_fallback {
      Ok(Destination::Local)
    } else {
      Err(Failure::CloudTranscription)
    }
  }

  fn try_take(&self) -> Option<Result<Destination, Failure>> {
    match self.receiver.try_recv() {
      Ok(decision) => Some(decision),
      Err(mpsc::TryRecvError::Empty) => None,
      Err(mpsc::TryRecvError::Disconnected) => Some(self.disconnected_decision()),
    }
  }

  fn wait_interruptible(
    self,
    cancelled: &AtomicBool,
  ) -> Option<Result<Destination, Failure>> {
    loop {
      if cancelled.load(Ordering::SeqCst) {
        return None;
      }
      match self.receiver.recv_timeout(ACCESS_WAIT_POLL_STEP) {
        Ok(decision) => return Some(decision),
        Err(RecvTimeoutError::Timeout) => {}
        Err(RecvTimeoutError::Disconnected) => {
          return Some(self.disconnected_decision());
        }
      }
    }
  }
}

impl Drop for AccessCheck {
  fn drop(&mut self) {
    if let Some(on_drop) = self.on_drop.take() {
      on_drop();
    }
  }
}

/// Inputs buffered in memory while an `AiUse::Unknown` access check runs
/// beside the open microphone; nothing leaves the computer until it answers.
enum BufferedInput {
  Stretch(Vec<f32>),
  Rest(crate::dictation_pauses::Rest),
  Resume,
}

/// Outcome of resolving a [`LiveGate`] once recording stops in `finish()`.
enum ResolvedLive<T, S> {
  Running(Live<T>),
  Cancelled(S),
  Failed(Failure, Option<S>),
}

/// Either waiting for the access check beside an open microphone, or running
/// live transcription on [`Live`].
enum LiveGate<T, S> {
  Pending {
    check: AccessCheck,
    setup: S,
    buffered: Vec<BufferedInput>,
  },
  Running(Live<T>),
}

impl<T: Transcribe + Send + 'static, S> LiveGate<T, S> {
  const fn is_pending(&self) -> bool {
    matches!(self, Self::Pending { .. })
  }

  fn send(&mut self, stretch: Vec<f32>) {
    match self {
      Self::Pending { buffered, .. } => {
        buffered.push(BufferedInput::Stretch(stretch));
      }
      Self::Running(live) => live.send(stretch),
    }
  }

  fn send_rest(&mut self, rest: crate::dictation_pauses::Rest) {
    match self {
      Self::Pending { buffered, .. } => buffered.push(BufferedInput::Rest(rest)),
      Self::Running(live) => live.send_rest(rest),
    }
  }

  fn resume(&mut self) {
    match self {
      Self::Pending { buffered, .. } => buffered.push(BufferedInput::Resume),
      Self::Running(live) => live.resume(),
    }
  }

  fn stretches_count(&self) -> usize {
    match self {
      Self::Pending { buffered, .. } => buffered
        .iter()
        .filter(|input| matches!(input, BufferedInput::Stretch(_)))
        .count(),
      Self::Running(live) => live.sent(),
    }
  }

  fn replay_into(buffered: Vec<BufferedInput>, live: &mut Live<T>) {
    for event in buffered {
      match event {
        BufferedInput::Stretch(stretch) => live.send(stretch),
        BufferedInput::Rest(rest) => live.send_rest(rest),
        BufferedInput::Resume => live.resume(),
      }
    }
  }

  fn poll_access(
    self,
    cancelled: &AtomicBool,
    start_live: impl FnOnce(S, Destination) -> Result<Live<T>, Failure>,
  ) -> Result<Self, (Failure, Option<S>)> {
    let Self::Pending {
      check,
      setup,
      buffered,
    } = self
    else {
      return Ok(self);
    };
    if cancelled.load(Ordering::SeqCst) {
      return Ok(Self::Pending {
        check,
        setup,
        buffered,
      });
    }
    let Some(decision) = check.try_take() else {
      return Ok(Self::Pending {
        check,
        setup,
        buffered,
      });
    };
    match decision {
      Ok(initial) => {
        if cancelled.load(Ordering::SeqCst) {
          return Ok(Self::Pending {
            check,
            setup,
            buffered,
          });
        }
        let mut live = start_live(setup, initial).map_err(|failure| (failure, None))?;
        Self::replay_into(buffered, &mut live);
        Ok(Self::Running(live))
      }
      Err(failure) => Err((failure, Some(setup))),
    }
  }

  fn resolve_for_finish(
    self,
    cancelled: &AtomicBool,
    start_live: impl FnOnce(S, Destination) -> Result<Live<T>, Failure>,
  ) -> ResolvedLive<T, S> {
    match self {
      Self::Running(live) => ResolvedLive::Running(live),
      Self::Pending {
        check,
        setup,
        buffered,
      } => {
        let Some(decision) = check.wait_interruptible(cancelled) else {
          return ResolvedLive::Cancelled(setup);
        };
        if cancelled.load(Ordering::SeqCst) {
          return ResolvedLive::Cancelled(setup);
        }
        match decision {
          Ok(initial) => match start_live(setup, initial) {
            Ok(mut live) => {
              Self::replay_into(buffered, &mut live);
              ResolvedLive::Running(live)
            }
            Err(failure) => ResolvedLive::Failed(failure, None),
          },
          Err(failure) => ResolvedLive::Failed(failure, Some(setup)),
        }
      }
    }
  }
}

/// Whether [`PendingLive::start`] was entered from an already-known press
/// decision or after a pending background check answered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StartOrigin {
  KnownAtPress,
  ResolvedFromPending,
}

/// Re-checks `FeatureGates` right before starting `Live` so a changed binding,
/// sign-out, or refusal between check and use never starts a cloud session.
/// When access was already known permitted at the press and the same binding
/// and cloud feature still match, `AiUse::Unknown` (cache TTL expiry while
/// opening the microphone) continues as cloud because every upload checks
/// again; a dictation whose access was still pending at the press requires
/// `AiUse::Permitted`.
fn recheck_destination_for_start(
  initial: Destination,
  origin: StartOrigin,
  gates: &crate::feature_gate::FeatureGates,
  binding: Option<&crate::dictation_ai::Binding>,
  local_installed: bool,
) -> Result<Destination, Failure> {
  use crate::feature_gate::AiUse;

  if initial == Destination::Local {
    return Ok(Destination::Local);
  }
  let Some(owner) = binding else {
    return if local_installed {
      Ok(Destination::Local)
    } else {
      Err(Failure::CloudTranscription)
    };
  };
  match gates.dictation_ai(owner, true) {
    Some(AiUse::Permitted) => Ok(Destination::Cloud),
    Some(AiUse::Unknown) if origin == StartOrigin::KnownAtPress => {
      Ok(Destination::Cloud)
    }
    Some(AiUse::Unknown) => {
      if local_installed {
        Ok(Destination::Local)
      } else {
        Err(Failure::CloudTranscription)
      }
    }
    Some(AiUse::ServerUpdate) => {
      if local_installed {
        Ok(Destination::Local)
      } else {
        Err(Failure::ServerUpdate)
      }
    }
    Some(AiUse::Withheld) => {
      if local_installed {
        Ok(Destination::Local)
      } else {
        Err(Failure::AiNotPermitted)
      }
    }
    None => {
      if local_installed {
        Ok(Destination::Local)
      } else {
        Err(match gates.dictation_ai(owner, false) {
          Some(AiUse::ServerUpdate) => Failure::ServerUpdate,
          Some(AiUse::Withheld) => Failure::AiNotPermitted,
          _ => Failure::CloudTranscription,
        })
      }
    }
  }
}

/// Everything needed to start [`Live`] once the access decision is known.
struct PendingLive {
  app: AppHandle,
  focus: Option<FocusTarget>,
  account: Option<crate::dictation_ai::Binding>,
  cloud_model: Option<String>,
  model: Option<PathBuf>,
  language_hint: Option<&'static str>,
  automatic_languages: Vec<&'static str>,
  words: Vec<String>,
  vocabulary: Vec<String>,
  stop_phrases: Vec<String>,
  destination: Destination,
  worker: WorkerSlot<Engines>,
  workers: Arc<LocalWorkers>,
  cancelled: Arc<AtomicBool>,
  rate: u32,
}

impl PendingLive {
  fn start_known(self, initial: Destination) -> Result<Live<Engines>, Failure> {
    self.start_with_origin(initial, StartOrigin::KnownAtPress)
  }

  fn start_resolved(self, initial: Destination) -> Result<Live<Engines>, Failure> {
    self.start_with_origin(initial, StartOrigin::ResolvedFromPending)
  }

  fn start_with_origin(
    self,
    initial: Destination,
    origin: StartOrigin,
  ) -> Result<Live<Engines>, Failure> {
    let local_installed = self.model.is_some();
    let gates = self.app.state::<crate::feature_gate::FeatureGates>();
    let initial = recheck_destination_for_start(
      initial,
      origin,
      &gates,
      self.account.as_ref(),
      local_installed,
    )?;
    let mut cloud = CloudSession::new(
      self.app.clone(),
      self.account,
      self.cloud_model,
      self.language_hint,
      self.words,
    )
    .with_cancelled(Arc::clone(&self.cancelled));
    if initial == Destination::Cloud {
      // Beside recording, so no request waits for the list after the release.
      cloud.look_up_models();
    }
    let engines = Engines {
      cloud,
      worker: self.worker,
      workers: self.workers,
      cancelled: Arc::clone(&self.cancelled),
      model: self.model,
      language: self.language_hint,
      vocabulary: self.vocabulary,
      destination: self.destination,
      preview: PreviewFeed {
        app: self.app,
        focus: self.focus,
      },
    };
    let mut transcription =
      Transcription::new(engines, self.destination, local_installed)
        .with_budget(crate::dictation_live::CloudBudget::shared())
        .with_own_languages(self.automatic_languages, self.language_hint)
        .listening_for(self.stop_phrases);
    if initial != self.destination {
      transcription.use_local_fallback();
    }
    Live::start(transcription, self.rate, Arc::clone(&self.cancelled)).map_err(
      |error| {
        self.cancelled.store(true, Ordering::SeqCst);
        tracing::warn!(%error, "dictation transcription failed to start");
        dictation_cloud::failure(self.destination, local_installed)
      },
    )
  }
}

/// Shared startup ordering for `begin()` and unit tests:
/// local-only model check, input access check, synchronous cached cloud access
/// check, open microphone, then start live transcription or run the `Unknown`
/// access check beside the open microphone.
#[expect(
  clippy::too_many_arguments,
  reason = "keeps the testable startup sequence in one place without a one-off wrapper"
)]
fn begin_capture_with<R, T, S>(
  destination: Destination,
  local_installed: bool,
  request_input_access: impl FnOnce() -> bool,
  check_cloud_access: impl FnOnce() -> Result<CaptureAccess, Failure>,
  open_recorder: impl FnOnce() -> Result<R, Failure>,
  prepare_live: impl FnOnce(&R) -> S,
  start_live: impl FnOnce(S, Destination) -> Result<Live<T>, Failure>,
  spawn_access_check: impl FnOnce() -> AccessCheck,
) -> Result<(R, LiveGate<T, S>), Failure>
where
  T: Transcribe + Send + 'static,
{
  if destination == Destination::Local && !local_installed {
    return Err(Failure::ModelMissing);
  }
  if !request_input_access() {
    return Err(Failure::Accessibility);
  }
  let access = match destination {
    Destination::Local => CaptureAccess::Known(Destination::Local),
    Destination::Cloud => check_cloud_access()?,
  };
  let recorder = open_recorder()?;
  let setup = prepare_live(&recorder);
  let live = match access {
    CaptureAccess::Known(initial) => LiveGate::Running(start_live(setup, initial)?),
    CaptureAccess::Pending => LiveGate::Pending {
      check: spawn_access_check(),
      setup,
      buffered: Vec::new(),
    },
  };
  Ok((recorder, live))
}

/// A dictation while the key is down: audio arrives, and every stretch of
/// speech it completes goes to the background to be transcribed.
struct Capture {
  recorder: Recorder,
  mixer: ChannelMixer,
  segmenter: Segmenter,
  live: LiveGate<Engines, PendingLive>,
  cancelled: Arc<AtomicBool>,
  language: SpeakerLanguage,
  /// Whether the text goes through AI cleanup, and what cleanup may read
  /// besides the kind of app.
  cleanup: bool,
  sharing: Sharing,
  /// Mono samples taken so far, for the local log.
  recorded: usize,
  /// When `Recorder::start_inner` returned with the stream playing.
  mic_ready_at: Instant,
  /// How far the press came towards a dictation that began, and whether
  /// the start sound played then, so the stop sound plays too.
  opening: Opening,
  sounded: bool,
  media_started: bool,
  bluetooth_start: Option<BluetoothStart>,
  /// What was done to other sound; dropping it puts that back.
  media: Option<MediaGuard>,
  keying: Keying,
  /// A pause/resume click received while the previous transition is in flight.
  pending_pause: Option<PauseRequest>,
  /// The phrases that finish the dictation once it is hands-free.
  stop_phrases: Vec<String>,
  /// The account the dictation started for, and its custom words.
  account: Option<crate::dictation_ai::Binding>,
  custom_words: Vec<crate::dictation_words::CustomWord>,
}

fn words_of(custom_words: &[crate::dictation_words::CustomWord]) -> Vec<String> {
  custom_words
    .iter()
    .map(|custom| custom.word.clone())
    .collect()
}

impl Capture {
  fn listen(&mut self) {
    let mono = self.mixer.mix(&self.recorder.take());
    self.recorded += mono.len();
    for stretch in self.segmenter.push(&mono) {
      self.live.send(stretch);
    }
  }

  /// Drains any pre-pause samples on the closed microphone's tape, flushes
  /// held pre-pause speech as an earlier stretch, and advances the stop-phrase
  /// boundary so only post-resume text can finish the dictation.
  fn on_resume(&mut self) {
    self.listen();
    match &mut self.live {
      LiveGate::Running(live) => {
        resume_stop_phrases(&mut self.segmenter, live, !self.stop_phrases.is_empty());
      }
      LiveGate::Pending { .. } => {
        if !self.stop_phrases.is_empty() {
          if let Some(rest) = self.segmenter.cut_for_resume() {
            self.live.send_rest(rest);
          }
          self.live.resume();
        }
      }
    }
  }

  fn recorded_duration(&self) -> Duration {
    Duration::from_secs_f64(self.recorded as f64 / f64::from(self.recorder.rate.max(1)))
  }

  /// Whether a hands-free dictation's last words were a stop phrase and
  /// the speaker stayed quiet since; asks again at each tick of the pause
  /// until the background thread answers.
  fn stop_phrase_heard(&mut self) -> bool {
    let recorded = self.recorded_duration();
    match &mut self.live {
      LiveGate::Running(live) => check_stop_phrase(
        &mut self.segmenter,
        live,
        self.keying,
        !self.stop_phrases.is_empty(),
        recorded,
      ),
      LiveGate::Pending { .. } => false,
    }
  }
}

fn begin(
  app: &AppHandle,
  id: DictationId,
  model: Option<PathBuf>,
  focus: Option<&FocusTarget>,
  account: Option<crate::dictation_ai::Binding>,
  worker: &mut LocalSpeech,
) -> Result<Capture, Failure> {
  // stella AI transcribes without the speech model on this computer.
  let (destination, cloud_model) = dictation::destination(app);
  let local_installed = model.is_some();
  // Keep this binding through every replacement and retry. A missing
  // grant can still use the same local fallback as a refused upload.
  let gates = app.state::<crate::feature_gate::FeatureGates>();
  let account = account.filter(|pressed| gates.dictation_ai(pressed, false).is_some());
  let cancelled = Arc::<AtomicBool>::default();
  let mut mic_ready_at = Instant::now();
  let mut app_settings: Option<(
    dictation::ForApp,
    Vec<String>,
    Vec<crate::dictation_words::CustomWord>,
  )> = None;
  let (recorder, live) = begin_capture_with(
    destination,
    local_installed,
    dictation_input::request_access,
    || dictation_cloud::check_before_capture(&gates, account.as_ref(), local_installed),
    || {
      let recorder = Recorder::start_inner(
        dictation::microphone_choice(),
        Some((app.clone(), id, Arc::clone(&cancelled))),
      )?;
      mic_ready_at = Instant::now();
      Ok(recorder)
    },
    |recorder| {
      if let Some(chosen) = &recorder.missing {
        dictation::report_missing_microphone(app, chosen, recorder.device.clone());
      }
      // The app in front at the press decides cleanup and the language.
      let for_app = dictation::for_app(app, focus);
      let stop_phrases = dictation::stop_phrases(app, &for_app.language.speaker);
      let custom_words = account
        .as_ref()
        .map(|(_, namespace)| crate::dictation_words::custom_words_for(namespace))
        .unwrap_or_default();
      let words = words_of(&custom_words);
      let vocabulary = crate::dictation_words::local_vocabulary(&words);
      let setup = PendingLive {
        app: app.clone(),
        focus: focus.cloned(),
        account: account.clone(),
        cloud_model,
        model,
        language_hint: for_app.language.hint,
        automatic_languages: for_app.language.automatic_languages.clone(),
        words,
        vocabulary,
        stop_phrases: stop_phrases.clone(),
        destination,
        worker: worker.slot.take(),
        workers: Arc::clone(&worker.workers),
        cancelled: Arc::clone(&cancelled),
        rate: recorder.rate,
      };
      app_settings = Some((for_app, stop_phrases, custom_words));
      setup
    },
    PendingLive::start_known,
    || AccessCheck::spawn(app.clone(), account.clone(), local_installed),
  )?;
  let (
    dictation::ForApp {
      cleanup,
      language,
      sharing,
    },
    stop_phrases,
    custom_words,
  ) = app_settings.expect("prepare_live runs once the recorder opens");
  dictation::register_active_cancelled(app, Arc::clone(&cancelled));
  Ok(Capture {
    segmenter: Segmenter::new(recorder.rate),
    mixer: ChannelMixer::new(recorder.channels, recorder.rate),
    recorder,
    live,
    cancelled,
    language,
    cleanup,
    sharing,
    recorded: 0,
    mic_ready_at,
    opening: Opening::Pressed,
    sounded: false,
    media_started: false,
    bluetooth_start: None,
    media: None,
    keying: Keying::Held,
    pending_pause: None,
    stop_phrases,
    account,
    custom_words,
  })
}

/// Where a dictation goes and why recording stopped.
struct Delivery<'a> {
  focus: Option<&'a FocusTarget>,
  /// The dictation typed before, when this one may continue it.
  continues: Option<&'a dictation_continuation::Previous>,
  context: &'a CleanupContext,
  trace: &'a Trace,
  ending: Ending,
  temporary_epoch: u64,
}

struct DeliveryFailure {
  failed: Failed,
  retype_generation: Option<u64>,
}

impl From<Failed> for DeliveryFailure {
  fn from(failed: Failed) -> Self {
    Self {
      failed,
      retype_generation: None,
    }
  }
}

impl From<Failure> for DeliveryFailure {
  fn from(failure: Failure) -> Self {
    Self {
      failed: failure.into(),
      retype_generation: None,
    }
  }
}

struct StoppedCapture {
  finished: Finished,
  channels: usize,
  rate: u32,
  recorded: usize,
  mic_ready_at: Instant,
  bluetooth_start: Option<BluetoothStart>,
  mixer: ChannelMixer,
  segmenter: Segmenter,
  live: LiveGate<Engines, PendingLive>,
  cancelled: Arc<AtomicBool>,
  language: SpeakerLanguage,
  cleanup: bool,
  stop_phrases: Vec<String>,
  account: Option<crate::dictation_ai::Binding>,
  custom_words: Vec<crate::dictation_words::CustomWord>,
}

/// Shared finish sequence for `finish()` and unit tests: logs `Line::Start`
/// and `Line::Hold` once, resolves any pending `LiveGate` (replaying buffered
/// stretches, rests, and resumes in order), feeds final audio last, and runs
/// `finish_interruptible`.
enum FinishGateOutcome<T, S> {
  Done(Ended, T, crate::dictation_live::Tally),
  CancelledLive(crate::dictation_live::CancelledRun<T>),
  CancelledPending(S),
  Failed(Failure, Option<S>),
  Silent(Live<T>),
}

fn finish_live_gate_with<T, S>(
  live: LiveGate<T, S>,
  cancelled: &AtomicBool,
  last: &[f32],
  mixer: &mut ChannelMixer,
  mut segmenter: Segmenter,
  log_start_and_hold: impl FnOnce(usize),
  start_live: impl FnOnce(S, Destination) -> Result<Live<T>, Failure>,
) -> FinishGateOutcome<T, S>
where
  T: Transcribe + Send + 'static,
{
  let stretches = live.stretches_count();
  log_start_and_hold(stretches);
  let mut live = match live.resolve_for_finish(cancelled, start_live) {
    ResolvedLive::Running(live) => live,
    ResolvedLive::Cancelled(setup) => {
      return FinishGateOutcome::CancelledPending(setup);
    }
    ResolvedLive::Failed(failure, setup) => {
      return FinishGateOutcome::Failed(failure, setup);
    }
  };
  for stretch in segmenter.push(&mixer.mix(last)) {
    live.send(stretch);
  }
  let rest = segmenter.finish();
  if !rest.signal {
    return FinishGateOutcome::Silent(live);
  }
  // A soft last word the pause gate heard is transcribed, not judged again.
  live.send_rest(rest);
  match live.finish_interruptible() {
    crate::dictation_live::FinishRun::Done(ended, engines, tally) => {
      FinishGateOutcome::Done(ended, engines, tally)
    }
    crate::dictation_live::FinishRun::Cancelled(returning) => {
      FinishGateOutcome::CancelledLive(returning)
    }
    crate::dictation_live::FinishRun::Panicked => {
      FinishGateOutcome::Failed(Failure::Transcription, None)
    }
  }
}

fn finish(
  app: &AppHandle,
  capture: StoppedCapture,
  delivery: Delivery<'_>,
  worker: &mut LocalSpeech,
  moved: &mut Option<dictation_focus::Moved>,
) -> Result<Delivered, DeliveryFailure> {
  let Delivery {
    focus,
    continues,
    context,
    trace,
    ending,
    temporary_epoch,
  } = delivery;
  let StoppedCapture {
    finished:
      Finished {
        last,
        lost,
        signal,
        first_buffer_at,
        first_sound_at,
        connection,
      },
    channels,
    rate,
    recorded,
    mic_ready_at,
    bluetooth_start,
    mut mixer,
    segmenter,
    live,
    cancelled,
    language,
    cleanup: cleanup_enabled,
    stop_phrases,
    account,
    custom_words,
  } = capture;
  let words = words_of(&custom_words);
  let held = trace.held();
  // Keep `active_cancelled` registered through access resolution, transcription,
  // AI cleanup, and `wait_for_released_modifiers()` until right before the
  // first key or paste.
  let dictation_state = app.state::<dictation::DictationState>();
  let clear_cancel = ClearActiveCancelOnDrop {
    state: dictation_state.inner(),
    cancelled: Arc::clone(&cancelled),
  };
  // Claim Escape while waiting for any pending access check and for the final
  // transcription so pressing Esc interrupts immediately; drop it before AI
  // cleanup so Esc during cleanup keeps its meaning (skip cleanup).
  let escape_claim = dictation::claim_escape_for_cleanup(
    app,
    crate::dictation_cleanup_skip::SkipKeyReport::new(|_key| {}),
  )
  .map(|(claim, skipped)| {
    let cancel_on_esc = Arc::clone(&cancelled);
    tauri::async_runtime::spawn(async move {
      if skipped.await.is_ok() {
        cancel_on_esc.store(true, Ordering::SeqCst);
      }
    });
    claim
  });
  let finish_outcome = finish_live_gate_with(
    live,
    &cancelled,
    &last,
    &mut mixer,
    segmenter,
    |stretches| {
      // Counted once the stream stopped, so the last frames it delivered count.
      log_start(
        trace,
        mic_ready_at,
        first_buffer_at,
        first_sound_at,
        connection,
      );
      log_hold(
        app,
        held,
        recorded + last.len() / channels.max(1),
        rate,
        stretches,
        bluetooth_start,
      );
    },
    PendingLive::start_resolved,
  );
  drop(escape_claim);
  let (ended, engines, tally) = match finish_outcome {
    FinishGateOutcome::Done(ended, engines, tally) => (ended, engines, tally),
    FinishGateOutcome::CancelledLive(returning) => {
      worker.slot = WorkerSlot::Returning(returning);
      return Ok(Delivered::Cancelled);
    }
    FinishGateOutcome::CancelledPending(setup) => {
      worker.slot = setup.worker;
      return Ok(Delivered::Cancelled);
    }
    FinishGateOutcome::Failed(failure, setup) => {
      if let Some(setup) = setup {
        worker.slot = setup.worker;
      }
      return Err(failure.into());
    }
    FinishGateOutcome::Silent(live) => {
      discard(live, worker);
      // A denied input and a silent driver can deliver identical samples.
      // A mix can cancel opposite channels. Only raw zeros mean no input.
      if signal {
        return Err(Failure::NothingHeard.into());
      }
      return Err(silent_failure(crate::permissions::microphone_status()).into());
    }
  };
  // Some stretches went to the speech model on this computer, which takes
  // no custom words.
  let transcribed_here = engines.destination == Destination::Local || tally.fell_back;
  Line::Transcribe {
    duration: trace.since_release(),
    destination: engines.destination,
    model: if engines.destination == Destination::Cloud && !tally.fell_back {
      engines.cloud.model_id().map(str::to_string)
    } else {
      Some(dictation::local_model_id().to_string())
    },
    model_list: engines.cloud.list_read(),
    tally,
  }
  .log();
  worker.slot = engines.worker;
  let (text, partial_failure) = match ended {
    Ended::Text(text) => (text, None),
    Ended::Partial { text, failure } => (text, Some(failure)),
    Ended::Failed(failure) => return Err(failure.into()),
    Ended::Cancelled => return Ok(Delivered::Cancelled),
  };
  let Some((prepared, spoken)) = prepare_transcript(
    &text,
    ending,
    partial_failure.is_some(),
    &stop_phrases,
    &dictation::instruction_phrases(app, &language.speaker),
  ) else {
    if lost {
      return Err(Failure::Microphone.into());
    }
    // Only the stop phrase: the speaker heard what they said.
    if ending == Ending::StopPhrase {
      return Ok(Delivered::Empty);
    }
    // A hold that heard nothing is told unless it was a tap.
    return heard_nothing(held)
      .map(|()| Delivered::Empty)
      .map_err(DeliveryFailure::from);
  };
  let text = prepared.as_str();
  let spoken = spoken.as_deref();
  // The speaker's learned fixes go first, whether cleanup is on or off, so
  // cleanup and the custom words see the words as the speaker writes them.
  let learned = account.as_ref().map_or_else(
    || text.to_string(),
    |(_, namespace)| crate::dictation_learned::apply_for(namespace, text),
  );
  // The forms the speaker says a custom word is misheard as are their own
  // rewrite too, written as the word whether cleanup is on or off.
  let learned = dictation_spelling::rewrite_misheard(&learned, &custom_words);
  let text = learned.as_str();
  // Cleanup spells the custom words itself; without it, the words the speech
  // model here missed are spelled on this computer.
  let respelled;
  let text = if transcribed_here && !cleanup_enabled {
    respelled = dictation_spelling::respell(text, &words);
    respelled.as_str()
  } else {
    text
  };
  // Citations are written in the spoken language whether cleanup is on or
  // off, and cleanup keeps them as written.
  let cited =
    dictation_citations::write(text, dictation::citation_form(app), &language.speaker);
  let text = cited.as_str();
  let mut instruction_sent = false;
  let (cleaned_up, cleanup_took) = dictation_trace::timed(|| {
    if cleanup_enabled {
      let preferences = dictation::cleanup_preferences(app);
      let asked = match spoken
        .map(|spoken| dictation_cleanup::with_spoken_instruction(&preferences, spoken))
      {
        Some(Ok(with_spoken)) => {
          instruction_sent = true;
          with_spoken
        }
        Some(Err(error)) => {
          tracing::info!(error, "spoken cleanup instruction left out");
          preferences
        }
        None => preferences,
      };
      dictation_cleanup::clean_up(
        app,
        text,
        &language.speaker,
        &words,
        context,
        account.as_ref(),
        &asked,
      )
    } else {
      CleanedUp::none(Cleanup::Off)
    }
  });
  let CleanedUp {
    segments: cleaned,
    cleanup,
    sides,
  } = cleaned_up;
  Line::Cleanup {
    duration: cleanup_took,
    cleanup,
    sides,
  }
  .log();
  // Check cancellation before touching clipboard history or delivering text;
  // keep `clear_cancel` registered through `wait_for_released_modifiers()`
  // until right before the first key or paste.
  if cancelled.load(Ordering::SeqCst) {
    return Ok(Delivered::Cancelled);
  }
  let joining = dictation_continuation::Joining {
    previous: continues,
    names: &words,
    language: language.speaker.first().copied().unwrap_or_default(),
  };
  let (delivered, insert_took) = dictation_trace::timed(|| {
    deliver(
      app,
      text,
      cleaned.as_deref(),
      Target {
        focus,
        joining: &joining,
      },
      moved,
      temporary_epoch,
      &cancelled,
      clear_cancel,
    )
  });
  let (result, insertion_trace, kept_in_history, retype_generation) = delivered;
  Line::Insert {
    duration: insert_took,
    trace: insertion_trace,
    kept_in_history,
  }
  .log();
  let result = match result {
    Ok(true) => Ok(()),
    Ok(false) => return Ok(Delivered::Cancelled),
    Err(failed) => Err(failed),
  };
  // Told after the text, which matters more.
  if result.is_ok()
    && spoken.is_some()
    && !instruction_applied(instruction_sent, cleanup)
  {
    crate::dictation_notice::on_instruction_not_applied(app);
  }
  let cut_short = partial_failure.or_else(|| lost.then_some(Failure::Microphone));
  result
    .map(|()| inserted(insertion_trace.method, cut_short, kept_in_history))
    .map_err(|failed| DeliveryFailure {
      failed,
      retype_generation,
    })
}

/// Prepares the raw transcript for delivery: strips the trailing stop phrase
/// when the dictation ended by stop phrase, trims, and splits off a spoken
/// cleanup instruction only when the transcript is complete. Returns `None`
/// when nothing remains after stripping and trimming.
fn prepare_transcript(
  text: &str,
  ending: Ending,
  partial: bool,
  stop_phrases: &[String],
  instruction_phrases: &[String],
) -> Option<(String, Option<String>)> {
  // The stop phrase goes first, so no later pass reads it as text (also on
  // partial text, so a trailing stop phrase is never typed into the document).
  let stripped = match ending {
    Ending::StopPhrase => dictation_voice_commands::strip_trailing(text, stop_phrases),
    Ending::Key | Ending::Capture(_) | Ending::CloudFailed => None,
  };
  let text = stripped.as_deref().unwrap_or(text).trim();
  if text.is_empty() {
    return None;
  }
  // A spoken instruction is split off next, before any pass reads it as
  // text: what follows its phrase is for cleanup, never typed. Skip this
  // on a partial cloud transcript so a cut-off instruction is never applied.
  if partial {
    return Some((text.to_string(), None));
  }
  match dictation_voice_commands::split_instruction(text, instruction_phrases) {
    Some(Instructed { text, instruction }) => Some((text, Some(instruction))),
    None => Some((text.to_string(), None)),
  }
}

/// Whether a spoken instruction reached the typed text: sent with the
/// dictation, and cleanup applied with it.
const fn instruction_applied(sent: bool, cleanup: Cleanup) -> bool {
  sent && matches!(cleanup, Cleanup::Applied)
}

fn inserted(
  method: Method,
  cut_short: Option<Failure>,
  kept_in_history: bool,
) -> Delivered {
  Delivered::Inserted {
    method,
    cut_short: cut_short.map(|failure| Failed {
      failure,
      kept_in_history,
    }),
  }
}

/// Keeps the text and types it: `Ok(true)` when inserted, `Ok(false)` when
/// cancelled right before the first key or paste, or `Err(failed)`.
#[expect(
  clippy::too_many_arguments,
  reason = "keeps delivery and pre-send cancel guard together without adding a one-off wrapper"
)]
fn deliver(
  app: &AppHandle,
  text: &str,
  cleaned: Option<&[Segment]>,
  target: Target<'_>,
  moved: &mut Option<dictation_focus::Moved>,
  temporary_epoch: u64,
  cancelled: &AtomicBool,
  clear_cancel: ClearActiveCancelOnDrop<'_>,
) -> (Result<bool, Failed>, InsertionTrace, bool, Option<u64>) {
  let Target { focus, joining } = target;
  let identifier = focus.and_then(|target| target.identifier.as_deref());
  let plain = dictation_cleanup::typed_text(text, cleaned);
  let mut insertion_trace = InsertionTrace::default();
  let (typed, kept_in_history) = deliver_with(
    || dictation_focus::in_password_field(dictation_focus::current(app).as_ref()),
    |on_ready_to_send| {
      type_into_focus(
        app,
        text,
        cleaned,
        Target { focus, joining },
        &mut insertion_trace,
        moved,
        Some(clear_cancel),
        on_ready_to_send,
      )
    },
    || clipboard::keep_dictation(app, &plain, identifier),
    |history_id| {
      dictation::remember_last(
        app,
        LastDictation {
          source: LastSource::History(history_id),
          transcript: text.to_string(),
          cleaned: cleaned.map(<[Segment]>::to_vec),
        },
      );
    },
  );
  let retype_generation = if !kept_in_history
    && !cancelled.load(Ordering::SeqCst)
    && typed.is_err()
    && !matches!(typed, Err(Failure::PasswordField))
    && insertion_trace.paste_replaced_refused
  {
    dictation::remember_temporary_last(
      app,
      temporary_epoch,
      text.to_string(),
      cleaned.map(<[Segment]>::to_vec),
    )
  } else {
    None
  };
  if let (Ok(Some(typed)), Some(target)) = (&typed, focus) {
    // What went into the field, joined to the dictation before.
    crate::dictation_edits::after_typing(app, typed, target.process_id());
  }
  let result = typed
    .map(|typed| typed.is_some())
    .map_err(|failure| Failed {
      failure,
      kept_in_history,
    });
  (result, insertion_trace, kept_in_history, retype_generation)
}

/// Types the last dictation again into `asked_in`, the app focused when it
/// was asked for, through the same guards as a dictation's typing. A
/// refusal is only logged: nothing new was kept, and the field shows that
/// nothing was typed.
fn retype(app: &AppHandle, asked_in: Option<&FocusTarget>, generation: Option<u64>) {
  let Some(last) = dictation::last_dictation(app) else {
    tracing::info!("dictation retype: no last dictation in clipboard history");
    return;
  };
  if !crate::dictation_retype::matches_retype_generation(&last, generation) {
    tracing::info!("dictation retype: requested generation no longer active");
    return;
  }
  if !dictation_input::request_access() {
    tracing::info!("dictation retype: no Accessibility access");
    return;
  }
  // The app focused when it was asked for is the only one typed into.
  let mut insertion_trace = InsertionTrace::default();
  let mut moved = None;
  let alone = dictation_continuation::Joining {
    previous: None,
    names: &[],
    language: "",
  };
  match type_into_focus(
    app,
    &last.transcript,
    last.cleaned.as_deref(),
    Target {
      focus: asked_in,
      joining: &alone,
    },
    &mut insertion_trace,
    &mut moved,
    None,
    || false,
  ) {
    Ok(_typed) => {
      tracing::info!(method = ?insertion_trace.method, "dictation retype: inserted")
    }
    Err(
      failure @ (Failure::PasteUnread
      | Failure::PasteUnreadInsert
      | Failure::PasteReplaced),
    ) => {
      let still_held = match last.source {
        LastSource::Temporary { generation, .. } => Some(generation),
        LastSource::History(_) => None,
      };
      dictation::report_input_failure_with_retype(
        app,
        Failed {
          failure,
          kept_in_history: matches!(last.source, LastSource::History(_)),
        },
        None,
        still_held,
      );
    }
    Err(failure) => tracing::info!(?failure, "dictation retype: nothing typed"),
  }
}

/// A dictation that recorded sound and produced no words: a failure the
/// speaker is told about, unless the hold was a tap.
fn heard_nothing(held: Duration) -> Result<(), Failed> {
  if held < MIN_NOTICED_HOLD {
    Ok(())
  } else {
    Err(Failure::NothingHeard.into())
  }
}

/// Whether recording may stop `elapsed` after the release, with the end of
/// the audio quiet for `quiet`.
fn tail_over(elapsed: Duration, quiet: Duration) -> bool {
  elapsed >= TAIL_LONGEST || (elapsed >= TAIL_SHORTEST && quiet >= TAIL_QUIET)
}

/// Records on after a hold of `held` until [`tail_over`]: `listen` takes the
/// audio that arrived and says how long its end has been quiet, `elapsed`
/// reads the time since the release and `pause` waits between looks. A tap
/// gets no tail: it is not a dictation, and its sound is better not heard.
fn record_tail(
  held: Duration,
  mut listen: impl FnMut() -> Duration,
  elapsed: impl Fn() -> Duration,
  mut pause: impl FnMut(Duration),
) {
  if held < MIN_NOTICED_HOLD {
    return;
  }
  loop {
    let quiet = listen();
    if tail_over(elapsed(), quiet) {
      return;
    }
    pause(TAIL_POLL);
  }
}

/// Drops a dictation's transcription; its worker comes back once its thread
/// is done with it.
fn discard(live: Live<Engines>, worker: &mut LocalSpeech) {
  worker.slot = WorkerSlot::Returning(live.cancel());
}

/// Where a dictation goes: the app pressed in, and the dictation before
/// that it may continue.
#[derive(Clone, Copy)]
struct Target<'a> {
  focus: Option<&'a FocusTarget>,
  joining: &'a dictation_continuation::Joining<'a>,
}

/// Keeps history and remembers the last dictation exactly once on every
/// non-cancelled, non-password-field exit from delivery: before sending when
/// text is sent, or when sending cannot start (`ShortcutHeld`, `FocusChanged`,
/// `FocusUnconfirmed`). A cancelled dictation or password field before writing
/// never writes; if focus moves or enters a password field while history is
/// being written, nothing is sent and the single history entry stays.
fn deliver_with<T>(
  in_password_field: impl FnOnce() -> bool,
  run_type: impl FnOnce(&mut dyn FnMut() -> bool) -> Result<Option<T>, Failure>,
  keep_history: impl FnOnce() -> Option<String>,
  remember_last: impl FnOnce(String),
) -> (Result<Option<T>, Failure>, bool) {
  if in_password_field() {
    return (Err(Failure::PasswordField), false);
  }
  let mut kept_in_history = false;
  let mut keep = Some((keep_history, remember_last));
  let mut save = || {
    if let Some((keep_history, remember_last)) = keep.take()
      && let Some(history_id) = keep_history()
    {
      kept_in_history = true;
      remember_last(history_id);
      return true;
    }
    false
  };
  let typed = run_type(&mut save);
  if !matches!(typed, Ok(None) | Err(Failure::PasswordField)) {
    save();
  }
  (typed, kept_in_history)
}

/// Checks whether the focused field still allows insertion for `pressed`:
/// refuses password fields, moved focus, and unconfirmed focus.
fn check_focus_with(
  pressed: Option<&FocusTarget>,
  read_focus: impl FnOnce() -> (Option<FocusTarget>, Duration),
  in_password_field: impl FnOnce(Option<&FocusTarget>) -> bool,
  focus_read: &mut Option<Duration>,
  moved: &mut Option<dictation_focus::Moved>,
) -> Result<Option<FocusTarget>, Failure> {
  let (current, read) = read_focus();
  *focus_read = Some(focus_read.map_or(read, |prev| prev + read));
  if in_password_field(current.as_ref()) {
    return Err(Failure::PasswordField);
  }
  if let (Some(pressed), Some(now)) = (pressed, current.as_ref()) {
    *moved = dictation_focus::moved(pressed, now);
  }
  // Transcription and cleanup take a moment; text goes only to the app the
  // speaker pressed the shortcut in.
  match dictation_focus::insertion(pressed, current.as_ref()) {
    Insertion::Allowed => Ok(current),
    Insertion::FocusMoved => Err(Failure::FocusChanged),
    Insertion::FocusUnconfirmed => Err(Failure::FocusUnconfirmed),
  }
}

/// Types the dictation into the app pressed in, and returns the text that
/// went in, or `Ok(None)` if cancelled right before the first key or paste.
#[expect(
  clippy::too_many_arguments,
  reason = "threads the post-cancel-check hook directly without a wrapper struct"
)]
fn type_into_focus(
  app: &AppHandle,
  text: &str,
  cleaned: Option<&[Segment]>,
  target: Target<'_>,
  insertion_trace: &mut InsertionTrace,
  moved: &mut Option<dictation_focus::Moved>,
  clear_cancel: Option<ClearActiveCancelOnDrop<'_>>,
  on_ready_to_send: impl FnOnce() -> bool,
) -> Result<Option<String>, Failure> {
  let Target { focus, joining } = target;
  let typed = type_checked(
    app,
    text,
    cleaned,
    target,
    insertion_trace,
    moved,
    clear_cancel,
    on_ready_to_send,
  );
  match &typed {
    Ok(Some(strokes)) => {
      dictation_continuation::typed(focus, strokes, joining.previous)
    }
    Ok(None) | Err(_) => dictation_continuation::forget(),
  }
  typed
    .map(|strokes| strokes.map(|strokes| dictation_continuation::typed_text(&strokes)))
}

fn type_checked_with<F, P, R>(
  wait_for_modifiers: impl FnOnce() -> bool,
  mut check_focus: impl FnMut() -> Result<F, Failure>,
  prepare: impl FnOnce(F) -> P,
  clear_cancel: Option<ClearActiveCancelOnDrop<'_>>,
  on_ready_to_send: impl FnOnce() -> bool,
  send: impl FnOnce(P) -> Result<R, Failure>,
) -> Result<Option<R>, Failure> {
  // A modifier still held down would turn typed text into shortcuts.
  let prepared = if wait_for_modifiers() {
    check_focus().map(prepare)
  } else {
    Err(Failure::ShortcutHeld)
  };
  // Last cancellation check right before keeping history or sending the first
  // key or paste; once cleared, typing is never interrupted in the middle.
  if let Some(cancel) = clear_cancel
    && cancel.into_cancelled()
  {
    return Ok(None);
  }
  match prepared {
    Ok(prepared) => {
      // Writing the history can take a moment in which the focus may move.
      if on_ready_to_send() {
        check_focus()?;
      }
      send(prepared).map(Some)
    }
    Err(failure) => Err(failure),
  }
}

#[expect(
  clippy::too_many_arguments,
  reason = "threads the post-cancel-check hook directly without a wrapper struct"
)]
fn type_checked(
  app: &AppHandle,
  text: &str,
  cleaned: Option<&[Segment]>,
  target: Target<'_>,
  insertion_trace: &mut InsertionTrace,
  moved: &mut Option<dictation_focus::Moved>,
  clear_cancel: Option<ClearActiveCancelOnDrop<'_>>,
  on_ready_to_send: impl FnOnce() -> bool,
) -> Result<Option<Vec<Stroke>>, Failure> {
  let Target { focus, joining } = target;
  let InsertionTrace {
    focus_read,
    method,
    paste_replaced_refused,
  } = insertion_trace;
  type_checked_with(
    dictation_input::wait_for_released_modifiers,
    // The modifier wait and the history write can each let a password field or
    // another app take focus, so the field is checked through one path before
    // preparing and again right before sending when history was written.
    || {
      check_focus_with(
        focus,
        || dictation_trace::timed(|| dictation_focus::current(app)),
        dictation_focus::in_password_field,
        focus_read,
        moved,
      )
    },
    |current| {
      // An unidentified press never enables formatting. A client identified
      // only at delivery can still require remote pacing or terminal shortcuts.
      let class = match focus {
        Some(target) => AppClass::of(target.identifier.as_deref()),
        None => match AppClass::of(
          current
            .as_ref()
            .and_then(|target| target.identifier.as_deref()),
        ) {
          class @ (AppClass::Remote | AppClass::Terminal) => class,
          _ => AppClass::Other,
        },
      };
      let strokes = dictation_continuation::join(
        dictation_cleanup::strokes(text, cleaned, class),
        joining,
        current.as_ref(),
      );
      (current, class, strokes)
    },
    clear_cancel,
    on_ready_to_send,
    |(current, class, strokes)| {
      let insert_text = dictation::insert_text(app);
      // The field changes now: a watch of the dictation before ends unlearned.
      crate::dictation_edits::stop();
      crate::dictation_paste::delivery::send(
        app,
        current.as_ref(),
        class,
        insert_text,
        &strokes,
        method,
        paste_replaced_refused,
      )?;
      Ok(strokes)
    },
  )
}

/// How one stretch becomes text: stella AI for this dictation, or the
/// speech model on this computer through the worker, which stays warm from
/// one dictation to the next.
struct Engines {
  cloud: CloudSession,
  worker: WorkerSlot<Self>,
  workers: Arc<LocalWorkers>,
  /// Set once the dictation is discarded.
  cancelled: Arc<AtomicBool>,
  model: Option<PathBuf>,
  language: Option<&'static str>,
  /// The custom words the speech model on this computer favours.
  vocabulary: Vec<String>,
  /// Where the speaker chose to transcribe, for the local log.
  destination: Destination,
  preview: PreviewFeed,
}

/// Where the text so far goes while the key is down.
struct PreviewFeed {
  app: AppHandle,
  /// The app the speaker pressed in: while its focused field is a password
  /// field, nothing is shown.
  focus: Option<FocusTarget>,
}

impl KeepsWorker for Engines {
  type Worker = Worker;

  fn into_worker(self) -> WorkerSlot<Self> {
    self.worker
  }
}

impl Transcribe for Engines {
  fn cloud(&mut self, samples: &[f32]) -> crate::dictation_live::CloudOutcome {
    self.cloud_within(samples, None)
  }

  fn cloud_ready(&self) -> bool {
    self.cloud.is_ready()
  }

  fn cloud_within(
    &mut self,
    samples: &[f32],
    limit: Option<Duration>,
  ) -> crate::dictation_live::CloudOutcome {
    match self.cloud_with_language(samples, limit, None) {
      crate::dictation_live::CloudAnswer::Text { text, .. } => {
        crate::dictation_live::CloudOutcome::Text(text)
      }
      crate::dictation_live::CloudAnswer::Busy => {
        crate::dictation_live::CloudOutcome::Busy
      }
      crate::dictation_live::CloudAnswer::Away => {
        crate::dictation_live::CloudOutcome::Away
      }
      crate::dictation_live::CloudAnswer::No => crate::dictation_live::CloudOutcome::No,
    }
  }

  fn cloud_with_language(
    &mut self,
    samples: &[f32],
    limit: Option<Duration>,
    language_override: Option<&'static str>,
  ) -> crate::dictation_live::CloudAnswer {
    match self
      .cloud
      .transcribe_with_language(samples, limit, language_override)
    {
      Ok(transcript) => crate::dictation_live::CloudAnswer::Text {
        text: transcript.text,
        detected_language: transcript.detected_language,
      },
      Err(dictation_cloud::CloudError::Busy) => {
        crate::dictation_live::CloudAnswer::Busy
      }
      Err(dictation_cloud::CloudError::Away) => {
        crate::dictation_live::CloudAnswer::Away
      }
      Err(dictation_cloud::CloudError::No(error)) => {
        tracing::info!(%error, "stella AI transcription failed");
        crate::dictation_live::CloudAnswer::No
      }
    }
  }

  fn local(&mut self, samples: &[f32]) -> Option<String> {
    let model = self.model.as_deref()?;
    let run = dictation_worker::Run {
      language: self.language,
      vocabulary: &self.vocabulary,
      prewarm: false,
    };
    self
      .worker
      .with(&self.cancelled, |worker| {
        transcribe(worker, &self.workers, model, samples, run)
      })
      .flatten()
  }

  fn prewarm(&mut self) {
    let Some(model) = self.model.as_deref() else {
      return;
    };
    self.worker.with(&self.cancelled, |worker| {
      prewarm_worker(worker, &self.workers, model, Instant::now());
    });
  }

  fn preview(&mut self, text: &str) {
    if self.cancelled.load(Ordering::SeqCst) {
      return;
    }
    let PreviewFeed { app, focus } = &self.preview;
    if !text.is_empty() && focused_on_password(app, focus.as_ref()) {
      dictation_preview::block_unless(app, &self.cancelled);
    } else {
      dictation_preview::text(app, text, &self.cancelled);
    }
  }

  fn cloud_waiting(&mut self, waiting: bool) {
    if self.cancelled.load(Ordering::SeqCst) {
      return;
    }
    // Waiting may open the card, so it asks about the focus as text does.
    let PreviewFeed { app, focus } = &self.preview;
    let on_password = waiting && focused_on_password(app, focus.as_ref());
    dictation_preview::cloud_waiting(app, waiting, on_password, &self.cancelled);
  }
}

/// Whether a password field has focus now, wherever focus went since the
/// press. When focus cannot be read now, the app pressed in is asked
/// instead: the panel is hidden whenever either says so, and shown only
/// when neither can tell, as typing is.
fn focused_on_password(app: &AppHandle, pressed: Option<&FocusTarget>) -> bool {
  let now = dictation_focus::current(app);
  dictation_focus::in_password_field(now.as_ref().or(pressed))
}

/// Transcribes on the worker, starting one as needed. A worker whose first
/// request on the graphics card died or brought no text failed to start
/// there (`dictation_gpu`): the same audio goes to a new worker on the
/// processor. Once `workers` stopped, nothing is retried.
fn transcribe(
  worker: &mut Option<Worker>,
  workers: &LocalWorkers,
  model: &Path,
  samples: &[f32],
  run: dictation_worker::Run<'_>,
) -> Option<String> {
  loop {
    if worker.is_none() {
      *worker = match Worker::start(workers) {
        Ok(started) => Some(started),
        Err(error) => {
          tracing::warn!(%error, "dictation worker failed to start");
          None
        }
      };
    }
    let current = worker.as_mut()?;
    let attempt = match (current.backend, current.answered) {
      (GpuBackend::Gpu, Answered::Nothing) => GpuAttempt::FirstOnGpu,
      (GpuBackend::Gpu, _) => GpuAttempt::LaterOnGpu,
      _ => GpuAttempt::Processor,
    };
    if attempt == GpuAttempt::FirstOnGpu {
      dictation_gpu::before_start();
    }
    let reply = current
      .transcribe(model, samples, run)
      .inspect_err(|error| tracing::warn!(%error, "dictation worker stopped"))
      .map(|response| match response {
        Response::Text(text) => Some(text),
        Response::Failed => None,
      });
    // Each start is settled before its worker goes: the next one may start,
    // and write its own marker, as soon as the seat is free.
    if reply.is_err() && workers.stopped() {
      if attempt == GpuAttempt::FirstOnGpu {
        dictation_gpu::interrupted_start();
      }
      *worker = None;
      return None;
    }
    match dictation_gpu::settle(attempt, reply) {
      Settled::Answer(text) => {
        if attempt == GpuAttempt::FirstOnGpu {
          dictation_gpu::started();
        }
        return text;
      }
      Settled::RetryOnProcessor => {
        match attempt {
          GpuAttempt::FirstOnGpu => dictation_gpu::failed_start(),
          GpuAttempt::LaterOnGpu => dictation_gpu::failed_later(),
          GpuAttempt::Processor => {}
        }
        *worker = None;
      }
      Settled::Stopped => {
        *worker = None;
        return None;
      }
    }
  }
}

/// Whether a worker is absent or has been idle long enough that its weights
/// should be paged back in when a dictation begins.
fn needs_prewarm(idle: Option<Duration>) -> bool {
  idle.is_none_or(|elapsed| elapsed >= PREWARM_IDLE)
}

/// Pre-warms a cold or idle worker while recording runs. Errors are non-fatal
/// because the first real transcription request will retry or fall back.
fn prewarm_worker(
  worker: &mut Option<Worker>,
  workers: &LocalWorkers,
  model: &Path,
  now: Instant,
) {
  let idle = worker
    .as_ref()
    .map(|current| now.saturating_duration_since(current.last_used));
  if !needs_prewarm(idle) {
    return;
  }
  let _ = transcribe(
    worker,
    workers,
    model,
    &[],
    dictation_worker::Run {
      prewarm: true,
      ..dictation_worker::Run::default()
    },
  );
}

/// Whether a worker answered a request yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Answered {
  Nothing,
  Once,
}

struct Worker {
  process: LocalProcess,
  backend: GpuBackend,
  answered: Answered,
  backend_logged: bool,
  last_used: Instant,
}

impl Worker {
  /// Starts a worker once the one before is gone. The backend is read only
  /// then, as that one may have failed on the graphics card.
  fn start(workers: &LocalWorkers) -> io::Result<Self> {
    let (process, backend) = workers.start(|| {
      let backend = dictation_gpu::backend();
      let mut process = Process::new(std::env::current_exe()?);
      process
        .arg(dictation_worker::WORKER_ARG)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
      // A console window must not flash up for a background process.
      #[cfg(target_os = "windows")]
      std::os::windows::process::CommandExt::creation_flags(
        &mut process,
        CREATE_NO_WINDOW | ABOVE_NORMAL_PRIORITY_CLASS,
      );
      #[cfg(target_os = "windows")]
      dictation_gpu::configure_worker(&mut process, backend);
      Ok((process.spawn()?, backend))
    })?;
    Ok(Self::on(process, backend))
  }

  fn on(process: LocalProcess, backend: GpuBackend) -> Self {
    Self {
      process,
      backend,
      answered: Answered::Nothing,
      backend_logged: false,
      last_used: Instant::now(),
    }
  }

  fn transcribe(
    &mut self,
    model: &Path,
    samples: &[f32],
    run: dictation_worker::Run<'_>,
  ) -> io::Result<Response> {
    let reply = self.process.ask(model, samples, run)?;
    self.answered = Answered::Once;
    self.last_used = Instant::now();
    // Once per worker: which compute backend the model resolved to.
    if !self.backend_logged
      && let Some(backend) = reply.backend.as_deref()
    {
      self.backend_logged = true;
      tracing::info!(
        target: crate::logging::TRAIL_TARGET,
        event = "dictation.worker_backend",
        code = backend
      );
    }
    Ok(reply.response)
  }
}

const fn silent_failure(permission: PermissionStatus) -> Failure {
  match permission {
    PermissionStatus::Granted => Failure::MicrophoneSilent,
    _ => Failure::Microphone,
  }
}

/// Audio the stream delivered and not yet taken, and how much was taken
/// before it.
#[derive(Default)]
struct Tape {
  /// Only the thread owning the stream can replace it.
  switch: Option<(DictationId, Option<String>)>,
  awaiting_input: bool,
  pause: Pause,
  samples: Vec<f32>,
  taken: usize,
  /// Sticky across drains and reopens. A pause after sound, however long,
  /// can be a noise gate and must never interrupt the recording.
  signal: bool,
  /// Tape position and source format at the last stream change.
  source: Option<(usize, Format)>,
  stream_signal: bool,
  /// When the stream format was opened (used for Mac start-cue cap and `waited_ms`).
  stream_started: Option<Instant>,
  /// When `play_stream` returned with the stream playing (used for the 120 ms calm-row grace).
  stream_playing: Option<Instant>,
  audible: bool,
  silence_dbfs: Option<f32>,
  no_sound_warned: bool,
  /// Peak dBFS across audio callbacks since the last preview meter read.
  latest_dbfs: Option<f32>,
  /// The device went away or the stream stopped for good: nothing more
  /// arrives, though what arrived before still counts.
  lost: bool,
  /// Buffers the streams delivered, whatever was in them and whether or not
  /// the tape still had room.
  buffers: u64,
  /// When the first non-empty audio buffer arrived on this recording.
  first_buffer_at: Option<Instant>,
  /// When the first non-zero audio sample (`stream_signal`) arrived on this recording.
  first_sound_at: Option<Instant>,
  /// The system default took over from a chosen microphone midway, and the
  /// speaker was not told yet.
  fallback: Option<Fallback>,
  /// The current endpoint, including after a stall.
  input: Option<Arc<InputDevice>>,
}

/// A chosen microphone that stopped delivering, and the one recorded since.
pub(crate) struct Fallback {
  pub(crate) missing: String,
  pub(crate) using: Option<String>,
}

impl Tape {
  fn begin_format(&mut self, format: Format) {
    self.source = Some((self.taken + self.samples.len(), format));
    self.stream_signal = false;
    self.stream_started = Some(Instant::now());
    self.stream_playing = None;
    self.audible = false;
    self.silence_dbfs = None;
  }

  fn mark_stream_playing(&mut self, at: Instant) {
    self.stream_playing = Some(at);
  }

  fn bluetooth_summary(&self, outcome: BluetoothOutcome) -> BluetoothStart {
    BluetoothStart {
      waited_ms: self
        .stream_started
        .map_or(Duration::ZERO, |at| at.elapsed())
        .as_millis(),
      outcome,
      silence_dbfs: self.silence_dbfs.map(|db| db.round() as i32),
    }
  }

  fn observe<T: SizedSample>(&mut self, data: &[T], heard: &AtomicBool)
  where
    f32: FromSample<T>,
  {
    if data.is_empty() {
      return;
    }
    if self.first_buffer_at.is_none() {
      self.first_buffer_at = Some(Instant::now());
    }
    self.buffers += 1;
    if !heard.load(Ordering::Relaxed)
      && data.iter().any(|sample| sample.to_sample::<f32>() != 0.0)
    {
      self.signal = true;
      self.stream_signal = true;
      if self.first_sound_at.is_none() {
        self.first_sound_at = Some(Instant::now());
      }
      heard.store(true, Ordering::Relaxed);
    }
    if !self.audible && self.input.as_ref().is_some_and(|input| input.bluetooth) {
      let dbfs = level_dbfs_from(data, |s| s.to_sample::<f32>());
      if dbfs >= BLUETOOTH_FIRST_AUDIO_DBFS {
        self.audible = true;
      } else {
        self.silence_dbfs = Some(self.silence_dbfs.map_or(dbfs, |prev| prev.max(dbfs)));
      }
    }
  }

  fn push_level(&mut self, dbfs: f32) {
    if !dbfs.is_finite() {
      return;
    }
    self.latest_dbfs = Some(self.latest_dbfs.map_or(dbfs, |prev| prev.max(dbfs)));
  }

  fn take_level(&mut self) -> Option<f32> {
    self.latest_dbfs.take()
  }
}

type Shared = Arc<Mutex<Tape>>;

/// Why a recording stopped before the key said so.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CaptureEnd {
  /// It reached [`MAX_RECORDING_SECONDS`]: the stream takes no more.
  Full,
  /// The microphone went away.
  Lost,
}

/// Whether `tape`, recording at most `limit` samples, can take no more.
fn capture_end(tape: &Tape, limit: usize) -> Option<CaptureEnd> {
  if tape.lost {
    Some(CaptureEnd::Lost)
  } else if tape.taken + tape.samples.len() >= limit {
    Some(CaptureEnd::Full)
  } else {
    None
  }
}

fn lock(tape: &Shared) -> MutexGuard<'_, Tape> {
  tape.lock().unwrap_or_else(|error| error.into_inner())
}

/// The whole frames on `tape`, taken off it; a frame torn by the stream
/// waits for the rest of its channels.
fn take_frames(tape: &mut Tape, channels: usize) -> Vec<f32> {
  let whole = tape.samples.len() - tape.samples.len() % channels.max(1);
  tape.taken += whole;
  tape.samples.drain(..whole).collect()
}

/// Signals delivered to the capture thread while a dictation records.
enum CaptureSignal {
  Pause,
  Resume,
  /// Recording stopped: close the active stream and exit.
  Stop,
  /// The active stream reported a potentially transient error (such as a
  /// Bluetooth headset switching from A2DP to HFP call mode). Tagged with the
  /// stream's generation so stale callbacks from a replaced stream are ignored.
  StreamError {
    generation: u64,
    kind: cpal::ErrorKind,
  },
}

/// The capture thread's signals. Once recording stopped it stays stopped,
/// whichever wait heard it.
struct Signals {
  sender: Sender<CaptureSignal>,
  receiver: Receiver<CaptureSignal>,
  stopped: Cell<bool>,
  pause_requested: Cell<bool>,
}

/// How waiting for a replacement stream to deliver its first buffer ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReplacementWait {
  Ready,
  TimedOut,
  Interrupted,
}

/// Per-format wait cap while switching microphones; total wait across all
/// candidate formats is capped by [`FIRST_BUFFER_WITHIN`].
const SWITCH_CANDIDATE_BUDGET: Duration = Duration::from_secs(2);

impl Signals {
  const fn new(
    sender: Sender<CaptureSignal>,
    receiver: Receiver<CaptureSignal>,
  ) -> Self {
    Self {
      sender,
      receiver,
      stopped: Cell::new(false),
      pause_requested: Cell::new(false),
    }
  }

  /// The next signal, waiting up to `wait` for it.
  fn next(&self, wait: Duration) -> Option<CaptureSignal> {
    if self.stopped.get() {
      return Some(CaptureSignal::Stop);
    }
    if self.pause_requested.get() {
      return Some(CaptureSignal::Pause);
    }
    match self.receiver.recv_timeout(wait) {
      Ok(CaptureSignal::Stop) | Err(RecvTimeoutError::Disconnected) => {
        self.stopped.set(true);
        Some(CaptureSignal::Stop)
      }
      Ok(CaptureSignal::Pause) => {
        self.pause_requested.set(true);
        Some(CaptureSignal::Pause)
      }
      Ok(other) => Some(other),
      Err(RecvTimeoutError::Timeout) => None,
    }
  }

  /// No stream, timer or stall watch while the microphone is closed.
  fn wait_for_resume(&self) -> bool {
    loop {
      match self.receiver.recv() {
        Ok(CaptureSignal::Resume) => {
          self.pause_requested.set(false);
          return true;
        }
        Ok(CaptureSignal::Stop) | Err(_) => {
          self.stopped.set(true);
          return false;
        }
        Ok(CaptureSignal::Pause | CaptureSignal::StreamError { .. }) => {}
      }
    }
  }

  /// Whether recording stops or pauses within `wait`, ignoring stream errors queued
  /// while a stream is replaced.
  fn stopped_within(&self, wait: Duration) -> bool {
    let deadline = Instant::now() + wait;
    loop {
      match self.next(deadline.saturating_duration_since(Instant::now())) {
        Some(CaptureSignal::Stop | CaptureSignal::Pause) => return true,
        Some(CaptureSignal::Resume | CaptureSignal::StreamError { .. }) => {}
        None => return false,
      }
    }
  }

  /// A user choice interrupts both the delay between retries and the wait
  /// for audio inside a single retry, which may span the whole budget.
  fn recovery_interrupted(&self, tape: &Shared, wait: Duration) -> bool {
    let deadline = Instant::now() + wait;
    loop {
      if lock(tape).switch.is_some() {
        return true;
      }
      let remaining = deadline.saturating_duration_since(Instant::now());
      if self.stopped_within(PROBE_POLL.min(remaining)) {
        return true;
      }
      if remaining <= PROBE_POLL {
        return false;
      }
    }
  }

  fn wait_until(
    &self,
    tape: &Shared,
    deadline: Instant,
    mut done: impl FnMut() -> bool,
  ) -> bool {
    loop {
      if lock(tape).switch.is_some() {
        return false;
      }
      if done() {
        return true;
      }
      let remaining = deadline.saturating_duration_since(Instant::now());
      if remaining.is_zero() || self.next(PROBE_POLL.min(remaining)).is_some() {
        return false;
      }
    }
  }

  /// A provisional stream reports errors through its own probe. Channel
  /// errors belong to the previous input, which may already be unplugged.
  fn wait_for_replacement(
    &self,
    tape: &Shared,
    budget: Duration,
    mut done: impl FnMut() -> bool,
  ) -> ReplacementWait {
    let deadline = Instant::now() + budget;
    let mut previous_error = None;
    let outcome = loop {
      if lock(tape).switch.is_some() {
        break ReplacementWait::Interrupted;
      }
      if done() {
        break ReplacementWait::Ready;
      }
      let remaining = deadline.saturating_duration_since(Instant::now());
      if remaining.is_zero() {
        break ReplacementWait::TimedOut;
      }
      match self.next(PROBE_POLL.min(remaining)) {
        Some(error @ CaptureSignal::StreamError { .. }) => previous_error = Some(error),
        Some(CaptureSignal::Stop | CaptureSignal::Pause) => {
          break ReplacementWait::Interrupted;
        }
        Some(CaptureSignal::Resume) | None => {}
      }
    };
    // A failed switch still needs recovery. After success the generation
    // check discards this error along with any later stale callbacks.
    if let Some(error) = previous_error {
      drop(self.sender.send(error));
    }
    outcome
  }
}

/// Sends [`CaptureSignal::Stop`] when dropped so the capture thread always
/// wakes immediately whether `Recorder::finish` or `Drop` ends recording.
struct StopOnDrop(Sender<CaptureSignal>);

impl Drop for StopOnDrop {
  fn drop(&mut self) {
    drop(self.0.send(CaptureSignal::Stop));
  }
}

/// Handle that stops the capture thread immediately without waiting for the
/// consumer loop to drain downstream backpressure.
pub(crate) struct CaptureStop(Mutex<Option<Sender<CaptureSignal>>>);

impl CaptureStop {
  pub(crate) fn stop(&self) {
    let sender = self
      .0
      .lock()
      .unwrap_or_else(std::sync::PoisonError::into_inner)
      .take();
    if let Some(sender) = sender {
      drop(sender.send(CaptureSignal::Stop));
    }
  }
}

/// The audio stream is tied to the thread that built it, so a thread holds it
/// for exactly as long as the key is down, while the dictation thread takes
/// its audio as it arrives.
pub(crate) struct Recorder {
  stop: StopOnDrop,
  thread: JoinHandle<()>,
  tape: Shared,
  pub(crate) channels: usize,
  pub(crate) rate: u32,
  /// The samples the stream records at most, all channels counted.
  limit: usize,
  /// The name of the input device recording started on, as the OS shows it.
  device: Option<String>,
  /// The chosen microphone's name when it was not connected and the system
  /// default records instead.
  missing: Option<String>,
}

/// Why a microphone could not be opened for capture.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OpenFailure {
  /// The closed lid cuts off the built-in microphone.
  LidClosed,
  /// No device could be opened or listened to.
  Microphone,
}

impl From<OpenFailure> for Failure {
  fn from(failure: OpenFailure) -> Self {
    match failure {
      OpenFailure::LidClosed => Self::LidClosed,
      OpenFailure::Microphone => Self::Microphone,
    }
  }
}

impl Recorder {
  /// Opens `choice`, or the system default without one or while it is not
  /// connected.
  pub(crate) fn start(choice: Option<Choice>) -> Result<Self, OpenFailure> {
    Self::start_inner(choice, None)
  }

  fn start_inner(
    choice: Option<Choice>,
    meter: Option<(AppHandle, DictationId, Arc<AtomicBool>)>,
  ) -> Result<Self, OpenFailure> {
    let (signals_tx, signals_rx) = mpsc::channel();
    let capture_signals = signals_tx.clone();
    let (ready, started) = mpsc::channel();
    let thread = thread::Builder::new()
      .name("dictation-capture".to_string())
      .spawn(move || {
        capture(
          choice.as_ref(),
          meter.as_ref(),
          &ready,
          &Signals::new(capture_signals, signals_rx),
        )
      })
      .map_err(|_error| OpenFailure::Microphone)?;
    let Opened {
      tape,
      channels,
      rate,
      limit,
      device,
      missing,
      ..
    } = started.recv().map_err(|_error| OpenFailure::Microphone)??;
    Ok(Self {
      stop: StopOnDrop(signals_tx),
      thread,
      tape,
      channels,
      rate,
      limit,
      device,
      missing,
    })
  }

  /// The summary of a recording that ended while it still waited for sound.
  fn bluetooth_ended(&self, opening: Opening) -> Option<BluetoothStart> {
    if CUE_TIMING != CueTiming::AfterFirstAudio || opening != Opening::AwaitingAudio {
      return None;
    }
    let tape = lock(&self.tape);
    bluetooth_ended_from_tape(opening, &tape, CUE_TIMING)
  }

  /// The name of the input device recorded now, as the OS shows it.
  pub(crate) fn device_now(&self) -> Option<String> {
    lock(&self.tape)
      .input
      .as_ref()
      .map(|input| input.name.clone())
  }

  /// When the first non-empty audio buffer arrived on this recording, if any.
  fn first_buffer_at(&self) -> Option<Instant> {
    lock(&self.tape).first_buffer_at
  }

  /// When the first non-zero audio sample arrived on this recording, if any.
  fn first_sound_at(&self) -> Option<Instant> {
    lock(&self.tape).first_sound_at
  }

  /// How the current input device is connected, without naming it.
  fn connection_kind(&self) -> ConnectionKind {
    connection_kind(lock(&self.tape).input.as_deref())
  }

  /// The switch to the system default the speaker was not told yet.
  pub(crate) fn take_fallback(&self) -> Option<Fallback> {
    lock(&self.tape).fallback.take()
  }

  /// Why recording cannot go on, once it cannot.
  fn ended(&self) -> Option<CaptureEnd> {
    capture_end(&lock(&self.tape), self.limit)
  }

  /// The audio captured since the last take, in whole frames.
  pub(crate) fn take(&self) -> Vec<f32> {
    take_frames(&mut lock(&self.tape), self.channels)
  }

  /// Latest peak microphone level in dBFS since the last read, if any.
  pub(crate) fn take_level(&self) -> Option<f32> {
    lock(&self.tape).take_level()
  }

  /// Returns a handle that immediately stops the underlying capture thread.
  pub(crate) fn stop_handle(&self) -> CaptureStop {
    CaptureStop(Mutex::new(Some(self.stop.0.clone())))
  }

  /// Whether capture stopped on its own (device lost or length limit reached).
  pub(crate) fn has_ended(&self) -> bool {
    self.ended().is_some()
  }

  /// Stops the stream and returns any remaining captured frames along with
  /// whether capture failed or lost its device before stopping.
  pub(crate) fn finish_capture(self) -> (Vec<f32>, bool) {
    let finished = self.finish();
    (finished.last, finished.lost)
  }

  /// Whole frames captured and not taken yet, left on the tape.
  fn waiting_frames(&self) -> usize {
    lock(&self.tape).samples.len() / self.channels.max(1)
  }

  /// Stops the stream and takes the last of its audio, and whether capture
  /// stopped on its own before.
  fn finish(self) -> Finished {
    let Self {
      stop,
      thread,
      tape,
      channels,
      ..
    } = self;
    drop(stop);
    let survived = thread.join().is_ok();
    let (last, lost, signal, first_buffer_at, first_sound_at, connection) = {
      let mut tape = lock(&tape);
      (
        take_frames(&mut tape, channels),
        tape.lost,
        tape.signal,
        tape.first_buffer_at,
        tape.first_sound_at,
        connection_kind(tape.input.as_deref()),
      )
    };
    Finished {
      last,
      lost: lost || !survived,
      signal,
      first_buffer_at,
      first_sound_at,
      connection,
    }
  }
}

/// The end of a recording.
struct Finished {
  signal: bool,
  /// The audio captured since the last take.
  last: Vec<f32>,
  /// The device went away or capture failed before the key came up.
  lost: bool,
  /// When the first non-empty audio buffer arrived, if any.
  first_buffer_at: Option<Instant>,
  /// When the first non-zero audio sample arrived, if any.
  first_sound_at: Option<Instant>,
  /// How the input device was connected.
  connection: ConnectionKind,
}

/// What the capture thread hands over once its stream plays.
#[derive(Clone)]
struct Opened {
  tape: Shared,
  channels: usize,
  rate: u32,
  limit: usize,
  device: Option<String>,
  missing: Option<String>,
  /// At the press. A lid moved while recording never switches microphones.
  lid_closed: bool,
}

/// How long capture attempts to reopen a microphone after a transient stream
/// invalidation or disconnect (such as a Bluetooth headset switching from
/// A2DP playback to HFP call mode) before marking the tape lost.
const STREAM_REOPEN_BUDGET: Duration = Duration::from_millis(500);
/// Pause between reopen attempts while bridging a transient stream error.
const STREAM_REOPEN_POLL: Duration = Duration::from_millis(50);
/// Maximum streams reopened within one recording, after errors and stalls
/// together.
const MAX_STREAM_REOPENS: usize = 3;
/// How long a stalled microphone may take to deliver again on a new stream:
/// as long as a fresh one may take to start.
const STALL_REOPEN_BUDGET: Duration = FIRST_BUFFER_WITHIN;
/// Pause between attempts to reopen a stalled microphone, each of which looks
/// its device up anew.
const STALL_REOPEN_POLL: Duration = Duration::from_millis(250);

/// Why a stream has to be replaced.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Trouble {
  /// The speaker chose to reopen the microphone.
  Resume,
  /// It reported this error.
  Failed(cpal::ErrorKind),
  /// It stopped delivering and reported nothing.
  Stalled,
}

impl Trouble {
  const fn may_recover(self) -> bool {
    match self {
      Self::Failed(kind) => may_recover(kind),
      Self::Stalled | Self::Resume => true,
    }
  }

  const fn reopen_budget(self) -> Duration {
    match self {
      Self::Failed(_) => STREAM_REOPEN_BUDGET,
      Self::Stalled | Self::Resume => STALL_REOPEN_BUDGET,
    }
  }

  const fn reopen_poll(self) -> Duration {
    match self {
      Self::Failed(_) => STREAM_REOPEN_POLL,
      Self::Stalled | Self::Resume => STALL_REOPEN_POLL,
    }
  }
}

/// One attempt to replace a stream.
#[derive(Debug, Clone, Copy)]
struct Attempt {
  trouble: Trouble,
  /// The generation of the stream it opens.
  generation: u64,
  /// How many attempts at this trouble came before.
  number: usize,
  /// The time left for this and every later attempt at it.
  remaining: Duration,
}

/// Outcome of attempting to replace a stream within [`Trouble::reopen_budget`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BridgeOutcome<S> {
  /// A new stream opened within the budget and writes into the same tape.
  Reopened(S),
  /// Recording stopped before the stream came back.
  Stopped,
  /// The error was fatal, the reopen cap was reached, or the budget elapsed.
  Lost,
}

/// Pure bounded-reopen state machine: attempts to reopen a stream after
/// recoverable trouble until `elapsed() >= budget`, counting probe and reopen
/// work against the budget and waking early if recording stops.
fn bridge_stream<S>(
  trouble: Trouble,
  reopens_so_far: usize,
  budget: Duration,
  poll: Duration,
  mut elapsed: impl FnMut() -> Duration,
  mut try_open: impl FnMut(Duration) -> Option<S>,
  mut wait_for_stop: impl FnMut(Duration) -> bool,
) -> BridgeOutcome<S> {
  if !trouble.may_recover() || reopens_so_far >= MAX_STREAM_REOPENS {
    return BridgeOutcome::Lost;
  }
  loop {
    if wait_for_stop(Duration::ZERO) {
      return BridgeOutcome::Stopped;
    }
    let remaining = budget.saturating_sub(elapsed());
    if let Some(stream) = try_open(remaining) {
      return BridgeOutcome::Reopened(stream);
    }
    let remaining = budget.saturating_sub(elapsed());
    if remaining.is_zero() {
      return BridgeOutcome::Lost;
    }
    let step = poll.min(remaining);
    if wait_for_stop(step) {
      return BridgeOutcome::Stopped;
    }
    if elapsed() >= budget {
      return BridgeOutcome::Lost;
    }
  }
}

/// A headset switching profile can send zeros for a second or so *after*
/// its first buffer. Count delivered audio, never time spent waiting for it.
const HEADSET_WAKE: Duration = Duration::from_secs(2);

#[derive(Default)]
struct Startup {
  endpoint: Option<Arc<InputDevice>>,
  phase: StartPhase,
}

#[derive(Default)]
enum StartPhase {
  #[default]
  Listening,
  Waking,
  Recovering {
    started: Duration,
    original: Format,
    tried: Vec<Format>,
  },
  Warned {
    started: Duration,
  },
  /// Sound arrived on the stream of this generation. One that replaces it
  /// has yet to prove itself, even on the same microphone.
  Heard(u64),
}

impl Startup {
  /// Only the capture thread replaces streams. The callback keeps writing
  /// to one tape, including while the device's formats are being listed.
  #[allow(clippy::too_many_arguments)]
  fn look<S, D>(
    &mut self,
    opened: &Opened,
    now: Duration,
    stream: &mut LiveInput<S>,
    generation: &mut u64,
    signals: &Signals,
    permission: impl FnOnce() -> PermissionStatus,
    candidates: impl FnOnce(&str, Format) -> Option<(D, Vec<Format>)>,
    mut open: impl FnMut(&D, Format, u64) -> Option<S>,
    warning: Option<impl FnMut(bool)>,
  ) {
    let dictating = warning.is_some();
    let mut warning = warning;
    let mut warn = |show| {
      if let Some(update) = warning.as_mut() {
        update(show);
      }
    };
    let (signal, samples, format, input) = {
      let tape = lock(&opened.tape);
      let Some((start, format)) = tape.source else {
        return;
      };
      (
        tape.stream_signal,
        tape.taken + tape.samples.len() - start,
        format,
        tape.input.clone(),
      )
    };
    let id = input.as_ref().map(|input| input.id.as_str());
    if self.endpoint.as_ref().map(|device| device.id.as_str()) != id {
      if self.endpoint.is_some() {
        warn(false);
      }
      self.endpoint.clone_from(&input);
      self.phase = StartPhase::Listening;
    }
    let phase = &mut self.phase;
    if let StartPhase::Heard(on) = phase {
      if on == generation {
        return;
      }
      *phase = StartPhase::Listening;
    }
    if signal {
      if let Some(id) = id {
        dictation_stream_format::remember(id.to_owned(), format);
      }
      if let StartPhase::Recovering { started, .. } | StartPhase::Warned { started } =
        phase
      {
        tracing::info!(
          elapsed_ms = now.saturating_sub(*started).as_millis(),
          "dictation microphone sound returned after recovery"
        );
        lock(&opened.tape).no_sound_warned = false;
        warn(false);
      }
      *phase = StartPhase::Heard(*generation);
      return;
    }
    if matches!(phase, StartPhase::Warned { .. }) {
      return;
    }
    let audio =
      Duration::from_secs((samples / opened.channels / opened.rate as usize) as u64);
    if audio < REOPENED_SILENCE {
      return;
    }
    if matches!(phase, StartPhase::Listening) {
      let transport = input.as_deref().and_then(Connection::of);
      tracing::info!(?transport, "dictation microphone delivered only zeros");
      *phase = StartPhase::Waking;
    }
    if matches!(phase, StartPhase::Waking) {
      if input.as_ref().is_some_and(|input| input.bluetooth) && audio < HEADSET_WAKE {
        return;
      }
      *phase = StartPhase::Recovering {
        started: now,
        original: format,
        tried: Vec::new(),
      };
    }
    let StartPhase::Recovering {
      started,
      original,
      tried,
    } = phase
    else {
      return;
    };
    if !tried.is_empty() {
      tracing::info!(
        elapsed_ms = now.saturating_sub(*started).as_millis(),
        "dictation microphone still silent after reopen"
      );
      lock(&opened.tape).no_sound_warned = true;
      warn(true);
    }
    if let Some(id) = id
      && !device_cut_off_by_lid(Some(id), opened.lid_closed)
      && permission() == PermissionStatus::Granted
      && tried.len() < dictation_stream_format::MOST_TRIED
    {
      dictation_stream_format::forget(id);
      if let Some((device, formats)) = candidates(id, *original) {
        // Reserve one attempt to restore the original stream if all
        // alternatives fail to open. Never drop a playing last candidate.
        let restore = formats.contains(original);
        let limit = dictation_stream_format::MOST_TRIED - usize::from(restore);
        let mut pending = formats;
        pending.retain(|candidate| !tried.contains(candidate));
        pending.truncate(limit.saturating_sub(tried.len()));
        if restore && !pending.is_empty() {
          pending.push(*original);
        }
        for next in pending {
          // The headset may have woken while the OS listed formats.
          if signals.stopped_within(Duration::ZERO) || lock(&opened.tape).stream_signal
          {
            return;
          }
          tried.push(next);
          stream.close();
          *generation += 1;
          if signals.stopped_within(Duration::ZERO) {
            return;
          }
          if let Some(reopened) = open(&device, next, *generation) {
            stream.keep(reopened);
            return;
          }
        }
      }
    }
    if signals.stopped_within(Duration::ZERO) {
      return;
    }
    if !stream.is_open() && !dictating {
      lock(&opened.tape).lost = true;
    }
    if !stream.is_open() || tried.is_empty() {
      warn(true);
    }
    lock(&opened.tape).no_sound_warned = true;
    *phase = StartPhase::Warned { started: *started };
  }
}

fn capture(
  choice: Option<&Choice>,
  meter: Option<&(AppHandle, DictationId, Arc<AtomicBool>)>,
  ready: &Sender<Result<Opened, OpenFailure>>,
  signals: &Signals,
) {
  let metered = meter.is_some();
  let opened = open_stream(choice, metered, &signals.sender, 0);
  let handed = opened
    .as_ref()
    .map(|(_, opened)| opened.clone())
    .map_err(|&failure| failure);
  if ready.send(handed).is_err() {
    return;
  }
  let Ok((stream, opened)) = opened else {
    return;
  };
  let started = Instant::now();
  let mut startup = Startup::default();
  let mut sound_state = StreamSoundState::Awaiting;
  // Settings may change independently while this stream is open.
  let mut active_choice = choice
    .filter(|_| opened.missing.is_none())
    .map(|choice| choice.id.clone());
  keep_capturing(
    stream,
    &opened.tape,
    signals,
    if metered {
      METER_INTERVAL
    } else {
      WATCH_INTERVAL
    },
    || Moment {
      monotonic: started.elapsed(),
      wall: SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default(),
    },
    |stream, generation, resumed| {
      let request = lock(&opened.tape).switch.take();
      if let Some((id, device)) = request
        && let Some((app, _, cancelled)) = meter
        && !cancelled.load(Ordering::SeqCst)
      {
        let outcome = switch_microphone(
          &opened,
          stream,
          *generation + 1,
          signals,
          device.as_deref(),
        );
        if outcome.is_ok() {
          active_choice = device;
          *generation += 1;
          startup = Startup::default();
          sound_state = StreamSoundState::Revealed;
        }
        dictation_preview::switched(
          app,
          id,
          outcome.map_err(|failure| match failure {
            OpenFailure::LidClosed => dictation_preview::SwitchFailure::LidClosed,
            OpenFailure::Microphone => dictation_preview::SwitchFailure::Microphone,
          }),
        );
        return;
      }
      if resumed {
        startup = Startup::default();
        sound_state = StreamSoundState::Revealed;
      }
      if let Some((app, id, cancelled)) = meter {
        let (heard, grace_elapsed) = {
          let tape = lock(&opened.tape);
          let cue_elapsed = tape
            .stream_started
            .map_or(Duration::ZERO, |at| at.elapsed());
          let grace_elapsed = tape
            .stream_playing
            .or(tape.stream_started)
            .map_or(Duration::ZERO, |at| at.elapsed());
          let heard = stream_hearing_sound(&tape, cue_elapsed);
          drop(tape);
          (heard, grace_elapsed)
        };
        match sound_state.step(
          heard,
          grace_elapsed,
          dictation_preview::SOUND_WAIT_GRACE,
        ) {
          Some(StreamSoundAction::RevealWait) => {
            dictation_preview::reveal_sound_wait(app, *id, cancelled);
          }
          Some(StreamSoundAction::SoundHeard) => {
            dictation_preview::sound_heard(app, *id, cancelled);
          }
          None => {}
        }
      }
      startup.look(
        &opened,
        started.elapsed(),
        stream,
        generation,
        signals,
        crate::permissions::microphone_status,
        |id, format| {
          let device = pick_same_device(Some(id))?;
          let system = device.default_input_config().ok();
          let candidates = formats(&device, Some(format), system.as_ref())
            .map(|candidate| candidate.format)
            .collect::<Vec<_>>();
          Some((device, candidates))
        },
        |device, format, generation| {
          open_into_tape(
            device,
            format,
            &opened.tape,
            opened.channels,
            opened.rate,
            opened.limit,
            metered,
            &signals.sender,
            generation,
          )
          .map(|(stream, _)| stream)
        },
        meter.map(|(app, _, cancelled)| {
          let tape = &opened.tape;
          let active_choice = &active_choice;
          move |warning: bool| {
            dictation_preview::no_sound(
              app,
              warning.then(|| {
                let input = lock(tape).input.clone();
                input.map_or_else(
                  || crate::i18n::t("dictation.microphone.systemDefault").to_owned(),
                  |input| input.name.clone(),
                )
              }),
              active_choice.clone(),
              cancelled,
            )
          }
        }),
      );
      let Some((app, _, _)) = meter else { return };
      if !stream.is_open() {
        // Format recovery can leave no stream at all. The warning still
        // offers a new input until the speaker releases the key.
        lock(&opened.tape).awaiting_input = true;
        return;
      }
      // Always drain the peak so hidden intervals do not leave stale
      // readings, and drop the audio lock before emitting over IPC.
      let dbfs = lock(&opened.tape).take_level();
      if dictation_preview::accepts_level(app)
        && let Some(dbfs) = dbfs
      {
        dictation_preview::level(app, dbfs);
      }
    },
    |attempt| match attempt.trouble {
      Trouble::Failed(_) => {
        let input = lock(&opened.tape).input.clone();
        reopen_stream_into_tape(
          input.as_ref().map(|device| device.id.as_str()),
          opened.lid_closed,
          &opened.tape,
          opened.channels,
          opened.rate,
          opened.limit,
          metered,
          signals,
          attempt.generation,
          Instant::now() + attempt.remaining,
        )
      }
      Trouble::Stalled | Trouble::Resume => reopen_after_stall(
        if metered {
          StallTarget::Current
        } else {
          StallTarget::of(choice, attempt.number)
        },
        &opened,
        metered,
        signals,
        attempt.generation,
        attempt.remaining,
      ),
    },
  );
  if metered && !matches!(startup.phase, StartPhase::Heard(_)) {
    let tape = lock(&opened.tape);
    let transport = tape.input.as_deref().and_then(Connection::of);
    let signal = tape.stream_signal;
    let delivered = tape.buffers > 0;
    drop(tape);
    match startup.phase {
      StartPhase::Recovering {
        started: at, tried, ..
      } if !tried.is_empty() => {
        tracing::info!(
          ?transport,
          attempts = tried.len(),
          recovered = signal,
          elapsed_ms = started.elapsed().saturating_sub(at).as_millis(),
          "dictation microphone recovery ended"
        );
      }
      StartPhase::Listening if delivered && !signal => {
        tracing::info!(?transport, "dictation microphone ended with only zeros");
      }
      _ => {}
    }
  }
}

/// Holds `stream` until recording stops, looking at it every `look_every`:
/// one that fails or stops delivering is replaced by what `reopen` opens onto
/// the same `tape`, a bounded number of times. A microphone that does not
/// come back leaves the tape lost, with everything it recorded before.
fn keep_capturing<S>(
  stream: S,
  tape: &Shared,
  signals: &Signals,
  look_every: Duration,
  now: impl Fn() -> Moment,
  mut on_look: impl FnMut(&mut LiveInput<S>, &mut u64, bool),
  mut reopen: impl FnMut(Attempt) -> Option<S>,
) {
  let mut input = LiveInput::new(stream, lock(tape).pause.clone());
  let mut generation = 0_u64;
  let mut reopens = 0_usize;
  let mut resumed = false;
  let mut watch = StallWatch::new(now(), 0);
  loop {
    let trouble = match signals.next(look_every) {
      Some(CaptureSignal::Stop) => break,
      Some(CaptureSignal::Pause) => {
        {
          let mut tape = lock(tape);
          tape.latest_dbfs = None;
          // The panel forgets a pending choice when it pauses. Resuming
          // opens the current input, never one asked for before the pause.
          tape.switch = None;
        }
        input.pause();
        if !signals.wait_for_resume() {
          break;
        }
        input.resume();
        Trouble::Resume
      }
      Some(CaptureSignal::Resume) => continue,
      Some(CaptureSignal::StreamError {
        generation: errored,
        kind,
      }) => {
        if errored != generation {
          continue;
        }
        Trouble::Failed(kind)
      }
      None => {
        let before = generation;
        on_look(&mut input, &mut generation, std::mem::take(&mut resumed));
        if signals.pause_requested.get() {
          continue;
        }
        // A release can arrive while dropping the old stream. If no
        // replacement opened, leave the warning up until the user finishes.
        if !input.is_open() {
          if lock(tape).awaiting_input {
            continue;
          }
          break;
        }
        let buffers = lock(tape).buffers;
        if generation != before {
          watch = StallWatch::new(now(), buffers);
          continue;
        }
        match watch.look(now(), buffers) {
          Flow::Alive => continue,
          Flow::Stalled => Trouble::Stalled,
        }
      }
    };
    // Drop the dead stream before trying to reopen the device.
    input.close();
    let buffers = lock(tape).buffers;
    let next_generation = generation + 1;
    let mut number = 0_usize;
    let bridge_started = now().monotonic;
    let outcome = bridge_stream(
      trouble,
      if trouble == Trouble::Resume {
        0
      } else {
        reopens
      },
      trouble.reopen_budget(),
      trouble.reopen_poll(),
      || now().monotonic.saturating_sub(bridge_started),
      |remaining| {
        let attempt = Attempt {
          trouble,
          generation: next_generation,
          number,
          remaining,
        };
        number += 1;
        reopen(attempt)
      },
      |wait| signals.recovery_interrupted(tape, wait),
    );
    match outcome {
      BridgeOutcome::Reopened(reopened) => {
        generation = next_generation;
        if trouble == Trouble::Resume {
          resumed = true;
        } else {
          reopens += 1;
          tracing::info!(reopens, ?trouble, "dictation microphone stream recovered");
        }
        input.keep(reopened);
        watch = StallWatch::new(now(), buffers);
      }
      BridgeOutcome::Stopped | BridgeOutcome::Lost => {
        if signals.stopped.get() {
          break;
        }
        if signals.pause_requested.get() {
          continue;
        }
        // A request can arrive even during the last failed open. Decide
        // under the same lock as the command writer, before publishing loss.
        let mut state = lock(tape);
        if state.switch.is_some() {
          state.awaiting_input = true;
          drop(state);
          // Retire callbacks from every attempted stream before switching.
          generation = next_generation + 1;
          continue;
        }
        state.lost = true;
        drop(state);
        tracing::warn!(
          reopens,
          ?trouble,
          "dictation microphone stream did not recover"
        );
        break;
      }
    }
  }
  drop(input);
}

/// An input device as Settings lists it; `None` without a stable id.
fn listed(device: &cpal::Device) -> Option<InputDevice> {
  let device_id = device.id().ok()?;
  let id = device_id.to_string();
  let description = device.description().ok();
  let connection = connection(&device_id, description.as_ref());
  Some(InputDevice {
    name: description
      .as_ref()
      .map_or_else(|| id.clone(), |description| description.name().to_string()),
    bluetooth: connection == Some(Connection::Bluetooth),
    built_in: connection == Some(Connection::BuiltIn),
    id,
  })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Connection {
  BuiltIn,
  Bluetooth,
}

impl Connection {
  fn of(input: &InputDevice) -> Option<Self> {
    if input.bluetooth {
      Some(Self::Bluetooth)
    } else {
      input.built_in.then_some(Self::BuiltIn)
    }
  }
}

fn connection_kind(input: Option<&InputDevice>) -> ConnectionKind {
  match input.and_then(Connection::of) {
    Some(Connection::BuiltIn) => ConnectionKind::BuiltIn,
    Some(Connection::Bluetooth) => ConnectionKind::Bluetooth,
    None => ConnectionKind::Other,
  }
}

/// How a device is connected, when that matters to dictation. CoreAudio
/// tells it by the device's UID; elsewhere the audio library reads it.
#[cfg(target_os = "macos")]
fn connection(
  id: &cpal::DeviceId,
  _description: Option<&cpal::DeviceDescription>,
) -> Option<Connection> {
  use stella_desktop_macos::AudioTransport;
  match stella_desktop_macos::audio_device_transport(id.id())? {
    AudioTransport::BuiltIn => Some(Connection::BuiltIn),
    AudioTransport::Bluetooth => Some(Connection::Bluetooth),
    AudioTransport::Other => None,
  }
}

#[cfg(not(target_os = "macos"))]
fn connection(
  _id: &cpal::DeviceId,
  description: Option<&cpal::DeviceDescription>,
) -> Option<Connection> {
  match description?.interface_type() {
    cpal::InterfaceType::BuiltIn => Some(Connection::BuiltIn),
    cpal::InterfaceType::Bluetooth => Some(Connection::Bluetooth),
    _ => None,
  }
}

/// Every input device, in the order the OS lists them.
pub(crate) fn input_devices() -> Vec<InputDevice> {
  let Ok(devices) = cpal::default_host().input_devices() else {
    return Vec::new();
  };
  let mut listed_devices: Vec<InputDevice> = Vec::new();
  for device in devices.filter_map(|device| listed(&device)) {
    if !listed_devices.iter().any(|known| known.id == device.id) {
      listed_devices.push(device);
    }
  }
  listed_devices
}

/// The input device dictation records from without a choice.
pub(crate) fn default_input() -> Option<InputDevice> {
  listed(&default_device(&cpal::default_host(), lid_closed())?)
}

/// The system default input device as the endpoint it is now; see
/// [`as_endpoint`].
fn default_input_endpoint(host: &cpal::Host) -> Option<cpal::Device> {
  host
    .default_input_device()
    .map(|device| as_endpoint(host, device))
}

/// The system default output device as the endpoint it is now; see
/// [`as_endpoint`].
pub(crate) fn default_output_endpoint(host: &cpal::Host) -> Option<cpal::Device> {
  host
    .default_output_device()
    .map(|device| as_endpoint(host, device))
}

/// On Windows, the endpoint `default` stands for now, opened by its id. A
/// stream built on the audio library's own default device follows later
/// default changes through a notification client whose callbacks set up
/// COM as single-threaded on the system's pool threads, after which other
/// audio activation on those threads fails (`RPC_E_CHANGED_MODE`). Every
/// stream here lives for one dictation or one sound, so the next one opens
/// the new default anyway. Elsewhere the default stays as it is: macOS
/// moves its stream to a new default with no such cost.
#[cfg(target_os = "windows")]
fn as_endpoint(host: &cpal::Host, default: cpal::Device) -> cpal::Device {
  let endpoint = default.id().ok().and_then(|id| host.device_by_id(&id));
  if endpoint.is_none() {
    tracing::warn!("dictation could not open the default audio device by its id");
  }
  endpoint.unwrap_or(default)
}

#[cfg(not(target_os = "windows"))]
const fn as_endpoint(_host: &cpal::Host, default: cpal::Device) -> cpal::Device {
  default
}

/// Whether the lid cuts the built-in microphone off now.
fn lid_closed() -> bool {
  #[cfg(target_os = "macos")]
  return stella_desktop_macos::lid_closed();
  #[cfg(not(target_os = "macos"))]
  false
}

/// The system default input device, or the built-in microphone in place of
/// a Bluetooth default while the lid is open.
fn default_device(host: &cpal::Host, lid_closed: bool) -> Option<cpal::Device> {
  let system_default = default_input_endpoint(host)?;
  let Some(listed_default) = listed(&system_default).filter(|device| device.bluetooth)
  else {
    return Some(system_default);
  };
  let devices = host
    .input_devices()
    .into_iter()
    .flatten()
    .filter_map(|device| listed(&device).map(|listed_device| (device, listed_device)))
    .collect::<Vec<_>>();
  let listed_devices = devices
    .iter()
    .map(|(_, listed_device)| listed_device.clone())
    .collect::<Vec<_>>();
  let preferred =
    dictation_microphone::without_choice(&listed_default, &listed_devices, lid_closed)
      .id
      .clone();
  Some(
    devices
      .into_iter()
      .find(|(_, listed_device)| listed_device.id == preferred)
      .map_or(system_default, |(device, _)| device),
  )
}

/// The device `choice` names when it is connected, otherwise the device
/// recorded without a choice, with the chosen name it stands in for.
fn pick_device(
  choice: Option<&Choice>,
  lid_closed: bool,
) -> Option<(cpal::Device, Option<String>)> {
  let host = cpal::default_host();
  if let Some(choice) = choice {
    let chosen = choice
      .id
      .parse::<cpal::DeviceId>()
      .ok()
      .and_then(|id| host.device_by_id(&id));
    if let Some(device) = chosen {
      return Some((device, None));
    }
    return Some((
      default_device(&host, lid_closed)?,
      Some(choice.name.clone()),
    ));
  }
  Some((default_device(&host, lid_closed)?, None))
}

/// Whether the closed lid cuts off the device named by `device_id`.
fn device_cut_off_by_lid(device_id: Option<&str>, lid_closed: bool) -> bool {
  lid_closed && device_id.is_some_and(dictation_microphone::cut_off_by_the_lid)
}

/// Opens `choice` in the format that delivers its sound: the one it did
/// this session, the system's, then the device's others (see
/// [`dictation_stream_format`]); on macOS only at the device's current
/// rate. Only a microphone stella may hear is listened to: a denied one
/// delivers zeros in every format, and opens once so its recording fails
/// into the permission notice.
fn open_stream(
  choice: Option<&Choice>,
  metered: bool,
  signals: &Sender<CaptureSignal>,
  generation: u64,
) -> Result<(cpal::Stream, Opened), OpenFailure> {
  let lid_closed = lid_closed();
  let (device, missing) =
    pick_device(choice, lid_closed).ok_or(OpenFailure::Microphone)?;
  let key = device.id().ok().map(|id| id.to_string());
  if device_cut_off_by_lid(key.as_deref(), lid_closed) {
    // It would open and record nothing but silence: say so at the press.
    tracing::info!("dictation microphone is cut off by the closed lid");
    return Err(OpenFailure::LidClosed);
  }
  let remembered = key.as_deref().and_then(dictation_stream_format::remembered);
  let system = device
    .default_input_config()
    .inspect_err(|error| {
      tracing::warn!(%error, "dictation microphone names no format; trying the ones it lists");
    })
    .ok();
  let candidates = formats(&device, remembered, system.as_ref());
  // Dictation starts immediately. Its capture loop listens even to proven
  // formats and can be stopped while a headset is waking up.
  let probe = !metered
    && remembered.is_none()
    && crate::permissions::microphone_status() == PermissionStatus::Granted;
  let input = listed(&device).map(Arc::new);
  let settled = dictation_stream_format::settle(
    candidates,
    probe,
    |format| {
      let (stream, mut opened) =
        open_in(&device, format, metered, signals, generation)?;
      lock(&opened.tape).input.clone_from(&input);
      opened.device = input.as_ref().map(|device| device.name.clone());
      opened.missing.clone_from(&missing);
      opened.lid_closed = lid_closed;
      Some((stream, opened))
    },
    |(_, opened): &(cpal::Stream, Opened)| listen(opened),
  )
  .ok_or(OpenFailure::Microphone)?;
  if settled.learned
    && let Some(key) = key
  {
    if system.as_ref().and_then(Format::of) != Some(settled.format) {
      tracing::info!(
        channels = settled.format.channels,
        rate = settled.format.rate,
        sample = ?settled.format.sample,
        "dictation microphone records in a format of its own this session"
      );
    }
    dictation_stream_format::remember(key, settled.format);
  }
  Ok(settled.stream)
}

/// The formats to try on `device`, in order.
fn formats(
  device: &cpal::Device,
  remembered: Option<Format>,
  system: Option<&cpal::SupportedStreamConfig>,
) -> impl Iterator<Item = Candidate> {
  Candidates::new(Platform::CURRENT, remembered, system, || {
    device
      .supported_input_configs()
      .map(Iterator::collect)
      .unwrap_or_else(|error| {
        tracing::warn!(%error, "dictation microphone lists no formats");
        Vec::new()
      })
  })
}

/// Looks up the exact microphone `device_id` that started recording so a
/// transient reopen never silently switches to another microphone.
fn pick_same_device(device_id: Option<&str>) -> Option<cpal::Device> {
  let id = device_id?.parse::<cpal::DeviceId>().ok()?;
  cpal::default_host().device_by_id(&id)
}

/// Chooses the first candidate that opens and either was already proven for
/// this device or delivers non-zero sound before `wait_for_sound` gives up.
fn select_reopened_candidate<S>(
  candidates: impl IntoIterator<Item = dictation_stream_format::Candidate>,
  mut open: impl FnMut(Format) -> Option<(S, Arc<std::sync::atomic::AtomicBool>)>,
  mut wait_for_sound: impl FnMut(&std::sync::atomic::AtomicBool) -> bool,
) -> Option<(S, Format, bool)> {
  for dictation_stream_format::Candidate { format, proven } in candidates {
    let Some((stream, heard_sound)) = open(format) else {
      continue;
    };
    if proven {
      return Some((stream, format, false));
    }
    if wait_for_sound(&heard_sound) {
      return Some((stream, format, true));
    }
    drop(stream);
  }
  None
}

/// Waits until `heard_sound` observes a non-zero sample or `deadline` passes
/// (or recording stops).
fn wait_for_reopened_sound(
  tape: &Shared,
  heard_sound: &std::sync::atomic::AtomicBool,
  signals: &Signals,
  deadline: Instant,
) -> bool {
  loop {
    if heard_sound.load(std::sync::atomic::Ordering::Relaxed) {
      return true;
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
      return false;
    }
    if signals.recovery_interrupted(tape, PROBE_POLL.min(remaining)) {
      return false;
    }
  }
}

/// Reopens the same microphone `device_id` into the existing `tape` after a
/// transient stream error, adapting sample rate or channel count if the
/// device switched profile (for example Bluetooth A2DP to HFP call mode).
/// Unproven formats (such as a new default after a macOS rate change) must
/// deliver non-zero audio before `deadline` to count as recovered.
#[allow(clippy::too_many_arguments)]
fn reopen_stream_into_tape(
  device_id: Option<&str>,
  lid_closed: bool,
  tape: &Shared,
  target_channels: usize,
  target_rate: u32,
  limit: usize,
  metered: bool,
  signals: &Signals,
  generation: u64,
  deadline: Instant,
) -> Option<cpal::Stream> {
  if device_cut_off_by_lid(device_id, lid_closed) {
    return None;
  }
  let device = pick_same_device(device_id)?;
  let key = device_id.map(str::to_string);
  let remembered = key.as_deref().and_then(dictation_stream_format::remembered);
  let system = device.default_input_config().ok();
  let candidates = formats(&device, remembered, system.as_ref());
  let (stream, format, learned) = select_reopened_candidate(
    candidates,
    |format| {
      if signals.recovery_interrupted(tape, Duration::ZERO) {
        return None;
      }
      open_into_tape(
        &device,
        format,
        tape,
        target_channels,
        target_rate,
        limit,
        metered,
        &signals.sender,
        generation,
      )
    },
    |heard_sound| wait_for_reopened_sound(tape, heard_sound, signals, deadline),
  )?;
  if learned && let Some(key) = key {
    dictation_stream_format::remember(key, format);
  }
  Some(stream)
}

/// The microphone a stalled recording goes on with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StallTarget<'a> {
  /// A live dictation remains on its current endpoint across pauses and stalls.
  Current,
  /// The chosen microphone, or the system default without a choice or while
  /// the choice is not connected.
  Picked(Option<&'a Choice>),
  /// The system default in place of a choice that opens but delivers nothing.
  Default(&'a Choice),
}

impl<'a> StallTarget<'a> {
  /// Attempts take turns, so a dead choice does not use up the time the
  /// system default could record in.
  const fn of(choice: Option<&'a Choice>, attempt: usize) -> Self {
    match choice {
      Some(choice) if attempt % 2 == 1 => Self::Default(choice),
      Some(_) | None => Self::Picked(choice),
    }
  }

  const fn choice(self) -> Option<&'a Choice> {
    match self {
      Self::Current => None,
      Self::Picked(choice) => choice,
      Self::Default(choice) => Some(choice),
    }
  }

  /// How long one attempt waits, of the `remaining` time for all.
  fn wait(self, remaining: Duration) -> Duration {
    match self {
      Self::Picked(Some(_)) => remaining.min(STALL_REOPEN_BUDGET / 2),
      Self::Current | Self::Picked(None) | Self::Default(_) => remaining,
    }
  }
}

/// Resolves the device to reopen after a stall or pause, honoring the lid
/// state captured at the press.
fn resolve_stall_device<D>(
  target: StallTarget<'_>,
  current_id: Option<&str>,
  lid_closed: bool,
  pick_same: impl FnOnce(Option<&str>) -> Option<D>,
  pick_choice: impl FnOnce(Option<&Choice>, bool) -> Option<D>,
  pick_default: impl FnOnce(bool) -> Option<D>,
  device_id: impl Fn(&D) -> Option<String>,
) -> Option<(D, Option<String>)> {
  let device = match target {
    StallTarget::Current => pick_same(current_id)?,
    StallTarget::Picked(choice) => pick_choice(choice, lid_closed)?,
    StallTarget::Default(_) => pick_default(lid_closed)?,
  };
  let key = device_id(&device);
  if device_cut_off_by_lid(key.as_deref(), lid_closed) {
    return None;
  }
  Some((device, key))
}

/// Opens `target` onto the tape of a stalled recording. Only a stream that
/// delivers counts: a stalled device often opens and starts all the same.
/// Silence is no failure, as a muted microphone delivers it too.
fn reopen_after_stall(
  target: StallTarget<'_>,
  opened: &Opened,
  metered: bool,
  signals: &Signals,
  generation: u64,
  remaining: Duration,
) -> Option<cpal::Stream> {
  let deadline = Instant::now() + target.wait(remaining);
  let current_id = lock(&opened.tape)
    .input
    .as_ref()
    .map(|input| input.id.clone());
  let (device, key) = resolve_stall_device(
    target,
    current_id.as_deref(),
    opened.lid_closed,
    pick_same_device,
    |choice, lid_closed| pick_device(choice, lid_closed).map(|(device, _)| device),
    |lid_closed| default_device(&cpal::default_host(), lid_closed),
    |device| device.id().ok().map(|id| id.to_string()),
  )?;
  let remembered = key.as_deref().and_then(dictation_stream_format::remembered);
  let system = device.default_input_config().ok();
  let probe = !metered
    && remembered.is_none()
    && crate::permissions::microphone_status() == PermissionStatus::Granted;
  // Counted for each format: what one delivered says nothing about the next.
  let before = Cell::new(lock(&opened.tape).buffers);
  let delivers = || lock(&opened.tape).buffers > before.get();
  let mut interrupted = false;
  let settled = dictation_stream_format::settle(
    formats(&device, remembered, system.as_ref()),
    probe,
    |format| {
      if signals.recovery_interrupted(&opened.tape, Duration::ZERO) {
        return None;
      }
      before.set(lock(&opened.tape).buffers);
      open_into_tape(
        &device,
        format,
        &opened.tape,
        opened.channels,
        opened.rate,
        opened.limit,
        metered,
        &signals.sender,
        generation,
      )
    },
    |(_, heard_sound)| {
      let heard =
        listen_reopened(&opened.tape, heard_sound, delivers, signals, deadline);
      interrupted = heard == Heard::Undecided;
      heard
    },
  )?;
  if !delivers()
    && (interrupted || !signals.wait_until(&opened.tape, deadline, delivers))
  {
    return None;
  }
  if settled.learned
    && let Some(key) = &key
  {
    dictation_stream_format::remember(key.clone(), settled.format);
  }
  let input = listed(&device).map(Arc::new);
  let using = input.as_ref().map(|device| device.name.clone());
  // Told once: a recording that began on the system default said so then.
  let missing = target
    .choice()
    .filter(|choice| {
      opened.missing.is_none() && key.as_deref() != Some(choice.id.as_str())
    })
    .map(|choice| choice.name.clone());
  let mut tape = lock(&opened.tape);
  tape.input = input;
  tape.awaiting_input = false;
  if let Some(missing) = missing {
    tape.fallback = Some(Fallback { missing, using });
  }
  drop(tape);
  Some(settled.stream.0)
}

/// What a stream reopened onto a tape in use delivers: sound, a second of
/// zeros, or neither before `deadline`, a failure or the end of recording.
fn listen_reopened(
  tape: &Shared,
  heard_sound: &AtomicBool,
  delivers: impl Fn() -> bool,
  signals: &Signals,
  deadline: Instant,
) -> Heard {
  let mut first_buffer = None;
  let told = signals.wait_until(tape, deadline, || {
    heard_sound.load(Ordering::Relaxed)
      || (delivers()
        && first_buffer.get_or_insert_with(Instant::now).elapsed() >= REOPENED_SILENCE)
  });
  if heard_sound.load(Ordering::Relaxed) {
    Heard::Sound
  } else if told {
    Heard::Silence
  } else {
    Heard::Undecided
  }
}

#[allow(clippy::too_many_arguments)]
fn switch_input<D, S, I>(
  opened: &Opened,
  active: &mut LiveInput<S>,
  id: Option<&str>,
  resolve: impl FnOnce(Option<&str>, bool) -> Option<(D, InputDevice)>,
  candidates: impl FnOnce(&D) -> I,
  mut open: impl FnMut(&D, Format) -> Option<(S, Arc<InputProbe>)>,
  mut wait: impl FnMut(&InputProbe) -> ReplacementWait,
  save: impl FnOnce() -> bool,
) -> Result<(), OpenFailure>
where
  I: IntoIterator<Item = Format>,
{
  if device_cut_off_by_lid(id, opened.lid_closed) {
    return Err(OpenFailure::LidClosed);
  }
  let (device, input) =
    resolve(id, opened.lid_closed).ok_or(OpenFailure::Microphone)?;
  if device_cut_off_by_lid(Some(&input.id), opened.lid_closed) {
    return Err(OpenFailure::LidClosed);
  }
  for format in candidates(&device) {
    if lock(&opened.tape).switch.is_some() {
      return Err(OpenFailure::Microphone);
    }
    let Some((stream, probe)) = open(&device, format) else {
      continue;
    };
    let waited = wait(&probe);
    if waited == ReplacementWait::Ready
      && probe.delivered.load(Ordering::Acquire)
      && !probe.failed.load(Ordering::Acquire)
    {
      return if replace_input(active, &opened.tape, stream, input, format, &probe, save)
      {
        Ok(())
      } else {
        Err(OpenFailure::Microphone)
      };
    }
    drop(stream);
    if waited == ReplacementWait::Interrupted {
      return Err(OpenFailure::Microphone);
    }
  }
  Err(OpenFailure::Microphone)
}

fn switch_microphone(
  opened: &Opened,
  active: &mut LiveInput<cpal::Stream>,
  generation: u64,
  signals: &Signals,
  id: Option<&str>,
) -> Result<(), OpenFailure> {
  let total_deadline = Instant::now() + FIRST_BUFFER_WITHIN;
  switch_input(
    opened,
    active,
    id,
    |id, lid_closed| {
      let device = match id {
        Some(id) => pick_same_device(Some(id)),
        None => default_device(&cpal::default_host(), lid_closed),
      }?;
      let input = listed(&device)?;
      Some((device, input))
    },
    |device| {
      let remembered = device
        .id()
        .ok()
        .and_then(|id| dictation_stream_format::remembered(&id.to_string()));
      let system = device.default_input_config().ok();
      formats(device, remembered, system.as_ref())
        .map(|candidate| candidate.format)
        .collect::<Vec<_>>()
    },
    |device, format| {
      if signals.stopped.get()
        || signals.pause_requested.get()
        || Instant::now() >= total_deadline
      {
        return None;
      }
      let probe = Arc::new(InputProbe::default());
      let target = TapeTarget {
        tape: opened.tape.clone(),
        source_channels: usize::from(format.channels),
        source_rate: format.rate,
        target_channels: opened.channels,
        target_rate: opened.rate,
        limit: opened.limit,
        metered: true,
        signals: signals.sender.clone(),
        generation,
        heard_sound: Arc::default(),
        probe: Some(probe.clone()),
      };
      let (stream, _) = play_stream(device, format, target)?;
      Some((stream, probe))
    },
    |probe| {
      let remaining = total_deadline.saturating_duration_since(Instant::now());
      if remaining.is_zero() {
        return ReplacementWait::Interrupted;
      }
      let budget = SWITCH_CANDIDATE_BUDGET.min(remaining);
      let outcome = signals.wait_for_replacement(&opened.tape, budget, || {
        probe.delivered.load(Ordering::Acquire) || probe.failed.load(Ordering::Acquire)
      });
      if outcome == ReplacementWait::TimedOut && Instant::now() >= total_deadline {
        ReplacementWait::Interrupted
      } else {
        outcome
      }
    },
    || dictation_microphone::choose(id).is_ok(),
  )
}

fn replace_input<S>(
  active: &mut LiveInput<S>,
  tape: &Shared,
  stream: S,
  input: InputDevice,
  format: Format,
  probe: &InputProbe,
  save: impl FnOnce() -> bool,
) -> bool {
  if !probe.delivered.load(Ordering::Acquire)
    || probe.failed.load(Ordering::Acquire)
    || !save()
    || probe.failed.load(Ordering::Acquire)
  {
    return false;
  }
  // Closing a stream can invoke its last callback. Keep the tape unlocked
  // until it has returned, then start a new silence interval.
  if !active.keep(stream) {
    return false;
  }
  {
    let mut tape = lock(tape);
    tape.begin_format(format);
    tape.mark_stream_playing(Instant::now());
    tape.input = Some(Arc::new(input));
    tape.latest_dbfs = None;
    tape.awaiting_input = false;
    tape.no_sound_warned = false;
  }
  probe.committed.store(true, Ordering::Release);
  true
}

/// A playing stream on `device` in `format`, recording onto a tape of its
/// own.
fn open_in(
  device: &cpal::Device,
  format: Format,
  metered: bool,
  signals: &Sender<CaptureSignal>,
  generation: u64,
) -> Option<(cpal::Stream, Opened)> {
  let channels = usize::from(format.channels);
  let rate = format.rate;
  let limit = MAX_RECORDING_SECONDS * rate as usize * channels;
  let tape = Shared::default();
  let (stream, _heard_sound) = open_into_tape(
    device, format, &tape, channels, rate, limit, metered, signals, generation,
  )?;
  Some((
    stream,
    Opened {
      tape,
      channels,
      rate,
      limit,
      device: None,
      missing: None,
      lid_closed: false,
    },
  ))
}

/// Resets format state on `tape`, opens and plays the stream, and stamps
/// `stream_started` only AFTER `open_and_play` returns so the 120 ms grace
/// window counts from the stream playing rather than from before device open.
fn start_stream_on_tape<R>(
  tape: &Shared,
  format: Format,
  open_and_play: impl FnOnce() -> Option<R>,
  now: impl FnOnce() -> Instant,
) -> Option<R> {
  lock(tape).begin_format(format);
  let started = open_and_play()?;
  lock(tape).mark_stream_playing(now());
  Some(started)
}

#[allow(clippy::too_many_arguments)]
fn open_into_tape(
  device: &cpal::Device,
  format: Format,
  tape: &Shared,
  target_channels: usize,
  target_rate: u32,
  limit: usize,
  metered: bool,
  signals: &Sender<CaptureSignal>,
  generation: u64,
) -> Option<(cpal::Stream, Arc<std::sync::atomic::AtomicBool>)> {
  start_stream_on_tape(
    tape,
    format,
    || {
      play_stream(
        device,
        format,
        TapeTarget {
          tape: Arc::clone(tape),
          source_channels: usize::from(format.channels),
          source_rate: format.rate,
          target_channels,
          target_rate,
          limit,
          metered,
          signals: signals.clone(),
          generation,
          heard_sound: Arc::default(),
          probe: None,
        },
      )
    },
    Instant::now,
  )
}

fn play_stream(
  device: &cpal::Device,
  format: Format,
  target: TapeTarget,
) -> Option<(cpal::Stream, Arc<AtomicBool>)> {
  let stream_config = cpal::StreamConfig {
    channels: format.channels,
    sample_rate: format.rate,
    buffer_size: cpal::BufferSize::Default,
  };
  let heard_sound = Arc::clone(&target.heard_sound);
  let stream = match format.sample {
    Sample::F32 => build::<f32>(device, &stream_config, target),
    Sample::I32 => build::<i32>(device, &stream_config, target),
    Sample::I16 => build::<i16>(device, &stream_config, target),
    Sample::U16 => build::<u16>(device, &stream_config, target),
  }?;
  if let Err(error) = stream.play() {
    tracing::warn!(%error, "dictation microphone stream did not start");
    return None;
  }
  Some((stream, heard_sound))
}

/// What the first second of a fresh stream delivered, listened to until it
/// tells, the stream stops, or [`PROBE_WAIT`] passes.
fn listen(opened: &Opened) -> Heard {
  let mut probe = SilenceProbe::new(opened.rate, opened.channels);
  let mut seen = 0;
  let deadline = Instant::now() + PROBE_WAIT;
  loop {
    let heard = {
      let tape = lock(&opened.tape);
      if tape.lost {
        return Heard::Undecided;
      }
      let heard = probe.push(&tape.samples[seen..]);
      seen = tape.samples.len();
      heard
    };
    if heard != Heard::Undecided || Instant::now() >= deadline {
      return heard;
    }
    thread::sleep(PROBE_POLL);
  }
}

/// Whether a stream error may be a transient device restart (such as a
/// Bluetooth headset switching from A2DP playback to HFP call mode) worth
/// bridging within [`STREAM_REOPEN_BUDGET`].
const fn may_recover(kind: cpal::ErrorKind) -> bool {
  matches!(
    kind,
    cpal::ErrorKind::StreamInvalidated | cpal::ErrorKind::DeviceNotAvailable
  )
}

/// Whether a stream error means no more audio comes, rather than a glitch
/// or a reroute the stream survives.
const fn ends_capture(kind: cpal::ErrorKind) -> bool {
  matches!(
    kind,
    cpal::ErrorKind::DeviceNotAvailable
      | cpal::ErrorKind::HostUnavailable
      | cpal::ErrorKind::StreamInvalidated
  )
}

/// Adapts interleaved audio from a reopened stream to the tape's original
/// sample rate and channel count so capture bridges cleanly across a
/// Bluetooth profile switch (for example 48 kHz A2DP to 16 kHz HFP). `mixer`
/// belongs to the reopened stream; the tape gets its mix on every channel,
/// which leaves the weights of the tape's own mixer as they were.
fn adapt_reopened_samples(
  samples: &[f32],
  mixer: &mut ChannelMixer,
  source_rate: u32,
  target_channels: usize,
  target_rate: u32,
) -> Vec<f32> {
  let mono = mixer.mix(samples);
  let resampled = if source_rate == target_rate {
    mono
  } else {
    crate::dictation_audio::resample(&mono, source_rate, target_rate)
  };
  if target_channels <= 1 {
    return resampled;
  }
  let mut interleaved = Vec::with_capacity(resampled.len() * target_channels);
  for sample in resampled {
    for _ in 0..target_channels {
      interleaved.push(sample);
    }
  }
  interleaved
}

/// Until a new stream delivers a buffer and the preference is saved,
/// neither its samples nor its errors may affect the old recording.
#[derive(Default)]
struct InputProbe {
  delivered: AtomicBool,
  failed: AtomicBool,
  committed: AtomicBool,
}

struct TapeTarget {
  probe: Option<Arc<InputProbe>>,
  tape: Shared,
  source_channels: usize,
  source_rate: u32,
  target_channels: usize,
  target_rate: u32,
  limit: usize,
  metered: bool,
  signals: Sender<CaptureSignal>,
  generation: u64,
  heard_sound: Arc<std::sync::atomic::AtomicBool>,
}

impl TapeTarget {
  fn write<T: SizedSample>(&self, data: &[T], mixer: &mut ChannelMixer)
  where
    f32: FromSample<T>,
  {
    if let Some(probe) = &self.probe
      && !probe.committed.load(Ordering::Acquire)
    {
      if !data.is_empty() {
        probe.delivered.store(true, Ordering::Release);
      }
      return;
    }
    let mut tape = lock(&self.tape);
    tape.observe(data, &self.heard_sound);
    // The limit counts everything recorded, taken or not.
    let room = self.limit.saturating_sub(tape.taken + tape.samples.len());
    if room == 0 {
      return;
    }
    let start = tape.samples.len();
    if self.source_channels != self.target_channels
      || self.source_rate != self.target_rate
    {
      let raw = data
        .iter()
        .map(|sample| sample.to_sample::<f32>())
        .collect::<Vec<_>>();
      let adapted = adapt_reopened_samples(
        &raw,
        mixer,
        self.source_rate,
        self.target_channels,
        self.target_rate,
      );
      tape.samples.extend(adapted.into_iter().take(room));
    } else {
      tape.samples.extend(
        data
          .iter()
          .take(room)
          .map(|sample| sample.to_sample::<f32>()),
      );
    }
    if self.metered && tape.samples.len() > start {
      let dbfs = level_dbfs(&tape.samples[start..]);
      tape.push_level(dbfs);
    }
  }
}

fn build<T>(
  device: &cpal::Device,
  config: &cpal::StreamConfig,
  target: TapeTarget,
) -> Option<cpal::Stream>
where
  T: SizedSample,
  f32: FromSample<T>,
{
  let failed = Arc::clone(&target.tape);
  let probe = target.probe.clone();
  let generation = target.generation;
  let signals = target.signals.clone();
  let mut mixer = ChannelMixer::new(target.source_channels, target.source_rate);
  device
    .build_input_stream(
      *config,
      move |data: &[T], _info: &cpal::InputCallbackInfo| target.write(data, &mut mixer),
      move |error: cpal::Error| {
        if let Some(probe) = &probe
          && !probe.committed.load(Ordering::Acquire)
        {
          probe.failed.store(true, Ordering::Release);
          return;
        }
        let kind = error.kind();
        tracing::warn!(%error, "dictation audio stream failed");
        if may_recover(kind) {
          if signals
            .send(CaptureSignal::StreamError { generation, kind })
            .is_err()
          {
            lock(&failed).lost = true;
          }
        } else if ends_capture(kind) {
          lock(&failed).lost = true;
        }
      },
      None,
    )
    .ok()
}

#[cfg(test)]
mod tests {
  use std::sync::atomic::{AtomicU64, AtomicUsize};

  use super::*;

  #[test]
  fn tape_level_tracks_peak_until_taken_and_ignores_non_finite() {
    let mut tape = Tape::default();
    assert_eq!(tape.take_level(), None);

    tape.push_level(-52.0);
    tape.push_level(-28.5);
    tape.push_level(-44.0);
    tape.push_level(f32::NAN);
    tape.push_level(f32::INFINITY);

    assert_eq!(tape.take_level(), Some(-28.5));
    assert_eq!(tape.take_level(), None);
  }

  #[test]
  fn a_spoken_instruction_counts_as_applied_only_when_cleanup_took_it() {
    assert!(instruction_applied(true, Cleanup::Applied));
    for cleanup in [
      Cleanup::Off,
      Cleanup::AppliedWithoutInstructions,
      Cleanup::Skipped,
      Cleanup::SkippedBySpeaker,
      Cleanup::TimedOut,
      Cleanup::TooLong,
    ] {
      assert!(!instruction_applied(true, cleanup), "{cleanup:?}");
    }
    assert!(!instruction_applied(false, Cleanup::Applied));
  }

  /// The openings a press goes through, one per step.
  fn openings(timing: CueTiming, steps: &[(OpeningEvent, FirstAudio)]) -> Vec<Opening> {
    let mut opening = Opening::Pressed;
    steps
      .iter()
      .map(|&(event, audio)| {
        opening = next_opening(opening, event, audio, timing);
        opening
      })
      .collect()
  }

  const HOLD: OpeningEvent = OpeningEvent::HoldReached;
  const TICK: OpeningEvent = OpeningEvent::Listened;
  const SILENT: FirstAudio = FirstAudio::Pending;
  const AUDIO: FirstAudio = FirstAudio::Arrived;

  #[test]
  fn a_cold_microphone_holds_the_start_sound_until_its_first_audio() {
    assert_eq!(
      openings(
        CueTiming::AfterFirstAudio,
        &[
          (TICK, SILENT),
          (HOLD, SILENT),
          (TICK, SILENT),
          (TICK, AUDIO)
        ],
      ),
      [
        Opening::Pressed,
        Opening::AwaitingAudio,
        Opening::AwaitingAudio,
        Opening::Begun,
      ],
    );
  }

  #[test]
  fn a_microphone_already_delivering_sounds_at_the_hold() {
    assert_eq!(
      openings(CueTiming::AfterFirstAudio, &[(TICK, AUDIO), (HOLD, AUDIO)]),
      [Opening::Pressed, Opening::Begun],
    );
  }

  #[test]
  fn audio_before_the_hold_never_begins_a_tap() {
    assert_eq!(
      openings(
        CueTiming::AfterFirstAudio,
        &[(TICK, SILENT), (TICK, AUDIO), (TICK, AUDIO)],
      ),
      [Opening::Pressed; 3],
    );
  }

  #[test]
  fn elsewhere_the_start_sound_keeps_to_the_hold() {
    assert_eq!(
      openings(CueTiming::AtHold, &[(TICK, SILENT), (HOLD, SILENT)]),
      [Opening::Pressed, Opening::Begun],
    );
  }

  /// A Bluetooth microphone that delivered `data`, as a recording hears it.
  fn bluetooth_tape(data: &[f32]) -> Tape {
    let mut tape = Tape {
      input: Some(Arc::new(InputDevice {
        name: "BT Mic".into(),
        id: "bt-mic".into(),
        bluetooth: true,
        built_in: false,
      })),
      ..Tape::default()
    };
    tape.begin_format(Format {
      channels: 1,
      rate: 16_000,
      sample: Sample::F32,
    });
    tape.observe(data, &AtomicBool::new(false));
    tape.samples.extend_from_slice(data);
    tape
  }

  #[test]
  fn each_system_times_the_start_cue_its_own_way() {
    let expected = match std::env::consts::OS {
      "macos" => CueTiming::AfterFirstAudio,
      _ => CueTiming::AtHold,
    };
    assert_eq!(CUE_TIMING, expected);
  }

  #[test]
  fn bluetooth_start_cue_plays_when_this_system_times_it() {
    match CUE_TIMING {
      CueTiming::AfterFirstAudio => bluetooth_start_cue_waits_for_audio(),
      CueTiming::AtHold => bluetooth_start_cue_plays_at_the_hold(),
    }
  }

  fn bluetooth_start_cue_plays_at_the_hold() {
    let go = |opening, event, tape: &Tape, keying| {
      let at = BLUETOOTH_FIRST_AUDIO_CAP;
      opening_from_tape(opening, event, tape, 16_000 * 60, keying, at, CUE_TIMING)
    };
    let quiet = [0.00005_f32, -0.00005].repeat(800);
    // Before any audio, in near-silence and with sound: at the hold, no
    // sooner, and with nothing to log.
    for data in [&[][..], &quiet, &[0.1, -0.1]] {
      let tape = bluetooth_tape(data);
      assert_eq!(
        go(Opening::Pressed, TICK, &tape, Keying::Held),
        (Opening::Pressed, None)
      );
      assert_eq!(
        go(Opening::Pressed, HOLD, &tape, Keying::Held),
        (Opening::Begun, None)
      );
      // Nothing waits for the microphone's level, so nothing measures it.
      assert!(!tape.audible && tape.silence_dbfs.is_none());
    }
    assert_eq!(
      start_action(Opening::Pressed, Opening::Begun, Keying::Held, false, false),
      StartAction::SoundAndMedia
    );
    // It stays begun through a pause and a lost microphone: no second cue.
    let mut lost = bluetooth_tape(&quiet);
    lost.lost = true;
    for keying in [Keying::Pausing, Keying::Paused, Keying::Locked] {
      assert_eq!(
        go(Opening::Begun, TICK, &lost, keying),
        (Opening::Begun, None)
      );
      assert_eq!(
        start_action(Opening::Begun, Opening::Begun, keying, false, true),
        StartAction::None
      );
    }
  }

  /// Keeps every sample and respects the key's state while it waits.
  fn bluetooth_start_cue_waits_for_audio() {
    let chunk = |dbfs: f32| -> Vec<f32> {
      let a = 10.0_f32.powf(dbfs / 20.0);
      (0..1_600)
        .map(|i| if i % 2 == 0 { a } else { -a })
        .collect()
    };
    let mk = |bluetooth, data: &[f32]| {
      let mut t = Tape {
        input: Some(Arc::new(InputDevice {
          name: "Mic".into(),
          id: "mic".into(),
          bluetooth,
          built_in: false,
        })),
        ..Tape::default()
      };
      t.begin_format(Format {
        channels: 1,
        rate: 16_000,
        sample: Sample::F32,
      });
      t.observe(data, &AtomicBool::new(false));
      t.samples.extend_from_slice(data);
      t
    };
    let go = |o, e, t: &Tape, k, at| {
      opening_from_tape(o, e, t, 16_000 * 60, k, at, CueTiming::AfterFirstAudio)
    };
    let (cap, inj, room) = (BLUETOOTH_FIRST_AUDIO_CAP, chunk(-86.0), chunk(-55.0));
    let (p, a, b, r) = (
      Opening::Pressed,
      Opening::AwaitingAudio,
      Opening::Begun,
      Opening::Retired,
    );
    let (h, l) = (Keying::Held, Keying::Locked);

    assert_eq!(
      level_dbfs_from(&[f32::NAN, f32::INFINITY], |&s| s),
      crate::dictation_audio::SILENT_DBFS
    );
    assert!(level_dbfs_from(&[f32::NAN, 0.1, -0.1], |&s| s) > -30.0);

    // Wired silent first chunk arrives at once with no level work or log.
    let wired = mk(false, &[0.0_f32; 1_600]);
    assert!(!wired.audible && wired.silence_dbfs.is_none());
    assert_eq!(go(p, HOLD, &wired, h, Duration::ZERO), (b, None));

    // Sound in the very first Bluetooth chunk -> outcome=sound, no silence_dbfs.
    let imm = mk(true, &room);
    assert_eq!(
      go(p, HOLD, &imm, h, millis(50)),
      (
        b,
        Some(BluetoothStart {
          waited_ms: 50,
          outcome: BluetoothOutcome::Sound,
          silence_dbfs: None,
        })
      )
    );

    // Injected silence waits until room noise at 1 s; all pre-cue samples stay on tape.
    let mut bt = mk(true, &inj);
    assert_eq!(go(p, TICK, &bt, Keying::Pausing, cap), (p, None));
    assert_eq!(go(p, HOLD, &bt, h, millis(100)), (a, None));
    assert_eq!(go(a, TICK, &bt, h, millis(900)), (a, None));
    bt.observe(&room, &AtomicBool::new(false));
    bt.samples.extend_from_slice(&room);
    assert_eq!(
      go(a, TICK, &bt, h, millis(1_000)),
      (
        b,
        Some(BluetoothStart {
          waited_ms: 1_000,
          outcome: BluetoothOutcome::Sound,
          silence_dbfs: Some(-86),
        })
      )
    );
    assert_eq!(bt.samples, [inj.clone(), room.clone()].concat());

    // Exact zeros never hit cap; switch from A to B while waiting resets wait and plays once.
    let mut sw = mk(true, &[0.0_f32; 1_600]);
    assert_eq!(go(a, TICK, &sw, h, cap), (a, None));
    sw.begin_format(Format {
      channels: 1,
      rate: 16_000,
      sample: Sample::F32,
    });
    sw.no_sound_warned = false;
    sw.observe(&room, &AtomicBool::new(false));
    assert_eq!(go(a, TICK, &sw, h, millis(50)).0, b);
    assert_eq!(
      start_action(a, b, h, false, false),
      StartAction::SoundAndMedia
    );

    // Near-silence hits cap at 2.5 s.
    let silent = mk(true, &inj);
    assert_eq!(go(a, TICK, &silent, h, cap - millis(1)), (a, None));
    assert_eq!(
      go(a, TICK, &silent, h, cap),
      (
        b,
        Some(BluetoothStart {
          waited_ms: 2_500,
          outcome: BluetoothOutcome::Cap,
          silence_dbfs: Some(-86),
        })
      )
    );

    // "No sound" set without reopen retires opening; sound 10 s later clears banner, no late cue.
    let mut warned = mk(true, &[0.0_f32; 1_600]);
    warned.no_sound_warned = true;
    assert_eq!(go(a, TICK, &warned, h, millis(2_000)).0, r);
    warned.no_sound_warned = false;
    warned.observe(&room, &AtomicBool::new(false));
    assert_eq!(go(r, TICK, &warned, h, millis(12_000)), (r, None));

    // Pause before cap retires opening; resume starts media only (no late/second cue).
    let mut paused = mk(true, &inj);
    assert_eq!(go(a, TICK, &paused, Keying::Pausing, cap).0, r);
    assert_eq!(
      start_action(a, r, Keying::Pausing, false, false),
      StartAction::None
    );
    paused.observe(&room, &AtomicBool::new(false));
    assert_eq!(go(r, TICK, &paused, l, cap), (r, None));
    assert_eq!(start_action(r, r, l, false, false), StartAction::MediaOnly);
    assert_eq!(start_action(r, r, l, false, true), StartAction::None);

    let mut lost = mk(true, &inj);
    lost.lost = true;
    assert_eq!(go(a, TICK, &lost, h, cap).0, r);
    assert_eq!(start_action(a, r, h, true, false), StartAction::None);
  }

  #[test]
  fn queued_pause_in_tick_never_plays_the_bluetooth_start_cue_late() {
    match CUE_TIMING {
      CueTiming::AfterFirstAudio => queued_pause_retires_a_waiting_start_cue(),
      CueTiming::AtHold => queued_pause_leaves_a_played_start_cue(),
    }
  }

  fn queued_pause_leaves_a_played_start_cue() {
    let tape: Shared = Arc::new(Mutex::new(bluetooth_tape(&[0.1, -0.1])));
    let mut keying = Keying::Resuming;
    let mut pending = Some(PauseRequest::Pause);
    // The cue played at the hold.
    let mut opening = Opening::Begun;
    let mut bluetooth_start = None;
    let mut tick = |keying: &mut Keying, tape_paused| {
      let (signal, _preview) = advance_pause_and_opening(
        keying,
        &mut pending,
        tape_paused,
        &mut opening,
        &mut bluetooth_start,
        &tape,
        CUE_TIMING,
      );
      assert_eq!((opening, bluetooth_start), (Opening::Begun, None));
      let after = opening_from_tape(
        opening,
        TICK,
        &lock(&tape),
        16_000 * 60,
        *keying,
        BLUETOOTH_FIRST_AUDIO_CAP,
        CUE_TIMING,
      );
      assert_eq!(after, (Opening::Begun, None));
      assert_eq!(
        start_action(opening, after.0, *keying, false, true),
        StartAction::None
      );
      signal
    };
    assert!(matches!(
      tick(&mut keying, false),
      Some(CaptureSignal::Pause)
    ));
    assert_eq!(keying, Keying::Pausing);
    assert!(tick(&mut keying, true).is_none());
    assert_eq!(keying, Keying::Paused);
    keying = Keying::Resuming;
    assert!(tick(&mut keying, false).is_none());
    assert_eq!(keying, Keying::Locked);
  }

  /// A late first audio after the resume plays no start cue either.
  fn queued_pause_retires_a_waiting_start_cue() {
    let chunk = |dbfs: f32| -> Vec<f32> {
      let a = 10.0_f32.powf(dbfs / 20.0);
      (0..1_600)
        .map(|i| if i % 2 == 0 { a } else { -a })
        .collect()
    };
    let inj = chunk(-86.0);
    let room = chunk(-55.0);
    let mut t = Tape {
      input: Some(Arc::new(InputDevice {
        name: "BT Mic".into(),
        id: "bt-mic".into(),
        bluetooth: true,
        built_in: false,
      })),
      ..Tape::default()
    };
    t.begin_format(Format {
      channels: 1,
      rate: 16_000,
      sample: Sample::F32,
    });
    t.observe(&inj, &AtomicBool::new(false));
    t.samples.extend_from_slice(&inj);
    let tape: Shared = Arc::new(Mutex::new(t));

    // A pause queued while resuming is carried out on tick() when !tape_paused.
    let mut keying = Keying::Resuming;
    let mut pending = Some(PauseRequest::Pause);
    let mut opening = Opening::AwaitingAudio;
    let mut bluetooth_start = None;

    let (signal, preview) = advance_pause_and_opening(
      &mut keying,
      &mut pending,
      false,
      &mut opening,
      &mut bluetooth_start,
      &tape,
      CueTiming::AfterFirstAudio,
    );
    assert!(matches!(signal, Some(CaptureSignal::Pause)));
    assert_eq!(preview, None);
    assert_eq!(keying, Keying::Pausing);
    assert_eq!(pending, None);
    assert_eq!(opening, Opening::Retired);
    let recorded = bluetooth_start.expect("queued pause must record Retired summary");
    assert_eq!(recorded.outcome, BluetoothOutcome::Retired);
    assert_eq!(recorded.silence_dbfs, Some(-86));

    // Settling in Paused, resuming to Locked, and receiving audio never plays a
    // late start sound and never overwrites the logged Bluetooth summary.
    let (signal, preview) = advance_pause_and_opening(
      &mut keying,
      &mut pending,
      true,
      &mut opening,
      &mut bluetooth_start,
      &tape,
      CueTiming::AfterFirstAudio,
    );
    assert!(signal.is_none());
    assert_eq!(preview, Some(true));
    assert_eq!(keying, Keying::Paused);

    assert!(matches!(
      apply_pause_action(&mut keying, &mut pending, Action::Resume),
      Some(CaptureSignal::Resume)
    ));
    let (signal, preview) = advance_pause_and_opening(
      &mut keying,
      &mut pending,
      false,
      &mut opening,
      &mut bluetooth_start,
      &tape,
      CueTiming::AfterFirstAudio,
    );
    assert!(signal.is_none());
    assert_eq!(preview, None);
    assert_eq!(keying, Keying::Locked);

    let (after, bt_after) = {
      let mut guard = lock(&tape);
      guard.observe(&room, &AtomicBool::new(false));
      guard.samples.extend_from_slice(&room);
      let result = opening_from_tape(
        opening,
        TICK,
        &guard,
        16_000 * 60,
        keying,
        BLUETOOTH_FIRST_AUDIO_CAP,
        CueTiming::AfterFirstAudio,
      );
      drop(guard);
      result
    };
    assert_eq!(after, Opening::Retired);
    assert_eq!(bt_after, None);
    assert_eq!(
      start_action(opening, after, keying, false, false),
      StartAction::MediaOnly
    );
    assert_eq!(
      start_action(opening, after, keying, false, true),
      StartAction::None
    );
    assert_eq!(bluetooth_start, Some(recorded));
  }

  #[test]
  fn cloud_failed_at_a_bluetooth_start_plays_the_stop_sound_only_after_the_start_sound()
  {
    match CUE_TIMING {
      CueTiming::AfterFirstAudio => cloud_failed_while_the_start_cue_waits(),
      CueTiming::AtHold => cloud_failed_after_the_start_cue_played(),
    }
  }

  fn cloud_failed_after_the_start_cue_played() {
    let cue_seen = std::cell::Cell::new(None);
    // Near-silence, so a system that waits for audio would still be waiting.
    let tape = bluetooth_tape(&[0.00005, -0.00005]);
    let (opening, _) = opening_from_tape(
      Opening::Pressed,
      HOLD,
      &tape,
      16_000 * 60,
      Keying::Locked,
      millis(800),
      CUE_TIMING,
    );
    let start = start_action(Opening::Pressed, opening, Keying::Locked, false, false);
    let taken = stop_recording_for_finish(
      (opening, tape),
      Ending::CloudFailed,
      Keying::Locked,
      start == StartAction::SoundAndMedia,
      StopRecordingHooks {
        set_phase: |_| {},
        release_trace: |_: &mut (Opening, Tape)| {},
        release_preview: || {},
        run_tail: |_: &mut (Opening, Tape)| {
          panic!("CloudFailed must not run the key-release tail");
        },
        close_recorder: |(opening, tape): (Opening, Tape)| {
          bluetooth_ended_from_tape(opening, &tape, CUE_TIMING)
        },
        restore_media: |_: &mut Option<BluetoothStart>| {},
        play_stop: |cue| cue_seen.set(Some(cue)),
      },
    );
    assert_eq!(cue_seen.get(), Some(Cue::Stop));
    assert_eq!(taken, None);
    let logged = Line::Hold {
      duration: millis(800),
      audio: millis(800),
      stretches: 0,
      globe_key: None,
      bluetooth_start: taken,
    }
    .to_string();
    assert!(!logged.contains("connection="), "{logged}");
  }

  /// No stop sound without a start sound, and one logged summary.
  fn cloud_failed_while_the_start_cue_waits() {
    let a = 10.0_f32.powf(-86.0 / 20.0);
    let inj: Vec<f32> = (0..1_600)
      .map(|i| if i % 2 == 0 { a } else { -a })
      .collect();
    let mut tape = Tape {
      input: Some(Arc::new(InputDevice {
        name: "BT Mic".into(),
        id: "bt-mic".into(),
        bluetooth: true,
        built_in: false,
      })),
      ..Tape::default()
    };
    tape.begin_format(Format {
      channels: 1,
      rate: 16_000,
      sample: Sample::F32,
    });
    tape.observe(&inj, &AtomicBool::new(false));
    tape.samples.extend_from_slice(&inj);

    // Still awaiting Bluetooth audio: start sound never played (`sounded == false`).
    let opening = Opening::AwaitingAudio;
    let sounded = false;
    let mut bluetooth_start: Option<BluetoothStart> = None;
    let cue_seen = std::cell::Cell::new(None);
    let logged = std::cell::RefCell::new(Vec::<Line>::new());

    let taken = stop_recording_for_finish(
      (opening, &tape),
      Ending::CloudFailed,
      Keying::Locked,
      sounded,
      StopRecordingHooks {
        set_phase: |_| {},
        release_trace: |_: &mut (Opening, &Tape)| {},
        release_preview: || {},
        run_tail: |_: &mut (Opening, &Tape)| {
          panic!("CloudFailed must not run the key-release tail");
        },
        close_recorder: |(opening, tape)| {
          bluetooth_start.take().or_else(|| {
            bluetooth_ended_from_tape(opening, tape, CueTiming::AfterFirstAudio)
          })
        },
        restore_media: |_: &mut Option<BluetoothStart>| {},
        play_stop: |cue| cue_seen.set(Some(cue)),
      },
    );

    assert_eq!(
      cue_seen.get(),
      None,
      "no stop sound when start sound never played"
    );
    let bt = taken.expect("Bluetooth waiting summary must be recorded on CloudFailed");
    assert_eq!(bt.outcome, BluetoothOutcome::Ended);
    assert_eq!(bt.silence_dbfs, Some(-86));

    // finish() logs Line::Hold once with the captured Bluetooth summary.
    logged.borrow_mut().push(Line::Hold {
      duration: millis(800),
      audio: millis(800),
      stretches: 0,
      globe_key: None,
      bluetooth_start: taken,
    });
    assert_eq!(logged.borrow().len(), 1);
    let formatted = logged.borrow()[0].to_string();
    assert!(formatted.contains("connection=Bluetooth"));
    assert!(formatted.contains("outcome=ended"));
    assert!(formatted.contains("silence_dbfs=-86"));
  }

  #[test]
  fn non_bluetooth_and_at_hold_match_next_opening_for_every_state() {
    for opening in [Opening::Pressed, Opening::AwaitingAudio, Opening::Begun] {
      for event in [HOLD, TICK] {
        for keying in [
          Keying::Held,
          Keying::Locked,
          Keying::Pausing,
          Keying::Paused,
          Keying::Resuming,
        ] {
          for (bluetooth, timing) in [
            (false, CueTiming::AtHold),
            (false, CueTiming::AfterFirstAudio),
            (true, CueTiming::AtHold),
          ] {
            for delivered in [false, true] {
              for lost in [false, true] {
                for no_sound_warned in [false, true] {
                  let mut tape = Tape {
                    input: Some(Arc::new(InputDevice {
                      name: "Mic".into(),
                      id: "mic".into(),
                      bluetooth,
                      built_in: !bluetooth,
                    })),
                    lost,
                    no_sound_warned,
                    ..Tape::default()
                  };
                  if delivered {
                    tape.samples.push(0.0);
                  }
                  let audio = if delivered { AUDIO } else { SILENT };
                  assert_eq!(
                    opening_from_tape(
                      opening,
                      event,
                      &tape,
                      16_000,
                      keying,
                      Duration::ZERO,
                      timing,
                    ),
                    (next_opening(opening, event, audio, timing), None)
                  );
                }
              }
            }
          }
        }
      }
    }
  }

  /// Every sequence of up to `length` steps.
  fn every_sequence(length: usize) -> Vec<Vec<(OpeningEvent, FirstAudio)>> {
    let steps = [(HOLD, SILENT), (HOLD, AUDIO), (TICK, SILENT), (TICK, AUDIO)];
    let mut sequences = vec![Vec::new()];
    let mut all = Vec::new();
    for _ in 0..length {
      sequences = sequences
        .iter()
        .flat_map(|sequence: &Vec<_>| {
          steps.iter().map(move |&step| {
            let mut longer = sequence.clone();
            longer.push(step);
            longer
          })
        })
        .collect();
      all.extend(sequences.iter().cloned());
    }
    all
  }

  #[test]
  fn a_dictation_begins_once_and_only_after_its_hold_and_first_audio() {
    for steps in every_sequence(6) {
      for timing in [CueTiming::AtHold, CueTiming::AfterFirstAudio] {
        let seen = openings(timing, &steps);
        let mut before = Opening::Pressed;
        let mut begun = 0;
        for (index, &opening) in seen.iter().enumerate() {
          if before != Opening::Begun && opening == Opening::Begun {
            begun += 1;
            let so_far = &steps[..=index];
            assert!(so_far.iter().any(|&(event, _)| event == HOLD), "{steps:?}");
            if timing == CueTiming::AfterFirstAudio {
              assert_eq!(steps[index].1, AUDIO, "{steps:?}");
            }
          }
          before = opening;
        }
        assert!(begun <= 1, "{timing:?} {steps:?}");
        // A press held long enough with audio delivered always began.
        let ready = steps
          .iter()
          .position(|&(event, _)| event == HOLD)
          .is_some_and(|held| {
            timing == CueTiming::AtHold
              || steps[held..].iter().any(|&(_, audio)| audio == AUDIO)
          });
        assert_eq!(
          seen.last() == Some(&Opening::Begun),
          ready,
          "{timing:?} {steps:?}"
        );
      }
    }
  }

  #[test]
  fn a_dictation_waiting_for_audio_looks_for_it_often() {
    assert!(listen_every(Opening::AwaitingAudio) < listen_every(Opening::Pressed));
    assert_eq!(listen_every(Opening::Begun), LISTEN);
  }

  #[test]
  fn only_a_hands_free_dictation_quiet_after_a_stop_phrase_finishes() {
    let heard = StopSignals {
      keying: Keying::Locked,
      listening: true,
      quiet: STOP_PAUSE,
      heard: true,
      speech_held: false,
    };
    assert_eq!(stop_step(heard), StopStep::Finish);
    for keying in [
      Keying::Held,
      Keying::Pausing,
      Keying::Paused,
      Keying::Resuming,
    ] {
      assert_eq!(stop_step(StopSignals { keying, ..heard }), StopStep::Wait);
    }
    let off = StopSignals {
      listening: false,
      ..heard
    };
    assert_eq!(stop_step(off), StopStep::Wait);
    let talking = StopSignals {
      quiet: STOP_PAUSE - Duration::from_millis(1),
      ..heard
    };
    assert_eq!(stop_step(talking), StopStep::Wait);
    let unanswered = StopSignals {
      heard: false,
      ..heard
    };
    assert_eq!(stop_step(unanswered), StopStep::Ask);
    // Speech after the answered text is transcribed and asked about first.
    let more = StopSignals {
      speech_held: true,
      ..heard
    };
    assert_eq!(stop_step(more), StopStep::Ask);
  }

  struct ScriptedTranscriber {
    replies: std::collections::VecDeque<&'static str>,
    gate: Option<(Sender<()>, Receiver<()>)>,
  }

  impl crate::dictation_live::Transcribe for ScriptedTranscriber {
    fn cloud(&mut self, samples: &[f32]) -> crate::dictation_live::CloudOutcome {
      self.local(samples).into()
    }

    fn local(&mut self, _samples: &[f32]) -> Option<String> {
      if let Some((entered, release)) = self.gate.take() {
        entered.send(()).expect("test gate entered receiver");
        release.recv().expect("test gate release sender");
      }
      Some(self.replies.pop_front().unwrap_or_default().to_string())
    }
  }

  struct StopHarness {
    rate: u32,
    segmenter: Segmenter,
    live: Live<ScriptedTranscriber>,
    keying: Keying,
    listening: bool,
    recorded: usize,
  }

  impl StopHarness {
    fn new(replies: &[&'static str], gate: Option<(Sender<()>, Receiver<()>)>) -> Self {
      Self::with_destination(Destination::Local, replies, gate)
    }

    fn with_destination(
      destination: Destination,
      replies: &[&'static str],
      gate: Option<(Sender<()>, Receiver<()>)>,
    ) -> Self {
      Self::configure(destination, true, replies, gate)
    }

    fn configure(
      destination: Destination,
      listening: bool,
      replies: &[&'static str],
      gate: Option<(Sender<()>, Receiver<()>)>,
    ) -> Self {
      Self::configure_rate(16_000, destination, listening, replies, gate)
    }

    fn configure_rate(
      rate: u32,
      destination: Destination,
      listening: bool,
      replies: &[&'static str],
      gate: Option<(Sender<()>, Receiver<()>)>,
    ) -> Self {
      let mut transcription = Transcription::new(
        ScriptedTranscriber {
          replies: replies.iter().copied().collect(),
          gate,
        },
        destination,
        true,
      );
      if listening {
        transcription = transcription.listening_for(vec!["stop dictation".to_string()]);
      }
      let live = Live::start(transcription, rate, Arc::default()).unwrap();
      Self {
        rate,
        segmenter: Segmenter::new(rate),
        live,
        keying: Keying::Locked,
        listening,
        recorded: 0,
      }
    }

    fn push_audio(&mut self, millis: usize, amplitude: f32) -> bool {
      let count = (self.rate as usize * millis) / 1_000;
      let samples: Vec<f32> = (0..count)
        .map(|i| if i % 2 == 0 { amplitude } else { -amplitude })
        .collect();
      self.recorded += samples.len();
      for stretch in self.segmenter.push(&samples) {
        self.live.send(stretch);
      }
      self.tick()
    }

    fn push_silence_ticks(&mut self, millis: usize) -> bool {
      let ticks = millis / 100;
      for _ in 0..ticks {
        if self.push_audio(100, 0.0) {
          return true;
        }
        self.live.sync();
      }
      false
    }

    fn recorded_duration(&self) -> Duration {
      Duration::from_secs_f64(self.recorded as f64 / f64::from(self.rate))
    }

    fn tick(&mut self) -> bool {
      let recorded = self.recorded_duration();
      check_stop_phrase(
        &mut self.segmenter,
        &mut self.live,
        self.keying,
        self.listening,
        recorded,
      )
    }

    fn resume_cut(&mut self) {
      resume_stop_phrases(&mut self.segmenter, &mut self.live, self.listening);
    }

    fn pause_and_resume(&mut self) {
      self.keying = Keying::Paused;
      assert!(!self.tick());
      self.resume_cut();
      self.keying = Keying::Resuming;
      assert!(!self.tick());
      self.keying = Keying::Locked;
    }

    fn finish_text(mut self) -> String {
      let rest = self.segmenter.finish();
      if rest.signal {
        self.live.send_rest(rest);
      }
      match self.live.finish().unwrap().0 {
        Ended::Text(text) => text,
        other => panic!("unexpected dictation outcome: {other:?}"),
      }
    }
  }

  #[test]
  fn late_stop_phrase_answer_after_resume_does_not_finish() {
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let mut harness =
      StopHarness::new(&["stop dictation"], Some((entered_tx, release_rx)));
    // Speak a stop phrase and wait for the stop-phrase ask to be queued.
    assert!(!harness.push_audio(500, 0.4));
    assert!(!harness.push_audio(2_000, 0.0));
    entered_rx.recv().unwrap();
    // Pause and resume while the pre-pause stop-phrase answer is still in flight.
    harness.pause_and_resume();
    // Release the pre-pause transcription so its stop-phrase answer arrives after resume.
    release_tx.send(()).unwrap();
    harness.live.sync();
    // Neither the late answer nor subsequent silence finishes the resumed dictation.
    assert!(!harness.tick());
    assert!(!harness.push_silence_ticks(2_000));
  }

  #[test]
  fn resume_followed_only_by_silence_does_not_finish() {
    let mut harness = StopHarness::new(&["stop dictation"], None);
    // Speak a stop phrase, then pause before any stop-phrase check fires.
    assert!(!harness.push_audio(1_200, 0.4));
    harness.pause_and_resume();
    // 5 s of silence after resume must not finish the dictation.
    assert!(!harness.push_silence_ticks(5_000));
    assert_eq!(harness.finish_text(), "stop dictation");
  }

  #[test]
  fn stop_phrase_then_pause_resume_silence_and_more_speech_stays_one_dictation() {
    for (first, second, expected) in [
      (
        "stop dictation",
        "continue after pause",
        "stop dictation continue after pause",
      ),
      (
        "we should stop dictation",
        "only after the hearing",
        "we should stop dictation only after the hearing",
      ),
    ] {
      let mut harness = StopHarness::new(&[first, second], None);
      // Speak the first utterance (a stop phrase or sentence ending in one),
      // pause, resume, stay silent for 2 s (and 5 s for the sentence), then speak more.
      assert!(!harness.push_audio(1_200, 0.4));
      harness.pause_and_resume();
      assert!(!harness.push_silence_ticks(2_000));
      assert!(!harness.push_silence_ticks(3_000));
      assert!(!harness.push_audio(1_200, 0.4));
      assert!(!harness.push_silence_ticks(2_000));
      assert_eq!(harness.finish_text(), expected);
    }
  }

  #[test]
  fn stop_phrase_said_after_resume_still_finishes() {
    let mut harness = StopHarness::new(&["hello", "stop dictation"], None);
    assert!(!harness.push_audio(500, 0.4));
    assert!(!harness.push_silence_ticks(1_000));
    harness.pause_and_resume();
    assert!(!harness.push_silence_ticks(2_000));
    // Saying a stop phrase after resume still finishes once quiet.
    assert!(!harness.push_audio(500, 0.4));
    assert!(harness.push_silence_ticks(2_500));
  }

  #[test]
  fn pause_clicked_while_resuming_is_queued_and_last_click_wins() {
    let mut keying = Keying::Paused;
    let mut pending = None;

    // Click Resume from Paused -> Resuming.
    assert!(matches!(
      apply_pause_action(&mut keying, &mut pending, Action::Resume),
      Some(CaptureSignal::Resume)
    ));
    assert_eq!(keying, Keying::Resuming);

    // Click Pause while microphone is still reopening -> queued, not dropped.
    assert!(apply_pause_action(&mut keying, &mut pending, Action::Pause).is_none());
    assert_eq!(keying, Keying::Resuming);
    assert_eq!(pending, Some(PauseRequest::Pause));

    // Once the microphone finishes reopening (!tape_paused), it immediately pauses.
    let (signal, preview) = advance_pause_state(&mut keying, &mut pending, false);
    assert!(matches!(signal, Some(CaptureSignal::Pause)));
    assert_eq!(preview, None);
    assert_eq!(keying, Keying::Pausing);
    assert_eq!(pending, None);

    // Once the microphone drops (tape_paused), it settles in Paused and notifies the panel.
    let (signal, preview) = advance_pause_state(&mut keying, &mut pending, true);
    assert!(signal.is_none());
    assert_eq!(preview, Some(true));
    assert_eq!(keying, Keying::Paused);

    // Last click wins: Resume -> Pause -> Resume while still Resuming stays Locked.
    assert!(matches!(
      apply_pause_action(&mut keying, &mut pending, Action::Resume),
      Some(CaptureSignal::Resume)
    ));
    assert!(apply_pause_action(&mut keying, &mut pending, Action::Pause).is_none());
    assert!(apply_pause_action(&mut keying, &mut pending, Action::Resume).is_none());
    let (signal, preview) = advance_pause_state(&mut keying, &mut pending, false);
    assert!(signal.is_none());
    assert_eq!(preview, None);
    assert_eq!(keying, Keying::Locked);
  }

  #[test]
  fn loud_tail_frame_on_tape_at_pause_does_not_clear_resume_stop_gate() {
    fn wave(rate: u32, millis: usize, amplitude: f32) -> Vec<f32> {
      let count = (rate as usize * millis) / 1_000;
      (0..count)
        .map(|i| if i % 2 == 0 { amplitude } else { -amplitude })
        .collect()
    }

    for queued_resume in [true, false] {
      let mut harness =
        StopHarness::new(&["stop dictation", "words after resume"], None);
      let tape = Shared::default();
      let mut live_input = LiveInput::new((), lock(&tape).pause.clone());
      let mut mixer = ChannelMixer::new(1, harness.rate);
      let mut pending = None;

      let drain_tape = |harness: &mut StopHarness, mixer: &mut ChannelMixer| {
        let taken = std::mem::take(&mut lock(&tape).samples);
        let mono = mixer.mix(&taken);
        harness.recorded += mono.len();
        for stretch in harness.segmenter.push(&mono) {
          harness.live.send(stretch);
        }
      };

      // Speak a stop phrase before pausing, leaving a loud tail frame on the tape
      // as the microphone closes.
      lock(&tape).samples.extend(wave(harness.rate, 1_100, 0.4));
      drain_tape(&mut harness, &mut mixer);
      assert!(!harness.tick());

      assert!(matches!(
        apply_pause_action(&mut harness.keying, &mut pending, Action::Pause),
        Some(CaptureSignal::Pause)
      ));
      // The capture thread appends the last loud pre-pause tail frame and sets pause on.
      lock(&tape).samples.extend(wave(harness.rate, 100, 0.4));
      live_input.pause();

      if queued_resume {
        // (a) Resume clicked while Pausing: tick reads tape_paused before draining the tail.
        assert!(
          apply_pause_action(&mut harness.keying, &mut pending, Action::Resume)
            .is_none()
        );
        let tape_paused = lock(&tape).pause.is_on();
        drain_tape(&mut harness, &mut mixer);
        let (signal, _) =
          advance_pause_state(&mut harness.keying, &mut pending, tape_paused);
        assert!(matches!(signal, Some(CaptureSignal::Resume)));
        assert_eq!(harness.keying, Keying::Resuming);
        // Drain-and-cut mirrors `on_resume`.
        drain_tape(&mut harness, &mut mixer);
        harness.resume_cut();
      } else {
        // (b) Pause settles, then Resume is clicked while a loud tail frame is on the tape.
        harness.keying = Keying::Paused;
        assert!(matches!(
          apply_pause_action(&mut harness.keying, &mut pending, Action::Resume),
          Some(CaptureSignal::Resume)
        ));
        // `act()` drains the closed microphone's tape and cuts before resuming.
        drain_tape(&mut harness, &mut mixer);
        harness.resume_cut();
      }

      // Microphone reopens -> Locked.
      live_input.resume();
      let tape_paused = lock(&tape).pause.is_on();
      drain_tape(&mut harness, &mut mixer);
      let (signal, _) =
        advance_pause_state(&mut harness.keying, &mut pending, tape_paused);
      assert!(signal.is_none());
      assert_eq!(harness.keying, Keying::Locked);

      // 2 s of silence after resume must not finish the dictation.
      assert!(!harness.push_silence_ticks(2_000));
      // Words spoken afterwards all land in the same dictation.
      assert!(!harness.push_audio(1_200, 0.4));
      assert!(!harness.push_silence_ticks(2_000));
      assert_eq!(harness.finish_text(), "stop dictation words after resume");
    }
  }

  #[test]
  fn stop_phrase_without_pause_still_finishes() {
    for destination in [Destination::Local, Destination::Cloud] {
      let mut harness =
        StopHarness::with_destination(destination, &["hello stop dictation"], None);
      assert!(!harness.push_audio(1_200, 0.4));
      assert!(harness.push_silence_ticks(2_500));
    }
  }

  #[test]
  fn noise_after_resume_does_not_finish_with_pre_pause_stop_phrase() {
    for destination in [Destination::Local, Destination::Cloud] {
      // (a) 100 ms loud noise (click/bump, skipped by holds_speech) after resume.
      let mut harness = StopHarness::with_destination(
        destination,
        &["stop dictation", "words after click"],
        None,
      );
      assert!(!harness.push_audio(1_200, 0.4));
      assert!(!harness.push_silence_ticks(800));
      harness.pause_and_resume();
      assert!(!harness.push_audio(100, 0.4));
      assert!(
        !harness.push_silence_ticks(2_000),
        "100 ms noise on {destination:?} must not finish dictation"
      );
      assert!(!harness.push_audio(1_200, 0.4));
      assert!(!harness.push_silence_ticks(2_000));
      assert_eq!(harness.finish_text(), "stop dictation words after click");

      // (b) 1 s loud noise that transcribes to empty text after resume.
      let mut harness = StopHarness::with_destination(
        destination,
        &["we should stop dictation", "", "words after cough"],
        None,
      );
      assert!(!harness.push_audio(1_200, 0.4));
      assert!(!harness.push_silence_ticks(800));
      harness.pause_and_resume();
      assert!(!harness.push_audio(1_000, 0.4));
      assert!(
        !harness.push_silence_ticks(2_000),
        "1 s empty-transcript noise on {destination:?} must not finish dictation"
      );
      assert!(!harness.push_audio(1_200, 0.4));
      assert!(!harness.push_silence_ticks(2_000));
      assert_eq!(
        harness.finish_text(),
        "we should stop dictation words after cough"
      );
    }
  }

  #[test]
  fn stop_phrase_split_across_pause_does_not_finish() {
    let mut harness = StopHarness::new(&["stop", "dictation"], None);
    assert!(!harness.push_audio(500, 0.4));
    harness.pause_and_resume();
    assert!(!harness.push_audio(500, 0.4));
    assert!(!harness.push_silence_ticks(2_000));
    assert_eq!(harness.finish_text(), "stop dictation");
  }

  #[test]
  fn short_word_before_pause_is_kept_in_text() {
    for rate in [16_000, 11_025] {
      let mut harness = StopHarness::configure_rate(
        rate,
        Destination::Local,
        true,
        &["yes", "continue"],
        None,
      );
      // 200 ms spoken word right before pausing (< MIN_SPEECH_MILLIS) must survive
      // resume, including at 11025 Hz where rounded-up padding yields 3308 samples.
      assert!(!harness.push_audio(200, 0.4));
      harness.pause_and_resume();
      assert!(!harness.push_audio(500, 0.4));
      assert!(!harness.push_silence_ticks(2_000));
      assert_eq!(harness.finish_text(), "yes continue");
    }
  }

  #[test]
  fn without_stop_phrases_resume_leaves_requests_and_text_unchanged() {
    let run = |do_pause: bool| {
      let mut harness =
        StopHarness::configure(Destination::Cloud, false, &["all words"], None);
      assert!(!harness.push_audio(500, 0.4));
      if do_pause {
        harness.pause_and_resume();
      }
      assert!(!harness.push_audio(500, 0.4));
      let rest = harness.segmenter.finish();
      if rest.signal {
        harness.live.send_rest(rest);
      }
      let (ended, _, tally) = harness.live.finish_tallied().unwrap();
      (ended, tally.requests)
    };
    assert_eq!(run(true), run(false));
  }

  #[test]
  fn a_hold_that_heard_nothing_is_reported_unless_it_was_a_tap() {
    assert_eq!(heard_nothing(Duration::from_millis(200)), Ok(()));
    assert_eq!(
      heard_nothing(MIN_NOTICED_HOLD - Duration::from_millis(1)),
      Ok(())
    );
    assert_eq!(
      heard_nothing(MIN_NOTICED_HOLD),
      Err(Failure::NothingHeard.into())
    );
    // A headset still switching profile sends silence for a second or so.
    assert_eq!(
      heard_nothing(Duration::from_millis(1_500)),
      Err(Failure::NothingHeard.into())
    );
  }

  /// How long the tail records after a hold of `held`, with the audio's
  /// quiet end at each moment after the release given by `quiet_at`.
  fn tail_length(held: Duration, quiet_at: impl Fn(Duration) -> Duration) -> Duration {
    let now = std::cell::Cell::new(Duration::ZERO);
    record_tail(
      held,
      || quiet_at(now.get()),
      || now.get(),
      |by| now.set(now.get() + by),
    );
    now.get()
  }

  fn millis(value: u64) -> Duration {
    Duration::from_millis(value)
  }

  #[test]
  fn a_tap_records_no_tail() {
    let looked = std::cell::Cell::new(0);
    record_tail(
      MIN_NOTICED_HOLD - millis(1),
      || {
        looked.set(looked.get() + 1);
        Duration::ZERO
      },
      || Duration::ZERO,
      |_by| {},
    );
    assert_eq!(looked.get(), 0);
  }

  #[test]
  fn a_release_after_the_speaker_went_quiet_stops_soon() {
    let hold = Duration::from_secs(5);
    assert_eq!(tail_length(hold, |after| millis(200) + after), millis(40));
  }

  #[test]
  fn speech_going_on_after_the_release_is_recorded_until_it_pauses() {
    let hold = Duration::from_secs(5);
    // The last word ends 250 ms after the release.
    let quiet_at = |after: Duration| after.saturating_sub(millis(250));
    assert_eq!(tail_length(hold, quiet_at), millis(320));
  }

  #[test]
  fn speech_that_never_pauses_is_cut_at_the_longest_tail() {
    let hold = Duration::from_secs(5);
    assert_eq!(tail_length(hold, |_after| Duration::ZERO), TAIL_LONGEST);
  }

  #[test]
  fn the_tail_never_stops_before_the_release_audio_arrived_nor_past_the_longest() {
    for quiet in [0, 20, 59, 60, 1_000] {
      assert!(!tail_over(millis(39), millis(quiet)));
      assert!(tail_over(TAIL_LONGEST, millis(quiet)));
    }
    assert!(!tail_over(millis(40), millis(59)));
    assert!(tail_over(millis(40), millis(60)));
  }

  #[test]
  fn only_whole_frames_are_taken_and_the_rest_waits() {
    let mut tape = Tape {
      samples: vec![0.1, 0.2, 0.3, 0.4, 0.5],
      ..Tape::default()
    };
    assert_eq!(take_frames(&mut tape, 2), vec![0.1, 0.2, 0.3, 0.4]);
    assert_eq!(tape.samples, vec![0.5]);
    tape.samples.push(0.6);
    assert_eq!(take_frames(&mut tape, 2), vec![0.5, 0.6]);
    assert!(tape.samples.is_empty());
    // Taken audio still counts toward the recording limit.
    assert_eq!(tape.taken, 6);
  }

  #[test]
  fn a_microphone_that_stopped_is_told_even_when_its_words_were_typed() {
    let method = Method::Typed(dictation_trace::TypingReason::Remote);
    assert!(matches!(
      inserted(method, None, true),
      Delivered::Inserted {
        cut_short: None,
        ..
      }
    ));
    assert!(matches!(
      inserted(method, Some(Failure::Microphone), true),
      Delivered::Inserted {
        cut_short: Some(Failed {
          failure: Failure::Microphone,
          kept_in_history: true,
        }),
        ..
      }
    ));
    assert!(matches!(
      inserted(method, Some(Failure::CloudTranscription), true),
      Delivered::Inserted {
        cut_short: Some(Failed {
          failure: Failure::CloudTranscription,
          kept_in_history: true,
        }),
        ..
      }
    ));
  }

  #[test]
  fn prepare_transcript_strips_stop_phrase_on_partial_and_skips_spoken_instruction() {
    let stop = vec!["end dictation".to_string()];
    let instructions = vec!["make it".to_string()];

    // Partial + trailing stop phrase: stop phrase is stripped.
    assert_eq!(
      prepare_transcript(
        "Hello world end dictation",
        Ending::StopPhrase,
        true,
        &stop,
        &instructions,
      ),
      Some(("Hello world".to_string(), None))
    );

    // Partial without trailing stop phrase: text is kept untouched.
    assert_eq!(
      prepare_transcript(
        "Hello world",
        Ending::StopPhrase,
        true,
        &stop,
        &instructions
      ),
      Some(("Hello world".to_string(), None))
    );

    // Partial with only the stop phrase: nothing remains to insert.
    assert_eq!(
      prepare_transcript(
        "end dictation",
        Ending::StopPhrase,
        true,
        &stop,
        &instructions,
      ),
      None
    );

    // Partial with a spoken instruction (and trailing stop phrase): stop
    // phrase is stripped, spoken instruction is NOT split off.
    assert_eq!(
      prepare_transcript(
        "Hello world make it formal end dictation",
        Ending::StopPhrase,
        true,
        &stop,
        &instructions,
      ),
      Some(("Hello world make it formal".to_string(), None))
    );

    // Complete transcript with spoken instruction: instruction is split off.
    assert_eq!(
      prepare_transcript(
        "Hello world make it formal",
        Ending::Key,
        false,
        &stop,
        &instructions,
      ),
      Some(("Hello world".to_string(), Some("formal".to_string())))
    );
  }

  #[test]
  fn a_full_or_lost_recording_ends_and_taken_audio_counts() {
    let mut tape = Tape {
      samples: vec![0.0; 4],
      ..Tape::default()
    };
    assert_eq!(capture_end(&tape, 10), None);
    tape.taken = 6;
    assert_eq!(capture_end(&tape, 10), Some(CaptureEnd::Full));
    tape.taken = 0;
    tape.lost = true;
    assert_eq!(capture_end(&tape, 10), Some(CaptureEnd::Lost));
  }

  /// Streams open the default devices only as endpoints: the audio
  /// library's own default device is read in the two helpers here, and in
  /// `dictation_media` only to ask what kind of output it is.
  #[test]
  fn default_devices_are_opened_as_endpoints() {
    let input = concat!(".default_", "input_device()");
    let output = concat!(".default_", "output_device()");
    let count = |source: &str, needle: &str| source.matches(needle).count();
    let engine = include_str!("dictation_engine.rs");
    assert_eq!(count(engine, input), 1);
    assert_eq!(count(engine, output), 1);
    for source in [
      include_str!("dictation_sounds.rs"),
      include_str!("dictation_microphone.rs"),
      include_str!("dictation_live.rs"),
    ] {
      assert_eq!(count(source, input) + count(source, output), 0);
    }
    let media = include_str!("dictation_media.rs");
    assert_eq!(count(media, input), 0);
    assert_eq!(count(media, output), 1);
    assert!(media.contains(".and_then(|device| device.description().ok())"));
  }

  #[test]
  fn only_a_stream_that_cannot_go_on_ends_capture() {
    assert!(ends_capture(cpal::ErrorKind::DeviceNotAvailable));
    assert!(ends_capture(cpal::ErrorKind::StreamInvalidated));
    assert!(!ends_capture(cpal::ErrorKind::Xrun));
    assert!(!ends_capture(cpal::ErrorKind::DeviceChanged));
  }

  #[test]
  fn bridge_reopens_transient_bluetooth_restart_within_500_ms() {
    for kind in [
      cpal::ErrorKind::StreamInvalidated,
      cpal::ErrorKind::DeviceNotAvailable,
    ] {
      let clock = std::cell::Cell::new(Duration::ZERO);
      let mut attempts = 0usize;
      let mut waited = Duration::ZERO;
      let outcome = bridge_stream(
        Trouble::Failed(kind),
        0,
        STREAM_REOPEN_BUDGET,
        STREAM_REOPEN_POLL,
        || clock.get(),
        |_remaining| {
          attempts += 1;
          // Device comes back on the 5th attempt (~200 ms into the 500 ms budget).
          (attempts == 5).then_some("reopened-stream")
        },
        |step| {
          waited += step;
          clock.set(clock.get() + step);
          false
        },
      );
      assert_eq!(outcome, BridgeOutcome::Reopened("reopened-stream"));
      assert_eq!(attempts, 5);
      assert_eq!(waited, Duration::from_millis(200));
    }
  }

  #[test]
  fn bridge_counts_probe_work_toward_500_ms_monotonic_budget() {
    let clock = std::cell::Cell::new(Duration::ZERO);
    let mut attempts = 0usize;
    let outcome: BridgeOutcome<()> = bridge_stream(
      Trouble::Failed(cpal::ErrorKind::StreamInvalidated),
      0,
      STREAM_REOPEN_BUDGET,
      STREAM_REOPEN_POLL,
      || clock.get(),
      |_remaining| {
        attempts += 1;
        // Each failed probe consumes 100 ms of wall time.
        clock.set(clock.get() + Duration::from_millis(100));
        None
      },
      |step| {
        clock.set(clock.get() + step);
        false
      },
    );
    assert_eq!(outcome, BridgeOutcome::Lost);
    // 4 attempts * 100 ms + 3 * 50 ms waits = 550 ms on the 4th probe, never
    // running 11 attempts like a wait-only counter would.
    assert!(attempts <= 4, "attempts={attempts}");
    assert!(clock.get() >= STREAM_REOPEN_BUDGET);
  }

  #[test]
  fn bridge_marks_lost_once_500_ms_budget_elapses_or_error_is_fatal() {
    let clock = std::cell::Cell::new(Duration::ZERO);
    let mut waited = Duration::ZERO;
    let outcome: BridgeOutcome<()> = bridge_stream(
      Trouble::Failed(cpal::ErrorKind::StreamInvalidated),
      0,
      STREAM_REOPEN_BUDGET,
      STREAM_REOPEN_POLL,
      || clock.get(),
      |_remaining| None,
      |step| {
        waited += step;
        clock.set(clock.get() + step);
        false
      },
    );
    assert_eq!(outcome, BridgeOutcome::Lost);
    assert_eq!(waited, STREAM_REOPEN_BUDGET);

    // Non-recoverable errors fail immediately without waiting.
    let mut attempts = 0usize;
    let outcome: BridgeOutcome<()> = bridge_stream(
      Trouble::Failed(cpal::ErrorKind::HostUnavailable),
      0,
      STREAM_REOPEN_BUDGET,
      STREAM_REOPEN_POLL,
      || clock.get(),
      |_remaining| {
        attempts += 1;
        Some(())
      },
      |_| panic!("fatal error must not wait"),
    );
    assert_eq!(outcome, BridgeOutcome::Lost);
    assert_eq!(attempts, 0);

    // Reopen cap stops flapping devices from looping forever.
    let outcome: BridgeOutcome<()> = bridge_stream(
      Trouble::Failed(cpal::ErrorKind::DeviceNotAvailable),
      MAX_STREAM_REOPENS,
      STREAM_REOPEN_BUDGET,
      STREAM_REOPEN_POLL,
      || clock.get(),
      |_remaining| Some(()),
      |_| false,
    );
    assert_eq!(outcome, BridgeOutcome::Lost);
  }

  #[test]
  fn bridge_exits_early_when_recording_stops_during_reopen() {
    let clock = std::cell::Cell::new(Duration::ZERO);
    let mut polls = 0usize;
    let outcome: BridgeOutcome<()> = bridge_stream(
      Trouble::Failed(cpal::ErrorKind::DeviceNotAvailable),
      0,
      STREAM_REOPEN_BUDGET,
      STREAM_REOPEN_POLL,
      || clock.get(),
      |_deadline| None,
      |step| {
        if step.is_zero() {
          return false;
        }
        polls += 1;
        clock.set(clock.get() + step);
        polls == 2
      },
    );
    assert_eq!(outcome, BridgeOutcome::Stopped);
    assert_eq!(polls, 2);
  }

  const TEST_TICK: Duration = Duration::from_millis(1);

  /// A microphone on a clock of its own: every look at it takes 100 ms, and
  /// every attempt to reopen it half the time there is for all.
  struct FakeMicrophone {
    tape: Shared,
    clock: Cell<Duration>,
    sender: Sender<CaptureSignal>,
    signals: Signals,
    looks: Cell<usize>,
  }

  /// What a recording on a [`FakeMicrophone`] came to.
  struct Recorded {
    samples: Vec<f32>,
    lost: bool,
    /// Each attempt's trouble and its number.
    reopened: Vec<(Trouble, usize)>,
  }

  impl FakeMicrophone {
    fn new() -> Self {
      let (sender, receiver) = mpsc::channel();
      Self {
        tape: Shared::default(),
        clock: Cell::new(Duration::ZERO),
        signals: Signals::new(sender.clone(), receiver),
        sender,
        looks: Cell::new(0),
      }
    }

    fn deliver(&self, sample: f32) {
      let mut tape = lock(&self.tape);
      tape.samples.push(sample);
      tape.buffers += 1;
    }

    fn stop(&self) {
      self.sender.send(CaptureSignal::Stop).unwrap();
    }

    /// Records for at most a minute. `look` runs at every look with its
    /// number, `reopen` at every attempt to reopen the stream.
    fn record(
      &self,
      look: impl Fn(&Self, usize),
      reopen: impl Fn(&Self) -> Option<()>,
    ) -> Recorded {
      let reopened = std::cell::RefCell::new(Vec::new());
      keep_capturing(
        (),
        &self.tape,
        &self.signals,
        TEST_TICK,
        || {
          self
            .clock
            .set(self.clock.get() + Duration::from_millis(100));
          Moment {
            monotonic: self.clock.get(),
            wall: self.clock.get(),
          }
        },
        |_, _, _| {
          self.looks.set(self.looks.get() + 1);
          if self.looks.get() == 600 {
            self.stop();
          }
          look(self, self.looks.get());
        },
        |attempt| {
          reopened
            .borrow_mut()
            .push((attempt.trouble, attempt.number));
          self.clock.set(self.clock.get() + STALL_REOPEN_BUDGET / 2);
          reopen(self)
        },
      );
      let Tape { samples, lost, .. } = std::mem::take(&mut *lock(&self.tape));
      Recorded {
        samples,
        lost,
        reopened: reopened.into_inner(),
      }
    }
  }

  #[test]
  fn pausing_closes_the_stream_and_resumes_onto_the_same_tape() {
    struct Stream<'a>(&'a FakeMicrophone);
    impl Drop for Stream<'_> {
      fn drop(&mut self) {
        // A resume is possible only after the old stream was dropped.
        self
          .0
          .clock
          .set(self.0.clock.get() + Duration::from_secs(60));
        self.0.sender.send(CaptureSignal::Resume).unwrap();
      }
    }

    let microphone = FakeMicrophone::new();
    let rounds = MAX_STREAM_REOPENS + 1;
    keep_capturing(
      Stream(&microphone),
      &microphone.tape,
      &microphone.signals,
      Duration::ZERO,
      || Moment {
        monotonic: microphone.clock.get(),
        wall: microphone.clock.get(),
      },
      |_, generation, resumed| {
        assert_eq!(resumed, *generation != 0);
        assert!(!lock(&microphone.tape).pause.is_on());
        microphone.deliver(0.25);
        if *generation == rounds as u64 {
          microphone.stop();
        } else {
          microphone.sender.send(CaptureSignal::Pause).unwrap();
        }
      },
      |attempt| {
        assert_eq!(attempt.trouble, Trouble::Resume);
        // The pause is over before a stream opens.
        assert!(!lock(&microphone.tape).pause.is_on());
        microphone.deliver(0.5);
        Some(Stream(&microphone))
      },
    );
    let tape = lock(&microphone.tape);
    assert!(!tape.lost);
    assert_eq!(
      tape.samples,
      [vec![0.25], [0.5, 0.25].repeat(rounds)].concat()
    );
  }

  #[test]
  fn pausing_retires_a_microphone_choice_that_was_not_taken_up() {
    let recorded = FakeMicrophone::new().record(
      |microphone, look| {
        if look == 1 {
          microphone.deliver(0.25);
          lock(&microphone.tape).switch =
            Some((DictationId::for_tests(44), Some("usb".into())));
          microphone.sender.send(CaptureSignal::Pause).unwrap();
          microphone.sender.send(CaptureSignal::Resume).unwrap();
          return;
        }
        let tape = lock(&microphone.tape);
        assert!(
          !tape.pause.is_on(),
          "an open microphone is never shown as paused"
        );
        assert!(tape.switch.is_none());
        drop(tape);
        microphone.stop();
      },
      |microphone| {
        microphone.deliver(0.5);
        Some(())
      },
    );
    assert_eq!(recorded.reopened, [(Trouble::Resume, 0)]);
    assert!(!recorded.lost);
    assert_eq!(recorded.samples, [0.25, 0.5]);
  }

  /// Repeatable choices, without a clock or a random device.
  struct Choices(u64);

  impl Choices {
    fn below(&mut self, limit: u64) -> u64 {
      self.0 = self
        .0
        .wrapping_mul(6_364_136_223_846_793_005)
        .wrapping_add(1_442_695_040_888_963_407);
      (self.0 >> 33) % limit
    }
  }

  #[derive(Default)]
  struct Watched {
    open: AtomicUsize,
    shown_paused: AtomicBool,
    generation: AtomicU64,
    clock: AtomicU64,
  }

  /// Fails the test the moment it is open while the panel shows a pause.
  struct WatchedStream<'a>(&'a Watched);

  impl<'a> WatchedStream<'a> {
    fn open(watched: &'a Watched) -> Self {
      watched.open.fetch_add(1, Ordering::SeqCst);
      assert!(!watched.shown_paused.load(Ordering::SeqCst));
      Self(watched)
    }
  }

  impl Drop for WatchedStream<'_> {
    fn drop(&mut self) {
      let shown_paused = self.0.shown_paused.load(Ordering::SeqCst);
      self.0.open.fetch_sub(1, Ordering::SeqCst);
      assert!(std::thread::panicking() || !shown_paused);
    }
  }

  /// The capture thread runs for real; the test plays the engine and the
  /// speaker in random order.
  #[test]
  fn a_pause_is_never_shown_while_a_microphone_is_open() {
    for seed in 0..64 {
      let watched = &Watched::default();
      let tape = &Shared::default();
      let (sender, receiver) = mpsc::channel();
      let signals = Signals::new(sender.clone(), receiver);
      std::thread::scope(|scope| {
        let capture = scope.spawn(move || {
          let choices = std::cell::RefCell::new(Choices(seed + 1000));
          let opens = || choices.borrow_mut().below(4) > 0;
          keep_capturing(
            WatchedStream::open(watched),
            tape,
            &signals,
            TEST_TICK,
            || {
              let now = millis(watched.clock.fetch_add(100, Ordering::SeqCst));
              Moment {
                monotonic: now,
                wall: now,
              }
            },
            |input, generation, _| {
              let request = lock(tape).switch.take();
              if let Some((_, device)) = request {
                if !device_cut_off_by_lid(device.as_deref(), true)
                  && opens()
                  && input.keep(WatchedStream::open(watched))
                {
                  *generation += 1;
                  lock(tape).awaiting_input = false;
                }
              } else if choices.borrow_mut().below(8) == 0 {
                // A silent microphone is tried in another format.
                input.close();
                *generation += 1;
                if opens() {
                  input.keep(WatchedStream::open(watched));
                }
              }
              watched.generation.store(*generation, Ordering::SeqCst);
              let mut tape = lock(tape);
              tape.buffers += 1;
              if !input.is_open() {
                tape.awaiting_input = true;
              }
            },
            |attempt| {
              watched
                .generation
                .store(attempt.generation, Ordering::SeqCst);
              opens().then(|| WatchedStream::open(watched))
            },
          );
        });

        let mut choices = Choices(seed);
        let mut keying = Keying::Locked;
        let mut pending = None;
        for step in 0..24 {
          let action = match choices.below(12) {
            0..=3 => Some(Action::Pause),
            4..=7 => Some(Action::Resume),
            8 => {
              if keying == Keying::Locked {
                lock(tape).switch =
                  Some((DictationId::for_tests(seed), Some("usb".into())));
              }
              None
            }
            9 => {
              if keying == Keying::Locked {
                lock(tape).switch = Some((
                  DictationId::for_tests(seed),
                  Some("coreaudio:BuiltInMicrophoneDevice".into()),
                ));
              }
              None
            }
            10 => {
              let lost = CaptureSignal::StreamError {
                generation: watched.generation.load(Ordering::SeqCst),
                kind: cpal::ErrorKind::DeviceNotAvailable,
              };
              drop(sender.send(lost));
              None
            }
            _ if step < 8 => None,
            _ => break,
          };
          if let Some(signal) = action
            .and_then(|action| apply_pause_action(&mut keying, &mut pending, action))
          {
            if keying == Keying::Resuming {
              watched.shown_paused.store(false, Ordering::SeqCst);
            }
            drop(sender.send(signal));
          }
          // Half the steps follow at once, the others after things settled.
          let settle = choices.below(2) == 0;
          loop {
            let paused = lock(tape).pause.is_on();
            let (signal, show_paused) =
              advance_pause_state(&mut keying, &mut pending, paused);
            if let Some(show) = show_paused {
              watched.shown_paused.store(show, Ordering::SeqCst);
            }
            if let Some(signal) = signal {
              drop(sender.send(signal));
            }
            let open = watched.open.load(Ordering::SeqCst);
            if keying == Keying::Paused {
              assert_eq!(open, 0, "seed {seed}, step {step}");
            }
            let settled = match keying {
              Keying::Paused => true,
              Keying::Locked => open > 0 || lock(tape).awaiting_input,
              _ => false,
            };
            if !settle || settled || capture.is_finished() {
              break;
            }
            std::thread::yield_now();
          }
          if capture.is_finished() {
            break;
          }
        }
        // Finishing sends the stop, discarding lets go of the recorder.
        drop(StopOnDrop(sender));
        capture.join().unwrap();
        assert_eq!(watched.open.load(Ordering::SeqCst), 0, "seed {seed}");
      });
    }
  }

  #[test]
  fn finishing_during_pause_preserves_audio_without_reopening() {
    let recorded = FakeMicrophone::new().record(
      |microphone, look| {
        assert_eq!(look, 1);
        microphone.deliver(0.25);
        microphone.sender.send(CaptureSignal::Pause).unwrap();
        // A format probe can observe the request first.
        assert!(microphone.signals.stopped_within(Duration::ZERO));
        microphone.stop();
      },
      |_| panic!("finish must leave the microphone closed"),
    );
    assert!(!recorded.lost);
    assert_eq!(recorded.samples, [0.25]);
  }

  #[test]
  fn a_dictation_goes_on_after_its_microphone_stopped_delivering() {
    let recorded = FakeMicrophone::new().record(
      |microphone, look| {
        if look <= 10 {
          microphone.deliver(0.25);
        } else if !lock(&microphone.tape).samples.ends_with(&[0.25]) {
          // Only the reopened stream delivers from here on.
          microphone.deliver(0.5);
        }
      },
      |microphone| {
        microphone.deliver(0.5);
        Some(())
      },
    );
    assert_eq!(recorded.reopened, [(Trouble::Stalled, 0)]);
    assert!(!recorded.lost);
    assert_eq!(
      recorded.samples[..11],
      [[0.25; 10].as_slice(), &[0.5]].concat()
    );
    assert!(
      recorded.samples.len() > 500,
      "the new stream kept recording"
    );
  }

  #[test]
  fn a_microphone_that_does_not_come_back_leaves_what_it_recorded() {
    let recorded = FakeMicrophone::new().record(
      |microphone, look| {
        if look <= 10 {
          microphone.deliver(0.25);
        }
      },
      |_microphone| None,
    );
    assert!(recorded.lost);
    assert_eq!(recorded.samples, [0.25; 10]);
    assert_eq!(
      recorded.reopened,
      [(Trouble::Stalled, 0), (Trouble::Stalled, 1)]
    );
  }

  #[test]
  fn a_previous_stream_error_cannot_abort_a_replacement_probe() {
    let mic = FakeMicrophone::new();
    mic
      .sender
      .send(CaptureSignal::StreamError {
        generation: 3,
        kind: cpal::ErrorKind::DeviceNotAvailable,
      })
      .unwrap();
    // The first buffer arrives after processing the queued error.
    let mut delivered = false;
    assert_eq!(
      mic
        .signals
        .wait_for_replacement(&mic.tape, FIRST_BUFFER_WITHIN, || std::mem::replace(
          &mut delivered,
          true
        )),
      ReplacementWait::Ready
    );
    assert!(matches!(
      mic.signals.next(Duration::ZERO),
      Some(CaptureSignal::StreamError { generation: 3, .. })
    ));
  }

  #[test]
  fn a_switch_interrupts_recovery_even_on_the_last_attempt() {
    for request_at in [1, 2] {
      let attempts = Cell::new(0);
      let id = DictationId::for_tests(43);
      let recorded = FakeMicrophone::new().record(
        |mic, look| {
          if look == 1 {
            mic.deliver(0.25);
          }
          let request = lock(&mic.tape).switch.take();
          if let Some(request) = request {
            assert_eq!(request, (id, Some("usb".into())));
            assert!(lock(&mic.tape).awaiting_input);
            mic.deliver(0.5);
            mic.stop();
          }
        },
        |mic| {
          attempts.set(attempts.get() + 1);
          if attempts.get() == request_at {
            lock(&mic.tape).switch = Some((id, Some("usb".into())));
          }
          None
        },
      );
      assert_eq!(recorded.reopened.len(), request_at);
      assert!(!recorded.lost);
      assert_eq!(recorded.samples, [0.25, 0.5]);
    }
  }

  #[test]
  fn a_microphone_that_keeps_stalling_is_given_up() {
    let recorded = FakeMicrophone::new().record(
      |microphone, look| {
        if look == 1 {
          microphone.deliver(0.25);
        }
      },
      |microphone| {
        microphone.deliver(0.5);
        Some(())
      },
    );
    assert!(recorded.lost);
    assert_eq!(
      recorded.reopened,
      [(Trouble::Stalled, 0); MAX_STREAM_REOPENS]
    );
    assert_eq!(recorded.samples.len(), 1 + MAX_STREAM_REOPENS);
  }

  const SYSTEM: Format = Format {
    channels: 1,
    rate: 10,
    sample: Sample::F32,
  };
  const OTHER: Format = Format {
    sample: Sample::I16,
    ..SYSTEM
  };

  /// Ten samples per second. Drain on every tick, as live transcription
  /// does, so a probe that looked only at the current buffer would fail.
  struct FakeInput {
    opened: Opened,
    microphone: FakeMicrophone,
    startup: Startup,
    stream: LiveInput<Format>,
    generation: u64,
    attempts: Vec<Format>,
    warning: bool,
    recorded: Vec<f32>,
    returns_after_stall: bool,
  }

  impl FakeInput {
    fn new(id: &str, bluetooth: bool) -> Self {
      let microphone = FakeMicrophone::new();
      let opened = Opened {
        tape: microphone.tape.clone(),
        rate: SYSTEM.rate,
        channels: 1,
        limit: 6000,
        device: None,
        missing: None,
        lid_closed: false,
      };
      lock(&opened.tape).source = Some((0, SYSTEM));
      lock(&opened.tape).input = Some(Arc::new(InputDevice {
        name: "Headset".to_owned(),
        id: id.to_owned(),
        bluetooth,
        built_in: !bluetooth,
      }));
      Self {
        opened,
        microphone,
        startup: Startup::default(),
        stream: LiveInput::new(SYSTEM, Pause::default()),
        generation: 0,
        attempts: Vec::new(),
        warning: false,
        recorded: Vec::new(),
        returns_after_stall: false,
      }
    }

    fn send(&mut self, samples: &[f32]) {
      self.send_with(samples, |_, _| true);
    }

    fn send_with(
      &mut self,
      samples: &[f32],
      mut opens: impl FnMut(&FakeMicrophone, Format) -> bool,
    ) {
      let mic = &self.microphone;
      mic
        .clock
        .set(mic.clock.get() + millis(samples.len() as u64 * 100));
      {
        let mut tape = lock(&mic.tape);
        tape.observe(samples, &AtomicBool::new(false));
        tape.samples.extend_from_slice(samples);
        self.recorded.extend(take_frames(&mut tape, 1));
        drop(tape);
      }
      self.startup.look(
        &self.opened,
        mic.clock.get(),
        &mut self.stream,
        &mut self.generation,
        &mic.signals,
        || PermissionStatus::Granted,
        |id, _| {
          assert_eq!(dictation_stream_format::remembered(id), None);
          Some(((), vec![SYSTEM, OTHER]))
        },
        |(), format, _| {
          self.attempts.push(format);
          if !opens(mic, format) {
            return None;
          }
          lock(&mic.tape).begin_format(format);
          Some(format)
        },
        Some(|shown| self.warning = shown),
      );
    }
  }

  struct FakeStream {
    target: TapeTarget,
    mixer: ChannelMixer,
    release_on_drop: bool,
  }

  impl Drop for FakeStream {
    fn drop(&mut self) {
      if self.release_on_drop {
        self.target.write(&[0.75_f32], &mut self.mixer);
        self.target.signals.send(CaptureSignal::Stop).unwrap();
      }
    }
  }

  const STEREO: Format = Format {
    channels: 2,
    rate: 20,
    sample: Sample::I16,
  };

  impl FakeInput {
    /// The driver and clock are fake. The capture loop owns drops, stall
    /// detection, format changes and delivery to the tape.
    fn run(
      &mut self,
      dictating: bool,
      release_on_drop: bool,
      mut deliver: impl FnMut(&mut FakeStream, usize),
      mut opens: impl FnMut(Format) -> bool,
    ) {
      let mic = &self.microphone;
      let opened = &self.opened;
      let stream = |format: Format, generation, release_on_drop| {
        lock(&mic.tape).begin_format(format);
        FakeStream {
          target: TapeTarget {
            probe: None,
            tape: mic.tape.clone(),
            source_channels: usize::from(format.channels),
            source_rate: format.rate,
            target_channels: opened.channels,
            target_rate: opened.rate,
            limit: opened.limit,
            metered: dictating,
            signals: mic.sender.clone(),
            generation,
            heard_sound: Arc::default(),
          },
          mixer: ChannelMixer::new(usize::from(format.channels), format.rate),
          release_on_drop,
        }
      };
      keep_capturing(
        stream(SYSTEM, 0, release_on_drop),
        &mic.tape,
        &mic.signals,
        Duration::ZERO,
        || Moment {
          monotonic: mic.clock.get(),
          wall: mic.clock.get(),
        },
        |active, generation, _| {
          mic.looks.set(mic.looks.get() + 1);
          assert!(mic.looks.get() < 100);
          mic.clock.set(mic.clock.get() + millis(500));
          deliver(active.stream_mut().unwrap(), mic.looks.get());
          self.startup.look(
            opened,
            mic.clock.get(),
            active,
            generation,
            &mic.signals,
            || PermissionStatus::Granted,
            |id, original| {
              assert_eq!(dictation_stream_format::remembered(id), None);
              let system = cpal::SupportedStreamConfig::new(
                STEREO.channels,
                STEREO.rate,
                cpal::SupportedBufferSize::Unknown,
                cpal::SampleFormat::I16,
              );
              let formats = Candidates::new(
                Platform::Windows,
                Some(original),
                Some(&system),
                Vec::new,
              )
              .map(|candidate| candidate.format)
              .collect();
              Some(((), formats))
            },
            |(), format, generation| {
              self.attempts.push(format);
              opens(format).then(|| stream(format, generation, false))
            },
            dictating.then_some(|shown| self.warning = shown),
          );
          self.recorded.extend(take_frames(&mut lock(&mic.tape), 1));
        },
        |attempt| {
          assert_eq!(attempt.trouble, Trouble::Stalled);
          let replacement = stream(SYSTEM, attempt.generation, false);
          if !self.returns_after_stall {
            lock(&mic.tape).input = Some(Arc::new(InputDevice {
              name: "Second".to_owned(),
              id: format!("second-{}", mic.looks.get()),
              bluetooth: true,
              built_in: false,
            }));
          }
          Some(replacement)
        },
      );
      self.recorded.extend(take_frames(&mut lock(&mic.tape), 1));
    }
  }

  #[test]
  fn microphone_switch_commits_only_a_delivering_saved_input_and_preserves_prior_audio()
  {
    for (delivered, failed, saved) in [
      (false, false, true),
      (true, true, true),
      (true, false, false),
      (true, false, true),
    ] {
      let mut input = FakeInput::new("earlier-input", false);
      input.send(&[0.25; 10]);
      let tape = &input.opened.tape;
      input.microphone.deliver(0.75);
      let probe = Arc::new(InputProbe::default());
      let target = TapeTarget {
        probe: Some(probe.clone()),
        tape: tape.clone(),
        source_channels: 1,
        source_rate: SYSTEM.rate,
        target_channels: 1,
        target_rate: SYSTEM.rate,
        limit: input.opened.limit,
        metered: true,
        signals: input.microphone.sender.clone(),
        generation: 1,
        heard_sound: Arc::default(),
      };
      let mut mixer = ChannelMixer::new(1, SYSTEM.rate);
      if delivered {
        target.write(&[0.5_f32], &mut mixer);
      }
      probe.failed.store(failed, Ordering::Release);
      let mut attempted = false;
      let switched = replace_input(
        &mut input.stream,
        tape,
        OTHER,
        InputDevice {
          name: "USB microphone".into(),
          id: "replacement".into(),
          bluetooth: false,
          built_in: false,
        },
        OTHER,
        &probe,
        || {
          attempted = true;
          saved
        },
      );
      assert_eq!(attempted, delivered && !failed);
      assert_eq!(switched, delivered && !failed && saved);
      assert_eq!(input.recorded, [0.25; 10]);
      assert_eq!(lock(tape).samples, [0.75]);
      assert!(lock(tape).signal);
      assert_eq!(lock(tape).stream_signal, !switched);
      target.write(&[-0.5_f32], &mut mixer);
      let tape = lock(tape);
      let current = &tape.input.as_ref().unwrap().id;
      if switched {
        assert_eq!(input.stream.stream(), Some(&OTHER));
        assert_eq!(current, "replacement");
        assert_eq!(tape.source, Some((11, OTHER)));
        assert_eq!(tape.samples, [0.75, -0.5]);
      } else {
        assert_eq!(input.stream.stream(), Some(&SYSTEM));
        assert_eq!(current, "earlier-input");
        assert_eq!(tape.source, Some((0, SYSTEM)));
        assert_eq!(tape.samples, [0.75]);
      }
    }
  }

  #[test]
  fn releasing_during_stream_drop_preserves_the_last_sample_and_ends_normally() {
    let mut input = FakeInput::new("release-in-drop", false);
    input.run(
      true,
      true,
      |stream, _| stream.target.write(&[0.0_f32; 10], &mut stream.mixer),
      |_| panic!("released"),
    );
    assert!(!lock(&input.opened.tape).lost);
    assert!(!input.warning);
    assert_eq!(input.recorded.last(), Some(&0.75));
  }

  #[test]
  fn all_opens_failing_retries_the_original_then_warns_until_release() {
    let mut input = FakeInput::new("all-opens-fail", false);
    input.run(
      true,
      false,
      |stream, _| stream.target.write(&[0.0_f32; 10], &mut stream.mixer),
      |_| false,
    );
    assert_eq!(input.attempts, [SYSTEM, STEREO, SYSTEM]);
    assert!(input.warning);
    assert!(!lock(&input.opened.tape).lost);
    assert_eq!(input.recorded, [0.0; 10]);
  }

  #[test]
  fn unmetered_recorders_reprobe_a_silent_remembered_format() {
    let id = "settings-or-transcribe";
    dictation_stream_format::remember(id.to_owned(), SYSTEM);
    let mut input = FakeInput::new(id, false);
    input.run(
      false,
      false,
      |stream, tick| match tick {
        1 | 2 => stream.target.write(&[0.0_f32; 10], &mut stream.mixer),
        3 => stream.target.write(&[0.5_f32; 20], &mut stream.mixer),
        _ => stream.target.signals.send(CaptureSignal::Stop).unwrap(),
      },
      |_| true,
    );
    assert_eq!(input.attempts, [SYSTEM, STEREO]);
    assert_eq!(dictation_stream_format::remembered(id), Some(STEREO));
    assert_eq!(input.recorded, [[0.0; 20].as_slice(), &[0.5; 5]].concat());
  }

  #[test]
  fn a_rate_and_channel_change_keeps_each_block_in_order_and_at_tape_rate() {
    let mut input = FakeInput::new("rate-change", false);
    input.run(
      true,
      false,
      |stream, tick| match tick {
        1 => stream.target.write(&[0.0_f32; 10], &mut stream.mixer),
        2 => stream.target.write(&[0.25_f32; 20], &mut stream.mixer),
        3 => stream.target.write(&[-0.5_f32; 40], &mut stream.mixer),
        _ => stream.target.signals.send(CaptureSignal::Stop).unwrap(),
      },
      |format| format == STEREO,
    );
    assert_eq!(
      input.recorded,
      [[0.0; 10].as_slice(), &[0.25; 5], &[-0.5; 10]].concat()
    );
  }

  #[test]
  fn a_stall_after_sound_starts_a_fresh_probe_and_keeps_audio_in_order() {
    let mut input = FakeInput::new("heard-before-stall", false);
    let mut second = 0;
    input.run(
      true,
      false,
      |stream, tick| {
        if tick == 1 {
          stream.target.write(&[0.25_f32; 5], &mut stream.mixer);
        } else if stream.target.generation > 0 {
          second += 1;
          match second {
            1..=3 => stream.target.write(&[0.0_f32; 10], &mut stream.mixer),
            4 => stream.target.write(&[-0.5_f32; 20], &mut stream.mixer),
            _ => stream.target.signals.send(CaptureSignal::Stop).unwrap(),
          }
        }
      },
      |_| true,
    );
    assert_eq!(input.attempts, [SYSTEM, STEREO]);
    assert_eq!(
      input.recorded,
      [[0.25; 5].as_slice(), &[0.0; 30], &[-0.5; 5]].concat()
    );
    assert!(lock(&input.opened.tape).signal);
    assert!(!input.warning);
  }

  #[test]
  fn a_microphone_that_returns_silent_after_a_stall_is_probed_again() {
    let mut input = FakeInput::new("same-after-stall", false);
    input.returns_after_stall = true;
    let mut returned = 0;
    input.run(
      true,
      false,
      |stream, tick| {
        if tick == 1 {
          stream.target.write(&[0.25_f32; 5], &mut stream.mixer);
        } else if stream.target.generation > 0 {
          returned += 1;
          match returned {
            1 | 2 => stream.target.write(&[0.0_f32; 10], &mut stream.mixer),
            3 => stream.target.write(&[-0.5_f32; 20], &mut stream.mixer),
            _ => stream.target.signals.send(CaptureSignal::Stop).unwrap(),
          }
        }
      },
      |_| true,
    );
    assert_eq!(input.attempts, [SYSTEM, STEREO]);
    assert_eq!(
      input.recorded,
      [[0.25; 5].as_slice(), &[0.0; 20], &[-0.5; 5]].concat()
    );
    assert!(!input.warning);
  }

  #[test]
  fn a_microphone_that_stays_silent_after_a_stall_is_reported() {
    let mut input = FakeInput::new("silent-after-stall", false);
    input.returns_after_stall = true;
    let mut returned = 0;
    input.run(
      true,
      false,
      |stream, tick| {
        if tick == 1 {
          stream.target.write(&[0.25_f32; 5], &mut stream.mixer);
        } else if stream.target.generation > 0 {
          returned += 1;
          if returned > 6 {
            stream.target.signals.send(CaptureSignal::Stop).unwrap();
          } else {
            let one_second =
              stream.target.source_channels * stream.target.source_rate as usize;
            stream
              .target
              .write(&vec![0.0_f32; one_second], &mut stream.mixer);
          }
        }
      },
      |_| true,
    );
    assert!(input.warning);
    assert!(!lock(&input.opened.tape).lost);
  }

  #[test]
  fn a_stall_before_sound_clears_the_warning_and_resets_the_headset_wake_time() {
    let mut input = FakeInput::new("silent-before-stall", false);
    let mut second = 0;
    input.run(
      true,
      false,
      |stream, tick| {
        if tick < 3 {
          stream.target.write(&[0.0_f32; 10], &mut stream.mixer);
        } else if stream.target.generation >= 3 {
          second += 1;
          match second {
            1 => stream.target.write(&[0.0_f32; 10], &mut stream.mixer),
            2 => {
              assert_eq!(stream.target.generation, 3);
              stream.target.write(&[0.0_f32; 10], &mut stream.mixer);
            }
            _ => stream.target.signals.send(CaptureSignal::Stop).unwrap(),
          }
        }
      },
      |_| true,
    );
    assert_eq!(input.attempts, [SYSTEM, STEREO, SYSTEM]);
    assert!(!input.warning);
    assert!(!lock(&input.opened.tape).signal);
  }

  #[test]
  fn a_proven_format_can_go_silent_and_recover_on_the_same_microphone() {
    let id = "proven-reopen";
    dictation_stream_format::remember(id.to_owned(), SYSTEM);
    let mut input = FakeInput::new(id, false);
    input.send(&[0.0; 9]);
    assert!(input.attempts.is_empty());
    input.send(&[0.0]);
    assert_eq!(input.attempts, [SYSTEM]);
    input.send(&[0.25, 0.5]);
    assert!(!input.warning);
    assert_eq!(dictation_stream_format::remembered(id), Some(SYSTEM));
    assert_eq!(
      input.recorded,
      [[0.0; 10].as_slice(), &[0.25, 0.5]].concat()
    );
  }

  #[test]
  fn silence_exhausts_formats_once_and_late_sound_clears_the_panel() {
    let mut input = FakeInput::new("other-format", false);
    input.send(&[0.0; 10]);
    assert!(!input.warning);
    input.send(&[0.0; 10]);
    assert!(input.warning);
    for _ in 0..30 {
      input.send(&[0.0; 10]);
    }
    assert!(input.warning);
    assert_eq!(input.attempts, [SYSTEM, OTHER]);
    assert_eq!(input.stream.stream(), Some(&OTHER));
    input.send(&[f32::MIN_POSITIVE]);
    assert!(!input.warning);
    assert_eq!(
      dictation_stream_format::remembered("other-format"),
      Some(OTHER)
    );
  }

  #[test]
  fn cold_bluetooth_and_gated_pauses_never_interrupt_speech() {
    let mut input = FakeInput::new("waking", true);
    input.microphone.clock.set(Duration::from_secs(5));
    input.send(&[0.0; 10]);
    input.send(&[0.0; 9]);
    input.send(&[1e-10]);
    input.send(&[0.0; 600]);
    input.send(&[0.5]);
    assert!(!input.warning);
    assert!(input.attempts.is_empty());
    assert_eq!(input.recorded[19], 1e-10);
    assert_eq!(input.recorded.last(), Some(&0.5));
  }

  #[test]
  fn a_tap_and_a_release_during_reopen_start_no_more_streams() {
    let mut input = FakeInput::new("tap", false);
    input.send(&[0.0; 2]);
    assert!(!input.warning);
    assert!(input.attempts.is_empty());
    input.send_with(&[0.0; 8], |mic, _| {
      mic.stop();
      false
    });
    assert_eq!(input.attempts, [SYSTEM]);
    assert!(input.microphone.signals.stopped_within(Duration::ZERO));
    assert!(!input.warning);
  }

  #[test]
  fn a_failed_open_preserves_audio_and_tries_the_next_format() {
    let mut input = FakeInput::new("rejected-format", false);
    input.send_with(&[0.0; 10], |_, format| format == OTHER);
    assert_eq!(input.attempts, [SYSTEM, OTHER]);
    input.send(&[0.125]);
    assert_eq!(input.recorded, [[0.0; 10].as_slice(), &[0.125]].concat());
    assert_eq!(input.stream.stream(), Some(&OTHER));
    assert!(!input.warning);
  }

  #[test]
  fn sound_during_format_discovery_keeps_the_original_stream_and_samples() {
    let mut input = FakeInput::new("late-wake", true);
    let mic = &input.microphone;
    lock(&mic.tape).samples.resize(20, 0.0);
    input.startup.look(
      &input.opened,
      HEADSET_WAKE,
      &mut input.stream,
      &mut input.generation,
      &mic.signals,
      || PermissionStatus::Granted,
      |_, _| {
        let mut tape = lock(&mic.tape);
        tape.observe(&[0.125_f32], &AtomicBool::new(false));
        tape.samples.push(0.125);
        drop(tape);
        Some(((), vec![SYSTEM]))
      },
      |_, _, _| panic!("the headset is already delivering"),
      Some(|shown: bool| assert!(!shown)),
    );
    input.send(&[0.25]);
    assert_eq!(&input.recorded[20..], &[0.125, 0.25]);
    assert_eq!(input.generation, 0);
    assert!(!input.warning);
  }

  #[test]
  fn zero_samples_do_not_determine_permission() {
    assert_eq!(
      silent_failure(PermissionStatus::Granted),
      Failure::MicrophoneSilent
    );
    for status in [PermissionStatus::Denied, PermissionStatus::NotDetermined] {
      assert_eq!(silent_failure(status), Failure::Microphone);
    }
  }

  #[test]
  fn zero_buffers_are_not_a_stall() {
    let recorded = FakeMicrophone::new().record(
      |microphone, _look| microphone.deliver(0.0),
      |_microphone| panic!("a microphone that delivers silence is not reopened"),
    );
    assert!(!recorded.lost);
    assert_eq!(recorded.samples.len(), 600);
  }

  #[test]
  fn a_recording_stopped_while_its_stream_is_replaced_opens_nothing_more() {
    // Stopped during an attempt, whether or not that attempt succeeds, and
    // even when a wait inside it already heard the stop.
    for (opens, heard) in [(false, false), (false, true), (true, false), (true, true)] {
      let recorded = FakeMicrophone::new().record(
        |microphone, look| {
          if look == 1 {
            microphone.deliver(0.25);
          }
        },
        |microphone| {
          microphone.stop();
          if heard {
            assert!(microphone.signals.stopped_within(Duration::from_secs(60)));
          }
          opens.then_some(())
        },
      );
      assert_eq!(
        recorded.reopened,
        [(Trouble::Stalled, 0)],
        "{opens} {heard}"
      );
      assert!(!recorded.lost, "{opens} {heard}");
      assert_eq!(recorded.samples, [0.25]);
    }
  }

  #[test]
  fn a_stop_heard_by_one_wait_is_heard_by_every_later_one() {
    let (sender, receiver) = mpsc::channel();
    sender.send(CaptureSignal::Stop).unwrap();
    let signals = Signals::new(sender, receiver);
    for _ in 0..3 {
      assert!(signals.stopped_within(Duration::ZERO));
    }
  }

  #[test]
  fn a_dead_choice_and_the_system_default_take_turns() {
    let choice = Choice {
      id: "chosen".to_string(),
      name: "Chosen".to_string(),
    };
    let chosen = StallTarget::of(Some(&choice), 0);
    let default = StallTarget::of(Some(&choice), 1);
    assert_eq!(chosen, StallTarget::Picked(Some(&choice)));
    assert_eq!(default, StallTarget::Default(&choice));
    // The choice leaves the default time of its own.
    assert_eq!(chosen.wait(STALL_REOPEN_BUDGET), STALL_REOPEN_BUDGET / 2);
    assert_eq!(default.wait(Duration::from_secs(2)), Duration::from_secs(2));
    for attempt in 0..4 {
      let target = StallTarget::of(None, attempt);
      assert_eq!(target, StallTarget::Picked(None));
      assert_eq!(target.wait(STALL_REOPEN_BUDGET), STALL_REOPEN_BUDGET);
    }
  }

  #[test]
  fn reopened_unproven_zero_only_format_is_rejected_for_working_alternative() {
    let zero_only = Format {
      channels: 1,
      rate: 16_000,
      sample: Sample::F32,
    };
    let working = Format {
      channels: 1,
      rate: 16_000,
      sample: Sample::I16,
    };
    let selected = select_reopened_candidate(
      [
        Candidate {
          format: zero_only,
          proven: false,
        },
        Candidate {
          format: working,
          proven: false,
        },
      ],
      |format| {
        let heard = Arc::new(std::sync::atomic::AtomicBool::new(format == working));
        Some((format, heard))
      },
      |heard| heard.load(std::sync::atomic::Ordering::Relaxed),
    );
    assert_eq!(selected, Some((working, working, true)));

    // If every unproven candidate stays silent, recovery fails rather than
    // accepting `play()` alone.
    let none = select_reopened_candidate(
      [Candidate {
        format: zero_only,
        proven: false,
      }],
      |format| Some((format, Arc::new(std::sync::atomic::AtomicBool::new(false)))),
      |heard| heard.load(std::sync::atomic::Ordering::Relaxed),
    );
    assert_eq!(none, None);
  }

  #[test]
  fn reopened_hfp_samples_adapt_to_original_tape_rate_and_channels() {
    // 16 kHz mono HFP reopened into a 48 kHz stereo tape expands cleanly.
    let hfp = vec![0.5_f32; 160];
    let mut mixer = ChannelMixer::new(1, 16_000);
    let adapted = adapt_reopened_samples(&hfp, &mut mixer, 16_000, 2, 48_000);
    assert_eq!(adapted.len(), 160 * 3 * 2);
  }

  #[test]
  fn a_reopened_stream_leaves_the_weights_of_the_tape_as_they_were() {
    let voice = crate::dictation_audio::tone_at_dbfs(-50.0, 500, 48_000);
    let on_input = |channels: usize, live: usize| {
      voice
        .iter()
        .flat_map(|sample| {
          (0..channels).map(move |channel| if channel == live { *sample } else { 0.0 })
        })
        .collect::<Vec<_>>()
    };
    let mut tape = ChannelMixer::new(6, 48_000);
    let mut reopened = ChannelMixer::new(4, 48_000);
    let adapted =
      adapt_reopened_samples(&on_input(4, 3), &mut reopened, 48_000, 6, 48_000);
    // The first layout, another one, and the first again.
    for piece in [on_input(6, 1), adapted, on_input(6, 1)] {
      let mono = tape.mix(&piece);
      let lost = level_dbfs(&voice[..2_400]) - level_dbfs(&mono[..2_400]);
      assert!(lost.abs() < 0.5, "{lost} dB lost as the piece begins");
    }
  }

  #[test]
  fn prewarm_runs_when_worker_is_cold_or_idle_past_threshold() {
    assert!(needs_prewarm(None));
    assert!(!needs_prewarm(Some(Duration::ZERO)));
    assert!(!needs_prewarm(Some(PREWARM_IDLE - Duration::from_secs(1))));
    assert!(needs_prewarm(Some(PREWARM_IDLE)));
  }

  #[test]
  fn a_closed_lid_refuses_only_the_built_in_microphone() {
    let built_in = Some("coreaudio:BuiltInMicrophoneDevice");
    let headset = Some("coreaudio:headset");
    assert!(device_cut_off_by_lid(built_in, true));
    assert!(!device_cut_off_by_lid(built_in, false));
    assert!(!device_cut_off_by_lid(headset, true));
    assert!(!device_cut_off_by_lid(headset, false));
    assert!(!device_cut_off_by_lid(None, true));
    assert!(!device_cut_off_by_lid(None, false));
  }

  #[test]
  fn choosing_built_in_while_lid_closed_refuses_switch_and_keeps_recording() {
    let built_in_id = "coreaudio:BuiltInMicrophoneDevice";
    let built_in = InputDevice {
      name: "Built-in Microphone".into(),
      id: built_in_id.into(),
      bluetooth: false,
      built_in: true,
    };
    let mut input = FakeInput::new("earlier-input", true);
    input.opened.lid_closed = true;
    input.microphone.deliver(0.75);
    let tape = &input.opened.tape;

    for choice in [Some(built_in_id), None] {
      let mut opened_new = false;
      let mut saved = false;
      let outcome = switch_input(
        &input.opened,
        &mut input.stream,
        choice,
        |requested, lid_closed| {
          assert!(lid_closed);
          assert_eq!(requested, None);
          Some((built_in_id, built_in.clone()))
        },
        |_| [OTHER],
        |_, _| {
          opened_new = true;
          Some((OTHER, Arc::new(InputProbe::default())))
        },
        |_| ReplacementWait::Ready,
        || {
          saved = true;
          true
        },
      );
      assert_eq!(outcome, Err(OpenFailure::LidClosed));
      assert!(!opened_new);
      assert!(!saved);
      assert_eq!(input.stream.stream(), Some(&SYSTEM));
      assert_eq!(
        lock(tape).input.as_ref().map(|d| d.id.as_str()),
        Some("earlier-input")
      );
      assert_eq!(lock(tape).samples, [0.75]);
    }

    // Another microphone can be chosen right after.
    let usb = InputDevice {
      name: "USB Microphone".into(),
      id: "usb:mic".into(),
      bluetooth: false,
      built_in: false,
    };
    let mut saved = false;
    let outcome = switch_input(
      &input.opened,
      &mut input.stream,
      Some(&usb.id),
      |requested, lid_closed| {
        assert!(lid_closed);
        assert_eq!(requested, Some("usb:mic"));
        Some(("usb:mic", usb.clone()))
      },
      |_| [OTHER],
      |_, _| {
        let probe = Arc::new(InputProbe::default());
        probe.delivered.store(true, Ordering::Release);
        Some((OTHER, probe))
      },
      |_| ReplacementWait::Ready,
      || {
        saved = true;
        true
      },
    );
    assert_eq!(outcome, Ok(()));
    assert!(saved);
    assert_eq!(input.stream.stream(), Some(&OTHER));
    assert_eq!(
      lock(tape).input.as_ref().map(|d| d.id.as_str()),
      Some("usb:mic")
    );
    assert_eq!(lock(tape).samples, [0.75]);
  }

  #[test]
  fn switch_input_falls_back_across_formats_while_keeping_current_stream() {
    let usb = InputDevice {
      name: "USB Microphone".into(),
      id: "usb:mic".into(),
      bluetooth: false,
      built_in: false,
    };
    let mut input = FakeInput::new("earlier-input", true);
    input.microphone.deliver(0.5);
    let broken = Format {
      channels: 2,
      rate: 48_000,
      ..OTHER
    };
    let silent = Format {
      channels: 1,
      rate: 44_100,
      ..OTHER
    };
    let working = OTHER;
    let mut tried = Vec::new();
    let mut saved = false;
    let outcome = switch_input(
      &input.opened,
      &mut input.stream,
      Some(&usb.id),
      |_, _| Some(("usb:mic", usb.clone())),
      |_| [broken, silent, working],
      |_, format| {
        tried.push(format);
        let probe = Arc::new(InputProbe::default());
        if format == broken {
          probe.failed.store(true, Ordering::Release);
        } else if format == working {
          probe.delivered.store(true, Ordering::Release);
        }
        Some((format, probe))
      },
      |probe| {
        // The current stream stays untouched while candidates are probed.
        assert_eq!(lock(&input.opened.tape).samples, [0.5]);
        if probe.delivered.load(Ordering::Acquire)
          || probe.failed.load(Ordering::Acquire)
        {
          ReplacementWait::Ready
        } else {
          ReplacementWait::TimedOut
        }
      },
      || {
        saved = true;
        true
      },
    );
    assert_eq!(outcome, Ok(()));
    assert!(saved);
    assert_eq!(tried, vec![broken, silent, working]);
    assert_eq!(input.stream.stream(), Some(&working));
    assert_eq!(
      lock(&input.opened.tape)
        .input
        .as_ref()
        .map(|d| d.id.as_str()),
      Some("usb:mic")
    );
  }

  #[test]
  fn switch_input_stops_at_once_on_stop_pause_or_newer_choice() {
    let usb = InputDevice {
      name: "USB Microphone".into(),
      id: "usb:mic".into(),
      bluetooth: false,
      built_in: false,
    };
    let first = Format {
      channels: 2,
      rate: 48_000,
      ..OTHER
    };
    let second = OTHER;

    // Interrupted wait stops without trying the next format and keeps the active stream.
    let mut input = FakeInput::new("earlier-input", true);
    let mut tried = Vec::new();
    let outcome = switch_input(
      &input.opened,
      &mut input.stream,
      Some(&usb.id),
      |_, _| Some(("usb:mic", usb.clone())),
      |_| [first, second],
      |_, format| {
        tried.push(format);
        Some((format, Arc::new(InputProbe::default())))
      },
      |_| ReplacementWait::Interrupted,
      || panic!("must not save after interruption"),
    );
    assert_eq!(outcome, Err(OpenFailure::Microphone));
    assert_eq!(tried, vec![first]);
    assert_eq!(input.stream.stream(), Some(&SYSTEM));

    // Stop, Pause, and a newer switch request each interrupt wait_for_replacement at once.
    for signal in [CaptureSignal::Stop, CaptureSignal::Pause] {
      let mic = FakeMicrophone::new();
      mic.signals.sender.send(signal).unwrap();
      assert_eq!(
        mic
          .signals
          .wait_for_replacement(&mic.tape, FIRST_BUFFER_WITHIN, || false),
        ReplacementWait::Interrupted
      );
    }
    let mic = FakeMicrophone::new();
    lock(&mic.tape).switch =
      Some((DictationId::for_tests(55), Some("usb:other".into())));
    assert_eq!(
      mic
        .signals
        .wait_for_replacement(&mic.tape, FIRST_BUFFER_WITHIN, || false),
      ReplacementWait::Interrupted
    );
  }

  #[test]
  fn replace_input_keeps_old_stream_if_replacement_fails_during_save() {
    let mut input = FakeInput::new("earlier-input", true);
    input.microphone.deliver(0.25);
    let usb = InputDevice {
      name: "USB Microphone".into(),
      id: "usb:mic".into(),
      bluetooth: false,
      built_in: false,
    };
    let probe = Arc::new(InputProbe::default());
    probe.delivered.store(true, Ordering::Release);
    let saved = Cell::new(false);
    let committed = replace_input(
      &mut input.stream,
      &input.opened.tape,
      OTHER,
      usb,
      OTHER,
      &probe,
      || {
        saved.set(true);
        // The replacement stream errors after the pre-save check, before commit.
        probe.failed.store(true, Ordering::Release);
        true
      },
    );
    assert!(saved.get());
    assert!(!committed);
    assert!(!probe.committed.load(Ordering::Acquire));
    assert_eq!(input.stream.stream(), Some(&SYSTEM));
    assert_eq!(
      lock(&input.opened.tape)
        .input
        .as_ref()
        .map(|d| d.id.as_str()),
      Some("earlier-input")
    );
    assert_eq!(lock(&input.opened.tape).samples, [0.25]);
  }

  #[test]
  fn resume_uses_lid_state_from_press_and_never_falls_back_to_built_in() {
    let built_in = "coreaudio:BuiltInMicrophoneDevice";
    let headset = "coreaudio:headset";

    // Lid closed at press: resume keeps the current headset.
    let resolved = resolve_stall_device(
      StallTarget::Current,
      Some(headset),
      true,
      |id| id.map(str::to_owned),
      |_, _| panic!("live resume must not resolve a choice"),
      |_| panic!("live resume must not fall back to default"),
      |device| Some(device.clone()),
    );
    assert_eq!(
      resolved,
      Some((headset.to_owned(), Some(headset.to_owned())))
    );

    // Lid closed at press, current headset gone: never falls back to built-in.
    let missing = resolve_stall_device::<String>(
      StallTarget::Current,
      Some(headset),
      true,
      |_| None,
      |_, _| panic!("live resume must not fall back to choice"),
      |_| panic!("live resume must not fall back to built-in"),
      |device| Some(device.clone()),
    );
    assert_eq!(missing, None);

    // Lid closed at press, even though the lid opened since: opened.lid_closed
    // stays true and refuses built-in on default/picked reopen.
    let live_lid = Cell::new(true);
    let pressed_closed = live_lid.get();
    live_lid.set(false);
    let refused = resolve_stall_device(
      StallTarget::Picked(None),
      None,
      pressed_closed,
      |_| None,
      |_, lid_closed| {
        assert!(lid_closed, "must use lid state from press, not live lid");
        Some(built_in.to_owned())
      },
      |_| None,
      |device| Some(device.clone()),
    );
    assert_eq!(refused, None);

    // Lid open at press, even though the lid closed since: opened.lid_closed
    // stays false and keeps the built-in device.
    let live_lid = Cell::new(false);
    let pressed_open = live_lid.get();
    live_lid.set(true);
    let kept = resolve_stall_device(
      StallTarget::Current,
      Some(built_in),
      pressed_open,
      |id| id.map(str::to_owned),
      |_, _| None,
      |_| None,
      |device| Some(device.clone()),
    );
    assert_eq!(kept, Some((built_in.to_owned(), Some(built_in.to_owned()))));

    // End-to-end resume through keep_capturing: audio before pause is kept
    // and a missing headset never falls back to built-in.
    let recorded = FakeMicrophone::new().record(
      |microphone, look| {
        if look == 1 {
          microphone.deliver(0.25);
          microphone.sender.send(CaptureSignal::Pause).unwrap();
          microphone.sender.send(CaptureSignal::Resume).unwrap();
        }
      },
      |_| {
        resolve_stall_device::<()>(
          StallTarget::Current,
          Some(headset),
          true,
          |_| None,
          |_, _| panic!("resume must not fall back"),
          |_| panic!("resume must not fall back"),
          |_| None,
        )
        .map(|(stream, _)| stream)
      },
    );
    assert!(recorded.lost);
    assert_eq!(recorded.samples, [0.25]);
  }

  #[cfg(unix)]
  #[test]
  fn quitting_during_a_load_kills_its_process_and_starts_no_other() {
    use dictation_worker::{
      SpeechProcesses,
      tests::{SilentWorker, wait_until_asked},
    };

    let processes = Arc::<SpeechProcesses>::default();
    let workers =
      Arc::new(LocalWorkers::among(Arc::clone(&processes), Seat::Dictation));
    let silent = SilentWorker::start(&workers).unwrap();
    let exit = silent.ending();
    let SilentWorker {
      process, mut asked, ..
    } = silent;
    let loading = thread::spawn({
      let workers = Arc::clone(&workers);
      move || {
        let mut worker = Some(Worker::on(process, GpuBackend::Cpu));
        let text = transcribe(
          &mut worker,
          &workers,
          Path::new("/model.gguf"),
          &[],
          dictation_worker::Run {
            prewarm: true,
            ..dictation_worker::Run::default()
          },
        );
        (text, worker.is_none())
      }
    });
    wait_until_asked(&mut asked);
    processes.quit();
    assert_eq!(loading.join().unwrap(), (None, true));
    assert!(exit.was_killed(), "the process ended by itself");
    assert!(Worker::start(&workers).is_err());
  }

  #[test]
  fn every_recording_end_frees_escape_and_allows_next_press() {
    use crate::dictation_hold_key::{Claim, Gesture, Input, KeyMode, MINIMUM_HOLD};

    #[derive(Clone, Copy)]
    enum Case {
      KeyCancel,
      DictationOff,
      SignOut,
      Quit,
      LengthLimit,
      FinalCloudFailure,
      MicrophoneGone,
      StopPhrase,
      NormalKey,
    }

    let cases = [
      ("esc", Case::KeyCancel),
      ("dictation_off", Case::DictationOff),
      ("sign_out", Case::SignOut),
      ("quit", Case::Quit),
      ("length_limit", Case::LengthLimit),
      ("final_cloud_failure", Case::FinalCloudFailure),
      ("microphone_gone", Case::MicrophoneGone),
      ("stop_phrase", Case::StopPhrase),
      ("normal_key", Case::NormalKey),
    ];

    for (name, case) in cases {
      let state = dictation::tests::state(true);
      let (tx, rx) = mpsc::channel();
      state.set_commands_for_test(tx);
      let flag = Arc::new(AtomicBool::new(false));
      state.register_active_cancelled(Arc::clone(&flag));

      let mut gesture =
        Some(Gesture::new(KeyMode::HoldOrLock, HoldChoice::RightOption));
      let first_id = DictationId::for_tests(10);
      let mut current = Some(first_id);
      let g = gesture.as_mut().unwrap();
      // Double-tap enters hands-free Locked mode (key released, Escape claimed).
      assert!(
        g.handle(Input::Down { others_held: false }, Duration::ZERO)
          .is_empty()
      );
      assert!(g.handle(Input::Up, Duration::from_millis(50)).is_empty());
      let locked = g.handle(
        Input::Down { others_held: false },
        Duration::from_millis(100),
      );
      assert_eq!(
        locked,
        vec![Action::Start, Action::Lock],
        "{name}: failed to lock"
      );
      assert!(g.handle(Input::Up, Duration::from_millis(150)).is_empty());
      assert_eq!(g.claim(), Claim::Locked, "{name}: Escape should be claimed");

      let mut active = Some(first_id);
      let end_time = Duration::from_millis(200) + MINIMUM_HOLD;
      let event = match case {
        Case::KeyCancel => {
          let actions = gesture.as_mut().unwrap().handle(Input::Escape, end_time);
          assert!(actions.contains(&Action::Cancel), "{name}");
          current = None;
          Ok(Command::Key(first_id, Action::Cancel, None))
        }
        Case::NormalKey => {
          let g = gesture.as_mut().unwrap();
          let actions = g.handle(Input::Down { others_held: false }, end_time);
          assert!(actions.contains(&Action::Finish), "{name}");
          assert!(
            g.handle(Input::Up, end_time + Duration::from_millis(20))
              .is_empty(),
            "{name}"
          );
          current = None;
          Ok(Command::Key(first_id, Action::Finish, None))
        }
        Case::DictationOff => {
          // Turning dictation off tears down the key listener first, then closes the channel.
          gesture = None;
          current = None;
          Err(RecvTimeoutError::Disconnected)
        }
        Case::SignOut | Case::Quit => {
          state.cancel_active();
          assert!(flag.load(Ordering::SeqCst), "{name}");
          Ok(
            rx.try_recv()
              .expect("cancel_active must queue Command::Discard"),
          )
        }
        Case::LengthLimit
        | Case::FinalCloudFailure
        | Case::MicrophoneGone
        | Case::StopPhrase => Err(RecvTimeoutError::Timeout),
      };

      let mut ctx = (&mut gesture, &mut current);
      let _keep_running = step_engine_event(
        event,
        &mut active,
        &mut ctx,
        |id| *id,
        |_ctx, _id, _end| {},
        |(gesture, current), id| {
          if **current == Some(id)
            && let Some(g) = gesture.as_mut()
          {
            **current = None;
            let _ = g.handle(Input::Ended, end_time);
          }
        },
        |(gesture, current), active, id, action, _account| {
          if active.is_some_and(|cur| cur == id) {
            finish_key_action(active, action, |slot, end| {
              end_recording_with(
                slot,
                end,
                |id| *id,
                |_, _| {},
                |id| {
                  if **current == Some(id)
                    && let Some(g) = gesture.as_mut()
                  {
                    **current = None;
                    let _ = g.handle(Input::Ended, end_time);
                  }
                },
              );
            });
          }
          active.take()
        },
        |_, _, _, _| {},
        |_, _, _, _| {},
        |(gesture, current), active| {
          let ending = match case {
            Case::LengthLimit => Some(Ending::Capture(CaptureEnd::Full)),
            Case::FinalCloudFailure => Some(Ending::CloudFailed),
            Case::MicrophoneGone => Some(Ending::Capture(CaptureEnd::Lost)),
            Case::StopPhrase => Some(Ending::StopPhrase),
            _ => None,
          };
          finish_tick_ending(active, ending, |slot, end| {
            end_recording_with(
              slot,
              end,
              |id| *id,
              |_, _| {},
              |id| {
                if **current == Some(id)
                  && let Some(g) = gesture.as_mut()
                {
                  **current = None;
                  let _ = g.handle(Input::Ended, end_time);
                }
              },
            );
          });
          active.take()
        },
      );
      assert!(active.is_none(), "{name}: active must be cleared");

      // After dictation off, a restarted listener has a fresh gesture; for all
      // other ends the same gesture stays running.
      let g = gesture.get_or_insert_with(|| {
        Gesture::new(KeyMode::HoldOrLock, HoldChoice::RightOption)
      });
      assert_eq!(
        g.claim(),
        Claim::Nothing,
        "{name}: Escape must be free after recording ends"
      );
      let press_at = end_time + Duration::from_millis(50);
      assert!(
        g.handle(Input::Down { others_held: false }, press_at)
          .is_empty()
      );
      let next_start = g
        .deadline()
        .expect("next press must schedule start deadline");
      assert_eq!(
        g.elapse(next_start),
        Some(Action::Start),
        "{name}: next key press must start a new dictation"
      );
    }
  }

  #[test]
  fn cancel_during_modifier_wait_leaves_history_and_last_dictation_empty() {
    let state = dictation::tests::state(true);
    let cancelled = Arc::new(AtomicBool::new(false));
    state.register_active_cancelled(Arc::clone(&cancelled));

    let mut history: Vec<String> = Vec::new();
    let mut sent = false;
    let clear_cancel = ClearActiveCancelOnDrop {
      state: &state,
      cancelled: Arc::clone(&cancelled),
    };
    let (typed, kept_in_history) = deliver_with(
      || false,
      |on_ready_to_send| {
        type_checked_with(
          || {
            // Sign-out arrives while waiting for modifiers to be released.
            state.cancel_active();
            true
          },
          || Ok(()),
          |()| "secret dictation".to_string(),
          Some(clear_cancel),
          on_ready_to_send,
          |text| {
            sent = true;
            Ok(text)
          },
        )
      },
      || {
        history.push("secret dictation".to_string());
        Some("hist-1".to_string())
      },
      |history_id| {
        let _ = state.remember_last_state(LastDictation {
          source: LastSource::History(history_id),
          transcript: "secret dictation".to_string(),
          cleaned: None,
        });
      },
    );
    assert_eq!(typed, Ok(None));
    assert!(!kept_in_history);
    assert!(
      !sent,
      "sign-out during modifier wait must not type or paste"
    );
    assert!(
      history.is_empty(),
      "cancelled dictation must not be written to clipboard history"
    );
    assert!(
      state.last_for_test().is_none(),
      "cancelled dictation must not be written to last_dictation"
    );

    // When not cancelled, history and last_dictation are written right before
    // send, so a send failure still keeps the text, and a mid-send cancel
    // cannot interrupt sending because ClearActiveCancelOnDrop already cleared.
    let cancelled2 = Arc::new(AtomicBool::new(false));
    state.register_active_cancelled(Arc::clone(&cancelled2));
    let clear_cancel2 = ClearActiveCancelOnDrop {
      state: &state,
      cancelled: Arc::clone(&cancelled2),
    };
    let (typed2, kept_in_history2) = deliver_with(
      || false,
      |on_ready_to_send| {
        type_checked_with(
          || true,
          || Ok(()),
          |()| "kept text".to_string(),
          Some(clear_cancel2),
          on_ready_to_send,
          |_text: String| {
            state.cancel_active();
            Err::<String, _>(Failure::PasteUnread)
          },
        )
      },
      || {
        history.push("kept text".to_string());
        Some("hist-2".to_string())
      },
      |history_id| {
        let _ = state.remember_last_state(LastDictation {
          source: LastSource::History(history_id),
          transcript: "kept text".to_string(),
          cleaned: None,
        });
      },
    );
    assert_eq!(typed2, Err(Failure::PasteUnread));
    assert!(kept_in_history2);
    assert_eq!(history, vec!["kept text".to_string()]);
    assert_eq!(
      state.last_for_test().map(|last| last.transcript),
      Some("kept text".to_string())
    );
    assert!(
      !cancelled2.load(Ordering::SeqCst),
      "ClearActiveCancelOnDrop must clear before sending starts"
    );
  }

  #[test]
  fn length_limit_notice_skipped_on_cloud_partial_or_cancelled() {
    let run = |ending, finish_result| {
      let mut cloud_partial_notified = false;
      let mut length_limit_notified = false;
      let outcome = apply_complete_outcome(
        ending,
        finish_result,
        |_| {},
        |_, _| {},
        || cloud_partial_notified = true,
        || length_limit_notified = true,
      );
      (outcome, cloud_partial_notified, length_limit_notified)
    };

    // Normal length-limit completion shows length-limit notice.
    let (outcome, partial, limit) = run(
      Ending::Capture(CaptureEnd::Full),
      Ok(Delivered::Inserted {
        method: Method::Typed(crate::dictation_trace::TypingReason::Preference),
        cut_short: None,
      }),
    );
    assert_eq!(outcome, Outcome::Typed);
    assert!(!partial);
    assert!(limit);

    // Length limit together with cloud partial shows only cloud-partial notice.
    let (outcome, partial, limit) = run(
      Ending::Capture(CaptureEnd::Full),
      Ok(Delivered::Inserted {
        method: Method::Typed(crate::dictation_trace::TypingReason::Preference),
        cut_short: Some(Failure::CloudTranscription.into()),
      }),
    );
    assert_eq!(outcome, Outcome::Typed);
    assert!(partial);
    assert!(!limit);

    // Cancelled dictation shows no length-limit notice.
    let (outcome, partial, limit) =
      run(Ending::Capture(CaptureEnd::Full), Ok(Delivered::Cancelled));
    assert_eq!(outcome, Outcome::Cancelled);
    assert!(!partial);
    assert!(!limit);

    // PasteUnread failure shows no length-limit notice.
    let (outcome, partial, limit) = run(
      Ending::Capture(CaptureEnd::Full),
      Err(DeliveryFailure {
        failed: Failure::PasteUnread.into(),
        retype_generation: None,
      }),
    );
    assert_eq!(outcome, Outcome::Failed(Failure::PasteUnread.into()));
    assert!(!partial);
    assert!(!limit);
  }

  #[test]
  fn tick_ends_recording_on_permanent_cloud_failure_without_local_model() {
    use std::collections::VecDeque;

    struct ScriptedCloud {
      replies: VecDeque<crate::dictation_live::CloudOutcome>,
    }

    impl Transcribe for ScriptedCloud {
      fn cloud(&mut self, _samples: &[f32]) -> crate::dictation_live::CloudOutcome {
        self
          .replies
          .pop_front()
          .unwrap_or(crate::dictation_live::CloudOutcome::No)
      }

      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        Some("local fallback".to_string())
      }
    }

    let rate = crate::dictation_audio::MODEL_SAMPLE_RATE;
    let speech = |secs: usize| -> Vec<f32> {
      (0..(rate as usize * secs))
        .map(|i| if i % 2 == 0 { 0.3_f32 } else { -0.3_f32 })
        .collect()
    };
    let five_secs = speech(5);

    // 1. Partial text already transcribed, then permanent cloud failure:
    // tick ends recording immediately and finish yields Ended::Partial.
    let transcription = Transcription::new(
      ScriptedCloud {
        replies: VecDeque::from([
          crate::dictation_live::CloudOutcome::Text("first stretch".to_string()),
          crate::dictation_live::CloudOutcome::No,
        ]),
      },
      Destination::Cloud,
      false,
    );
    let mut live = Live::start(transcription, rate, Arc::default()).unwrap();
    live.send(five_secs.clone());
    live.sync();
    live.sync();
    assert_eq!(tick_ending(None, &live), None);
    // Second upload triggers permanent failure (UPLOAD_MILLIS = 5 s).
    live.send(speech(5));
    live.sync();
    live.sync();
    assert_eq!(tick_ending(None, &live), Some(Ending::CloudFailed));
    assert_eq!(
      live.finish().unwrap().0,
      Ended::Partial {
        text: "first stretch".to_string(),
        failure: Failure::CloudTranscription,
      }
    );

    // 2. Nothing transcribed yet + permanent cloud failure:
    // tick ends recording immediately and finish yields Ended::Failed.
    let transcription = Transcription::new(
      ScriptedCloud {
        replies: VecDeque::from([crate::dictation_live::CloudOutcome::No]),
      },
      Destination::Cloud,
      false,
    );
    let mut live = Live::start(transcription, rate, Arc::default()).unwrap();
    live.send(five_secs.clone());
    live.sync();
    live.sync();
    assert_eq!(tick_ending(None, &live), Some(Ending::CloudFailed));
    assert_eq!(
      live.finish().unwrap().0,
      Ended::Failed(Failure::CloudTranscription)
    );

    // 3. Transient Busy/Away is NOT a permanent failure: recording continues.
    let transcription = Transcription::new(
      ScriptedCloud {
        replies: VecDeque::from([
          crate::dictation_live::CloudOutcome::Busy,
          crate::dictation_live::CloudOutcome::Away,
        ]),
      },
      Destination::Cloud,
      false,
    );
    let mut live = Live::start(transcription, rate, Arc::default()).unwrap();
    live.send(five_secs.clone());
    live.sync();
    live.sync();
    assert_eq!(tick_ending(None, &live), None);
    let _ = live.cancel();

    // 4. With a local model installed, cloud failure falls back to local:
    // recording continues.
    let transcription = Transcription::new(
      ScriptedCloud {
        replies: VecDeque::from([crate::dictation_live::CloudOutcome::No]),
      },
      Destination::Cloud,
      true,
    );
    let mut live = Live::start(transcription, rate, Arc::default()).unwrap();
    live.send(five_secs);
    live.sync();
    live.sync();
    assert_eq!(tick_ending(None, &live), None);
    let _ = live.cancel();
  }

  #[test]
  fn delivery_history_table_covers_every_exit_and_cancel_state() {
    #[derive(Clone, Copy)]
    enum Exit {
      Inserted,
      SendFailed,
      ShortcutHeld,
      FocusChanged,
      FocusUnconfirmed,
      PasswordAtStart,
      PasswordAfterModifiers,
    }
    let cases = [
      ("inserted", Exit::Inserted, true),
      ("send_failed", Exit::SendFailed, true),
      ("shortcut_held", Exit::ShortcutHeld, true),
      ("focus_changed", Exit::FocusChanged, true),
      ("focus_unconfirmed", Exit::FocusUnconfirmed, true),
      ("password_at_start", Exit::PasswordAtStart, false),
      (
        "password_after_modifiers",
        Exit::PasswordAfterModifiers,
        false,
      ),
    ];

    for (name, exit, should_save_when_not_cancelled) in cases {
      for cancelled in [false, true] {
        let state = dictation::tests::state(true);
        let flag = Arc::new(AtomicBool::new(cancelled));
        state.register_active_cancelled(Arc::clone(&flag));
        let history_writes = std::cell::Cell::new(0usize);
        let last_writes = std::cell::Cell::new(0usize);
        let saved_before_send = std::cell::Cell::new(None);

        let (typed, kept_in_history) = deliver_with(
          || matches!(exit, Exit::PasswordAtStart),
          |on_ready_to_send| {
            type_checked_with(
              || !matches!(exit, Exit::ShortcutHeld),
              || match exit {
                Exit::FocusChanged => Err(Failure::FocusChanged),
                Exit::FocusUnconfirmed => Err(Failure::FocusUnconfirmed),
                Exit::PasswordAfterModifiers => Err(Failure::PasswordField),
                _ => Ok(()),
              },
              |()| (),
              Some(ClearActiveCancelOnDrop {
                state: &state,
                cancelled: Arc::clone(&flag),
              }),
              on_ready_to_send,
              |()| {
                saved_before_send
                  .set(Some(history_writes.get() == 1 && last_writes.get() == 1));
                match exit {
                  Exit::Inserted => Ok("typed"),
                  Exit::SendFailed => Err(Failure::PasteReplaced),
                  _ => unreachable!(),
                }
              },
            )
          },
          || {
            history_writes.set(history_writes.get() + 1);
            Some("hist-1".to_string())
          },
          |_id| {
            last_writes.set(last_writes.get() + 1);
          },
        );

        let expect_saved = !cancelled && should_save_when_not_cancelled;
        assert_eq!(
          history_writes.get(),
          usize::from(expect_saved),
          "{name} cancelled={cancelled}: clipboard history write count"
        );
        assert_eq!(
          last_writes.get(),
          usize::from(expect_saved),
          "{name} cancelled={cancelled}: last_dictation write count"
        );
        assert_eq!(
          kept_in_history, expect_saved,
          "{name} cancelled={cancelled}: kept_in_history flag"
        );
        if !cancelled && matches!(exit, Exit::Inserted | Exit::SendFailed) {
          assert_eq!(
            saved_before_send.get(),
            Some(true),
            "{name}: history and last_dictation must be written before send"
          );
        }
        if cancelled && !matches!(exit, Exit::PasswordAtStart) {
          assert_eq!(
            typed,
            Ok(None),
            "{name}: cancelled delivery must return Ok(None)"
          );
        }
      }
    }
  }

  #[test]
  fn self_ended_cloud_failure_leaves_recording_and_plays_stop_sound() {
    // Runs through the shared stop_recording_for_finish transition used by
    // complete() and finish().
    for (ending, expect_tail, sounded) in [
      (Ending::CloudFailed, false, true),
      (Ending::CloudFailed, false, false),
      (Ending::Key, true, true),
    ] {
      let mut preview = crate::dictation_preview::Preview::default();
      preview.start();
      assert!(preview.lock(Some("Right Option".to_string())));
      assert_eq!(
        preview.snapshot().stage,
        crate::dictation_preview::Stage::Locked
      );

      let events = std::cell::RefCell::new(Vec::<&'static str>::new());
      let phase_seen = std::cell::Cell::new(None);
      let cue_seen = std::cell::Cell::new(None);

      stop_recording_for_finish(
        (),
        ending,
        Keying::Locked,
        sounded,
        StopRecordingHooks {
          set_phase: |phase| {
            phase_seen.set(Some(phase));
            events.borrow_mut().push("phase");
          },
          release_trace: |_: &mut ()| events.borrow_mut().push("trace"),
          release_preview: || {
            assert!(preview.release());
            events.borrow_mut().push("preview");
          },
          run_tail: |_: &mut ()| events.borrow_mut().push("tail"),
          close_recorder: |()| events.borrow_mut().push("close"),
          restore_media: |_: &mut ()| events.borrow_mut().push("media"),
          play_stop: |cue| {
            cue_seen.set(Some(cue));
            events.borrow_mut().push("cue");
          },
        },
      );

      assert_eq!(phase_seen.get(), Some(Phase::Transcribing));
      assert_eq!(
        preview.snapshot().stage,
        crate::dictation_preview::Stage::Finishing,
        "bar must leave recording stage at once"
      );
      let mut expected = vec!["phase", "trace", "preview"];
      if expect_tail {
        expected.push("tail");
      }
      expected.extend(["close", "media"]);
      if sounded {
        expected.push("cue");
      }
      assert_eq!(*events.borrow(), expected);
      assert_eq!(cue_seen.get(), sounded.then_some(Cue::Stop));
    }
  }

  #[test]
  fn password_field_after_history_write_blocks_send_and_keeps_one_entry() {
    let pressed = FocusTarget::for_tests("com.apple.TextEdit", 10, Some(1));
    let mut focus_read = None;
    let mut moved = None;
    let looks = std::cell::Cell::new(0usize);
    let in_password = std::cell::Cell::new(false);
    let history_writes = std::cell::Cell::new(0usize);
    let last_writes = std::cell::Cell::new(0usize);
    let sends = std::cell::Cell::new(0usize);

    let (typed, kept_in_history) = deliver_with(
      || false,
      |on_ready_to_send| {
        type_checked_with(
          || true,
          || {
            looks.set(looks.get() + 1);
            check_focus_with(
              Some(&pressed),
              || (Some(pressed.clone()), Duration::from_millis(2)),
              |_| in_password.get(),
              &mut focus_read,
              &mut moved,
            )
          },
          |current| current,
          None,
          on_ready_to_send,
          |_prepared| {
            sends.set(sends.get() + 1);
            Ok("typed")
          },
        )
      },
      || {
        history_writes.set(history_writes.get() + 1);
        // A password field takes focus while history is being written.
        in_password.set(true);
        Some("hist-1".to_string())
      },
      |_id| last_writes.set(last_writes.get() + 1),
    );

    assert_eq!(typed, Err(Failure::PasswordField));
    assert!(kept_in_history);
    assert_eq!(sends.get(), 0, "nothing may be sent into a password field");
    assert_eq!(history_writes.get(), 1, "history entry must stay once");
    assert_eq!(last_writes.get(), 1);
    assert_eq!(looks.get(), 2);
  }

  #[test]
  fn focus_moved_after_history_write_blocks_send_and_keeps_one_entry() {
    let pressed = FocusTarget::for_tests("com.apple.TextEdit", 10, Some(1));
    let other_app = FocusTarget::for_tests("com.apple.Safari", 20, Some(2));
    let mut focus_read = None;
    let mut moved = None;
    let looks = std::cell::Cell::new(0usize);
    let current_focus = std::cell::RefCell::new(Some(pressed.clone()));
    let history_writes = std::cell::Cell::new(0usize);
    let last_writes = std::cell::Cell::new(0usize);
    let sends = std::cell::Cell::new(0usize);

    let (typed, kept_in_history) = deliver_with(
      || false,
      |on_ready_to_send| {
        type_checked_with(
          || true,
          || {
            looks.set(looks.get() + 1);
            check_focus_with(
              Some(&pressed),
              || (current_focus.borrow().clone(), Duration::from_millis(2)),
              |_| false,
              &mut focus_read,
              &mut moved,
            )
          },
          |current| current,
          None,
          on_ready_to_send,
          |_prepared| {
            sends.set(sends.get() + 1);
            Ok("typed")
          },
        )
      },
      || {
        history_writes.set(history_writes.get() + 1);
        // Focus moves to another app while history is being written.
        *current_focus.borrow_mut() = Some(other_app.clone());
        Some("hist-1".to_string())
      },
      |_id| last_writes.set(last_writes.get() + 1),
    );

    assert_eq!(typed, Err(Failure::FocusChanged));
    assert_eq!(moved, Some(dictation_focus::Moved::App));
    assert!(kept_in_history);
    assert_eq!(sends.get(), 0, "nothing may be sent after focus moved");
    assert_eq!(history_writes.get(), 1, "history entry must stay once");
    assert_eq!(last_writes.get(), 1);
    assert_eq!(looks.get(), 2);
  }

  #[test]
  fn ordinary_delivery_rechecks_focus_sends_once_and_keeps_one_entry() {
    let pressed = FocusTarget::for_tests("com.apple.TextEdit", 10, Some(1));
    let mut focus_read = None;
    let mut moved = None;
    let looks = std::cell::Cell::new(0usize);
    let history_writes = std::cell::Cell::new(0usize);
    let last_writes = std::cell::Cell::new(0usize);
    let sends = std::cell::Cell::new(0usize);

    let (typed, kept_in_history) = deliver_with(
      || false,
      |on_ready_to_send| {
        type_checked_with(
          || true,
          || {
            looks.set(looks.get() + 1);
            check_focus_with(
              Some(&pressed),
              || (Some(pressed.clone()), Duration::from_millis(2)),
              |_| false,
              &mut focus_read,
              &mut moved,
            )
          },
          |current| current,
          None,
          on_ready_to_send,
          |_prepared| {
            sends.set(sends.get() + 1);
            Ok("typed")
          },
        )
      },
      || {
        history_writes.set(history_writes.get() + 1);
        Some("hist-1".to_string())
      },
      |_id| last_writes.set(last_writes.get() + 1),
    );

    assert_eq!(typed, Ok(Some("typed")));
    assert_eq!(moved, None);
    assert!(kept_in_history);
    assert_eq!(sends.get(), 1);
    assert_eq!(history_writes.get(), 1);
    assert_eq!(last_writes.get(), 1);
    assert_eq!(looks.get(), 2);
  }

  #[test]
  fn history_off_checks_focus_only_once() {
    let pressed = FocusTarget::for_tests("com.apple.TextEdit", 10, Some(1));
    let mut focus_read = None;
    let mut moved = None;
    let looks = std::cell::Cell::new(0usize);
    let sends = std::cell::Cell::new(0usize);

    let (typed, kept_in_history) = deliver_with(
      || false,
      |on_ready_to_send| {
        type_checked_with(
          || true,
          || {
            looks.set(looks.get() + 1);
            check_focus_with(
              Some(&pressed),
              || (Some(pressed.clone()), Duration::from_millis(2)),
              |_| false,
              &mut focus_read,
              &mut moved,
            )
          },
          |current| current,
          None,
          on_ready_to_send,
          |_prepared| {
            sends.set(sends.get() + 1);
            Ok("typed")
          },
        )
      },
      || None,
      |_id| panic!("remember_last must not run when history is off"),
    );

    assert_eq!(typed, Ok(Some("typed")));
    assert!(!kept_in_history);
    assert_eq!(sends.get(), 1);
    assert_eq!(
      looks.get(),
      1,
      "second look must not run when nothing was written"
    );
  }

  struct FakeRecordingTranscriber {
    events: Arc<Mutex<Vec<&'static str>>>,
    cloud_samples: Arc<Mutex<Vec<Vec<f32>>>>,
    local_samples: Arc<Mutex<Vec<Vec<f32>>>>,
  }

  impl Transcribe for FakeRecordingTranscriber {
    fn cloud(&mut self, samples: &[f32]) -> crate::dictation_live::CloudOutcome {
      self.events.lock().unwrap().push("cloud_transcribe");
      self.cloud_samples.lock().unwrap().push(samples.to_vec());
      crate::dictation_live::CloudOutcome::Text("cloud words".to_string())
    }

    fn local(&mut self, samples: &[f32]) -> Option<String> {
      self.events.lock().unwrap().push("local_transcribe");
      self.local_samples.lock().unwrap().push(samples.to_vec());
      Some("local words".to_string())
    }
  }

  fn start_fake_live(
    events: Arc<Mutex<Vec<&'static str>>>,
    cloud_samples: Arc<Mutex<Vec<Vec<f32>>>>,
    local_samples: Arc<Mutex<Vec<Vec<f32>>>>,
    destination: Destination,
    local_installed: bool,
    initial: Destination,
    cancelled: Arc<AtomicBool>,
  ) -> Result<Live<FakeRecordingTranscriber>, Failure> {
    if initial == Destination::Cloud {
      events.lock().unwrap().push("models_lookup");
    }
    let transcriber = FakeRecordingTranscriber {
      events,
      cloud_samples,
      local_samples,
    };
    let mut transcription =
      Transcription::new(transcriber, destination, local_installed);
    if initial != destination {
      transcription.use_local_fallback();
    }
    Live::start(
      transcription,
      crate::dictation_audio::MODEL_SAMPLE_RATE,
      cancelled,
    )
    .map_err(|_error| Failure::CloudTranscription)
  }

  #[test]
  fn recorder_opens_before_unknown_access_check_answers_and_nothing_leaves_before_answer()
   {
    use crate::{
      dictation_ai::tests::install,
      dictation_audio::{MODEL_SAMPLE_RATE, tone_at_dbfs},
      feature_gate::{AiUse, FeatureGates},
    };

    let gates = FeatureGates::default();
    let binding = install(&gates, "a", AiUse::Unknown);
    let events = Arc::new(Mutex::new(Vec::new()));
    let cloud_samples = Arc::new(Mutex::new(Vec::new()));
    let local_samples = Arc::new(Mutex::new(Vec::new()));
    let cancelled = Arc::new(AtomicBool::new(false));
    let (answer_tx, answer_rx) = mpsc::channel();

    let ((), mut gate) = begin_capture_with(
      Destination::Cloud,
      false,
      || true,
      || dictation_cloud::check_before_capture(&gates, Some(&binding), false),
      || {
        events.lock().unwrap().push("recorder_opened");
        Ok(())
      },
      |()| (),
      |(), initial| {
        start_fake_live(
          Arc::clone(&events),
          Arc::clone(&cloud_samples),
          Arc::clone(&local_samples),
          Destination::Cloud,
          false,
          initial,
          Arc::clone(&cancelled),
        )
      },
      || {
        events.lock().unwrap().push("access_check_spawned");
        AccessCheck::from_receiver(answer_rx, false, || {})
      },
    )
    .expect("unknown access opens recorder immediately");

    assert!(gate.is_pending());
    assert_eq!(
      *events.lock().unwrap(),
      vec!["recorder_opened", "access_check_spawned"]
    );

    // Audio recorded before the check answers waits in memory; nothing is sent.
    let early_audio = tone_at_dbfs(-20.0, 600, MODEL_SAMPLE_RATE);
    gate.send(early_audio.clone());
    gate = gate
      .poll_access(&cancelled, |(), _| {
        panic!("live must not start before check answers")
      })
      .expect("still pending");
    assert!(gate.is_pending());
    assert!(cloud_samples.lock().unwrap().is_empty());
    assert!(local_samples.lock().unwrap().is_empty());
    assert_eq!(
      *events.lock().unwrap(),
      vec!["recorder_opened", "access_check_spawned"]
    );

    // Access check answers Permitted: models lookup runs and all early audio reaches cloud.
    answer_tx.send(Ok(Destination::Cloud)).unwrap();
    gate = gate
      .poll_access(&cancelled, |(), initial| {
        start_fake_live(
          Arc::clone(&events),
          Arc::clone(&cloud_samples),
          Arc::clone(&local_samples),
          Destination::Cloud,
          false,
          initial,
          Arc::clone(&cancelled),
        )
      })
      .expect("permitted transitions to running");
    assert!(!gate.is_pending());

    let LiveGate::Running(live) = gate else {
      panic!("expected running live transcription");
    };
    let crate::dictation_live::FinishRun::Done(ended, _, tally) =
      live.finish_interruptible()
    else {
      panic!("expected finished transcription");
    };
    assert_eq!(ended, Ended::Text("cloud words".to_string()));
    assert!(!tally.fell_back);
    assert_eq!(cloud_samples.lock().unwrap().len(), 1);
    assert_eq!(cloud_samples.lock().unwrap()[0].len(), early_audio.len());
    assert!(local_samples.lock().unwrap().is_empty());
    assert_eq!(
      *events.lock().unwrap(),
      vec![
        "recorder_opened",
        "access_check_spawned",
        "models_lookup",
        "cloud_transcribe",
      ]
    );
  }

  #[test]
  fn audio_from_before_refusal_reaches_local_model_when_installed() {
    use crate::{
      dictation_ai::tests::install,
      dictation_audio::{MODEL_SAMPLE_RATE, tone_at_dbfs},
      feature_gate::{AiUse, FeatureGates},
    };

    let gates = FeatureGates::default();
    let binding = install(&gates, "a", AiUse::Unknown);
    let events = Arc::new(Mutex::new(Vec::new()));
    let cloud_samples = Arc::new(Mutex::new(Vec::new()));
    let local_samples = Arc::new(Mutex::new(Vec::new()));
    let cancelled = Arc::new(AtomicBool::new(false));
    let (answer_tx, answer_rx) = mpsc::channel();

    let ((), mut gate) = begin_capture_with(
      Destination::Cloud,
      true,
      || true,
      || dictation_cloud::check_before_capture(&gates, Some(&binding), true),
      || {
        events.lock().unwrap().push("recorder_opened");
        Ok(())
      },
      |()| (),
      |(), initial| {
        start_fake_live(
          Arc::clone(&events),
          Arc::clone(&cloud_samples),
          Arc::clone(&local_samples),
          Destination::Cloud,
          true,
          initial,
          Arc::clone(&cancelled),
        )
      },
      || {
        events.lock().unwrap().push("access_check_spawned");
        AccessCheck::from_receiver(answer_rx, true, || {})
      },
    )
    .expect("unknown access with local model opens recorder immediately");

    let early_audio = tone_at_dbfs(-20.0, 600, MODEL_SAMPLE_RATE);
    gate.send(early_audio.clone());

    // Refused or timed out with local model resolves to Destination::Local.
    answer_tx.send(Ok(Destination::Local)).unwrap();
    gate = gate
      .poll_access(&cancelled, |(), initial| {
        start_fake_live(
          Arc::clone(&events),
          Arc::clone(&cloud_samples),
          Arc::clone(&local_samples),
          Destination::Cloud,
          true,
          initial,
          Arc::clone(&cancelled),
        )
      })
      .expect("local fallback transitions to running");

    let LiveGate::Running(live) = gate else {
      panic!("expected running live transcription");
    };
    let crate::dictation_live::FinishRun::Done(ended, _, tally) =
      live.finish_interruptible()
    else {
      panic!("expected finished transcription");
    };
    assert_eq!(ended, Ended::Text("local words".to_string()));
    assert!(tally.fell_back);
    assert!(cloud_samples.lock().unwrap().is_empty());
    assert_eq!(local_samples.lock().unwrap().len(), 1);
    assert_eq!(local_samples.lock().unwrap()[0].len(), early_audio.len());
    assert_eq!(
      *events.lock().unwrap(),
      vec![
        "recorder_opened",
        "access_check_spawned",
        "local_transcribe",
      ]
    );
  }

  #[test]
  fn refusal_without_local_model_stops_drops_audio_and_reports_same_failure() {
    use crate::{
      dictation_ai::tests::install,
      dictation_audio::{MODEL_SAMPLE_RATE, tone_at_dbfs},
      feature_gate::{AiUse, FeatureGates},
    };

    for expected_failure in [
      Failure::AiNotPermitted,
      Failure::ServerUpdate,
      Failure::CloudTranscription,
    ] {
      let gates = FeatureGates::default();
      let binding = install(&gates, "a", AiUse::Unknown);
      let (stop_tx, stop_rx) = mpsc::channel();
      let (answer_tx, answer_rx) = mpsc::channel();
      let aborted = Arc::new(AtomicBool::new(false));
      let aborted_flag = Arc::clone(&aborted);

      let (recorder, mut gate) = begin_capture_with(
        Destination::Cloud,
        false,
        || true,
        || dictation_cloud::check_before_capture(&gates, Some(&binding), false),
        || Ok(StopOnDrop(stop_tx)),
        |_| "worker-slot",
        |_, _| -> Result<Live<FakeRecordingTranscriber>, Failure> {
          panic!("live must never start on refusal without local model")
        },
        || {
          AccessCheck::from_receiver(answer_rx, false, move || {
            aborted_flag.store(true, Ordering::SeqCst);
          })
        },
      )
      .expect("unknown access opens recorder immediately");

      gate.send(tone_at_dbfs(-20.0, 600, MODEL_SAMPLE_RATE));
      answer_tx.send(Err(expected_failure)).unwrap();

      let cancelled = Arc::new(AtomicBool::new(false));
      let err = gate.poll_access(&cancelled, |_, _| {
        panic!("live must never start on refusal without local model")
      });
      let Err((failure, Some(recovered_setup))) = err else {
        panic!("expected refusal failure with recovered setup");
      };
      assert_eq!(failure, expected_failure);
      assert_eq!(recovered_setup, "worker-slot");
      assert!(aborted.load(Ordering::SeqCst));

      drop(recorder);
      assert!(matches!(stop_rx.try_recv(), Ok(CaptureSignal::Stop)));
    }
  }

  #[test]
  fn known_refusal_without_local_model_never_opens_microphone() {
    use crate::{
      dictation_ai::tests::install,
      feature_gate::{AiUse, FeatureGates},
    };

    for (role, expected) in [
      (Some(AiUse::Withheld), Failure::AiNotPermitted),
      (Some(AiUse::ServerUpdate), Failure::ServerUpdate),
      (None, Failure::CloudTranscription),
    ] {
      let gates = FeatureGates::default();
      let binding = role.map(|role| install(&gates, "a", role));
      let opened = Cell::new(0usize);
      let result = begin_capture_with(
        Destination::Cloud,
        false,
        || true,
        || dictation_cloud::check_before_capture(&gates, binding.as_ref(), false),
        || {
          opened.set(opened.get() + 1);
          Ok(())
        },
        |()| (),
        |(), _| -> Result<Live<FakeRecordingTranscriber>, Failure> {
          panic!("live must not start on known refusal")
        },
        || panic!("background check must not spawn on known refusal"),
      );
      assert!(matches!(result, Err(failure) if failure == expected));
      assert_eq!(
        opened.get(),
        0,
        "microphone must never open for {expected:?}"
      );
    }
  }

  #[test]
  fn release_during_pending_check_closes_recorder_then_resolves_or_cancels() {
    use crate::dictation_audio::{MODEL_SAMPLE_RATE, tone_at_dbfs};

    // Case 1: Key released while check is still running; recorder closes before
    // check answers Permitted, and all audio from before release reaches cloud.
    let (stop_tx, stop_rx) = mpsc::channel();
    let (answer_tx, answer_rx) = mpsc::channel();
    let events = Arc::new(Mutex::new(Vec::new()));
    let cloud_samples = Arc::new(Mutex::new(Vec::new()));
    let local_samples = Arc::new(Mutex::new(Vec::new()));
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut gate: LiveGate<FakeRecordingTranscriber, ()> = LiveGate::Pending {
      check: AccessCheck::from_receiver(answer_rx, false, || {}),
      setup: (),
      buffered: Vec::new(),
    };
    let early = tone_at_dbfs(-20.0, 500, MODEL_SAMPLE_RATE);
    gate.send(early.clone());

    let closed_gate = stop_recording_for_finish(
      (StopOnDrop(stop_tx), gate),
      Ending::Key,
      Keying::Held,
      false,
      StopRecordingHooks {
        set_phase: |_| {},
        release_trace: |_: &mut (
          StopOnDrop,
          LiveGate<FakeRecordingTranscriber, ()>,
        )| {},
        release_preview: || {},
        run_tail: |_: &mut (StopOnDrop, LiveGate<FakeRecordingTranscriber, ()>)| {},
        close_recorder: |(recorder, gate)| {
          drop(recorder);
          gate
        },
        restore_media: |_: &mut LiveGate<FakeRecordingTranscriber, ()>| {},
        play_stop: |_| {},
      },
    );
    // Microphone is already closed before the access check answers.
    assert!(matches!(stop_rx.try_recv(), Ok(CaptureSignal::Stop)));
    assert!(cloud_samples.lock().unwrap().is_empty());

    answer_tx.send(Ok(Destination::Cloud)).unwrap();
    let ResolvedLive::Running(live) =
      closed_gate.resolve_for_finish(&cancelled, |(), initial| {
        start_fake_live(
          Arc::clone(&events),
          Arc::clone(&cloud_samples),
          Arc::clone(&local_samples),
          Destination::Cloud,
          false,
          initial,
          Arc::clone(&cancelled),
        )
      })
    else {
      panic!("expected running live after permitted answer");
    };
    let crate::dictation_live::FinishRun::Done(ended, _, _) =
      live.finish_interruptible()
    else {
      panic!("expected finished transcription");
    };
    assert_eq!(ended, Ended::Text("cloud words".to_string()));
    assert_eq!(cloud_samples.lock().unwrap().len(), 1);
    assert_eq!(cloud_samples.lock().unwrap()[0].len(), early.len());

    // Case 2: Cancel/Escape/sign-out while waiting for check after release
    // aborts immediately without sending audio.
    let (_never_tx, never_rx) = mpsc::channel();
    let aborted = Arc::new(AtomicBool::new(false));
    let aborted_flag = Arc::clone(&aborted);
    let cancelled_after_release = Arc::new(AtomicBool::new(true));
    let gate: LiveGate<FakeRecordingTranscriber, &'static str> = LiveGate::Pending {
      check: AccessCheck::from_receiver(never_rx, false, move || {
        aborted_flag.store(true, Ordering::SeqCst);
      }),
      setup: "worker-slot",
      buffered: vec![BufferedInput::Stretch(early)],
    };
    let resolved = gate.resolve_for_finish(&cancelled_after_release, |_, _| {
      panic!("live must not start when cancelled")
    });
    assert!(matches!(resolved, ResolvedLive::Cancelled("worker-slot")));
    assert!(aborted.load(Ordering::SeqCst));
  }

  #[test]
  fn second_tap_and_cancel_during_pending_check_do_not_block_engine_loop() {
    use crate::dictation_audio::{MODEL_SAMPLE_RATE, tone_at_dbfs};

    struct FakeActive {
      id: DictationId,
      keying: Keying,
      recorder: StopOnDrop,
      live: LiveGate<FakeRecordingTranscriber, ()>,
    }

    // Second tap (Action::Lock) arrives while access check is still pending:
    // engine loop handles it immediately, and audio from before and after the
    // second tap reaches the cloud once the check answers.
    let (stop_tx, stop_rx) = mpsc::channel();
    let (answer_tx, answer_rx) = mpsc::channel();
    let events = Arc::new(Mutex::new(Vec::new()));
    let cloud_samples = Arc::new(Mutex::new(Vec::new()));
    let local_samples = Arc::new(Mutex::new(Vec::new()));
    let cancelled = Arc::new(AtomicBool::new(false));
    let id = DictationId::for_tests(1);
    let mut active = Some(FakeActive {
      id,
      keying: Keying::Held,
      recorder: StopOnDrop(stop_tx),
      live: LiveGate::Pending {
        check: AccessCheck::from_receiver(answer_rx, false, || {}),
        setup: (),
        buffered: Vec::new(),
      },
    });
    active
      .as_mut()
      .unwrap()
      .live
      .send(tone_at_dbfs(-20.0, 400, MODEL_SAMPLE_RATE));

    assert_eq!(
      engine_wait(Opening::Pressed, active.as_ref().unwrap().live.is_pending()),
      FIRST_AUDIO_POLL
    );

    let keep_running = step_engine_event(
      Ok(Command::Key(id, Action::Lock, None)),
      &mut active,
      &mut (),
      |a| a.id,
      |_, _, _| panic!("lock must not end recording"),
      |_, _| {},
      |_, slot, _, action, _| {
        let mut current = slot.take()?;
        if action == Action::Lock {
          current.keying = Keying::Locked;
        }
        Some(current)
      },
      |_, _, _, _| {},
      |_, _, _, _| {},
      |_, slot| slot.take(),
    );
    assert!(keep_running);
    let current = active.as_mut().unwrap();
    assert_eq!(current.keying, Keying::Locked);
    assert!(current.live.is_pending());
    current
      .live
      .send(tone_at_dbfs(-20.0, 400, MODEL_SAMPLE_RATE));
    assert!(cloud_samples.lock().unwrap().is_empty());

    // Now the check answers Permitted while hands-free recording is active.
    answer_tx.send(Ok(Destination::Cloud)).unwrap();
    let FakeActive { recorder, live, .. } = active.take().unwrap();
    let live = live
      .poll_access(&cancelled, |(), initial| {
        start_fake_live(
          Arc::clone(&events),
          Arc::clone(&cloud_samples),
          Arc::clone(&local_samples),
          Destination::Cloud,
          false,
          initial,
          Arc::clone(&cancelled),
        )
      })
      .expect("permitted resolves pending live");
    drop(recorder);
    assert!(matches!(stop_rx.try_recv(), Ok(CaptureSignal::Stop)));
    let LiveGate::Running(live) = live else {
      panic!("expected running live");
    };
    let crate::dictation_live::FinishRun::Done(ended, _, _) =
      live.finish_interruptible()
    else {
      panic!("expected finished transcription");
    };
    assert_eq!(ended, Ended::Text("cloud words".to_string()));
    assert_eq!(
      cloud_samples
        .lock()
        .unwrap()
        .iter()
        .map(Vec::len)
        .sum::<usize>(),
      tone_at_dbfs(-20.0, 800, MODEL_SAMPLE_RATE).len()
    );

    // Cancel (Escape / Discard / quit disconnect) while check is still pending:
    // uses real `cancel_capture_with`: sets cancelled before StopOnDrop drops
    // recorder, aborts check, and logs start once.
    for event in [
      Ok(Command::Key(id, Action::Cancel, None)),
      Ok(Command::Discard),
      Err(RecvTimeoutError::Disconnected),
    ] {
      let (stop_tx, stop_rx) = mpsc::channel();
      let (_never_tx, never_rx) = mpsc::channel();
      let aborted = Arc::new(AtomicBool::new(false));
      let aborted_flag = Arc::clone(&aborted);
      let cancel_flag = Arc::new(AtomicBool::new(false));
      let start_logs = Cell::new(0usize);
      let mut active = Some(FakeActive {
        id,
        keying: Keying::Held,
        recorder: StopOnDrop(stop_tx),
        live: LiveGate::Pending {
          check: AccessCheck::from_receiver(never_rx, false, move || {
            aborted_flag.store(true, Ordering::SeqCst);
          }),
          setup: (),
          buffered: vec![BufferedInput::Stretch(tone_at_dbfs(
            -20.0,
            400,
            MODEL_SAMPLE_RATE,
          ))],
        },
      });
      let mut ended_ids = Vec::new();
      let expect_continue = !matches!(event, Err(RecvTimeoutError::Disconnected));
      let still_running = step_engine_event(
        event,
        &mut active,
        &mut ended_ids,
        |a| a.id,
        |_, current, end| {
          assert_eq!(end, RecordingEnd::Cancel);
          cancel_capture_with(
            &cancel_flag,
            current.recorder,
            current.live,
            |_, _| start_logs.set(start_logs.get() + 1),
            || {},
            |_| {},
            || {},
          );
        },
        |ids, ended_id| ids.push(ended_id),
        |ids, slot, _, action, _| {
          if let Some(end) = action_recording_end(action) {
            end_recording_with(
              slot,
              end,
              |a| a.id,
              |current, _| {
                cancel_capture_with(
                  &cancel_flag,
                  current.recorder,
                  current.live,
                  |_, _| start_logs.set(start_logs.get() + 1),
                  || {},
                  |_| {},
                  || {},
                );
              },
              |ended_id| ids.push(ended_id),
            );
          }
          slot.take()
        },
        |_, _, _, _| {},
        |_, _, _, _| {},
        |_, slot| slot.take(),
      );
      assert_eq!(still_running, expect_continue);
      assert!(active.is_none());
      assert_eq!(ended_ids, vec![id]);
      assert!(cancel_flag.load(Ordering::SeqCst));
      assert!(aborted.load(Ordering::SeqCst));
      assert_eq!(start_logs.get(), 1);
      assert!(matches!(stop_rx.try_recv(), Ok(CaptureSignal::Stop)));
    }
  }

  #[test]
  fn stream_sound_state_distinguishes_waking_headset_silent_headset_and_awake_mic() {
    use crate::dictation_audio::tone_at_dbfs;

    let grace = dictation_preview::SOUND_WAIT_GRACE;
    let zeros = vec![0.0_f32; 320];
    let quiet_bt = tone_at_dbfs(-86.0, 20, 16_000);
    let speech = tone_at_dbfs(-45.0, 20, 16_000);

    // 1. Headset that sends zeros, then quiet profile-switch silence, then real sound.
    let mut bt_tape = Tape {
      input: Some(Arc::new(InputDevice {
        name: "Headset".into(),
        id: "bt".into(),
        bluetooth: true,
        built_in: false,
      })),
      ..Tape::default()
    };
    let bt_heard = AtomicBool::new(false);
    let mut state = StreamSoundState::Awaiting;

    bt_tape.observe(&zeros, &bt_heard);
    bt_tape.samples.extend_from_slice(&zeros);
    assert!(bt_tape.first_buffer_at.is_some());
    assert!(bt_tape.first_sound_at.is_none());
    assert!(!stream_hearing_sound(&bt_tape, Duration::from_millis(50)));
    assert_eq!(state.step(false, Duration::from_millis(50), grace), None);

    // Grace expires while still zeros -> calm row revealed.
    assert_eq!(
      state.step(false, grace, grace),
      Some(StreamSoundAction::RevealWait)
    );
    assert_eq!(state, StreamSoundState::Revealed);

    // Profile-switch noise at -86 dBFS sets first_sound_at (stream_signal),
    // while Bluetooth audible gate stays waiting until speech (or cap).
    bt_tape.observe(&quiet_bt, &bt_heard);
    bt_tape.samples.extend_from_slice(&quiet_bt);
    assert!(bt_tape.first_sound_at.is_some());
    assert!(!stream_hearing_sound(&bt_tape, Duration::from_millis(500)));
    assert_eq!(state.step(false, Duration::from_millis(500), grace), None);

    // Real sound arrives -> live listening strip shown, in step with start cue.
    bt_tape.observe(&speech, &bt_heard);
    bt_tape.samples.extend_from_slice(&speech);
    assert!(stream_hearing_sound(&bt_tape, Duration::from_millis(1_200)));
    assert_eq!(
      state.step(true, Duration::from_millis(1_200), grace),
      Some(StreamSoundAction::SoundHeard)
    );
    assert_eq!(state, StreamSoundState::Heard);

    // 2. Headset that never sends sound: never leaves Revealed, first_sound_at stays None.
    let mut dead_tape = Tape {
      input: Some(Arc::new(InputDevice {
        name: "Silent Headset".into(),
        id: "bt-dead".into(),
        bluetooth: true,
        built_in: false,
      })),
      ..Tape::default()
    };
    let dead_heard = AtomicBool::new(false);
    let mut dead_state = StreamSoundState::Awaiting;
    dead_tape.observe(&zeros, &dead_heard);
    dead_tape.samples.extend_from_slice(&zeros);
    assert!(dead_tape.first_buffer_at.is_some());
    assert!(dead_tape.first_sound_at.is_none());
    assert_eq!(
      dead_state.step(false, grace, grace),
      Some(StreamSoundAction::RevealWait)
    );
    assert!(!stream_hearing_sound(&dead_tape, Duration::from_secs(5)));
    assert_eq!(dead_state.step(false, Duration::from_secs(5), grace), None);

    // 3. Microphone awake at once: non-zero audio arrives before grace ->
    // transitions directly to Heard without ever revealing the calm row.
    let mut wired_tape = Tape {
      input: Some(Arc::new(InputDevice {
        name: "Built-in".into(),
        id: "built-in".into(),
        bluetooth: false,
        built_in: true,
      })),
      ..Tape::default()
    };
    let wired_heard = AtomicBool::new(false);
    let mut wired_state = StreamSoundState::Awaiting;
    wired_tape.observe(&speech, &wired_heard);
    wired_tape.samples.extend_from_slice(&speech);
    assert!(wired_tape.first_buffer_at.is_some());
    assert!(wired_tape.first_sound_at.is_some());
    assert!(stream_hearing_sound(&wired_tape, Duration::from_millis(20)));
    assert_eq!(
      wired_state.step(true, Duration::from_millis(20), grace),
      Some(StreamSoundAction::SoundHeard)
    );
    assert_eq!(wired_state, StreamSoundState::Heard);
  }

  #[test]
  fn open_step_and_observe_use_one_source_across_both_cue_timings() {
    use crate::dictation_audio::tone_at_dbfs;

    let zeros = vec![0.0_f32; 320];
    let speech = tone_at_dbfs(-45.0, 20, 16_000);
    let fmt = Format {
      channels: 1,
      rate: 16_000,
      sample: Sample::F32,
    };

    for timing in [CueTiming::AtHold, CueTiming::AfterFirstAudio] {
      // 1. Silent Bluetooth at the hold: never notifies sound_heard, even on AtHold (Windows).
      let mut bt_silent = Tape {
        input: Some(Arc::new(InputDevice {
          name: "Headset".into(),
          id: "bt".into(),
          bluetooth: true,
          built_in: false,
        })),
        ..Tape::default()
      };
      let bt_heard = AtomicBool::new(false);
      bt_silent.observe(&zeros, &bt_heard);
      bt_silent.samples.extend_from_slice(&zeros);
      let step = open_step(
        Opening::Pressed,
        OpeningEvent::HoldReached,
        &bt_silent,
        16_000 * 60,
        Keying::Held,
        Duration::from_millis(50),
        timing,
        false,
      );
      assert!(
        !step.notify_sound_heard,
        "silent Bluetooth must not clear calm row on {timing:?}"
      );
      if timing == CueTiming::AtHold {
        assert_eq!(step.action, StartAction::SoundAndMedia);
      }

      // 2. Wired microphone with zeros at the hold: never notifies sound_heard on either timing.
      let mut wired_zeros = Tape {
        input: Some(Arc::new(InputDevice {
          name: "Built-in".into(),
          id: "wired".into(),
          bluetooth: false,
          built_in: true,
        })),
        ..Tape::default()
      };
      let wired_heard = AtomicBool::new(false);
      wired_zeros.observe(&zeros, &wired_heard);
      wired_zeros.samples.extend_from_slice(&zeros);
      let step = open_step(
        Opening::Pressed,
        OpeningEvent::HoldReached,
        &wired_zeros,
        16_000 * 60,
        Keying::Held,
        Duration::from_millis(50),
        timing,
        false,
      );
      assert!(
        !step.notify_sound_heard,
        "wired zeros must not clear calm row on {timing:?}"
      );

      // 3. Awake Bluetooth headset (and after resume / switch where begin_format reset state):
      //    observe records `audible` regardless of timing so stream_hearing_sound becomes true.
      let mut bt_awake = Tape {
        input: Some(Arc::new(InputDevice {
          name: "Headset".into(),
          id: "bt".into(),
          bluetooth: true,
          built_in: false,
        })),
        ..Tape::default()
      };
      let awake_heard = AtomicBool::new(false);
      bt_awake.observe(&speech, &awake_heard);
      bt_awake.samples.extend_from_slice(&speech);
      assert!(bt_awake.audible, "observe must set audible on {timing:?}");
      assert!(stream_hearing_sound(&bt_awake, Duration::from_millis(40)));
      let step = open_step(
        Opening::Pressed,
        OpeningEvent::HoldReached,
        &bt_awake,
        16_000 * 60,
        Keying::Held,
        Duration::from_millis(40),
        timing,
        false,
      );
      assert!(step.notify_sound_heard);

      // Simulate resume / switch: begin_format resets stream_signal & audible -> calm row;
      // new real sound sets audible again -> stream_hearing_sound becomes true on both timings.
      bt_awake.begin_format(fmt);
      assert!(!stream_hearing_sound(&bt_awake, Duration::from_millis(40)));
      let after_reopen = AtomicBool::new(false);
      bt_awake.observe(&speech, &after_reopen);
      bt_awake.samples.extend_from_slice(&speech);
      assert!(bt_awake.audible);
      assert!(stream_hearing_sound(&bt_awake, Duration::from_millis(40)));
    }
  }

  #[test]
  fn grace_counts_from_stream_playing_not_before_slow_open() {
    let tape = Shared::default();
    let fmt = Format {
      channels: 1,
      rate: 16_000,
      sample: Sample::F32,
    };
    // The base is the start the tape itself took, so no clock runs in the test.
    let opened_at = std::cell::Cell::new(None);
    let slow_open = Duration::from_millis(250);
    let started = start_stream_on_tape(
      &tape,
      fmt,
      || {
        opened_at.set(lock(&tape).stream_started);
        Some("playing")
      },
      || opened_at.get().expect("the format opens before the stream") + slow_open,
    );
    assert_eq!(started, Some("playing"));
    let (stream_started, stream_playing) = {
      let guard = lock(&tape);
      (
        guard
          .stream_started
          .expect("stream_started set at begin_format"),
        guard.stream_playing.expect("stream_playing set after play"),
      )
    };
    // F2: Mac start cue's `stream_started` stays at format open (pre-slow-open),
    // while `stream_playing` is stamped after `open_and_play` returns.
    assert_eq!(Some(stream_started), opened_at.get());
    assert_eq!(stream_playing, stream_started + slow_open);
    // 50 ms after stream started playing is still inside the 120 ms grace window,
    // even though 300 ms passed since `stream_started`.
    let looked_at = stream_started + slow_open + Duration::from_millis(50);
    let elapsed_since_playing = looked_at.duration_since(stream_playing);
    let mut sound_state = StreamSoundState::Awaiting;
    assert_eq!(
      sound_state.step(
        false,
        elapsed_since_playing,
        dictation_preview::SOUND_WAIT_GRACE
      ),
      None
    );
    assert_eq!(sound_state, StreamSoundState::Awaiting);
  }

  #[test]
  fn real_cancel_tick_refusal_and_finish_log_start_once_set_cancelled_first_and_replay_in_order()
   {
    use crate::dictation_audio::{MODEL_SAMPLE_RATE, tone_at_dbfs};

    // Guard that records whether `cancelled` was already true when the recorder dropped.
    struct CheckingRecorder {
      cancelled: Arc<AtomicBool>,
      cancelled_before_drop: Arc<AtomicBool>,
      stop: StopOnDrop,
    }
    impl Drop for CheckingRecorder {
      fn drop(&mut self) {
        self
          .cancelled_before_drop
          .store(self.cancelled.load(Ordering::SeqCst), Ordering::SeqCst);
        let _ = &self.stop;
      }
    }

    // 1. Real `cancel_capture_with`: sets cancelled before dropping recorder, logs start once.
    {
      let cancelled = Arc::new(AtomicBool::new(false));
      let cancelled_before_drop = Arc::new(AtomicBool::new(false));
      let (stop_tx, stop_rx) = mpsc::channel();
      let (_tx, rx) = mpsc::channel();
      let aborted = Arc::new(AtomicBool::new(false));
      let aborted_flag = Arc::clone(&aborted);
      let start_logs = Cell::new(0usize);
      let recovered = Cell::new(false);
      let recorder = CheckingRecorder {
        cancelled: Arc::clone(&cancelled),
        cancelled_before_drop: Arc::clone(&cancelled_before_drop),
        stop: StopOnDrop(stop_tx),
      };
      let live: LiveGate<FakeRecordingTranscriber, &'static str> = LiveGate::Pending {
        check: AccessCheck::from_receiver(rx, false, move || {
          aborted_flag.store(true, Ordering::SeqCst);
        }),
        setup: "worker",
        buffered: vec![BufferedInput::Stretch(tone_at_dbfs(
          -20.0,
          400,
          MODEL_SAMPLE_RATE,
        ))],
      };
      cancel_capture_with(
        &cancelled,
        recorder,
        live,
        |_, stretches| {
          assert_eq!(stretches, 1);
          start_logs.set(start_logs.get() + 1);
        },
        || {},
        |released| match released {
          CancelledLive::Running(_) => panic!("was pending"),
          CancelledLive::Pending(setup) => {
            assert_eq!(setup, "worker");
            recovered.set(true);
          }
        },
        || {},
      );
      assert!(cancelled_before_drop.load(Ordering::SeqCst));
      assert!(aborted.load(Ordering::SeqCst));
      assert!(recovered.get());
      assert_eq!(start_logs.get(), 1);
      assert!(matches!(stop_rx.try_recv(), Ok(CaptureSignal::Stop)));
    }

    // 2. Real `poll_tick_access_with` (F3b): polls pending `LiveGate` refusal
    //    through the real `tick()` teardown, sets cancelled before dropping
    //    recorder, recovers worker slot, reports failure, and logs start once.
    {
      let cancelled = Arc::new(AtomicBool::new(false));
      let cancelled_before_drop = Arc::new(AtomicBool::new(false));
      let (stop_tx, stop_rx) = mpsc::channel();
      let (answer_tx, answer_rx) = mpsc::channel();
      answer_tx.send(Err(Failure::AiNotPermitted)).unwrap();
      let start_logs = Cell::new(0usize);
      let reported = Cell::new(None);
      let recovered = Cell::new(false);
      let recorder = CheckingRecorder {
        cancelled: Arc::clone(&cancelled),
        cancelled_before_drop: Arc::clone(&cancelled_before_drop),
        stop: StopOnDrop(stop_tx),
      };
      let live: LiveGate<FakeRecordingTranscriber, &'static str> = LiveGate::Pending {
        check: AccessCheck::from_receiver(answer_rx, false, || {}),
        setup: "worker",
        buffered: vec![BufferedInput::Stretch(tone_at_dbfs(
          -20.0,
          400,
          MODEL_SAMPLE_RATE,
        ))],
      };
      let remaining = poll_tick_access_with(
        live,
        &cancelled,
        recorder,
        (),
        |_, _| panic!("live must not start on refusal"),
        |setup| {
          assert_eq!(setup, "worker");
          recovered.set(true);
        },
        |_| start_logs.set(start_logs.get() + 1),
        || {},
        |failure| reported.set(Some(failure)),
        |_| {},
      );
      assert!(remaining.is_none());
      assert!(cancelled_before_drop.load(Ordering::SeqCst));
      assert!(recovered.get());
      assert_eq!(reported.get(), Some(Failure::AiNotPermitted));
      assert_eq!(start_logs.get(), 1);
      assert!(matches!(stop_rx.try_recv(), Ok(CaptureSignal::Stop)));
    }

    // 3. Real `finish_live_gate_with`: logs start once, replays stretch + Rest + Resume
    //    in exact order, then feeds final `last` audio last.
    {
      struct OrderedLocalTranscriber {
        calls: Arc<Mutex<Vec<usize>>>,
      }
      impl Transcribe for OrderedLocalTranscriber {
        fn cloud(&mut self, _: &[f32]) -> crate::dictation_live::CloudOutcome {
          panic!("local only")
        }
        fn local(&mut self, samples: &[f32]) -> Option<String> {
          let idx = {
            let mut calls = self.calls.lock().unwrap();
            calls.push(samples.len());
            calls.len()
          };
          Some(format!("part{idx}"))
        }
      }

      let (answer_tx, answer_rx) = mpsc::channel();
      answer_tx.send(Ok(Destination::Local)).unwrap();
      let cancelled = Arc::new(AtomicBool::new(false));
      let calls = Arc::new(Mutex::new(Vec::new()));
      let stretch1 = tone_at_dbfs(-20.0, 400, MODEL_SAMPLE_RATE);
      let rest_samples = tone_at_dbfs(-20.0, 500, MODEL_SAMPLE_RATE);
      let mut pre_seg = Segmenter::new(MODEL_SAMPLE_RATE);
      let _ = pre_seg.push(&rest_samples);
      let pre_resume_rest = pre_seg
        .cut_for_resume()
        .expect("pre-resume speech produces a Rest");
      let rest_len = pre_resume_rest.samples.len();
      let final_audio = tone_at_dbfs(-20.0, 600, MODEL_SAMPLE_RATE);

      let mut gate: LiveGate<OrderedLocalTranscriber, ()> = LiveGate::Pending {
        check: AccessCheck::from_receiver(answer_rx, true, || {}),
        setup: (),
        buffered: Vec::new(),
      };
      gate.send(stretch1.clone());
      gate.send_rest(pre_resume_rest);
      gate.resume();

      let start_logs = Cell::new(0usize);
      let mut mixer = ChannelMixer::new(1, MODEL_SAMPLE_RATE);
      let segmenter = Segmenter::new(MODEL_SAMPLE_RATE);
      let outcome = finish_live_gate_with(
        gate,
        &cancelled,
        &final_audio,
        &mut mixer,
        segmenter,
        |_| start_logs.set(start_logs.get() + 1),
        |(), _| {
          let transcriber = OrderedLocalTranscriber {
            calls: Arc::clone(&calls),
          };
          let mut transcription =
            Transcription::new(transcriber, Destination::Cloud, true);
          transcription.use_local_fallback();
          Live::start(transcription, MODEL_SAMPLE_RATE, Arc::clone(&cancelled))
            .map_err(|_error| Failure::Transcription)
        },
      );
      let FinishGateOutcome::Done(ended, _, tally) = outcome else {
        panic!("expected finished transcription");
      };
      assert_eq!(start_logs.get(), 1);
      assert!(tally.fell_back);
      assert_eq!(ended, Ended::Text("part1 part2 part3".to_string()));
      let lengths = calls.lock().unwrap().clone();
      assert_eq!(
        lengths,
        vec![stretch1.len(), rest_len, final_audio.len()],
        "buffered stretch, pre-resume rest, and final audio must arrive in order"
      );
    }
  }

  #[test]
  fn replay_into_preserves_resume_boundary_for_stop_phrases() {
    use crate::dictation_audio::{MODEL_SAMPLE_RATE, tone_at_dbfs};

    struct StopPhraseLocalTranscriber;
    impl Transcribe for StopPhraseLocalTranscriber {
      fn cloud(&mut self, _: &[f32]) -> crate::dictation_live::CloudOutcome {
        panic!("local only")
      }
      fn local(&mut self, _: &[f32]) -> Option<String> {
        Some("stop dictating".to_string())
      }
    }

    let (answer_tx, answer_rx) = mpsc::channel();
    answer_tx.send(Ok(Destination::Local)).unwrap();
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut gate: LiveGate<StopPhraseLocalTranscriber, ()> = LiveGate::Pending {
      check: AccessCheck::from_receiver(answer_rx, true, || {}),
      setup: (),
      buffered: Vec::new(),
    };
    // Pre-resume stretch says the stop phrase, followed by a resume boundary.
    gate.send(tone_at_dbfs(-20.0, 500, MODEL_SAMPLE_RATE));
    gate.resume();

    let live = gate
      .poll_access(&cancelled, |(), _| {
        let mut transcription =
          Transcription::new(StopPhraseLocalTranscriber, Destination::Cloud, true)
            .listening_for(vec!["stop dictating".to_string()]);
        transcription.use_local_fallback();
        Live::start(transcription, MODEL_SAMPLE_RATE, Arc::clone(&cancelled))
          .map_err(|_error| Failure::Transcription)
      })
      .expect("resolves to running");
    let LiveGate::Running(live) = live else {
      panic!("expected running live");
    };
    // Ask at a pause after the resume: because `replay_into` called
    // `live.resume()`, the pre-resume stop phrase must NOT trigger `stop_heard`.
    live.pause(Duration::from_secs(2));
    live.sync();
    assert!(
      !live.stop_heard(),
      "pre-resume stop phrase must not match once live.resume() is replayed"
    );
    drop(live.cancel());
  }

  #[test]
  fn resume_runs_capture_boundary_and_preview_before_sending_signal() {
    use crate::dictation_audio::{MODEL_SAMPLE_RATE, tone_at_dbfs};

    struct StopPhraseTranscriber;
    impl Transcribe for StopPhraseTranscriber {
      fn cloud(&mut self, _: &[f32]) -> crate::dictation_live::CloudOutcome {
        panic!("local only")
      }
      fn local(&mut self, _: &[f32]) -> Option<String> {
        Some("stop dictating".to_string())
      }
    }

    let id = DictationId::for_tests(51);
    let mut preview = dictation_preview::Preview::default();
    preview.start_session(id, true);
    preview.lock(Some("fn".to_string()));
    assert!(!preview.snapshot().paused);
    assert!(!preview.snapshot().awaiting_sound);

    let mut keying = Keying::Pausing;
    let mut pending = Some(PauseRequest::Resume);
    let mut opening = Opening::Begun;
    let mut bt_start = None;
    let tape = Shared::default();
    let (signal, preview_paused) = advance_pause_and_opening(
      &mut keying,
      &mut pending,
      true,
      &mut opening,
      &mut bt_start,
      &tape,
      CueTiming::AfterFirstAudio,
    );
    assert_eq!(preview_paused, None);
    assert_eq!(keying, Keying::Resuming);
    let signal = signal.expect("queued resume produces CaptureSignal::Resume");

    // Pre-pause speech is still held in the segmenter and would transcribe as
    // the stop phrase unless `resume_stop_phrases` runs BEFORE the Resume
    // signal is sent to the capture thread.
    let mut segmenter = Segmenter::new(MODEL_SAMPLE_RATE);
    let _ = segmenter.push(&tone_at_dbfs(-20.0, 500, MODEL_SAMPLE_RATE));
    assert!(segmenter.holds_speech());
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut transcription =
      Transcription::new(StopPhraseTranscriber, Destination::Local, true)
        .listening_for(vec!["stop dictating".to_string()]);
    transcription.use_local_fallback();
    let live = Live::start(transcription, MODEL_SAMPLE_RATE, Arc::clone(&cancelled))
      .expect("live starts");
    let segmenter = std::cell::RefCell::new(segmenter);
    let live = std::cell::RefCell::new(live);
    let preview = std::cell::RefCell::new(preview);
    let (stop_tx, stop_rx) = mpsc::channel();

    let sent = dispatch_pause_signal(
      keying,
      signal,
      || {
        resume_stop_phrases(&mut segmenter.borrow_mut(), &mut live.borrow_mut(), true);
      },
      || {
        preview.borrow_mut().resuming();
      },
      |signal| {
        // At the moment the capture thread receives Resume and can reopen the
        // microphone, the pre-pause segmenter must already be drained, the
        // preview must already show the calm row, and the stop-phrase boundary
        // in `Live` must already have moved past pre-pause speech.
        assert!(
          !segmenter.borrow().holds_speech(),
          "pre-pause speech must be flushed before Resume signal is sent"
        );
        assert!(
          preview.borrow().snapshot().awaiting_sound,
          "preview must enter calm row before Resume signal is sent"
        );
        let live_ref = live.borrow();
        live_ref.pause(Duration::from_secs(2));
        live_ref.sync();
        assert!(
          !live_ref.stop_heard(),
          "stop-phrase boundary must advance before Resume signal is sent"
        );
        stop_tx.send(signal).is_ok()
      },
    );
    assert!(sent);
    assert!(matches!(stop_rx.try_recv(), Ok(CaptureSignal::Resume)));
    drop(live.into_inner().cancel());
  }

  #[test]
  fn account_change_between_answer_and_use_never_sends_to_cloud() {
    use crate::{
      dictation_ai::tests::{decision, install},
      feature_gate::{AccountDecision, AiUse, DesktopFeature, FeatureGates},
    };

    let install_cloud = |gates: &FeatureGates, ns: &str, role: AiUse| {
      let binding = install(gates, ns, role);
      let mut granted = decision(ns, role);
      let AccountDecision::Answered { enabled, .. } = &mut granted else {
        unreachable!();
      };
      enabled.insert(DesktopFeature::DictationCloud);
      gates.install(binding.0, granted).unwrap();
      binding
    };

    // 1. Permitted with matching binding continues as Cloud.
    let gates = FeatureGates::default();
    let binding = install_cloud(&gates, "a", AiUse::Permitted);
    assert_eq!(
      recheck_destination_for_start(
        Destination::Cloud,
        StartOrigin::KnownAtPress,
        &gates,
        Some(&binding),
        false,
      ),
      Ok(Destination::Cloud)
    );
    assert_eq!(
      recheck_destination_for_start(
        Destination::Cloud,
        StartOrigin::ResolvedFromPending,
        &gates,
        Some(&binding),
        false,
      ),
      Ok(Destination::Cloud)
    );

    // 2. F1: Unknown with a MATCHING binding continues as Cloud when access was
    //    already KnownAtPress, but NOT when it was ResolvedFromPending.
    let _unknown = install_cloud(&gates, "a", AiUse::Unknown);
    assert_eq!(
      recheck_destination_for_start(
        Destination::Cloud,
        StartOrigin::KnownAtPress,
        &gates,
        Some(&binding),
        false,
      ),
      Ok(Destination::Cloud)
    );
    assert_eq!(
      recheck_destination_for_start(
        Destination::Cloud,
        StartOrigin::ResolvedFromPending,
        &gates,
        Some(&binding),
        false,
      ),
      Err(Failure::CloudTranscription)
    );
    assert_eq!(
      recheck_destination_for_start(
        Destination::Cloud,
        StartOrigin::ResolvedFromPending,
        &gates,
        Some(&binding),
        true,
      ),
      Ok(Destination::Local)
    );

    // 3. F1: Withheld and ServerUpdate report their own failures (never CloudTranscription).
    let _withheld = install_cloud(&gates, "a", AiUse::Withheld);
    assert_eq!(
      recheck_destination_for_start(
        Destination::Cloud,
        StartOrigin::KnownAtPress,
        &gates,
        Some(&binding),
        false,
      ),
      Err(Failure::AiNotPermitted)
    );
    assert_eq!(
      recheck_destination_for_start(
        Destination::Cloud,
        StartOrigin::KnownAtPress,
        &gates,
        Some(&binding),
        true,
      ),
      Ok(Destination::Local)
    );
    let _update = install_cloud(&gates, "a", AiUse::ServerUpdate);
    assert_eq!(
      recheck_destination_for_start(
        Destination::Cloud,
        StartOrigin::KnownAtPress,
        &gates,
        Some(&binding),
        false,
      ),
      Err(Failure::ServerUpdate)
    );

    // 4. Account switch / sign-out between answer and use never starts Cloud.
    gates.invalidate();
    gates.finish_account_change();
    let _other = install_cloud(&gates, "b", AiUse::Permitted);
    assert_eq!(
      recheck_destination_for_start(
        Destination::Cloud,
        StartOrigin::KnownAtPress,
        &gates,
        Some(&binding),
        false,
      ),
      Err(Failure::CloudTranscription)
    );
    assert_eq!(
      recheck_destination_for_start(
        Destination::Cloud,
        StartOrigin::KnownAtPress,
        &gates,
        Some(&binding),
        true,
      ),
      Ok(Destination::Local)
    );
  }
}
