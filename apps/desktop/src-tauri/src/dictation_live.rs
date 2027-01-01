//! Transcribes a dictation stretch by stretch while the speaker is still
//! talking. One background thread takes the stretches in the order they were
//! cut, so this computer's model answers one request at a time and stella AI
//! gets one chunk at a time, and recording never waits for either.
//!
//! This computer transcribes each stretch as it is cut. stella AI admits a
//! set number of requests a minute, so its stretches ride together: the
//! first request goes out once `FIRST_UPLOAD_MILLIS` of audio waits, every
//! later one once `UPLOAD_MILLIS` does, each with every stretch cut by then,
//! and the rest goes when recording stops.
//!
//! The texts are joined only once recording stops, so nothing is typed
//! before then; meanwhile the text so far goes to the preview, which shows
//! it and types nothing. A stretch stella AI cannot transcribe sends the whole
//! dictation to this computer, as a failed recording always did: the
//! stretches stella AI already answered are transcribed again here, and none
//! of its texts are used. Audio is held only until its stretch has its text,
//! except the stretches stella AI answered while such a fallback is still
//! possible. A cancelled dictation discards every text, finished or not.
//!
//! A stretch that held speech but came back empty is decoded again together
//! with the stretches beside it as soon as the next one has its text, so only
//! the latest stretches are held for it however long the dictation runs.
//!
//! A hands-free dictation listening for a stop phrase tells the thread of
//! each long pause; it then sends stella AI what waits, within a budget of
//! requests by recording time, and answers whether the text so far ends
//! with a stop phrase.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine transcribe")
)]

use std::{
  collections::{BTreeMap, VecDeque},
  io,
  sync::{
    Arc, Mutex, OnceLock,
    atomic::{AtomicBool, Ordering},
    mpsc::{self, Receiver, Sender},
  },
  thread::{self, JoinHandle},
  time::{Duration, Instant},
};

use crate::{
  dictation::Failure,
  dictation_audio::{MODEL_SAMPLE_RATE, Speech, holds_speech, resample, samples_in},
  dictation_cloud::{self, Attempt, Destination},
  dictation_pauses::Rest,
  dictation_voice_commands,
};

/// The least audio one request to stella AI carries while recording goes on,
/// after the first. The server admits 30 transcription requests a minute for
/// one person, and a request for every one-second stretch would spend them
/// within a single dictation. With the first request sooner, a minute of
/// speech is at most thirteen requests, the last one at the release
/// included, which leaves room for dictation elsewhere on the same account.
const UPLOAD_MILLIS: usize = 5_000;
/// The least audio the first request carries: the text starts to show, and a
/// short dictation has less left to send at the release.
const FIRST_UPLOAD_MILLIS: usize = 3_000;
/// Rolling window for stella AI's 30 requests/minute per-user limit.
pub(crate) const CLOUD_WINDOW: Duration = Duration::from_secs(60);
/// Server-enforced ceiling on cloud transcription requests in any 60 s window.
const CLOUD_REQUESTS_PER_MINUTE: usize = 30;
/// One early upload at a pause per four seconds of recording, plus the first
/// one; keeps quick pause-resume cycles within 16 requests a minute.
const PAUSE_UPLOAD_EVERY_MILLIS: u128 = 4_000;
/// Slot reserved in the rolling 60 s window for the final upload at finish.
const FINAL_UPLOAD_RESERVE: usize = 1;
/// Slots reserved in the rolling 60 s window for live dictation when a
/// background recording transcription sends a piece: 15 of 30 (half) leaves
/// room for a concurrent hands-free dictation, its pauses, and its final
/// upload/repair while recordings use at most 15/min.
pub(crate) const RECORDING_BUDGET_RESERVE: usize = 15;
/// Longest passing-failure stall without a single success before it counts as final.
const CLOUD_STALL_LIMIT: Duration = CLOUD_WINDOW;
/// Maximum time the final upload waits for a cloud slot when a local speech
/// model is installed; past this, fall back to the local model immediately.
const LOCAL_FALLBACK_MAX_WAIT: Duration = Duration::from_secs(5);
/// Minimum timeout given to the probe attempt after a clock jump (e.g. laptop
/// sleep) even when a deadline has already passed.
const MIN_POST_JUMP_ATTEMPT: Duration = Duration::from_secs(5);
/// Excess elapsed time beyond a planned wait that indicates a real clock jump
/// (such as laptop sleep) rather than normal scheduling jitter.
const CLOCK_JUMP_THRESHOLD: Duration = Duration::from_secs(5);
/// Maximum sleep step while waiting for a cloud slot so cancellation,
/// sign-out, turning dictation off, and quit interrupt within 100 ms.
pub(crate) const WAIT_POLL_STEP: Duration = Duration::from_millis(100);
/// Poll interval while [`Live::finish_interruptible`] waits on the
/// transcription thread, keeping normal completion latency small while still
/// returning promptly on cancellation.
const FINISH_POLL_STEP: Duration = Duration::from_millis(5);
/// Maximum total 16 kHz audio retained across a dictation for repairing `?`
/// seams on finish, bounding memory on long dictations.
const MAX_SEAM_AUDIO_SAMPLES: usize = 60 * MODEL_SAMPLE_RATE as usize;
/// Maximum 16 kHz audio combined into a single seam re-decode clip.
const MAX_SEAM_WINDOW_SAMPLES: usize = 30 * MODEL_SAMPLE_RATE as usize;
/// Maximum 16 kHz audio decoded again to recover a sustained-speech pause
/// chunk that decoded empty (~7.7 MB for 2 minutes): the chunk with its
/// neighbours, which always fit because one chunk is about half a minute at
/// most, or the whole dictation while it is this short.
const MAX_RECOVERY_AUDIO_SAMPLES: usize = 120 * MODEL_SAMPLE_RATE as usize;

/// Stock closing phrases speech models invent on quiet or near-silent audio.
/// Applied only to pieces admitted solely via `Speech::Gated` (never
/// `Speech::Sustained`), after case and punctuation normalization.
const SILENCE_HALLUCINATIONS: &[&str] = &[
  "thank you",
  "thank you very much",
  "thank you so much",
  "thanks",
  "thanks for watching",
  "thank you for watching",
  "thanks for listening",
  "thank you for listening",
  "okay",
  "ok",
  "bye",
  "bye bye",
  "goodbye",
  "see you",
  "see you next time",
  "you",
  "please subscribe",
  "subscribe",
  "norsk teksting av nicolai winther",
  "teksting av nicolai winther",
  "tekstet av nicolai winther",
  "undertekster av ai media",
  "takk for at du så på",
];

/// Unambiguous trailing subtitle credits emitted by Whisper models.
/// Longer variants appear before shorter suffixes so the full credit is removed.
const TRAILING_SUBTITLE_CREDITS: &[&str] = &[
  "norsk teksting av nicolai winther",
  "teksting av nicolai winther",
  "tekstet av nicolai winther",
  "undertekster av ai media",
];

/// Strips a trailing Whisper subtitle credit if the end of `text` matches one,
/// keeping any preceding speech intact.
pub(crate) fn strip_trailing_subtitle_credit(text: &str) -> &str {
  let trimmed = text.trim();
  let stripped_end = trimmed.trim_end_matches(|c: char| !c.is_alphanumeric());
  if stripped_end.is_empty() {
    return trimmed;
  }
  let normalized = normalize_utterance(stripped_end);
  for credit in TRAILING_SUBTITLE_CREDITS {
    if normalized == *credit {
      return "";
    }
    let suffixed = normalized.ends_with(credit)
      && normalized
        .len()
        .checked_sub(credit.len() + 1)
        .and_then(|idx| normalized.as_bytes().get(idx))
        == Some(&b' ');
    if suffixed {
      let credit_words = credit.split_whitespace().count();
      let mut byte_idx = stripped_end.len();
      let mut words_left = credit_words;
      let mut in_word = false;
      for (idx, ch) in stripped_end.char_indices().rev() {
        if ch.is_alphanumeric() {
          if !in_word {
            in_word = true;
          }
          byte_idx = idx;
        } else if in_word {
          words_left -= 1;
          in_word = false;
          if words_left == 0 {
            break;
          }
        }
      }
      return stripped_end[..byte_idx].trim_end_matches(|c: char| {
        c.is_whitespace() || matches!(c, ',' | ';' | ':' | '-')
      });
    }
  }
  trimmed
}

/// Normalizes a transcript for whole-utterance hallucination matching:
/// lowercases alphanumerics and collapses punctuation and whitespace to
/// single spaces.
fn normalize_utterance(text: &str) -> String {
  let mut out = String::with_capacity(text.len());
  let mut in_space = true;
  for character in text.chars() {
    if character.is_alphanumeric() {
      for lower in character.to_lowercase() {
        out.push(lower);
      }
      in_space = false;
    } else if !in_space {
      out.push(' ');
      in_space = true;
    }
  }
  if out.ends_with(' ') {
    out.pop();
  }
  out
}

/// Whether `text` is a stock whole-utterance silence hallucination (or only
/// punctuation/whitespace).
pub(crate) fn is_silence_hallucination(text: &str) -> bool {
  let normalized = normalize_utterance(text);
  normalized.is_empty() || SILENCE_HALLUCINATIONS.contains(&normalized.as_str())
}

/// Whether a chunk's transcript ends with `?` or full-width `？`.
pub(crate) fn ends_with_question(text: &str) -> bool {
  let trimmed = text.trim_end();
  trimmed.ends_with('?') || trimmed.ends_with('？')
}

/// Finds adjacent seam windows starting at a non-final chunk ending in `?`
/// or `？` and extending through the next non-empty non-`?` chunk (including
/// any intervening empty-text audio chunks, or through the final chunk when
/// trailing chunks are empty or end in `?`).
pub(crate) fn question_seam_windows<K: Copy>(entries: &[(K, &str)]) -> Vec<Vec<K>> {
  let mut windows = Vec::new();
  let mut cursor = 0;
  while cursor < entries.len() {
    if !ends_with_question(entries[cursor].1) {
      cursor += 1;
      continue;
    }
    if cursor + 1 >= entries.len() {
      break;
    }
    let mut window = vec![entries[cursor].0];
    cursor += 1;
    while cursor < entries.len() {
      window.push(entries[cursor].0);
      let text = entries[cursor].1.trim();
      let continues = text.is_empty() || ends_with_question(text);
      cursor += 1;
      if !continues {
        break;
      }
    }
    windows.push(window);
  }
  windows
}

/// Bounds on a piece whose auto-detected language may be re-asked with the
/// speaker's primary language.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ShortPieceLimit {
  pub max_audio: Duration,
  pub max_words: usize,
}

/// Upper bound on a piece whose auto-detected language may be questioned
/// and re-asked with the speaker's primary language. Beyond 5 seconds of
/// audio or 6 words, cloud speech models have enough phonetic and lexical
/// context to identify a genuine language switch reliably; within it,
/// detection often misfires on brief utterances and trailing fragments.
pub(crate) const SHORT_PIECE_LANGUAGE_LIMIT: ShortPieceLimit = ShortPieceLimit {
  max_audio: Duration::from_secs(5),
  max_words: 6,
};

/// Maximum language-mismatch retries within a single dictation, so slow
/// speech in an unlisted language never burns the cloud request budget.
pub(crate) const MAX_LANGUAGE_RETRIES_PER_DICTATION: usize = 3;

/// The most a second request may delay the text: the first text is already
/// there, and a short piece needs far less than a full-length one.
pub(crate) const LANGUAGE_RETRY_TIMEOUT: Duration = Duration::from_secs(5);

/// Result of one stella AI transcription attempt, including the normalized
/// detected language when the server reported one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CloudAnswer {
  Text {
    text: String,
    detected_language: Option<&'static str>,
  },
  Busy,
  Away,
  No,
}

impl CloudAnswer {
  pub(crate) fn from_outcome(outcome: CloudOutcome) -> Self {
    match outcome {
      CloudOutcome::Text(text) => Self::Text {
        text,
        detected_language: None,
      },
      CloudOutcome::Busy => Self::Busy,
      CloudOutcome::Away => Self::Away,
      CloudOutcome::No => Self::No,
    }
  }

  fn to_outcome(&self) -> CloudOutcome {
    match self {
      Self::Text { text, .. } => CloudOutcome::Text(text.clone()),
      Self::Busy => CloudOutcome::Busy,
      Self::Away => CloudOutcome::Away,
      Self::No => CloudOutcome::No,
    }
  }
}

/// Outcome of one short-piece language retry, logged without any text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LanguageRetryOutcome {
  Replaced,
  KeptEmpty,
  KeptForeignScript,
  KeptBusy,
  KeptLate,
  KeptFailed,
  KeptCancelled,
  SkippedLimit,
  KeptUnavailable,
}

fn format_language_retry_log(
  speaker: &[&str],
  detected: Option<&str>,
  retry: &str,
  outcome: LanguageRetryOutcome,
) -> String {
  format!(
    "speaker={} detected={} retry={} outcome={outcome:?}",
    speaker.join(","),
    detected.unwrap_or("none"),
    retry,
  )
}

fn log_language_retry(
  speaker: &[&str],
  detected: Option<&str>,
  retry: &str,
  outcome: LanguageRetryOutcome,
) {
  let entry = format_language_retry_log(speaker, detected, retry, outcome);
  tracing::info!("dictation language retry {entry}");
}

fn is_short_piece(samples: &[f32], text: &str) -> bool {
  let max_samples = samples_in(
    SHORT_PIECE_LANGUAGE_LIMIT.max_audio.as_millis() as usize,
    MODEL_SAMPLE_RATE,
  );
  samples.len() <= max_samples
    && text.split_whitespace().count() <= SHORT_PIECE_LANGUAGE_LIMIT.max_words
}

/// Result of one stella AI transcription attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CloudOutcome {
  /// `OK`: transcription succeeded.
  Text(String),
  /// `BUSY`: 429 or non-model-refusal 503; the server is there and says wait.
  Busy,
  /// `AWAY`: no network, reset, timeout, 5xx, account lease unavailable, or
  /// first 401/403 refresh.
  Away,
  /// `NO`: not allowed or unavailable after one refresh, invalid request, or
  /// cancelled.
  No,
}

impl From<Option<String>> for CloudOutcome {
  fn from(value: Option<String>) -> Self {
    match value {
      Some(text) => Self::Text(text),
      None => Self::No,
    }
  }
}

/// What turns one stretch of 16 kHz audio into text, or `None` when it
/// cannot.
pub trait Transcribe {
  fn cloud(&mut self, samples: &[f32]) -> CloudOutcome;
  /// Whether the cloud session can send a request at all; returning `false`
  /// avoids taking a shared rate-limit slot for a no-op attempt.
  fn cloud_ready(&self) -> bool {
    true
  }
  /// Like [`Self::cloud`], bounded to at most `limit` wall-clock time when
  /// `Some` (remaining time before a finish or stall deadline).
  fn cloud_within(
    &mut self,
    samples: &[f32],
    _limit: Option<Duration>,
  ) -> CloudOutcome {
    self.cloud(samples)
  }
  /// Like [`Self::cloud_within`], optionally overriding the language hint and
  /// returning the normalized detected language alongside the text.
  fn cloud_with_language(
    &mut self,
    samples: &[f32],
    limit: Option<Duration>,
    _language_override: Option<&'static str>,
  ) -> CloudAnswer {
    CloudAnswer::from_outcome(self.cloud_within(samples, limit))
  }
  fn local(&mut self, samples: &[f32]) -> Option<String>;
  /// Pre-warms an idle local speech model while recording starts so weights
  /// evicted during idle time reload before the user finishes speaking.
  fn prewarm(&mut self) {}
  /// The text so far, in recording order, each time it changes: this
  /// computer's after each stretch, stella AI's after each request. Empty
  /// once a fallback, a failure or a cancel discarded what came before.
  fn preview(&mut self, _text: &str) {}
  /// Whether stella AI is currently not answering and audio is waiting
  /// (`true` from the first failed BUSY/AWAY attempt to the next OK or end).
  fn cloud_waiting(&mut self, _waiting: bool) {}
}

/// Ordering key for a transcribed piece: `(stretch_index, sub_piece)`.
type ChunkKey = (usize, usize);

/// The texts of a dictation's stretches by their place in it, joined in that
/// order however they arrived.
#[derive(Debug, Default)]
pub struct Transcripts(BTreeMap<ChunkKey, String>);

impl Transcripts {
  pub fn insert(&mut self, index: usize, text: &str) {
    self.insert_key((index, 0), text);
  }

  fn insert_key(&mut self, key: ChunkKey, text: &str) {
    self.0.insert(key, text.trim().to_string());
  }

  fn get(&self, key: ChunkKey) -> Option<&str> {
    self.0.get(&key).map(String::as_str)
  }

  /// Every text in recording order, single spaces between, empty ones left
  /// out.
  pub fn joined(&self) -> String {
    self.joined_from(0)
  }

  /// Every text from `from_index` on in recording order, single spaces
  /// between, empty ones left out.
  fn joined_from(&self, from_index: usize) -> String {
    self.joined_from_key((from_index, 0))
  }

  fn joined_from_key(&self, from_key: ChunkKey) -> String {
    self
      .0
      .range(from_key..)
      .map(|(_, text)| text.as_str())
      .filter(|text| !text.is_empty())
      .collect::<Vec<_>>()
      .join(" ")
  }

  fn entries(&self) -> Vec<(ChunkKey, &str)> {
    self
      .0
      .iter()
      .map(|(&key, text)| (key, text.as_str()))
      .collect()
  }

  fn has_question_seam(&self) -> bool {
    self.0.values().any(|text| ends_with_question(text))
  }

  fn next_key_after(&self, key: ChunkKey) -> Option<ChunkKey> {
    self
      .0
      .range((std::ops::Bound::Excluded(key), std::ops::Bound::Unbounded))
      .next()
      .map(|(&next, _)| next)
  }

  /// Whether `key` held speech that decoded to nothing. Only such chunks
  /// have an empty text: silence and stock phrases are never inserted.
  fn is_gap(&self, key: ChunkKey) -> bool {
    self.get(key).is_some_and(str::is_empty)
  }

  /// Replaces the chunks in `window` with a single re-decoded transcript.
  fn splice_window(&mut self, window: &[ChunkKey], text: &str) {
    let Some((&first, rest)) = window.split_first() else {
      return;
    };
    self.0.insert(first, text.trim().to_string());
    for key in rest {
      self.0.remove(key);
    }
  }
}

/// What one dictation's transcription did, for the local log: counts and
/// lengths, never audio or text.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Tally {
  /// Stretches that held speech and were transcribed.
  pub stretches: usize,
  /// Requests to stella AI.
  pub requests: usize,
  /// stella AI failed and this computer transcribed the dictation instead.
  pub fell_back: bool,
  /// How much speech was transcribed.
  pub speech: Duration,
  /// Cloud-only transcription failed mid-dictation or after the final wait,
  /// leaving already-transcribed text to be delivered with this failure.
  pub cut_short: Option<Failure>,
}

/// Audio queued for the next stella AI request (never longer than one chunk).
struct Waiting {
  key: ChunkKey,
  samples: Vec<f32>,
  /// True only when every stretch in `samples` was admitted solely via
  /// `Speech::Gated` and did not meet `Speech::Sustained`.
  gated_only: bool,
}

/// Audio stella AI already answered, kept while local fallback is possible.
struct Kept {
  key: ChunkKey,
  samples: Vec<f32>,
  gated_only: bool,
}

/// The audio of one entry of the texts.
struct Span {
  key: ChunkKey,
  samples: Vec<f32>,
}

/// How much a transcript says, whatever its punctuation, spacing and script.
fn spoken_length(text: &str) -> usize {
  text.chars().filter(|c| c.is_alphanumeric()).count()
}

struct CloudBudgetInner {
  sent: VecDeque<Duration>,
  retry_after: Duration,
  clock: Box<dyn FnMut() -> Duration + Send>,
}

impl CloudBudgetInner {
  fn prune(&mut self, now: Duration) {
    while self
      .sent
      .front()
      .is_some_and(|&at| now.saturating_sub(at) >= CLOUD_WINDOW)
    {
      let _ = self.sent.pop_front();
    }
  }
}

/// Smallest pause honored after a 429/503 refusal so `Retry-After: 0` never
/// spins through all 30 slots without pausing.
pub(crate) const MIN_RETRY_AFTER: Duration = Duration::from_secs(1);
/// Largest pause honored from a server `Retry-After` header.
pub(crate) const MAX_RETRY_AFTER: Duration = CLOUD_WINDOW;
/// Fallback wait when a 429/503 response carries no parseable `Retry-After`.
pub(crate) const DEFAULT_RETRY_AFTER: Duration = Duration::from_secs(5);

/// Clamps any retry pause into `[MIN_RETRY_AFTER, MAX_RETRY_AFTER]`.
pub(crate) fn clamp_retry_after(delay: Duration) -> Duration {
  delay.clamp(MIN_RETRY_AFTER, MAX_RETRY_AFTER)
}

/// Growing pause after consecutive `AWAY` failures: 1, 2, 4, 8 s, then every 8 s.
/// Kept per dictation (never written into the shared [`CloudBudget`]).
pub(crate) fn away_backoff(consecutive_away: u32) -> Duration {
  let shift = consecutive_away.saturating_sub(1).min(3);
  Duration::from_secs(1u64 << shift)
}

/// Next action decided by [`CloudGate`] for a queued cloud upload.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CloudStep {
  Send { max_duration: Option<Duration> },
  Wait(Duration),
  GiveUp,
}

/// Single owner of waiting, retrying, and giving up for one dictation's cloud
/// uploads.
struct CloudGate {
  local_installed: bool,
  finishing: bool,
  away_streak: u32,
  away_until: Option<Duration>,
  stall_since: Option<Duration>,
  no_ok_deadline: Option<Duration>,
  finish_hard_end: Option<Duration>,
  waiting_on_cloud: bool,
  last_now: Option<Duration>,
  planned_wait: Duration,
  pending_jump: Duration,
}

impl CloudGate {
  const fn new(local_installed: bool) -> Self {
    Self {
      local_installed,
      finishing: false,
      away_streak: 0,
      away_until: None,
      stall_since: None,
      no_ok_deadline: None,
      finish_hard_end: None,
      waiting_on_cloud: false,
      last_now: None,
      planned_wait: Duration::ZERO,
      pending_jump: Duration::ZERO,
    }
  }

  fn note_planned_wait(&mut self, wait: Duration) {
    self.planned_wait = wait;
  }

  fn observe_clock(&mut self, now: Duration) {
    let prev_now = self.last_now.replace(now);
    let planned = std::mem::take(&mut self.planned_wait);
    let elapsed = prev_now.map_or(Duration::ZERO, |p| now.saturating_sub(p));
    if elapsed > planned.saturating_add(CLOCK_JUMP_THRESHOLD) {
      self.pending_jump = self.pending_jump.saturating_add(elapsed);
    }
  }

  fn note_time(&mut self, now: Duration) {
    self.last_now = Some(now);
    self.planned_wait = Duration::ZERO;
    self.pending_jump = Duration::ZERO;
  }

  fn begin_finish(
    &mut self,
    now: Duration,
    waiting_audio: Duration,
    budget_wait: Duration,
  ) {
    self.observe_clock(now);
    self.finishing = true;
    let hard_end = now + CLOUD_WINDOW + waiting_audio / 2;
    if self.local_installed {
      // With a local model, the hard end is 60 s + half the waiting audio,
      // shortened to 5 s from now if stella AI was already BUSY (or a shared
      // Retry-After is active), or to 5 s from the first BUSY after the end.
      self.finish_hard_end = Some(if self.waiting_on_cloud || !budget_wait.is_zero() {
        now + LOCAL_FALLBACK_MAX_WAIT
      } else {
        hard_end
      });
      self.no_ok_deadline = None;
    } else {
      self.no_ok_deadline = Some(self.stall_since.unwrap_or(now) + CLOUD_WINDOW);
      self.finish_hard_end = Some(hard_end);
    }
  }

  fn deadline(&self) -> Option<Duration> {
    if self.finishing {
      match (self.no_ok_deadline, self.finish_hard_end) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
      }
    } else {
      self.stall_since.map(|since| since + CLOUD_STALL_LIMIT)
    }
  }

  fn next_step(&mut self, now: Duration, budget_wait: Duration) -> CloudStep {
    self.observe_clock(now);
    let time_left = self.deadline().map(|d| d.saturating_sub(now));
    let away_wait = self
      .away_until
      .map_or(Duration::ZERO, |u| u.saturating_sub(now));
    let wait = budget_wait.max(away_wait);
    if !wait.is_zero() {
      self.pending_jump = Duration::ZERO;
      return if time_left == Some(Duration::ZERO) {
        CloudStep::GiveUp
      } else {
        CloudStep::Wait(wait)
      };
    }
    if time_left == Some(Duration::ZERO) {
      if !self.pending_jump.is_zero() {
        CloudStep::Send {
          max_duration: Some(MIN_POST_JUMP_ATTEMPT),
        }
      } else {
        CloudStep::GiveUp
      }
    } else {
      self.pending_jump = Duration::ZERO;
      CloudStep::Send {
        max_duration: time_left,
      }
    }
  }

  fn on_outcome(
    &mut self,
    outcome: &CloudOutcome,
    attempt_started: Duration,
    now_after: Duration,
  ) -> bool {
    let jump = std::mem::take(&mut self.pending_jump);
    self.note_time(now_after);
    match outcome {
      CloudOutcome::Text(_) => {
        self.away_streak = 0;
        self.away_until = None;
        self.stall_since = None;
        self.waiting_on_cloud = false;
        if self.finishing {
          if !self.local_installed {
            self.no_ok_deadline = Some(now_after + CLOUD_WINDOW);
          }
          if let Some(hard) = &mut self.finish_hard_end
            && *hard <= now_after
          {
            *hard += jump;
          }
        }
        false
      }
      CloudOutcome::No => {
        self.waiting_on_cloud = false;
        true
      }
      CloudOutcome::Away if self.local_installed => {
        self.waiting_on_cloud = false;
        true
      }
      CloudOutcome::Away => {
        self.away_streak = self.away_streak.saturating_add(1);
        self.stall_since.get_or_insert(attempt_started);
        if self.deadline().is_some_and(|d| now_after >= d) {
          self.waiting_on_cloud = false;
          return true;
        }
        self.waiting_on_cloud = true;
        self.away_until = Some(now_after + away_backoff(self.away_streak));
        false
      }
      CloudOutcome::Busy => {
        if self.local_installed && self.finishing {
          let cap = now_after + LOCAL_FALLBACK_MAX_WAIT;
          self.finish_hard_end =
            Some(self.finish_hard_end.map_or(cap, |hard| hard.min(cap)));
        }
        if self.deadline().is_some_and(|d| now_after >= d) {
          self.waiting_on_cloud = false;
          return true;
        }
        self.waiting_on_cloud = true;
        false
      }
    }
  }
}

/// Shared retry-delay rule for dictation, repair, and recordings: parses a
/// numeric `Retry-After` (seconds) or RFC 2822 / IMF-fixdate HTTP-date
/// relative to `now`, clamping every valid value to `[MIN_RETRY_AFTER,
/// MAX_RETRY_AFTER]` and falling back to [`DEFAULT_RETRY_AFTER`] when absent,
/// negative, or unreadable.
pub(crate) fn retry_after_from_header(
  header: Option<&str>,
  now: chrono::DateTime<chrono::Utc>,
) -> Duration {
  let Some(raw) = header.map(str::trim).filter(|raw| !raw.is_empty()) else {
    return DEFAULT_RETRY_AFTER;
  };
  if let Ok(secs) = raw.parse::<u64>() {
    return clamp_retry_after(Duration::from_secs(secs));
  }
  if let Ok(at) = chrono::DateTime::parse_from_rfc2822(raw) {
    let delta = (at.with_timezone(&chrono::Utc) - now)
      .to_std()
      .unwrap_or(Duration::ZERO);
    return clamp_retry_after(delta);
  }
  DEFAULT_RETRY_AFTER
}

/// Shared rolling 60 s window over every cloud transcription HTTP request
/// across an app run. Survives across dictations and account changes.
#[derive(Clone)]
pub(crate) struct CloudBudget {
  inner: Arc<Mutex<CloudBudgetInner>>,
}

/// Result of waiting for a slot in [`CloudBudget`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SlotWait {
  Taken,
  Cancelled,
  TimedOut,
}

impl CloudBudget {
  pub(crate) fn new() -> Self {
    let started = Instant::now();
    Self::with_clock(move || started.elapsed())
  }

  pub(crate) fn with_clock(clock: impl FnMut() -> Duration + Send + 'static) -> Self {
    Self {
      inner: Arc::new(Mutex::new(CloudBudgetInner {
        sent: VecDeque::new(),
        retry_after: Duration::ZERO,
        clock: Box::new(clock),
      })),
    }
  }

  /// App-wide shared budget for production dictations and recording uploads.
  pub(crate) fn shared() -> Self {
    static SHARED: OnceLock<CloudBudget> = OnceLock::new();
    SHARED.get_or_init(Self::new).clone()
  }

  fn lock(&self) -> std::sync::MutexGuard<'_, CloudBudgetInner> {
    self
      .inner
      .lock()
      .unwrap_or_else(std::sync::PoisonError::into_inner)
  }

  /// Current reading of the budget's clock.
  pub(crate) fn now(&self) -> Duration {
    let mut inner = self.lock();
    (inner.clock)()
  }

  /// Reserves and records one cloud request if `reserve` other slots remain
  /// in the rolling 60 s window and any server `Retry-After` has elapsed.
  pub(crate) fn try_take(&self, reserve: usize) -> bool {
    let mut inner = self.lock();
    let now = (inner.clock)();
    inner.prune(now);
    if now < inner.retry_after
      || inner.sent.len().saturating_add(reserve) >= CLOUD_REQUESTS_PER_MINUTE
    {
      return false;
    }
    inner.sent.push_back(now);
    true
  }

  /// Honors a server `Retry-After` duration before any further cloud request,
  /// clamped to `[MIN_RETRY_AFTER, MAX_RETRY_AFTER]`.
  pub(crate) fn note_retry_after(&self, delay: Duration) {
    let mut inner = self.lock();
    let now = (inner.clock)();
    let bounded = clamp_retry_after(delay);
    inner.retry_after = inner.retry_after.max(now + bounded);
  }

  /// Waits asynchronously in at most [`WAIT_POLL_STEP`] steps until a slot
  /// with `reserve` other slots free is taken, `cancelled` is set, or
  /// `max_wait` elapses on this budget's clock.
  pub(crate) async fn wait_and_take(
    &self,
    reserve: usize,
    max_wait: Duration,
    cancelled: &AtomicBool,
  ) -> SlotWait {
    self
      .wait_and_take_with(reserve, max_wait, cancelled, tokio::time::sleep)
      .await
  }

  pub(crate) async fn wait_and_take_with<F, Fut>(
    &self,
    reserve: usize,
    max_wait: Duration,
    cancelled: &AtomicBool,
    mut sleep: F,
  ) -> SlotWait
  where
    F: FnMut(Duration) -> Fut,
    Fut: std::future::Future<Output = ()>,
  {
    let deadline = self.now() + max_wait;
    loop {
      if cancelled.load(Ordering::SeqCst) {
        return SlotWait::Cancelled;
      }
      if self.try_take(reserve) {
        return SlotWait::Taken;
      }
      let wait = self.wait_for_slot(reserve);
      if wait.is_zero() {
        continue;
      }
      let remaining = deadline.saturating_sub(self.now());
      if remaining.is_zero() {
        return SlotWait::TimedOut;
      }
      sleep(wait.min(remaining).min(WAIT_POLL_STEP)).await;
    }
  }

  /// Time until a request with `reserve` other slots can be sent, or zero now.
  pub(crate) fn wait_for_slot(&self, reserve: usize) -> Duration {
    let mut inner = self.lock();
    let now = (inner.clock)();
    inner.prune(now);
    let mut wait = inner.retry_after.saturating_sub(now);
    if inner.sent.len().saturating_add(reserve) >= CLOUD_REQUESTS_PER_MINUTE
      && let Some(&oldest) = inner.sent.front()
    {
      wait = wait.max((oldest + CLOUD_WINDOW).saturating_sub(now));
    }
    drop(inner);
    wait
  }
}

#[cfg(test)]
type WaitInputFn = Box<
  dyn FnMut(&Receiver<Input>, Option<Duration>) -> Result<Input, mpsc::RecvTimeoutError>
    + Send,
>;

/// Called after every message [`Live`] sent its thread, so a [`WaitInputFn`]
/// that waits on something else than the channel looks at it again.
#[cfg(test)]
type InputSentFn = Box<dyn Fn() + Send>;

/// One dictation's transcription, stretch by stretch.
pub struct Transcription<T> {
  transcriber: T,
  destination: Destination,
  local_installed: bool,
  attempt: Attempt,
  texts: Transcripts,
  /// Audio queued for stella AI in recording order, each piece at most one
  /// request's audio (`chunk_limit`, 59 s), never crossing a resume boundary.
  waiting: VecDeque<Waiting>,
  /// Audio stella AI answered, kept while this computer may still have to
  /// transcribe the whole dictation.
  kept: Vec<Kept>,
  /// Bounded raw audio spans retained for chunks participating in a `?` seam
  /// until finish.
  seam_audio: BTreeMap<ChunkKey, Vec<f32>>,
  seam_audio_samples: usize,
  /// The latest entry with text, then every gap and question after it: what
  /// a gap is decoded again with once its next neighbour is known.
  gap_window: Vec<Span>,
  /// Bounded whole-clip audio retained across stretches so a dictation with a
  /// gap its neighbours did not recover can retry as one clip on finish.
  recovery_audio: Vec<f32>,
  recovery_chunks: usize,
  recovery_overflow: bool,
  needs_whole_clip_retry: bool,
  failure: Option<Failure>,
  tally: Tally,
  /// 16 kHz samples of speech taken, for the tally.
  speech_samples: usize,
  /// The text the preview shows.
  previewed: String,
  /// The stop phrases a pause looks for; none outside hands-free use.
  stop_phrases: Vec<String>,
  /// Earliest stretch index whose text may match a stop phrase.
  stop_phrase_from: usize,
  /// Text from before the latest resume that a repair joined with text from
  /// after it.
  joined_over_resume: Option<JoinedOverResume>,
  /// Shared cancellation flag (Esc, dictation off, sign-out, quit).
  cancelled: Arc<AtomicBool>,
  /// Rolling 60 s window over all cloud requests (shared across dictations).
  cloud_budget: CloudBudget,
  /// Single owner of cloud waiting, retrying, and giving up for this dictation.
  cloud_gate: CloudGate,
  /// Last `cloud_waiting` state reported to the transcriber / preview.
  cloud_waiting_reported: bool,
  /// Speaker languages for Automatic cloud dictation (inferred + interface
  /// language, plus any language accepted on a long piece in this dictation).
  /// Empty when a language was chosen or no languages were inferred.
  own_languages: Vec<&'static str>,
  /// Language hint sent on the first request, so a retry never repeats an
  /// identical hinted request.
  initial_language_hint: Option<&'static str>,
  /// Number of language-mismatch retries made in this dictation.
  language_retries: usize,
  /// Wait hook used when the final upload must wait for a slot or backoff.
  sleep: Box<dyn FnMut(Duration) + Send>,
  /// Optional test hook replacing `Receiver::recv` / `recv_timeout` in
  /// [`Live::start`] so tests with an injected clock wake deterministically
  /// without real sleeps.
  #[cfg(test)]
  wait_input: Option<WaitInputFn>,
  /// Goes with `wait_input`; [`Live::start`] takes it.
  #[cfg(test)]
  input_sent: Option<InputSentFn>,
}

/// A repair that decoded audio from both sides of a resume as one clip.
struct JoinedOverResume {
  /// Where the repaired text is; before the resume.
  key: ChunkKey,
  /// What the stretches after the resume said by themselves.
  after: String,
}

impl<T: Transcribe> Transcription<T> {
  pub fn new(transcriber: T, destination: Destination, local_installed: bool) -> Self {
    Self::with_budget_and_sleep(
      transcriber,
      destination,
      local_installed,
      CloudBudget::new(),
      thread::sleep,
    )
  }

  fn with_budget_and_sleep(
    transcriber: T,
    destination: Destination,
    local_installed: bool,
    cloud_budget: CloudBudget,
    sleep: impl FnMut(Duration) + Send + 'static,
  ) -> Self {
    let attempt = dictation_cloud::attempts(destination, local_installed)
      .first()
      .copied()
      .unwrap_or(Attempt::Local);
    Self {
      transcriber,
      destination,
      local_installed,
      attempt,
      texts: Transcripts::default(),
      waiting: VecDeque::new(),
      kept: Vec::new(),
      seam_audio: BTreeMap::new(),
      seam_audio_samples: 0,
      gap_window: Vec::new(),
      recovery_audio: Vec::new(),
      recovery_chunks: 0,
      recovery_overflow: false,
      needs_whole_clip_retry: false,
      failure: None,
      tally: Tally::default(),
      speech_samples: 0,
      previewed: String::new(),
      stop_phrases: Vec::new(),
      stop_phrase_from: 0,
      joined_over_resume: None,
      cancelled: Arc::new(AtomicBool::new(false)),
      cloud_budget,
      cloud_gate: CloudGate::new(local_installed),
      cloud_waiting_reported: false,
      own_languages: Vec::new(),
      initial_language_hint: None,
      language_retries: 0,
      sleep: Box::new(sleep),
      #[cfg(test)]
      wait_input: None,
      #[cfg(test)]
      input_sent: None,
    }
  }

  /// Uses a shared app-wide cloud request budget across dictations.
  pub(crate) fn with_budget(mut self, budget: CloudBudget) -> Self {
    self.cloud_budget = budget;
    self
  }

  /// Configures the speaker's languages for Automatic cloud dictation (inferred
  /// plus interface language) and the initial language hint sent on the first
  /// request. Empty `own_languages` disables language-mismatch retries.
  pub fn with_own_languages(
    mut self,
    own_languages: Vec<&'static str>,
    initial_hint: Option<&'static str>,
  ) -> Self {
    self.own_languages = own_languages;
    self.initial_language_hint = initial_hint;
    self
  }

  #[cfg(test)]
  pub fn with_clock(
    mut self,
    clock: impl FnMut() -> Duration + Send + 'static,
  ) -> Self {
    self.cloud_budget = CloudBudget::with_clock(clock);
    self
  }

  #[cfg(test)]
  pub fn with_sleep(mut self, sleep: impl FnMut(Duration) + Send + 'static) -> Self {
    self.sleep = Box::new(sleep);
    self
  }

  #[cfg(test)]
  pub fn with_cancelled(mut self, cancelled: Arc<AtomicBool>) -> Self {
    self.cancelled = cancelled;
    self
  }

  /// Waits for input through `wait_input`, which `input_sent` wakes: it is
  /// called after every message sent.
  #[cfg(test)]
  fn with_wait_input(
    mut self,
    wait_input: impl FnMut(
      &Receiver<Input>,
      Option<Duration>,
    ) -> Result<Input, mpsc::RecvTimeoutError>
    + Send
    + 'static,
    input_sent: impl Fn() + Send + 'static,
  ) -> Self {
    self.wait_input = Some(Box::new(wait_input));
    self.input_sent = Some(Box::new(input_sent));
    self
  }

  fn set_cancelled(&mut self, cancelled: Arc<AtomicBool>) {
    self.cancelled = cancelled;
  }

  fn is_cancelled(&self) -> bool {
    self.cancelled.load(Ordering::SeqCst)
  }

  /// Pre-warms an idle local speech model when this dictation targets local
  /// transcription.
  pub fn prewarm(&mut self) {
    if self.attempt == Attempt::Local {
      self.transcriber.prewarm();
    }
  }

  /// Listens for `phrases` at each pause it is told of.
  pub fn listening_for(mut self, phrases: Vec<String>) -> Self {
    self.stop_phrases = phrases;
    self
  }

  /// Coalesces adjacent `waiting` entries whose combined length fits within
  /// one chunk (`chunk_limit`, 59 s) and, when `respect_resume` is true, stay
  /// on the same side of `stop_phrase_from`.
  fn coalesce_waiting(&mut self, respect_resume: bool) {
    let max_piece = dictation_cloud::chunk_limit(MODEL_SAMPLE_RATE);
    let mut coalesced: VecDeque<Waiting> = VecDeque::with_capacity(self.waiting.len());
    while let Some(next) = self.waiting.pop_front() {
      let can_merge = coalesced.back().is_some_and(|prev| {
        prev.samples.len().saturating_add(next.samples.len()) <= max_piece
          && (!respect_resume
            || (prev.key.0 >= self.stop_phrase_from)
              == (next.key.0 >= self.stop_phrase_from))
      });
      if can_merge && let Some(prev) = coalesced.back_mut() {
        prev.samples.extend_from_slice(&next.samples);
        prev.gated_only &= next.gated_only;
      } else {
        coalesced.push_back(next);
      }
    }
    self.waiting = coalesced;
  }

  /// Marks stretches before `from_index` as predating a pause/resume: stop
  /// phrases are matched only against text from `from_index` on. Any older
  /// queued batches before the new boundary may join when they fit one piece.
  pub fn resume(&mut self, from_index: usize) {
    self.stop_phrase_from = self.stop_phrase_from.max(from_index);
    self.coalesce_waiting(true);
    self.joined_over_resume = None;
  }

  /// Whether what was said since the latest resume ends with a stop phrase.
  /// Where a repair joined it with words from before the resume, the phrase
  /// must be there both as first heard and as repaired: the earlier words can
  /// neither make one nor hide one.
  fn ends_with_stop_phrase(&self) -> bool {
    let rest = self.texts.joined_from(self.stop_phrase_from);
    let Some(joined) = &self.joined_over_resume else {
      return dictation_voice_commands::ends_with_phrase(&rest, &self.stop_phrases);
    };
    let heard = format!("{} {rest}", joined.after);
    let repaired = self.texts.joined_from_key(joined.key);
    self.stop_phrases.iter().any(|phrase| {
      let phrase = std::slice::from_ref(phrase);
      dictation_voice_commands::ends_with_phrase(heard.trim(), phrase)
        && dictation_voice_commands::ends_with_phrase(&repaired, phrase)
    })
  }

  /// Whether stella AI may get an early upload at a pause, `recorded` into
  /// the recording (all requests of this dictation counted).
  const fn may_upload_early(&self, recorded: Duration) -> bool {
    (self.tally.requests as u128) < 1 + recorded.as_millis() / PAUSE_UPLOAD_EVERY_MILLIS
  }

  /// The speaker paused after `recorded` of recording: sends stella AI any
  /// waiting batches in order when post-resume audio waits, the per-dictation
  /// early-upload rule allows it, and the rolling 60 s budget still keeps its
  /// final-upload reserve; then whether the text from the last resume on,
  /// with no post-resume audio left waiting, ends with a stop phrase.
  pub fn pause(&mut self, recorded: Duration) -> bool {
    if self.stop_phrases.is_empty() || !self.wants_audio() {
      return false;
    }
    if self
      .waiting
      .back()
      .is_some_and(|waiting| waiting.key.0 >= self.stop_phrase_from)
      && self.may_upload_early(recorded)
    {
      while self
        .waiting
        .back()
        .is_some_and(|waiting| waiting.key.0 >= self.stop_phrase_from)
      {
        if !self.upload_front(FINAL_UPLOAD_RESERVE) {
          break;
        }
      }
    }
    self
      .waiting
      .back()
      .is_none_or(|waiting| waiting.key.0 < self.stop_phrase_from)
      && self.wants_audio()
      && self.ends_with_stop_phrase()
  }

  /// Whether another stretch would still be transcribed.
  pub fn wants_audio(&self) -> bool {
    self.failure.is_none() && !self.is_cancelled()
  }

  /// Takes stretch `index`: this computer transcribes it at once, stella AI
  /// gets it with its next request. Stretches that do not hold speech by
  /// `speech` are skipped; after a failure nothing more is transcribed.
  /// Only this decides on speech: what it takes reaches stella AI or this
  /// computer without being judged again.
  pub fn add(&mut self, index: usize, samples: Vec<f32>, speech: Speech) {
    if !self.wants_audio() || !holds_speech(&samples, speech) {
      return;
    }
    let gated_only =
      speech == Speech::Gated && !holds_speech(&samples, Speech::Sustained);
    self.tally.stretches += 1;
    self.speech_samples += samples.len();
    match self.attempt {
      Attempt::Cloud => {
        let max_piece = dictation_cloud::chunk_limit(MODEL_SAMPLE_RATE);
        let post_resume = index >= self.stop_phrase_from;
        for (sub, piece) in dictation_cloud::chunks(&samples, MODEL_SAMPLE_RATE)
          .into_iter()
          .enumerate()
        {
          if let Some(waiting) = self.waiting.back_mut().filter(|waiting| {
            (waiting.key.0 >= self.stop_phrase_from) == post_resume
              && waiting.samples.len().saturating_add(piece.len()) <= max_piece
          }) {
            waiting.samples.extend_from_slice(piece);
            waiting.gated_only &= gated_only;
          } else {
            self.waiting.push_back(Waiting {
              key: (index, sub),
              samples: piece.to_vec(),
              gated_only,
            });
          }
        }
      }
      Attempt::Local => self.local((index, 0), &samples, gated_only),
    }
  }

  /// Whether stella AI failed permanently with no local model to fall back to.
  pub(crate) const fn cloud_failed_permanently(&self) -> bool {
    matches!(self.destination, Destination::Cloud)
      && !self.local_installed
      && self.failure.is_some()
  }

  fn sync_cloud_waiting(&mut self) {
    let waiting = self.cloud_gate.waiting_on_cloud && self.wants_audio();
    if waiting != self.cloud_waiting_reported {
      self.cloud_waiting_reported = waiting;
      self.transcriber.cloud_waiting(waiting);
    }
  }

  fn fall_back_front(&mut self) {
    self.cloud_gate.waiting_on_cloud = false;
    self.sync_cloud_waiting();
    if let Some(w) = self.waiting.pop_front() {
      self.fall_back(w.key, w.samples, w.gated_only);
    }
  }

  /// Time until the recording loop should wake to retry a waiting cloud piece
  /// or enforce the 60 s stall deadline, or `None` when nothing waits (so
  /// [`Live::start`] blocks in `recv()` without polling).
  fn next_wake_in(&self) -> Option<Duration> {
    if !self.wants_audio() || self.attempt != Attempt::Cloud || self.waiting.is_empty()
    {
      return None;
    }
    let due = samples_in(
      if self.tally.requests == 0 {
        FIRST_UPLOAD_MILLIS
      } else {
        UPLOAD_MILLIS
      },
      MODEL_SAMPLE_RATE,
    );
    let total: usize = self.waiting.iter().map(|w| w.samples.len()).sum();
    if !(self.cloud_gate.away_streak > 0
      || self.cloud_gate.waiting_on_cloud
      || total >= due)
    {
      return None;
    }
    let now = self.cloud_budget.now();
    let away_wait = self
      .cloud_gate
      .away_until
      .map_or(Duration::ZERO, |u| u.saturating_sub(now));
    let budget_wait = self.cloud_budget.wait_for_slot(FINAL_UPLOAD_RESERVE);
    let retry_wait = budget_wait.max(away_wait);
    let deadline_wait = self.cloud_gate.deadline().map(|d| d.saturating_sub(now));
    Some(match deadline_wait {
      Some(dl) => retry_wait.min(dl),
      None => retry_wait,
    })
  }

  #[cfg(test)]
  fn recv_input(
    &mut self,
    received: &Receiver<Input>,
    wait: Option<Duration>,
  ) -> Result<Input, mpsc::RecvTimeoutError> {
    if let Some(wait_input) = &mut self.wait_input {
      return wait_input(received, wait);
    }
    recv_input_blocking(received, wait)
  }

  /// Sends stella AI the stretches that wait, piece by piece, once they are
  /// worth a request while recording goes on: sooner for the first request.
  pub fn upload_due(&mut self) {
    while !self.waiting.is_empty() && self.wants_audio() {
      let due = samples_in(
        if self.tally.requests == 0 {
          FIRST_UPLOAD_MILLIS
        } else {
          UPLOAD_MILLIS
        },
        MODEL_SAMPLE_RATE,
      );
      let total: usize = self.waiting.iter().map(|w| w.samples.len()).sum();
      if !(self.cloud_gate.away_streak > 0
        || self.cloud_gate.waiting_on_cloud
        || total >= due)
      {
        break;
      }
      if !self.upload_front(FINAL_UPLOAD_RESERVE) {
        break;
      }
    }
  }

  /// Sends the oldest waiting piece (at most 59 s) to stella AI when the gate
  /// and rolling 60 s budget allow.
  fn upload_front(&mut self, reserve: usize) -> bool {
    if self.waiting.is_empty() || !self.wants_audio() {
      return false;
    }
    if !self.transcriber.cloud_ready() {
      self.fall_back_front();
      return false;
    }
    let max_duration = match self.cloud_gate.next_step(
      self.cloud_budget.now(),
      self.cloud_budget.wait_for_slot(reserve),
    ) {
      CloudStep::GiveUp => {
        self.fall_back_front();
        return false;
      }
      CloudStep::Wait(_) => return false,
      CloudStep::Send { max_duration } => max_duration,
    };
    if !self.cloud_budget.try_take(reserve) {
      return false;
    }
    let Some(w) = self.waiting.pop_front() else {
      return false;
    };
    self.tally.requests += 1;
    let started = self.cloud_budget.now();
    let answer = self
      .transcriber
      .cloud_with_language(&w.samples, max_duration, None);
    let outcome = answer.to_outcome();
    let give_up =
      self
        .cloud_gate
        .on_outcome(&outcome, started, self.cloud_budget.now());
    match answer {
      CloudAnswer::Text {
        text,
        detected_language,
      } => {
        let final_text =
          self.maybe_retry_language(&w.samples, text, detected_language, reserve);
        // The words first: a card open only to say that it waits would
        // otherwise close and open again.
        self.record_chunk_key(w.key, &w.samples, &final_text, w.gated_only);
        self.sync_cloud_waiting();
        if self.local_installed {
          self.kept.push(Kept {
            key: w.key,
            samples: w.samples,
            gated_only: w.gated_only,
          });
        }
        true
      }
      CloudAnswer::Busy | CloudAnswer::Away | CloudAnswer::No => {
        self.sync_cloud_waiting();
        if give_up {
          self.fall_back(w.key, w.samples, w.gated_only);
        } else {
          self.waiting.push_front(w);
        }
        false
      }
    }
  }

  /// For Automatic cloud dictation with inferred languages, re-asks once for a
  /// short piece in a script the speaker never uses, with their first
  /// language. Runs under
  /// `CloudGate` and `CloudBudget` before any text is recorded or previewed;
  /// any failure, delay, cancel, or implausible answer keeps the first text.
  fn maybe_retry_language(
    &mut self,
    samples: &[f32],
    text: String,
    detected_language: Option<&'static str>,
    reserve: usize,
  ) -> String {
    if self.own_languages.is_empty() {
      return text;
    }
    if let Some(lang) = detected_language
      && self.own_languages.contains(&lang)
    {
      return text;
    }
    if !is_short_piece(samples, &text) {
      // Only words enough to trust, in the script in question, show that the
      // speaker really uses it; noise or a wrong label must not end the check.
      if let Some(lang) = detected_language
        && text.split_whitespace().count() > SHORT_PIECE_LANGUAGE_LIMIT.max_words
        && !is_silence_hallucination(strip_trailing_subtitle_credit(&text))
        && crate::dictation_language::text_mostly_foreign_script(
          &text,
          &self.own_languages,
        )
      {
        self.own_languages.push(lang);
      }
      return text;
    }
    // Optional, so it leaves a slot for every piece still queued.
    let reserve = reserve.saturating_add(self.waiting.len());
    let Some(retry_language) = crate::dictation_language::language_to_ask_again(
      &text,
      detected_language,
      &self.own_languages,
    ) else {
      return text;
    };
    if self.initial_language_hint == Some(retry_language) {
      return text;
    }
    if self.language_retries >= MAX_LANGUAGE_RETRIES_PER_DICTATION {
      log_language_retry(
        &self.own_languages,
        detected_language,
        retry_language,
        LanguageRetryOutcome::SkippedLimit,
      );
      return text;
    }
    if self.is_cancelled() {
      log_language_retry(
        &self.own_languages,
        detected_language,
        retry_language,
        LanguageRetryOutcome::KeptCancelled,
      );
      return text;
    }
    if !self.transcriber.cloud_ready() {
      log_language_retry(
        &self.own_languages,
        detected_language,
        retry_language,
        LanguageRetryOutcome::KeptUnavailable,
      );
      return text;
    }
    let now = self.cloud_budget.now();
    let CloudStep::Send { max_duration } = self
      .cloud_gate
      .next_step(now, self.cloud_budget.wait_for_slot(reserve))
    else {
      log_language_retry(
        &self.own_languages,
        detected_language,
        retry_language,
        LanguageRetryOutcome::KeptLate,
      );
      return text;
    };
    if !self.cloud_budget.try_take(reserve) {
      log_language_retry(
        &self.own_languages,
        detected_language,
        retry_language,
        LanguageRetryOutcome::KeptLate,
      );
      return text;
    }
    let max_duration = Some(max_duration.map_or(LANGUAGE_RETRY_TIMEOUT, |limit| {
      limit.min(LANGUAGE_RETRY_TIMEOUT)
    }));
    self.language_retries += 1;
    self.tally.requests += 1;
    let answer =
      self
        .transcriber
        .cloud_with_language(samples, max_duration, Some(retry_language));
    self.cloud_gate.note_time(self.cloud_budget.now());
    if self.is_cancelled() {
      log_language_retry(
        &self.own_languages,
        detected_language,
        retry_language,
        LanguageRetryOutcome::KeptCancelled,
      );
      return text;
    }
    match answer {
      CloudAnswer::Text { text: retried, .. } => {
        let cleaned = strip_trailing_subtitle_credit(&retried);
        if (spoken_length(cleaned) == 0 || is_silence_hallucination(cleaned))
          && spoken_length(&text) > 0
        {
          log_language_retry(
            &self.own_languages,
            detected_language,
            retry_language,
            LanguageRetryOutcome::KeptEmpty,
          );
          return text;
        }
        if crate::dictation_language::text_mostly_foreign_script(
          cleaned,
          &self.own_languages,
        ) {
          log_language_retry(
            &self.own_languages,
            detected_language,
            retry_language,
            LanguageRetryOutcome::KeptForeignScript,
          );
          return text;
        }
        log_language_retry(
          &self.own_languages,
          detected_language,
          retry_language,
          LanguageRetryOutcome::Replaced,
        );
        retried
      }
      CloudAnswer::Busy => {
        log_language_retry(
          &self.own_languages,
          detected_language,
          retry_language,
          LanguageRetryOutcome::KeptBusy,
        );
        text
      }
      CloudAnswer::Away => {
        log_language_retry(
          &self.own_languages,
          detected_language,
          retry_language,
          LanguageRetryOutcome::KeptLate,
        );
        text
      }
      CloudAnswer::No => {
        log_language_retry(
          &self.own_languages,
          detected_language,
          retry_language,
          LanguageRetryOutcome::KeptFailed,
        );
        text
      }
    }
  }

  /// Sends remaining waiting audio piece by piece at finish (each at most
  /// `chunk_limit`, 59 s), within the deadlines set when recording ended.
  fn upload_final(&mut self) {
    if self.is_cancelled() {
      return;
    }
    self.coalesce_waiting(false);
    let waiting_samples: usize = self.waiting.iter().map(|w| w.samples.len()).sum();
    let waiting_audio =
      Duration::from_secs_f64(waiting_samples as f64 / f64::from(MODEL_SAMPLE_RATE));
    self.cloud_gate.begin_finish(
      self.cloud_budget.now(),
      waiting_audio,
      self.cloud_budget.wait_for_slot(0),
    );
    while !self.waiting.is_empty() && self.wants_audio() {
      if self.upload_front(0) {
        continue;
      }
      if self.waiting.is_empty() || !self.wants_audio() {
        return;
      }
      let now = self.cloud_budget.now();
      let left = self.cloud_gate.deadline().map(|d| d.saturating_sub(now));
      match self
        .cloud_gate
        .next_step(now, self.cloud_budget.wait_for_slot(0))
      {
        CloudStep::GiveUp => return self.fall_back_front(),
        CloudStep::Send { .. } => {}
        CloudStep::Wait(wait) => {
          let step = left
            .map_or(wait, |remaining| wait.min(remaining))
            .min(WAIT_POLL_STEP);
          self.cloud_gate.note_planned_wait(step);
          (self.sleep)(step);
        }
      }
    }
  }

  fn clear_recovery(&mut self) {
    self.gap_window.clear();
    self.joined_over_resume = None;
    self.recovery_audio.clear();
    self.recovery_chunks = 0;
    self.recovery_overflow = false;
    self.needs_whole_clip_retry = false;
  }

  /// Keep the requested destination for reporting, even when the first
  /// cloud attempt was refused before opening the microphone.
  pub(crate) fn use_local_fallback(&mut self) {
    self.attempt = Attempt::Local;
    self.tally.fell_back = true;
  }

  /// stella AI failed: this computer transcribes the whole dictation, the
  /// audio already answered included, or the dictation fails.
  fn fall_back(&mut self, key: ChunkKey, samples: Vec<f32>, gated_only: bool) {
    if self.is_cancelled() {
      return;
    }
    if !self.local_installed {
      self.fail();
      return;
    }
    self.use_local_fallback();
    self.texts = Transcripts::default();
    self.seam_audio.clear();
    self.seam_audio_samples = 0;
    self.clear_recovery();
    let kept = std::mem::take(&mut self.kept);
    let remaining = std::mem::take(&mut self.waiting);
    for piece in kept
      .into_iter()
      .chain([Kept {
        key,
        samples,
        gated_only,
      }])
      .chain(remaining.into_iter().map(|w| Kept {
        key: w.key,
        samples: w.samples,
        gated_only: w.gated_only,
      }))
    {
      self.local(piece.key, &piece.samples, piece.gated_only);
      if !self.wants_audio() {
        return;
      }
    }
    // Clear discarded cloud preview if local replay produced only empty text.
    self.refresh_preview();
  }

  fn local(&mut self, key: ChunkKey, samples: &[f32], gated_only: bool) {
    match self.transcriber.local(samples) {
      Some(text) => {
        self.record_chunk_key(key, samples, &text, gated_only);
      }
      None => self.fail(),
    }
  }

  #[cfg(test)]
  fn record_chunk(
    &mut self,
    index: usize,
    samples: &[f32],
    text: &str,
    gated_only: bool,
  ) {
    self.record_chunk_key((index, 0), samples, text, gated_only);
  }

  fn record_chunk_key(
    &mut self,
    key: ChunkKey,
    samples: &[f32],
    text: &str,
    gated_only: bool,
  ) {
    let trimmed = strip_trailing_subtitle_credit(text);
    if !self.recovery_overflow {
      if self.recovery_audio.len().saturating_add(samples.len())
        <= MAX_RECOVERY_AUDIO_SAMPLES
      {
        self.recovery_audio.extend_from_slice(samples);
        self.recovery_chunks += 1;
      } else {
        self.recovery_audio.clear();
        self.recovery_overflow = true;
      }
    }
    if gated_only && is_silence_hallucination(trimmed) {
      return;
    }
    self.texts.insert_key(key, trimmed);
    self.retain_seam_audio(key, samples);
    self.refresh_preview();
    self.recover_gaps(key, samples);
  }

  /// Keeps an entry's audio for [`Self::repair_question_seams`] when it ends
  /// in a question or follows one, within the budget.
  fn retain_seam_audio(&mut self, key: ChunkKey, samples: &[f32]) {
    if self.texts.has_question_seam()
      && self.seam_audio_samples.saturating_add(samples.len()) <= MAX_SEAM_AUDIO_SAMPLES
    {
      self.seam_audio_samples += samples.len();
      self.seam_audio.insert(key, samples.to_vec());
    }
  }

  fn release_seam_audio(&mut self, key: ChunkKey) {
    if let Some(span) = self.seam_audio.remove(&key) {
      self.seam_audio_samples -= span.len();
    }
  }

  fn gap_waits(&self) -> bool {
    self
      .gap_window
      .iter()
      .any(|span| self.texts.is_gap(span.key))
  }

  fn gap_window_fits(&self, samples: &[f32]) -> bool {
    let held = self
      .gap_window
      .iter()
      .map(|span| span.samples.len())
      .sum::<usize>();
    held.saturating_add(samples.len()) <= MAX_RECOVERY_AUDIO_SAMPLES
  }

  /// Holds the newest entry's audio while a gap may need it, and decodes a
  /// gap again once the entry after it has text. A question may have been cut
  /// short, so the window runs on through it, as a question seam's does.
  fn recover_gaps(&mut self, key: ChunkKey, samples: &[f32]) {
    if !self.gap_window_fits(samples) {
      // The entry before a gap may already span several chunks; the gap then
      // goes with the entry after it alone.
      let gap_is_last = self
        .gap_window
        .last()
        .is_some_and(|span| self.texts.is_gap(span.key));
      let gap_is_first = self
        .gap_window
        .first()
        .is_some_and(|span| self.texts.is_gap(span.key));
      if gap_is_last && !gap_is_first {
        self.gap_window.remove(0);
      }
      if !self.gap_window_fits(samples) {
        self.repair_gaps(FINAL_UPLOAD_RESERVE);
      }
      if !self.gap_window_fits(samples) {
        self.gap_window.clear();
      }
    }
    let gap = self.texts.is_gap(key);
    if !gap && !self.gap_waits() {
      self.gap_window.clear();
    }
    self.gap_window.push(Span {
      key,
      samples: samples.to_vec(),
    });
    let asks = self.texts.get(key).is_some_and(ends_with_question);
    if !gap && !asks {
      self.repair_gaps(FINAL_UPLOAD_RESERVE);
    }
  }

  /// Decodes the held window as one clip when it holds a gap, and splices the
  /// text in when it says more than the entries did. Otherwise they stay as
  /// they are, for the whole-clip retry to improve on. The newest entry with
  /// text stays held, as the neighbour of a gap still to come.
  fn repair_gaps(&mut self, reserve: usize) {
    if !self.gap_waits() {
      return;
    }
    self.leave_out_text_before_resume();
    let mut spans = std::mem::take(&mut self.gap_window);
    let window = spans.iter().map(|span| span.key).collect::<Vec<_>>();
    if let [first, _, ..] = window[..] {
      let clip = spans
        .iter()
        .flat_map(|span| span.samples.iter().copied())
        .collect::<Vec<_>>();
      let said = window
        .iter()
        .filter_map(|&key| self.texts.get(key))
        .map(spoken_length)
        .sum::<usize>();
      if let Some(text) = self.decode_again(&clip, reserve)
        && spoken_length(&text) > said
      {
        self.note_joined_over_resume(&window);
        self.texts.splice_window(&window, &text);
        for &key in &window {
          self.release_seam_audio(key);
        }
        self.retain_seam_audio(first, &clip);
        self.gap_window.push(Span {
          key: first,
          samples: clip,
        });
        self.refresh_preview();
        return;
      }
    }
    self.needs_whole_clip_retry = true;
    self
      .gap_window
      .extend(spans.pop().filter(|span| !self.texts.is_gap(span.key)));
  }

  /// Takes stretches from before the latest resume out of the window when they
  /// all have text and a gap after it has a neighbour of its own: the repair
  /// then stays on that side, where a stop phrase counts.
  fn leave_out_text_before_resume(&mut self) {
    let from = self.stop_phrase_from;
    let before = self.gap_window.partition_point(|span| span.key.0 < from);
    if self.gap_window.len() - before >= 2
      && self.gap_window[..before]
        .iter()
        .all(|span| !self.texts.is_gap(span.key))
    {
      self.gap_window.drain(..before);
    }
  }

  /// Keeps what the stretches after the latest resume said, before the repair
  /// of `window` puts it into an entry from before the resume.
  fn note_joined_over_resume(&mut self, window: &[ChunkKey]) {
    let from = self.stop_phrase_from;
    let (Some(&key), Some(&last)) = (window.first(), window.last()) else {
      return;
    };
    if key.0 >= from || last.0 < from {
      return;
    }
    let before = self
      .joined_over_resume
      .take()
      .filter(|joined| joined.key == key)
      .map(|joined| joined.after);
    let after = window
      .iter()
      .filter(|&&key| key.0 >= from)
      .filter_map(|&key| self.texts.get(key));
    let after = before
      .as_deref()
      .into_iter()
      .chain(after)
      .filter(|text| !text.is_empty())
      .collect::<Vec<_>>()
      .join(" ");
    self.joined_over_resume = Some(JoinedOverResume { key, after });
  }

  /// Decodes audio that already has a text once more; `None` when that fails,
  /// is refused for now, says nothing or says only what models invent on silence.
  fn decode_again(&mut self, clip: &[f32], reserve: usize) -> Option<String> {
    if self.is_cancelled() {
      return None;
    }
    let text = match self.attempt {
      Attempt::Cloud => {
        if !self.transcriber.cloud_ready() {
          return None;
        }
        let now = self.cloud_budget.now();
        let CloudStep::Send { max_duration } = self
          .cloud_gate
          .next_step(now, self.cloud_budget.wait_for_slot(reserve))
        else {
          return None;
        };
        if !self.cloud_budget.try_take(reserve) {
          return None;
        }
        self.tally.requests += 1;
        let outcome = self.transcriber.cloud_within(clip, max_duration);
        self.cloud_gate.note_time(self.cloud_budget.now());
        match outcome {
          CloudOutcome::Text(text) => Some(text),
          CloudOutcome::Busy | CloudOutcome::Away | CloudOutcome::No => None,
        }
      }
      Attempt::Local => self.transcriber.local(clip),
    }?;
    let trimmed = strip_trailing_subtitle_credit(&text);
    (!is_silence_hallucination(trimmed)).then(|| trimmed.to_string())
  }

  /// Whether the held window is everything the whole-clip retry would decode,
  /// so decoding both would ask the same thing twice.
  const fn gap_window_is_whole_clip(&self) -> bool {
    !self.recovery_overflow && self.gap_window.len() == self.recovery_chunks
  }

  /// Retries the entire dictation as one clip when decoding a gap with its
  /// neighbours did not recover it, returning true if the whole-clip retry
  /// replaced the chunked transcript.
  fn retry_whole_clip_if_needed(&mut self) -> bool {
    if !self.needs_whole_clip_retry
      || self.recovery_overflow
      || self.recovery_chunks <= 1
      || self.recovery_audio.is_empty()
    {
      self.clear_recovery();
      return false;
    }
    let clip = std::mem::take(&mut self.recovery_audio);
    self.clear_recovery();
    let Some(text) = self.decode_again(&clip, 0) else {
      return false;
    };
    self.texts = Transcripts::default();
    self.texts.insert(0, &text);
    self.seam_audio.clear();
    self.seam_audio_samples = 0;
    self.refresh_preview();
    true
  }

  /// Re-decodes any adjacent seam window where a non-final chunk ended in `?`
  /// or `？`, splicing the corrected text in place of the split chunks. When
  /// the re-decode still ends in `?`/`？` before more speech, the window grows
  /// by the next chunk (merging with the next queued window if they touch).
  fn repair_question_seams(&mut self) {
    let mut queue: VecDeque<Vec<ChunkKey>> =
      question_seam_windows(&self.texts.entries()).into();
    if queue.is_empty() {
      self.seam_audio.clear();
      self.seam_audio_samples = 0;
      return;
    }
    while let Some(window) = queue.pop_front() {
      let mut total = 0usize;
      let mut complete = true;
      for &key in &window {
        match self.seam_audio.get(&key) {
          Some(span) => total = total.saturating_add(span.len()),
          None => {
            complete = false;
            break;
          }
        }
      }
      if !complete || total == 0 || total > MAX_SEAM_WINDOW_SAMPLES {
        continue;
      }
      let mut clip = Vec::with_capacity(total);
      for &key in &window {
        if let Some(span) = self.seam_audio.get(&key) {
          clip.extend_from_slice(span);
        }
      }
      let Some(text) = self.decode_again(&clip, 0) else {
        continue;
      };
      self.texts.splice_window(&window, &text);
      let Some(&first) = window.first() else {
        continue;
      };
      if ends_with_question(&text)
        && let Some(next_key) = self.texts.next_key_after(first)
      {
        let merges_front = queue
          .front()
          .and_then(|next_window| next_window.first())
          .copied()
          == Some(next_key);
        let mut grown = window;
        if merges_front {
          if let Some(next_window) = queue.front() {
            grown.extend(next_window.iter().copied());
          }
        } else {
          grown.push(next_key);
        }
        let mut grown_total = 0usize;
        let grown_fits = grown.iter().all(|key| {
          self.seam_audio.get(key).is_some_and(|span| {
            grown_total = grown_total.saturating_add(span.len());
            grown_total <= MAX_SEAM_WINDOW_SAMPLES
          })
        });
        if grown_fits && grown_total > 0 {
          if merges_front {
            let _ = queue.pop_front();
          }
          queue.push_front(grown);
        }
      }
    }
    self.seam_audio.clear();
    self.seam_audio_samples = 0;
    self.refresh_preview();
  }

  /// Hands the preview the text so far when it changed. A fallback starts
  /// over without stella AI's texts, so the first text this computer
  /// returns replaces them.
  fn refresh_preview(&mut self) {
    let joined = self.texts.joined();
    if joined != self.previewed {
      self.transcriber.preview(&joined);
      self.previewed = joined;
    }
  }

  fn fail(&mut self) {
    self.failure = Some(dictation_cloud::failure(
      self.destination,
      self.local_installed,
    ));
    let keep_partial = self.destination == Destination::Cloud
      && !self.local_installed
      && !self.texts.joined().is_empty();
    if !keep_partial {
      self.texts = Transcripts::default();
    }
    self.waiting.clear();
    self.kept = Vec::new();
    self.seam_audio.clear();
    self.seam_audio_samples = 0;
    self.clear_recovery();
    self.refresh_preview();
  }

  /// Audio still held for a possible fallback.
  #[cfg(test)]
  fn kept_samples(&self) -> usize {
    self.kept.iter().map(|kept| kept.samples.len()).sum()
  }

  /// [`Self::finish_tallied`] without the tally.
  #[cfg(test)]
  pub fn finish(self) -> (Result<String, Failure>, T) {
    let (result, transcriber, _tally) = self.finish_tallied();
    (result, transcriber)
  }

  /// Recording stopped: sends stella AI what still waits, then the joined
  /// text, or the failure the dictation reports, the transcriber back, and
  /// what the transcription did.
  pub fn finish_tallied(mut self) -> (Result<String, Failure>, T, Tally) {
    self.upload_final();
    if self.failure.is_none() && !self.is_cancelled() {
      if self.gap_window_is_whole_clip() {
        self.needs_whole_clip_retry |= self.gap_waits();
      } else {
        self.repair_gaps(0);
      }
      if !self.retry_whole_clip_if_needed() {
        self.repair_question_seams();
      }
    }
    let (result, cut_short) = match self.failure {
      Some(failure) => {
        let joined = self.texts.joined();
        if self.destination == Destination::Cloud
          && !self.local_installed
          && !joined.is_empty()
        {
          (Ok(joined), Some(failure))
        } else {
          (Err(failure), None)
        }
      }
      None => (Ok(self.texts.joined()), None),
    };
    let mut tally = self.tally();
    tally.cut_short = cut_short;
    (result, self.transcriber, tally)
  }

  fn tally(&self) -> Tally {
    let speech = Duration::from_secs_f64(
      self.speech_samples as f64 / f64::from(MODEL_SAMPLE_RATE),
    );
    Tally {
      speech,
      ..self.tally
    }
  }

  /// The transcriber back without another request: what waits is dropped,
  /// and so is what the preview shows.
  pub fn discard(mut self) -> T {
    self.cloud_gate.waiting_on_cloud = false;
    self.sync_cloud_waiting();
    self.texts = Transcripts::default();
    self.seam_audio.clear();
    self.seam_audio_samples = 0;
    self.clear_recovery();
    self.refresh_preview();
    self.transcriber
  }
}

/// How a dictation's transcription ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ended {
  Text(String),
  /// Cloud-only transcription failed after already transcribing earlier
  /// stretches: deliver `text` and report `failure` via `cut_short`.
  Partial {
    text: String,
    failure: Failure,
  },
  Failed(Failure),
  /// Cancelled: every text is discarded.
  Cancelled,
}

/// Result of [`Live::finish_interruptible`].
pub enum FinishRun<T> {
  Done(Ended, T, Tally),
  /// Cancelled while the transcription thread was still blocked in a cloud
  /// or local request: hand the thread over to `WorkerSlot::Returning`.
  Cancelled(CancelledRun<T>),
  /// The transcription thread did not survive.
  Panicked,
}

/// What the recording thread hands the background thread.
enum Input {
  Stretch(usize, Vec<f32>, Speech),
  /// The speaker paused after this much recorded audio.
  Pause(Duration),
  /// The recording resumed; stretches before this index cannot trigger a stop phrase.
  Resume(usize),
  #[cfg(test)]
  Sync(Sender<()>),
}

fn recv_input_blocking(
  received: &Receiver<Input>,
  wait: Option<Duration>,
) -> Result<Input, mpsc::RecvTimeoutError> {
  match wait {
    None => received
      .recv()
      .map_err(|_disconnected| mpsc::RecvTimeoutError::Disconnected),
    Some(timeout) => received.recv_timeout(timeout),
  }
}

/// The background thread of one dictation.
pub struct Live<T> {
  inputs: Sender<Input>,
  next: usize,
  /// Earliest stretch index that may satisfy a stop-phrase answer.
  stop_phrase_from: usize,
  cancelled: Arc<AtomicBool>,
  /// Set once stella AI fails permanently during recording with no local model.
  cloud_failed: Arc<AtomicBool>,
  /// How many stretches the text ended with a stop phrase after, answered
  /// at a pause.
  heard: Receiver<usize>,
  thread: JoinHandle<(Ended, T, Tally)>,
  #[cfg(test)]
  input_sent: Option<InputSentFn>,
}

impl<T: Transcribe + Send + 'static> Live<T> {
  /// Starts transcribing stretches recorded at `rate`. Setting `cancelled`
  /// discards the dictation.
  pub fn start(
    mut transcription: Transcription<T>,
    rate: u32,
    cancelled: Arc<AtomicBool>,
  ) -> io::Result<Self> {
    let (inputs, received) = mpsc::channel::<Input>();
    let (tell_heard, heard) = mpsc::channel::<usize>();
    let flag = Arc::clone(&cancelled);
    let cloud_failed = Arc::new(AtomicBool::new(false));
    let mark_cloud_failed = Arc::clone(&cloud_failed);
    transcription.set_cancelled(Arc::clone(&flag));
    #[cfg(test)]
    let input_sent = transcription.input_sent.take();
    let thread = thread::Builder::new()
      .name("dictation-transcription".to_string())
      .spawn(move || {
        let discarded = || flag.load(Ordering::SeqCst);
        if !discarded() {
          transcription.prewarm();
        }
        let mut taken = 0;
        'recording: loop {
          let wake = transcription.next_wake_in();
          if let Some(wait) = wake {
            transcription.cloud_gate.note_planned_wait(wait);
          }
          #[cfg(test)]
          let received_step = transcription.recv_input(&received, wake);
          #[cfg(not(test))]
          let received_step = recv_input_blocking(&received, wake);
          let first = match received_step {
            Ok(input) => Some(input),
            Err(mpsc::RecvTimeoutError::Timeout) => None,
            Err(mpsc::RecvTimeoutError::Disconnected) => break 'recording,
          };
          #[cfg(test)]
          let mut sync_waiters = Vec::new();
          // Every stretch cut while the last request was out is taken with
          // this one, so stella AI gets them in one request.
          for input in first.into_iter().chain(received.try_iter()) {
            if discarded() {
              break 'recording;
            }
            match input {
              Input::Stretch(index, stretch, speech) => {
                taken = index + 1;
                if transcription.wants_audio() {
                  let samples = resample(&stretch, rate, MODEL_SAMPLE_RATE);
                  drop(stretch);
                  transcription.add(index, samples, speech);
                }
              }
              // Unanswered once the dictation ended meanwhile.
              Input::Pause(recorded) => {
                if transcription.pause(recorded) && tell_heard.send(taken).is_err() {
                  tracing::debug!("dictation ended before its stop phrase was heard");
                }
              }
              Input::Resume(from_index) => {
                transcription.resume(from_index);
              }
              #[cfg(test)]
              Input::Sync(done) => {
                sync_waiters.push(done);
              }
            }
          }
          if discarded() {
            break;
          }
          transcription.upload_due();
          if transcription.cloud_failed_permanently() {
            mark_cloud_failed.store(true, Ordering::SeqCst);
          }
          #[cfg(test)]
          for done in sync_waiters {
            if done.send(()).is_err() {
              tracing::debug!("dictation sync receiver dropped");
            }
          }
        }
        if discarded() {
          let tally = transcription.tally();
          return (Ended::Cancelled, transcription.discard(), tally);
        }
        let (result, transcriber, tally) = transcription.finish_tallied();
        let ended = if discarded() {
          Ended::Cancelled
        } else {
          match (result, tally.cut_short) {
            (Ok(text), Some(failure)) => Ended::Partial { text, failure },
            (Ok(text), None) => Ended::Text(text),
            (Err(failure), _) => Ended::Failed(failure),
          }
        };
        (ended, transcriber, tally)
      })?;
    Ok(Self {
      inputs,
      next: 0,
      stop_phrase_from: 0,
      cancelled,
      cloud_failed,
      heard,
      thread,
      #[cfg(test)]
      input_sent,
    })
  }

  /// Every message to the thread goes through here.
  fn hand_over(&self, input: Input) -> Result<(), mpsc::SendError<Input>> {
    let sent = self.inputs.send(input);
    #[cfg(test)]
    if let Some(input_sent) = &self.input_sent {
      input_sent();
    }
    sent
  }

  /// Queues the next stretch; recording goes on at once.
  pub fn send(&mut self, stretch: Vec<f32>) {
    self.queue(stretch, Speech::Sustained);
  }

  /// Queues the audio after the last cut once recording stopped, judged by
  /// what the pause gate heard in it.
  pub fn send_rest(&mut self, rest: Rest) {
    let speech = rest.speech();
    self.queue(rest.samples, speech);
  }

  fn queue(&mut self, samples: Vec<f32>, speech: Speech) {
    if self
      .hand_over(Input::Stretch(self.next, samples, speech))
      .is_err()
    {
      tracing::warn!("dictation transcription stopped early");
    }
    self.next += 1;
  }

  /// Marks that recording resumed at the next stretch index so pre-pause
  /// text or late answers cannot finish the resumed dictation.
  pub fn resume(&mut self) {
    self.stop_phrase_from = self.next;
    if self.hand_over(Input::Resume(self.next)).is_err() {
      tracing::warn!("dictation transcription stopped early");
    }
  }

  /// Tells the thread the speaker paused after `recorded` of recording.
  pub fn pause(&self, recorded: Duration) {
    if self.hand_over(Input::Pause(recorded)).is_err() {
      tracing::warn!("dictation transcription stopped early");
    }
  }

  /// Waits until the background thread has processed every input queued so far.
  #[cfg(test)]
  pub(crate) fn sync(&self) {
    let (tx, rx) = mpsc::channel();
    if self.hand_over(Input::Sync(tx)).is_ok() && rx.recv().is_err() {
      tracing::debug!("dictation sync thread exited");
    }
  }

  /// Whether stella AI failed permanently during recording with no local
  /// fallback installed.
  pub fn cloud_failed(&self) -> bool {
    self.cloud_failed.load(Ordering::SeqCst)
  }

  /// Whether the text ended with a stop phrase at the latest pause the
  /// thread answered, with no stretch queued since and at least one stretch
  /// queued since the last resume.
  pub fn stop_heard(&self) -> bool {
    self
      .heard
      .try_iter()
      .last()
      .is_some_and(|taken| taken == self.next && taken > self.stop_phrase_from)
  }

  /// [`Self::finish_tallied`] without the tally.
  #[cfg(test)]
  pub fn finish(self) -> Option<(Ended, T)> {
    self
      .finish_tallied()
      .map(|(ended, transcriber, _tally)| (ended, transcriber))
  }

  /// Waits for every queued stretch, then how the transcription ended, the
  /// transcriber back and what the transcription did; `None` if the thread
  /// did not survive.
  #[cfg(test)]
  pub fn finish_tallied(self) -> Option<(Ended, T, Tally)> {
    drop(self.inputs);
    self.thread.join().ok()
  }

  /// Waits for every queued stretch, polling `cancelled` in short steps so
  /// cancellation ends immediately even while a cloud or local request is
  /// still running (handing the thread over as [`Self::cancel`] does).
  pub fn finish_interruptible(self) -> FinishRun<T> {
    self.finish_interruptible_with(|| thread::sleep(FINISH_POLL_STEP))
  }

  fn finish_interruptible_with(self, mut poll: impl FnMut()) -> FinishRun<T> {
    drop(self.inputs);
    loop {
      if self.thread.is_finished() {
        return match self.thread.join() {
          Ok((ended, transcriber, tally)) => FinishRun::Done(ended, transcriber, tally),
          Err(_) => FinishRun::Panicked,
        };
      }
      if self.cancelled.load(Ordering::SeqCst) {
        return FinishRun::Cancelled(CancelledRun(self.thread));
      }
      poll();
    }
  }

  /// Stretches queued so far, silent ones included.
  pub const fn sent(&self) -> usize {
    self.next
  }

  /// Discards the dictation: queued stretches are dropped and the one in
  /// progress ends unused. Returns at once, whatever the thread waits on; it
  /// gives the transcriber back through [`CancelledRun`].
  pub fn cancel(self) -> CancelledRun<T> {
    self.cancelled.store(true, Ordering::SeqCst);
    CancelledRun(self.thread)
  }
}

/// A cancelled dictation's thread, until it is done with its last request.
/// Dropped, the thread ends by itself and drops the transcriber.
pub struct CancelledRun<T>(JoinHandle<(Ended, T, Tally)>);

impl<T> CancelledRun<T> {
  pub fn is_finished(&self) -> bool {
    self.0.is_finished()
  }

  /// Waits for the transcriber; `None` if the thread did not survive.
  pub fn wait(self) -> Option<T> {
    self.0.join().ok().map(|(_, transcriber, _)| transcriber)
  }
}

#[cfg(test)]
mod tests {
  use std::sync::mpsc::Receiver;

  use super::*;

  const SECOND: usize = MODEL_SAMPLE_RATE as usize;
  /// The audio that is worth a request to stella AI after the first.
  const UPLOAD: usize = UPLOAD_MILLIS / 1_000 * SECOND;
  /// The audio that is worth the first request.
  const FIRST_UPLOAD: usize = FIRST_UPLOAD_MILLIS / 1_000 * SECOND;

  /// A tone loud enough to count as speech that rises and falls four times
  /// a second, as syllables do.
  fn tone(length: usize) -> Vec<f32> {
    (0..length)
      .map(|index| {
        let swell = (std::f32::consts::TAU * 4.0 * index as f32 / SECOND as f32).sin();
        0.3 * (0.6 + 0.4 * swell) * ((index as f32) * 0.05).sin()
      })
      .collect()
  }

  /// Speech of `length` samples whose first sample names it.
  fn speech(name: usize, length: usize) -> Vec<f32> {
    let mut samples = tone(length);
    samples[0] = name as f32 / 100.0;
    samples
  }

  /// A one-second stretch.
  fn stretch(name: usize) -> Vec<f32> {
    speech(name, SECOND)
  }

  /// A stretch that is worth a request to stella AI by itself.
  fn long(name: usize) -> Vec<f32> {
    speech(name, UPLOAD)
  }

  fn name(samples: &[f32]) -> usize {
    (samples[0] * 100.0).round() as usize
  }

  /// Answers by the name of the audio's first stretch; `None` for the names
  /// listed as failing.
  #[derive(Default)]
  struct Fake {
    cloud_fails: Vec<usize>,
    local_fails: Vec<usize>,
    cloud_calls: Vec<usize>,
    /// How much audio each call to stella AI carried.
    cloud_lengths: Vec<usize>,
    local_calls: Vec<usize>,
    /// Every text handed to the preview, in order.
    previews: Vec<String>,
    /// Signals each call, then waits for leave to answer.
    gate: Option<(Sender<usize>, Receiver<()>)>,
    /// What the audio of these names says, in place of its name.
    said: Vec<(usize, &'static str)>,
  }

  impl Fake {
    fn text(&self, engine: &str, name: usize) -> String {
      self
        .said
        .iter()
        .find(|(said, _)| *said == name)
        .map_or_else(
          || format!("{engine}{name}"),
          |(_, text)| (*text).to_string(),
        )
    }

    fn pass(&self, name: usize) {
      if let Some((started, leave)) = &self.gate {
        started.send(name).unwrap();
        leave.recv().unwrap();
      }
    }
  }

  impl Transcribe for Fake {
    fn cloud(&mut self, samples: &[f32]) -> CloudOutcome {
      let name = name(samples);
      self.cloud_calls.push(name);
      self.cloud_lengths.push(samples.len());
      self.pass(name);
      (!self.cloud_fails.contains(&name))
        .then(|| self.text("cloud", name))
        .into()
    }

    fn local(&mut self, samples: &[f32]) -> Option<String> {
      let name = name(samples);
      self.local_calls.push(name);
      self.pass(name);
      (!self.local_fails.contains(&name)).then(|| self.text("local", name))
    }

    fn preview(&mut self, text: &str) {
      self.previews.push(text.to_string());
    }
  }

  /// Transcribes `count` stretches made by `stretch` and named from one, the
  /// way the background thread does when none of them had to queue.
  fn run_each(
    fake: Fake,
    destination: Destination,
    installed: bool,
    count: usize,
    stretch: fn(usize) -> Vec<f32>,
  ) -> (Result<String, Failure>, Fake) {
    let mut transcription = Transcription::new(fake, destination, installed);
    for index in 0..count {
      transcription.add(index, stretch(index + 1), Speech::Sustained);
      transcription.upload_due();
    }
    transcription.finish()
  }

  /// Long stretches to stella AI, with the tally.
  fn run_tallied(
    fake: Fake,
    installed: bool,
    count: usize,
  ) -> (Result<String, Failure>, Fake, Tally) {
    let mut transcription = Transcription::new(fake, Destination::Cloud, installed);
    for index in 0..count {
      transcription.add(index, long(index + 1), Speech::Sustained);
      transcription.upload_due();
    }
    transcription.finish_tallied()
  }

  /// One-second stretches.
  fn run(
    fake: Fake,
    destination: Destination,
    installed: bool,
    count: usize,
  ) -> (Result<String, Failure>, Fake) {
    run_each(fake, destination, installed, count, stretch)
  }

  /// Stretches that each go to stella AI as a request of their own.
  fn run_long(
    fake: Fake,
    installed: bool,
    count: usize,
  ) -> (Result<String, Failure>, Fake) {
    run_each(fake, Destination::Cloud, installed, count, long)
  }

  #[test]
  fn texts_join_in_recording_order_however_they_arrive() {
    let mut texts = Transcripts::default();
    texts.insert(2, " third ");
    texts.insert(0, "first");
    texts.insert(3, "  ");
    texts.insert(1, "second");
    assert_eq!(texts.joined(), "first second third");
    assert_eq!(Transcripts::default().joined(), "");
  }

  #[test]
  fn this_computer_transcribes_every_stretch_and_never_calls_stella_ai() {
    let (result, fake) = run(Fake::default(), Destination::Local, true, 3);
    assert_eq!(result, Ok("local1 local2 local3".to_string()));
    assert_eq!(fake.local_calls, vec![1, 2, 3]);
    assert!(fake.cloud_calls.is_empty());
  }

  #[test]
  fn a_failed_stretch_on_this_computer_fails_the_dictation_without_partial_text() {
    let fake = Fake {
      local_fails: vec![2],
      ..Fake::default()
    };
    let (result, fake) = run(fake, Destination::Local, true, 4);
    assert_eq!(result, Err(Failure::Transcription));
    // Nothing after the failure is transcribed.
    assert_eq!(fake.local_calls, vec![1, 2]);
  }

  #[test]
  fn a_missing_model_is_reported_for_this_computer() {
    let fake = Fake {
      local_fails: vec![1],
      ..Fake::default()
    };
    assert_eq!(
      run(fake, Destination::Local, false, 1).0,
      Err(Failure::ModelMissing)
    );
  }

  #[test]
  fn stella_ai_answers_without_this_computer() {
    let (result, fake) = run_long(Fake::default(), true, 3);
    assert_eq!(result, Ok("cloud1 cloud2 cloud3".to_string()));
    assert_eq!(fake.cloud_lengths, vec![UPLOAD; 3]);
    assert!(fake.local_calls.is_empty());
  }

  #[test]
  fn short_stretches_wait_and_go_to_stella_ai_in_one_request() {
    let mut transcription =
      Transcription::new(Fake::default(), Destination::Cloud, true);
    for index in 0..2 {
      transcription.add(index, stretch(index + 1), Speech::Sustained);
      transcription.upload_due();
    }
    // Two seconds are not worth a request while recording goes on.
    assert!(transcription.transcriber.cloud_calls.is_empty());
    let (result, fake) = transcription.finish();
    assert_eq!(result, Ok("cloud1".to_string()));
    assert_eq!(fake.cloud_lengths, vec![2 * SECOND]);
  }

  #[test]
  fn the_first_request_goes_after_three_seconds_and_the_others_after_five() {
    let mut transcription =
      Transcription::new(Fake::default(), Destination::Cloud, true);
    // The second at which each request went out while recording went on.
    let mut sent_at = Vec::new();
    for second in 1..=14 {
      transcription.add(second - 1, stretch(second), Speech::Sustained);
      let before = transcription.transcriber.cloud_calls.len();
      transcription.upload_due();
      if transcription.transcriber.cloud_calls.len() > before {
        sent_at.push(second);
      }
    }
    assert_eq!(sent_at, vec![3, 8, 13]);
    let (result, fake) = transcription.finish();
    assert_eq!(result, Ok("cloud1 cloud4 cloud9 cloud14".to_string()));
    assert_eq!(
      fake.cloud_lengths,
      vec![FIRST_UPLOAD, UPLOAD, UPLOAD, SECOND]
    );
  }

  #[test]
  fn a_request_goes_to_stella_ai_once_enough_audio_waits() {
    let (result, fake) = run(Fake::default(), Destination::Cloud, true, 12);
    assert_eq!(result, Ok("cloud1 cloud4 cloud9".to_string()));
    assert_eq!(fake.cloud_lengths, vec![FIRST_UPLOAD, UPLOAD, 4 * SECOND]);
  }

  #[test]
  fn a_minute_of_continuous_speech_stays_within_fourteen_requests() {
    let (_, fake) = run(Fake::default(), Destination::Cloud, false, 60);
    // At 3 s, then every 5 s up to 58 s, and the last 2 s at the release.
    assert_eq!(fake.cloud_calls.len(), 13);
    assert_eq!(fake.cloud_lengths.iter().sum::<usize>(), 60 * SECOND);
    // However the pauses cut the speech, a minute stays within the bound.
    for millis in [300, 500, 1_500, 2_500, 3_000, 4_000, 7_000] {
      let length = samples_in(millis, MODEL_SAMPLE_RATE);
      let mut transcription =
        Transcription::new(Fake::default(), Destination::Cloud, false);
      for index in 0..(60 * SECOND).div_ceil(length) {
        transcription.add(index, speech(index + 1, length), Speech::Sustained);
        transcription.upload_due();
      }
      let (_, fake) = transcription.finish();
      assert!(
        fake.cloud_calls.len() <= 14,
        "{millis} ms stretches made {} requests",
        fake.cloud_calls.len()
      );
    }
  }

  #[test]
  fn every_stretch_already_cut_goes_in_one_request() {
    let mut transcription =
      Transcription::new(Fake::default(), Destination::Cloud, false);
    // Four long stretches were cut while an earlier request was out.
    for index in 0..4 {
      transcription.add(index, long(index + 1), Speech::Sustained);
    }
    transcription.upload_due();
    let (result, fake) = transcription.finish();
    assert_eq!(result, Ok("cloud1".to_string()));
    assert_eq!(fake.cloud_lengths, vec![4 * UPLOAD]);
  }

  #[test]
  fn a_discarded_transcription_sends_nothing_that_waited() {
    let mut transcription =
      Transcription::new(Fake::default(), Destination::Cloud, true);
    transcription.add(0, stretch(1), Speech::Sustained);
    transcription.upload_due();
    assert!(transcription.discard().cloud_calls.is_empty());
  }

  #[test]
  fn a_refusal_before_capture_uses_local_speech_but_reports_the_selected_destination() {
    let fake = Fake {
      local_fails: vec![1],
      ..Fake::default()
    };
    let mut transcription = Transcription::new(fake, Destination::Cloud, true);
    transcription.use_local_fallback();
    transcription.add(0, long(1), Speech::Sustained);
    let (result, fake, tally) = transcription.finish_tallied();
    assert!(tally.fell_back);
    assert!(fake.cloud_calls.is_empty());
    assert_eq!(fake.local_calls, vec![1]);
    assert_eq!(result, Err(Failure::CloudTranscription));
  }

  #[test]
  fn a_stella_ai_failure_transcribes_the_whole_dictation_on_this_computer() {
    let fake = Fake {
      cloud_fails: vec![3],
      ..Fake::default()
    };
    let (result, fake) = run_long(fake, true, 5);
    // Every stretch, the ones stella AI answered included, comes from this
    // computer, and nothing after the failure goes to stella AI.
    assert_eq!(result, Ok("local1 local2 local3 local4 local5".to_string()));
    assert_eq!(fake.cloud_calls, vec![1, 2, 3]);
    assert_eq!(fake.local_calls, vec![1, 2, 3, 4, 5]);
  }

  #[test]
  fn a_failed_last_request_falls_back_with_what_waited() {
    let fake = Fake {
      cloud_fails: vec![2],
      ..Fake::default()
    };
    let mut transcription = Transcription::new(fake, Destination::Cloud, true);
    transcription.add(0, long(1), Speech::Sustained);
    transcription.upload_due();
    // Two short stretches wait until recording stops, then stella AI fails.
    transcription.add(1, stretch(2), Speech::Sustained);
    transcription.add(2, stretch(3), Speech::Sustained);
    transcription.upload_due();
    let (result, fake) = transcription.finish();
    assert_eq!(result, Ok("local1 local2".to_string()));
    assert_eq!(fake.cloud_calls, vec![1, 2]);
    assert_eq!(fake.local_calls, vec![1, 2]);
  }

  #[test]
  fn a_stella_ai_failure_without_the_model_fails_the_dictation() {
    let fake = Fake {
      cloud_fails: vec![1],
      ..Fake::default()
    };
    let (result, fake) = run_long(fake, false, 4);
    assert_eq!(result, Err(Failure::CloudTranscription));
    assert_eq!(fake.cloud_calls, vec![1]);
    assert!(fake.local_calls.is_empty());
  }

  #[test]
  fn a_failed_fallback_reports_stella_ai() {
    let fake = Fake {
      cloud_fails: vec![2],
      local_fails: vec![1],
      ..Fake::default()
    };
    let (result, fake) = run_long(fake, true, 3);
    assert_eq!(result, Err(Failure::CloudTranscription));
    assert_eq!(fake.local_calls, vec![1]);
  }

  #[test]
  fn the_tally_counts_speech_requests_and_a_fallback() {
    let mut transcription =
      Transcription::new(Fake::default(), Destination::Cloud, true);
    transcription.add(0, vec![0.0; SECOND], Speech::Sustained);
    for index in 1..=6 {
      transcription.add(index, stretch(index), Speech::Sustained);
      transcription.upload_due();
    }
    let (_, _, tally) = transcription.finish_tallied();
    // The silent stretch is not counted; three seconds made the first
    // request while recording went on, the other three went at the release.
    assert_eq!(
      tally,
      Tally {
        stretches: 6,
        requests: 2,
        fell_back: false,
        speech: Duration::from_secs(6),
        cut_short: None,
      }
    );
    let fake = Fake {
      cloud_fails: vec![1],
      ..Fake::default()
    };
    let (result, _, tally) = run_tallied(fake, true, 2);
    assert_eq!(result, Ok("local1 local2".to_string()));
    assert_eq!((tally.requests, tally.fell_back), (1, true));
  }

  #[test]
  fn silent_stretches_are_not_transcribed() {
    let mut transcription =
      Transcription::new(Fake::default(), Destination::Local, true);
    transcription.add(0, vec![0.0; SECOND], Speech::Sustained);
    transcription.add(1, stretch(2), Speech::Sustained);
    let (result, fake) = transcription.finish();
    assert_eq!(result, Ok("local2".to_string()));
    assert_eq!(fake.local_calls, vec![2]);
  }

  #[test]
  fn audio_is_held_only_while_a_fallback_may_need_it() {
    let mut local = Transcription::new(Fake::default(), Destination::Local, true);
    local.add(0, stretch(1), Speech::Sustained);
    assert_eq!(local.kept_samples(), 0);
    let mut unbacked = Transcription::new(Fake::default(), Destination::Cloud, false);
    unbacked.add(0, long(1), Speech::Sustained);
    unbacked.upload_due();
    assert_eq!(unbacked.kept_samples(), 0);
    let fake = Fake {
      cloud_fails: vec![3],
      ..Fake::default()
    };
    let mut backed = Transcription::new(fake, Destination::Cloud, true);
    backed.add(0, long(1), Speech::Sustained);
    backed.upload_due();
    backed.add(1, long(2), Speech::Sustained);
    backed.upload_due();
    assert_eq!(backed.kept_samples(), 2 * UPLOAD);
    // Once this computer has redone them, nothing is held any more.
    backed.add(2, long(3), Speech::Sustained);
    backed.upload_due();
    assert_eq!(backed.kept_samples(), 0);
    backed.add(3, long(4), Speech::Sustained);
    backed.upload_due();
    assert_eq!(backed.kept_samples(), 0);
  }

  fn previews(texts: &[&str]) -> Vec<String> {
    texts.iter().map(ToString::to_string).collect()
  }

  #[test]
  fn the_preview_grows_with_each_stretch_this_computer_answers() {
    let (_, fake) = run(Fake::default(), Destination::Local, true, 3);
    assert_eq!(
      fake.previews,
      previews(&["local1", "local1 local2", "local1 local2 local3"])
    );
  }

  #[test]
  fn the_preview_keeps_recording_order_when_stretches_answer_out_of_order() {
    let mut transcription =
      Transcription::new(Fake::default(), Destination::Local, true);
    transcription.add(2, stretch(3), Speech::Sustained);
    transcription.add(0, stretch(1), Speech::Sustained);
    transcription.add(1, stretch(2), Speech::Sustained);
    let (_, fake) = transcription.finish();
    assert_eq!(
      fake.previews,
      previews(&["local3", "local1 local3", "local1 local2 local3"])
    );
  }

  #[test]
  fn the_preview_grows_with_each_request_stella_ai_answers() {
    let (_, fake) = run(Fake::default(), Destination::Cloud, true, 12);
    // Three seconds ride in the first request and five in the next; the
    // last four go on release.
    assert_eq!(
      fake.previews,
      previews(&["cloud1", "cloud1 cloud4", "cloud1 cloud4 cloud9"])
    );
  }

  #[test]
  fn a_fallback_replaces_every_stella_ai_text_in_the_preview() {
    let fake = Fake {
      cloud_fails: vec![3],
      ..Fake::default()
    };
    let (_, fake) = run_long(fake, true, 4);
    assert_eq!(
      fake.previews,
      previews(&[
        "cloud1",
        "cloud1 cloud2",
        "local1",
        "local1 local2",
        "local1 local2 local3",
        "local1 local2 local3 local4",
      ])
    );
  }

  #[test]
  fn a_failure_clears_the_preview() {
    let fake = Fake {
      local_fails: vec![2],
      ..Fake::default()
    };
    let (_, fake) = run(fake, Destination::Local, true, 3);
    assert_eq!(fake.previews, previews(&["local1", ""]));
    // A cloud failure whose fallback also fails discards everything and clears
    // the preview.
    let fake = Fake {
      cloud_fails: vec![2],
      local_fails: vec![1],
      ..Fake::default()
    };
    let (_, fake) = run_long(fake, true, 3);
    assert_eq!(fake.previews, previews(&["cloud1", ""]));
    // A cloud-only failure after text was already transcribed keeps that text
    // for partial delivery instead of clearing the preview.
    let fake = Fake {
      cloud_fails: vec![2],
      ..Fake::default()
    };
    let (_, fake) = run_long(fake, false, 3);
    assert_eq!(fake.previews, previews(&["cloud1"]));
  }

  #[test]
  fn a_discarded_transcription_clears_the_preview_once() {
    let mut shown = Transcription::new(Fake::default(), Destination::Local, true);
    shown.add(0, stretch(1), Speech::Sustained);
    assert_eq!(shown.discard().previews, previews(&["local1", ""]));
    let unshown = Transcription::new(Fake::default(), Destination::Local, true);
    assert!(unshown.discard().previews.is_empty());
  }

  #[test]
  fn cancelling_clears_the_preview_after_the_stretch_in_progress() {
    let (started, started_rx) = mpsc::channel();
    let (leave, leave_rx) = mpsc::channel();
    let fake = Fake {
      gate: Some((started, leave_rx)),
      ..Fake::default()
    };
    let transcription = Transcription::new(fake, Destination::Local, true);
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut live =
      Live::start(transcription, MODEL_SAMPLE_RATE, Arc::clone(&cancelled)).unwrap();
    live.send(stretch(1));
    live.send(stretch(2));
    assert_eq!(started_rx.recv().unwrap(), 1);
    leave.send(()).unwrap();
    // The second stretch is being transcribed when the dictation is
    // cancelled; whatever it returns, the preview ends empty.
    assert_eq!(started_rx.recv().unwrap(), 2);
    cancelled.store(true, Ordering::SeqCst);
    leave.send(()).unwrap();
    let (ended, fake) = live.finish().unwrap();
    assert_eq!(ended, Ended::Cancelled);
    assert_eq!(fake.previews.last().map(String::as_str), Some(""));
    assert_eq!(fake.previews.first().map(String::as_str), Some("local1"));
  }

  #[test]
  fn the_background_thread_joins_every_stretch_in_order() {
    let transcription = Transcription::new(Fake::default(), Destination::Local, true);
    let mut live =
      Live::start(transcription, MODEL_SAMPLE_RATE, Arc::default()).unwrap();
    for name in 1..=4 {
      live.send(stretch(name));
    }
    let (ended, fake) = live.finish().unwrap();
    assert_eq!(
      ended,
      Ended::Text("local1 local2 local3 local4".to_string())
    );
    assert_eq!(fake.local_calls, vec![1, 2, 3, 4]);
  }

  #[test]
  fn a_failure_ends_the_dictation_as_a_failure() {
    let fake = Fake {
      local_fails: vec![1],
      ..Fake::default()
    };
    let transcription = Transcription::new(fake, Destination::Local, true);
    let mut live =
      Live::start(transcription, MODEL_SAMPLE_RATE, Arc::default()).unwrap();
    live.send(stretch(1));
    live.send(stretch(2));
    let (ended, fake) = live.finish().unwrap();
    assert_eq!(ended, Ended::Failed(Failure::Transcription));
    assert_eq!(fake.local_calls, vec![1]);
  }

  #[test]
  fn cancelling_discards_the_stretch_in_progress_and_every_queued_one() {
    let (started, started_rx) = mpsc::channel();
    let (leave, leave_rx) = mpsc::channel();
    let fake = Fake {
      gate: Some((started, leave_rx)),
      ..Fake::default()
    };
    let transcription = Transcription::new(fake, Destination::Local, true);
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut live =
      Live::start(transcription, MODEL_SAMPLE_RATE, Arc::clone(&cancelled)).unwrap();
    for name in 1..=3 {
      live.send(stretch(name));
    }
    // The first stretch is being transcribed when the dictation is cancelled.
    assert_eq!(started_rx.recv().unwrap(), 1);
    cancelled.store(true, Ordering::SeqCst);
    leave.send(()).unwrap();
    let (ended, fake) = live.finish().unwrap();
    assert_eq!(ended, Ended::Cancelled);
    assert_eq!(fake.local_calls, vec![1]);
  }

  #[test]
  fn stretches_cut_during_a_request_go_to_stella_ai_in_the_next_one() {
    let (started, started_rx) = mpsc::channel();
    let (leave, leave_rx) = mpsc::channel();
    let fake = Fake {
      gate: Some((started, leave_rx)),
      ..Fake::default()
    };
    let transcription = Transcription::new(fake, Destination::Cloud, false);
    let mut live =
      Live::start(transcription, MODEL_SAMPLE_RATE, Arc::default()).unwrap();
    live.send(long(1));
    // Three more stretches are cut while the first request is out.
    assert_eq!(started_rx.recv().unwrap(), 1);
    live.send(long(2));
    live.send(long(3));
    live.send(stretch(4));
    leave.send(()).unwrap();
    assert_eq!(started_rx.recv().unwrap(), 2);
    leave.send(()).unwrap();
    let (ended, fake) = live.finish().unwrap();
    assert_eq!(ended, Ended::Text("cloud1 cloud2".to_string()));
    assert_eq!(fake.cloud_lengths, vec![UPLOAD, 2 * UPLOAD + SECOND]);
  }

  #[test]
  fn cancelling_sends_stella_ai_nothing_that_waited() {
    let transcription = Transcription::new(Fake::default(), Destination::Cloud, true);
    let mut live =
      Live::start(transcription, MODEL_SAMPLE_RATE, Arc::default()).unwrap();
    live.send(stretch(1));
    let fake = live.cancel().wait().unwrap();
    assert!(fake.cloud_calls.is_empty());
  }

  #[test]
  fn cancel_returns_the_transcriber_for_the_next_dictation() {
    let transcription = Transcription::new(Fake::default(), Destination::Local, true);
    let live = Live::start(transcription, MODEL_SAMPLE_RATE, Arc::default()).unwrap();
    assert!(live.cancel().wait().is_some());
  }

  #[test]
  fn stretches_recorded_at_another_rate_reach_the_model_at_its_rate() {
    #[derive(Default)]
    struct Lengths(Vec<usize>);
    impl Transcribe for Lengths {
      fn cloud(&mut self, _samples: &[f32]) -> CloudOutcome {
        CloudOutcome::No
      }
      fn local(&mut self, samples: &[f32]) -> Option<String> {
        self.0.push(samples.len());
        Some(String::new())
      }
    }
    let transcription =
      Transcription::new(Lengths::default(), Destination::Local, true);
    let mut live = Live::start(transcription, 48_000, Arc::default()).unwrap();
    live.send(tone(48_000));
    let (ended, lengths) = live.finish().unwrap();
    assert_eq!(ended, Ended::Text(String::new()));
    assert_eq!(lengths.0, vec![SECOND]);
  }

  fn listening(fake: Fake, destination: Destination) -> Transcription<Fake> {
    Transcription::new(fake, destination, true)
      .listening_for(vec!["konec diktátu".to_string()])
  }

  fn saying(said: Vec<(usize, &'static str)>) -> Fake {
    Fake {
      said,
      ..Fake::default()
    }
  }

  #[test]
  fn a_pause_after_the_stop_phrase_hears_it_on_this_computer() {
    let mut transcription = listening(
      saying(vec![(1, "Děkuji."), (2, "Konec diktátu.")]),
      Destination::Local,
    );
    transcription.add(0, stretch(1), Speech::Sustained);
    assert!(!transcription.pause(Duration::from_secs(1)));
    transcription.add(1, stretch(2), Speech::Sustained);
    assert!(transcription.pause(Duration::from_secs(2)));
  }

  #[test]
  fn a_pause_hears_nothing_without_stop_phrases() {
    let mut transcription =
      Transcription::new(saying(vec![(1, "konec diktátu")]), Destination::Local, true);
    transcription.add(0, stretch(1), Speech::Sustained);
    assert!(!transcription.pause(Duration::from_secs(1)));
  }

  fn fake_clock() -> (
    Arc<std::sync::atomic::AtomicU64>,
    impl FnMut() -> Duration + Send + 'static,
  ) {
    let ms = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let reader = Arc::clone(&ms);
    (ms, move || {
      Duration::from_millis(reader.load(Ordering::Relaxed))
    })
  }

  #[test]
  fn a_pause_sends_stella_ai_what_waits_within_the_budget() {
    let mut transcription = listening(
      saying(vec![(1, "Děkuji"), (2, "konec diktátu")]),
      Destination::Cloud,
    );
    // First early pause upload is allowed right away (requests 0 < 1 + 1/4).
    transcription.add(0, stretch(1), Speech::Sustained);
    assert!(!transcription.pause(Duration::from_secs(1)));
    assert_eq!(transcription.tally.requests, 1);
    // A second pause before 4 s of recorded time defers; nothing is dropped.
    transcription.add(1, stretch(2), Speech::Sustained);
    assert!(!transcription.pause(Duration::from_secs(3)));
    assert_eq!(transcription.tally.requests, 1);
    // Once recorded time reaches 4 s, the deferred stretch uploads and matches.
    assert!(transcription.pause(Duration::from_secs(4)));
    assert_eq!(transcription.tally.requests, 2);
    let (result, _) = transcription.finish();
    assert_eq!(result, Ok("Děkuji konec diktátu".to_string()));
  }

  #[test]
  fn pausing_often_stays_within_fifteen_requests_a_minute() {
    let (clock_ms, clock) = fake_clock();
    let mut transcription =
      listening(Fake::default(), Destination::Cloud).with_clock(clock);
    // A one-second stretch, then a pause, every two seconds over 58 s.
    for index in 0..30 {
      let at = Duration::from_secs((index as u64) * 2);
      clock_ms.store(at.as_millis() as u64, Ordering::Relaxed);
      transcription.add(index, stretch(index + 1), Speech::Sustained);
      transcription.upload_due();
      transcription.pause(at);
    }
    assert!(
      transcription.tally.requests <= 16,
      "{}",
      transcription.tally.requests
    );
  }

  #[test]
  fn the_background_thread_answers_a_pause_after_the_stop_phrase() {
    let transcription = listening(
      saying(vec![(1, "Děkuji, konec diktatu")]),
      Destination::Local,
    );
    let mut live =
      Live::start(transcription, MODEL_SAMPLE_RATE, Arc::default()).unwrap();
    live.send(stretch(1));
    live.pause(Duration::from_secs(1));
    // The answer counts the one stretch queued.
    assert_eq!(live.heard.recv(), Ok(live.sent()));
    let (ended, _) = live.finish().unwrap();
    assert_eq!(ended, Ended::Text("Děkuji, konec diktatu".to_string()));
  }

  #[test]
  fn fallback_replay_repairs_a_pre_pause_gap_and_hears_the_post_resume_stop_phrase() {
    struct FallbackReplay {
      cloud_replies: VecDeque<Option<&'static str>>,
      local_replies: VecDeque<&'static str>,
      cloud_calls: usize,
    }
    impl Transcribe for FallbackReplay {
      fn cloud(&mut self, _samples: &[f32]) -> CloudOutcome {
        self.cloud_calls += 1;
        self
          .cloud_replies
          .pop_front()
          .flatten()
          .map(str::to_string)
          .into()
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        Some(
          self
            .local_replies
            .pop_front()
            .unwrap_or_default()
            .to_string(),
        )
      }
    }

    // Cloud transcribes kept 0 and 1, then fails on post-resume waiting 2;
    // local fallback replays 0, 1 (gap!), then decodes 2 ("konec diktátu").
    let transcriber = FallbackReplay {
      cloud_replies: VecDeque::from([Some("first"), Some("second"), None]),
      local_replies: VecDeque::from([
        // Replayed kept 0.
        "first",
        // Replayed kept 1: local gap.
        "",
        // Post-resume stretch 2: stop phrase under index 2 >= 2.
        "konec diktátu",
        // Repair of the pre-pause gap with its neighbours [0, 1, 2].
        "first second konec diktátu",
      ]),
      cloud_calls: 0,
    };
    let (clock_ms, clock) = fake_clock();
    let mut transcription = Transcription::new(transcriber, Destination::Cloud, true)
      .listening_for(vec!["konec diktátu".to_string()])
      .with_clock(clock);
    clock_ms.store(3_000, Ordering::Relaxed);
    transcription.add(0, long(1), Speech::Sustained);
    transcription.upload_due();
    clock_ms.store(8_000, Ordering::Relaxed);
    transcription.add(1, long(2), Speech::Sustained);
    transcription.upload_due();
    transcription.resume(2);
    clock_ms.store(10_000, Ordering::Relaxed);
    transcription.add(2, stretch(3), Speech::Sustained);
    assert!(transcription.pause(Duration::from_secs(10)));
    let (result, fake) = transcription.finish();
    assert_eq!(fake.cloud_calls, 3);
    assert_eq!(result, Ok("first second konec diktátu".to_string()));
  }

  #[test]
  fn cloud_resume_costs_no_request_without_speech_and_shares_the_pause_budget() {
    let (clock_ms, clock) = fake_clock();
    // "hello", pause, resume, 1 s silence (pause check): zero cloud requests;
    // then the stop phrase finishes after the normal quiet time.
    let mut transcription = listening(
      saying(vec![(1, "hello"), (2, "konec diktátu")]),
      Destination::Cloud,
    )
    .with_clock(clock);
    clock_ms.store(1_000, Ordering::Relaxed);
    transcription.add(0, stretch(1), Speech::Sustained);
    clock_ms.store(1_500, Ordering::Relaxed);
    transcription.resume(1);
    clock_ms.store(2_500, Ordering::Relaxed);
    assert!(!transcription.pause(Duration::from_millis(2_500)));
    assert_eq!(transcription.tally.requests, 0);
    clock_ms.store(3_000, Ordering::Relaxed);
    transcription.add(1, stretch(2), Speech::Sustained);
    clock_ms.store(3_500, Ordering::Relaxed);
    assert!(transcription.pause(Duration::from_millis(3_500)));
    assert_eq!(transcription.tally.requests, 2);
    let (result, _) = transcription.finish();
    assert_eq!(result, Ok("hello konec diktátu".to_string()));
  }

  #[test]
  fn quiet_stretch_followed_by_rapid_pauses_stays_within_thirty_requests_a_minute() {
    let (clock_ms, clock) = fake_clock();
    struct RecordingCloud {
      at: Vec<Duration>,
      clock: Arc<std::sync::atomic::AtomicU64>,
      words: usize,
    }
    impl Transcribe for RecordingCloud {
      fn cloud(&mut self, samples: &[f32]) -> CloudOutcome {
        self
          .at
          .push(Duration::from_millis(self.clock.load(Ordering::Relaxed)));
        let count = (samples.len() / SECOND).max(1);
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
          self.words += 1;
          out.push(format!("w{}", self.words));
        }
        CloudOutcome::Text(out.join(" "))
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        panic!("cloud-only dictation")
      }
    }

    let mut transcription = Transcription::new(
      RecordingCloud {
        at: Vec::new(),
        clock: Arc::clone(&clock_ms),
        words: 0,
      },
      Destination::Cloud,
      false,
    )
    .listening_for(vec!["konec diktátu".to_string()])
    .with_clock(clock);
    // Two minutes of quiet recording before any upload.
    clock_ms.store(120_000, Ordering::Relaxed);
    // 35 closely spaced 1 s stretches with pauses inside 10 seconds.
    for index in 0..35 {
      let at = Duration::from_millis(120_000 + (index as u64) * 250);
      clock_ms.store(at.as_millis() as u64, Ordering::Relaxed);
      transcription.add(index, stretch(index + 1), Speech::Sustained);
      transcription.upload_due();
      assert!(!transcription.pause(at));
    }
    clock_ms.store(130_000, Ordering::Relaxed);
    let (result, cloud) = transcription.finish();
    let expected = (1..=35)
      .map(|i| format!("w{i}"))
      .collect::<Vec<_>>()
      .join(" ");
    assert_eq!(result, Ok(expected));
    for (i, &start) in cloud.at.iter().enumerate() {
      let in_minute = cloud.at[i..]
        .iter()
        .take_while(|&&t| t < start + CLOUD_WINDOW)
        .count();
      assert!(
        in_minute <= CLOUD_REQUESTS_PER_MINUTE,
        "exceeded 30 requests/min: {in_minute} starting at {start:?}"
      );
    }
  }

  #[test]
  fn stop_phrase_works_after_ten_quick_resumes_and_never_matches_before_resume() {
    let (clock_ms, clock) = fake_clock();
    struct QueueCloud;
    impl Transcribe for QueueCloud {
      fn cloud(&mut self, _samples: &[f32]) -> CloudOutcome {
        CloudOutcome::Text("konec diktátu".to_string())
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        panic!("cloud-only dictation")
      }
    }

    let mut transcription = Transcription::new(QueueCloud, Destination::Cloud, false)
      .listening_for(vec!["konec diktátu".to_string()])
      .with_clock(clock);
    // 10 quick resumes, each with a pre-resume word that even says the stop phrase.
    for cycle in 0..10 {
      let at = Duration::from_millis((cycle as u64 + 1) * 500);
      clock_ms.store(at.as_millis() as u64, Ordering::Relaxed);
      transcription.add(cycle, stretch(cycle + 1), Speech::Sustained);
      transcription.resume(cycle + 1);
      // Silence after each resume must never finish on the pre-resume stop phrase.
      assert!(!transcription.pause(at));
    }
    assert_eq!(transcription.tally.requests, 0);
    // Now say the stop phrase after the 10th resume: pre-resume batch uploads
    // first, post-resume batch uploads second, and the stop phrase finishes.
    clock_ms.store(6_000, Ordering::Relaxed);
    transcription.add(10, stretch(11), Speech::Sustained);
    assert!(transcription.pause(Duration::from_secs(6)));
    assert_eq!(transcription.tally.requests, 2);
  }

  #[test]
  fn unresolved_pre_resume_gap_recovers_with_post_resume_stretch_and_preserves_attribution()
   {
    struct ScriptedLocal {
      replies: VecDeque<&'static str>,
    }
    impl Transcribe for ScriptedLocal {
      fn cloud(&mut self, samples: &[f32]) -> CloudOutcome {
        self.local(samples).into()
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        Some(self.replies.pop_front().unwrap_or_default().to_string())
      }
    }

    // Case 1: whole-clip retry disabled (overflow), pre-resume gap repairs
    // across the resume boundary with its neighbours [0, 1, 2].
    let mut transcription = Transcription::new(
      ScriptedLocal {
        replies: VecDeque::from([
          // Pre-resume stretch 0.
          "earlier",
          // Pre-resume stretch 1: unresolved gap.
          "",
          // Post-resume stretch 2: own text is the stop phrase.
          "konec diktátu",
          // Repair of [0, 1, 2] recovers the gap + stop phrase.
          "earlier recovered gap konec diktátu",
        ]),
      },
      Destination::Local,
      true,
    )
    .listening_for(vec!["konec diktátu".to_string()]);
    transcription.recovery_overflow = true;
    transcription.add(0, stretch(1), Speech::Sustained);
    transcription.add(1, stretch(2), Speech::Sustained);
    transcription.resume(2);
    transcription.add(2, stretch(3), Speech::Sustained);
    assert!(transcription.pause(Duration::from_secs(3)));
    let (result, _) = transcription.finish();
    assert_eq!(
      result,
      Ok("earlier recovered gap konec diktátu".to_string())
    );

    // Case 2: recovered pre-resume gap text ends with the stop phrase, while
    // post-resume stretch's own text does not: must NOT end the dictation.
    let mut transcription = Transcription::new(
      ScriptedLocal {
        replies: VecDeque::from([
          "earlier",
          "",
          "ordinary",
          "earlier ordinary konec diktátu",
        ]),
      },
      Destination::Local,
      true,
    )
    .listening_for(vec!["konec diktátu".to_string()]);
    transcription.recovery_overflow = true;
    transcription.add(0, stretch(1), Speech::Sustained);
    transcription.add(1, stretch(2), Speech::Sustained);
    transcription.resume(2);
    transcription.add(2, stretch(3), Speech::Sustained);
    assert!(!transcription.pause(Duration::from_secs(3)));
    let (result, _) = transcription.finish();
    assert_eq!(result, Ok("earlier ordinary konec diktátu".to_string()));
  }

  #[test]
  fn two_back_to_back_dictations_share_budget_and_keep_all_text() {
    let (clock_ms, clock) = fake_clock();
    let shared_budget = CloudBudget::with_clock(clock);
    let sent_at = Arc::new(Mutex::new(Vec::<Duration>::new()));

    struct SharedCloud {
      clock: Arc<std::sync::atomic::AtomicU64>,
      sent_at: Arc<Mutex<Vec<Duration>>>,
      tag: &'static str,
      count: usize,
    }
    impl Transcribe for SharedCloud {
      fn cloud(&mut self, samples: &[f32]) -> CloudOutcome {
        let now = Duration::from_millis(self.clock.load(Ordering::Relaxed));
        self.sent_at.lock().unwrap().push(now);
        let stretches = (samples.len() / SECOND).max(1);
        let mut out = Vec::with_capacity(stretches);
        for _ in 0..stretches {
          self.count += 1;
          out.push(format!("{}{}", self.tag, self.count));
        }
        CloudOutcome::Text(out.join(" "))
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        panic!("cloud-only dictation")
      }
    }

    let sleep_clock = Arc::clone(&clock_ms);
    let sleep_fn = move |d: Duration| {
      sleep_clock.fetch_add(d.as_millis() as u64, Ordering::Relaxed);
    };

    // Dictation 1: sends 20 requests within the first 25 s.
    let mut first = Transcription::new(
      SharedCloud {
        clock: Arc::clone(&clock_ms),
        sent_at: Arc::clone(&sent_at),
        tag: "a",
        count: 0,
      },
      Destination::Cloud,
      false,
    )
    .listening_for(vec!["konec diktátu".to_string()])
    .with_budget(shared_budget.clone())
    .with_sleep(sleep_fn.clone());
    for i in 0..20 {
      clock_ms.store((i as u64 + 1) * 1_000, Ordering::Relaxed);
      first.add(i, long(i + 1), Speech::Sustained);
      first.upload_due();
    }
    let (res1, _) = first.finish();
    assert!(res1.is_ok());
    assert!(res1.unwrap().contains("a20"));

    // Dictation 2 starts immediately at t = 25 s with 20 more stretches:
    // shares the same budget, never exceeds 30 in any 60 s window, keeps all text.
    let mut second = Transcription::new(
      SharedCloud {
        clock: Arc::clone(&clock_ms),
        sent_at: Arc::clone(&sent_at),
        tag: "b",
        count: 0,
      },
      Destination::Cloud,
      false,
    )
    .listening_for(vec!["konec diktátu".to_string()])
    .with_budget(shared_budget)
    .with_sleep(sleep_fn);
    for i in 0..20 {
      clock_ms.store(25_000 + (i as u64 + 1) * 1_000, Ordering::Relaxed);
      second.add(i, long(i + 1), Speech::Sustained);
      second.upload_due();
    }
    let (res2, _) = second.finish();
    let text2 = res2.unwrap();
    assert!(text2.contains("b1"));
    assert!(text2.contains("b20"));

    let times = sent_at.lock().unwrap().clone();
    assert!(times.len() >= 25);
    for (i, &start) in times.iter().enumerate() {
      let in_minute = times[i..]
        .iter()
        .take_while(|&&t| t < start + CLOUD_WINDOW)
        .count();
      assert!(
        in_minute <= CLOUD_REQUESTS_PER_MINUTE,
        "exceeded 30 requests/min across two dictations: {in_minute} at {start:?}"
      );
    }
  }

  #[test]
  fn final_upload_goes_out_when_a_slot_opens_between_asking_and_waiting() {
    let budget_ms = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let reads = Arc::clone(&budget_ms);
    // Every look at the clock takes a millisecond.
    let budget = CloudBudget::with_clock(move || {
      Duration::from_millis(reads.fetch_add(1, Ordering::Relaxed))
    });
    for _ in 0..CLOUD_REQUESTS_PER_MINUTE {
      assert!(budget.try_take(0));
    }
    // The oldest request, at 0 ms, leaves the window at 60 000 ms: the first
    // attempt still finds it full, the question how long to wait does not.
    budget_ms.store(59_999, Ordering::Relaxed);
    let mut transcription =
      Transcription::new(saying(vec![(1, "final words")]), Destination::Cloud, false)
        .with_budget(budget)
        .with_sleep(|_| panic!("a slot is open"));
    transcription.add(0, stretch(1), Speech::Sustained);
    let (result, _) = transcription.finish();
    assert_eq!(result, Ok("final words".to_string()));
  }

  #[test]
  fn final_upload_waits_for_full_window_and_retry_after_then_succeeds() {
    let (clock_ms, clock) = fake_clock();
    let budget = CloudBudget::with_clock(clock);
    // Fill all 30 slots at t = 10 s..=39 s.
    for i in 0..CLOUD_REQUESTS_PER_MINUTE {
      clock_ms.store(10_000 + (i as u64) * 1_000, Ordering::Relaxed);
      assert!(budget.try_take(0));
    }
    // Also set a server Retry-After of 5 s at t = 65 s -> blocks until t = 70 s.
    clock_ms.store(40_000, Ordering::Relaxed);
    let waited = Arc::new(Mutex::new(Vec::<Duration>::new()));
    let waited_push = Arc::clone(&waited);
    let sleep_clock = Arc::clone(&clock_ms);

    let mut transcription =
      Transcription::new(saying(vec![(1, "final words")]), Destination::Cloud, false)
        .with_budget(budget.clone())
        .with_sleep(move |d| {
          waited_push.lock().unwrap().push(d);
          sleep_clock.fetch_add(d.as_millis() as u64, Ordering::Relaxed);
        });
    transcription.add(0, stretch(1), Speech::Sustained);
    // Window is full (oldest at 10 s expires at 70 s): finish must wait 30 s then succeed.
    let (result, _) = transcription.finish();
    assert_eq!(result, Ok("final words".to_string()));
    let steps = waited.lock().unwrap();
    assert!(!steps.is_empty());
    assert!(steps.iter().all(|&step| step <= WAIT_POLL_STEP));
    assert_eq!(
      steps.iter().copied().sum::<Duration>(),
      Duration::from_secs(30)
    );
    assert_eq!(clock_ms.load(Ordering::Relaxed), 70_000);

    // Server Retry-After also delays the next upload until it elapses.
    budget.note_retry_after(Duration::from_secs(5));
    assert!(!budget.try_take(0));
    assert_eq!(budget.wait_for_slot(0), Duration::from_secs(5));
    clock_ms.store(75_000, Ordering::Relaxed);
    assert!(budget.try_take(0));
  }

  #[test]
  fn random_ten_minute_sequence_never_exceeds_thirty_requests_a_minute_or_loses_speech()
  {
    let (clock_ms, clock) = fake_clock();
    struct AccountingCloud {
      at: Vec<Duration>,
      clock: Arc<std::sync::atomic::AtomicU64>,
      samples_seen: usize,
    }
    impl Transcribe for AccountingCloud {
      fn cloud(&mut self, samples: &[f32]) -> CloudOutcome {
        self
          .at
          .push(Duration::from_millis(self.clock.load(Ordering::Relaxed)));
        self.samples_seen += samples.len();
        CloudOutcome::Text(format!("c{}", self.at.len()))
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        panic!("cloud-only dictation")
      }
    }

    let mut transcription = Transcription::new(
      AccountingCloud {
        at: Vec::new(),
        clock: Arc::clone(&clock_ms),
        samples_seen: 0,
      },
      Destination::Cloud,
      false,
    )
    .listening_for(vec!["konec diktátu".to_string()])
    .with_clock(clock);

    let mut seed: u64 = 0x5EED_CAFE_1234_5678;
    let mut next_rand = || {
      seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
      seed >> 33
    };
    let mut now_ms: u64 = 0;
    let mut stretch_index: usize = 0;
    let mut total_samples_sent: usize = 0;
    while now_ms < 600_000 {
      let step_ms = 500 + (next_rand() % 3_500);
      now_ms += step_ms;
      clock_ms.store(now_ms, Ordering::Relaxed);
      match next_rand() % 5 {
        0 | 1 => {
          // Speech stretch of 1..=3 seconds (AC wave so `holds_speech` admits it).
          let secs = 1 + (next_rand() % 3) as usize;
          let audio: Vec<f32> = (0..secs * SECOND)
            .map(|i| if i % 2 == 0 { 0.4 } else { -0.4 })
            .collect();
          total_samples_sent += audio.len();
          transcription.add(stretch_index, audio, Speech::Sustained);
          stretch_index += 1;
          transcription.upload_due();
        }
        2 => {
          // Pause check.
          assert!(!transcription.pause(Duration::from_millis(now_ms)));
        }
        3 => {
          // Pause + resume (monotonic clock keeps advancing across pause).
          now_ms += 1_000 + (next_rand() % 4_000);
          clock_ms.store(now_ms, Ordering::Relaxed);
          transcription.resume(stretch_index);
        }
        _ => {
          // Silence: monotonic clock advances with no speech.
        }
      }
    }
    now_ms += 1_000;
    clock_ms.store(now_ms, Ordering::Relaxed);
    let (result, cloud) = transcription.finish();
    assert!(result.is_ok());
    assert_eq!(cloud.samples_seen, total_samples_sent);
    for (i, &start) in cloud.at.iter().enumerate() {
      let in_minute = cloud.at[i..]
        .iter()
        .take_while(|&&t| t < start + CLOUD_WINDOW)
        .count();
      assert!(
        in_minute <= CLOUD_REQUESTS_PER_MINUTE,
        "exceeded 30 requests/min: {in_minute} starting at {start:?}"
      );
    }
  }

  /// The words before the resume have their text; only the stretches after it
  /// are repaired, so the stop phrase among them is heard.
  #[test]
  fn a_gap_after_a_resume_is_repaired_without_the_words_before_it() {
    let mut transcription = Transcription::new(
      Scripted::new([
        Some("hello"),
        Some(""),
        Some("dictation"),
        Some("end dictation"),
      ]),
      Destination::Local,
      true,
    )
    .listening_for(vec!["end dictation".to_string()]);
    transcription.add(0, stretch(1), Speech::Sustained);
    transcription.resume(1);
    transcription.add(1, stretch(2), Speech::Sustained);
    transcription.add(2, stretch(3), Speech::Sustained);
    assert!(transcription.pause(Duration::from_secs(9)));
    let (result, _) = transcription.finish();
    assert_eq!(result, Ok("hello end dictation".to_string()));
  }

  /// One request is spent and a word waits when the speaker pauses, before
  /// the next upload is due.
  fn resumed_before_the_second_request() -> Transcription<Fake> {
    let mut transcription = listening(
      saying(vec![
        (1, "first"),
        (2, "word"),
        (3, "konec diktátu"),
        (4, "konec diktátu"),
      ]),
      Destination::Cloud,
    );
    transcription.add(0, long(1), Speech::Sustained);
    transcription.upload_due();
    transcription.add(1, stretch(2), Speech::Sustained);
    transcription
  }

  #[test]
  fn a_stop_phrase_after_an_early_resume_is_heard() {
    let mut transcription = resumed_before_the_second_request();
    // Separate pre- and post-resume batches let both upload at the first pause
    // once 4 s of recorded time allow an early upload.
    transcription.resume(2);
    transcription.add(2, stretch(3), Speech::Sustained);
    assert!(transcription.pause(Duration::from_secs(4)));
    assert_eq!(transcription.tally.requests, 3);
    let (result, _) = transcription.finish();
    assert_eq!(result, Ok("first word konec diktátu".to_string()));
  }

  #[test]
  fn a_stop_phrase_deferred_before_four_seconds_is_heard_at_four_seconds() {
    let mut transcription = resumed_before_the_second_request();
    transcription.resume(2);
    transcription.add(2, stretch(3), Speech::Sustained);
    // At 3 s only 1 request is allowed (1 + 3/4 = 1) and 1 was already spent:
    // both pre- and post-resume batches stay queued.
    assert!(!transcription.pause(Duration::from_secs(3)));
    assert_eq!(transcription.tally.requests, 1);
    // At 4 s (1 + 4/4 = 2), the pause uploads both waiting batches in order
    // and hears the stop phrase.
    assert!(transcription.pause(Duration::from_secs(4)));
    assert_eq!(transcription.tally.requests, 3);
    let (result, _) = transcription.finish();
    assert_eq!(result, Ok("first word konec diktátu".to_string()));
  }

  #[test]
  fn quick_pause_resume_cycles_stay_within_sixteen_requests_per_minute() {
    let (clock_ms, clock) = fake_clock();
    let in_pause = Arc::new(AtomicBool::new(false));
    struct CountingCloud {
      words: Vec<String>,
      at: Vec<(Duration, bool)>,
      clock: Arc<std::sync::atomic::AtomicU64>,
      in_pause: Arc<AtomicBool>,
    }
    impl Transcribe for CountingCloud {
      fn cloud(&mut self, samples: &[f32]) -> CloudOutcome {
        self.at.push((
          Duration::from_millis(self.clock.load(Ordering::Relaxed)),
          self.in_pause.load(Ordering::Relaxed),
        ));
        // Each 1 s stretch in `samples` contributes one word.
        let count = (samples.len() / SECOND).max(1);
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
          let next = self.words.len() + 1;
          let word = format!("w{next}");
          self.words.push(word.clone());
          out.push(word);
        }
        CloudOutcome::Text(out.join(" "))
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        panic!("no local model installed")
      }
    }

    let mut transcription = Transcription::new(
      CountingCloud {
        words: Vec::new(),
        at: Vec::new(),
        clock: Arc::clone(&clock_ms),
        in_pause: Arc::clone(&in_pause),
      },
      Destination::Cloud,
      false,
    )
    .listening_for(vec!["konec diktátu".to_string()])
    .with_clock(clock);
    // One word a second, each followed by a pause, over several windows.
    const CYCLES: usize = 150;
    for cycle in 0..CYCLES {
      let at = Duration::from_secs(cycle as u64 + 1);
      clock_ms.store(at.as_millis() as u64, Ordering::Relaxed);
      transcription.add(cycle, stretch(cycle + 1), Speech::Sustained);
      transcription.upload_due();
      in_pause.store(true, Ordering::Relaxed);
      assert!(!transcription.pause(at));
      in_pause.store(false, Ordering::Relaxed);
      transcription.resume(cycle + 1);
    }
    let (result, cloud) = transcription.finish();
    let every_word = (1..=CYCLES)
      .map(|index| format!("w{index}"))
      .collect::<Vec<_>>()
      .join(" ");
    assert_eq!(result, Ok(every_word));
    // In any 60 s sliding window: at most 16 total requests (as in 5d24d72ff1).
    for (i, &(start, _)) in cloud.at.iter().enumerate() {
      let total = cloud.at[i..]
        .iter()
        .take_while(|&&(t, _)| t < start + CLOUD_WINDOW)
        .count();
      assert!(
        total <= 16,
        "exceeded 16 requests/min: {total} starting at {start:?}"
      );
    }
  }

  #[test]
  fn a_recording_at_its_limit_still_hears_hands_free_stop_phrase_at_first_pause() {
    let (_clock_ms, clock) = fake_clock();
    let budget = CloudBudget::with_clock(clock);
    // Recording uses its entire allowed share of the 60 s window.
    let mut recording_slots = 0;
    while budget.try_take(RECORDING_BUDGET_RESERVE) {
      recording_slots += 1;
    }
    assert!(
      recording_slots <= CLOUD_REQUESTS_PER_MINUTE / 2,
      "recording used {recording_slots} slots, more than half of {CLOUD_REQUESTS_PER_MINUTE}"
    );
    let mut transcription = Transcription::new(
      saying(vec![(1, "end dictation")]),
      Destination::Cloud,
      false,
    )
    .listening_for(vec!["end dictation".to_string()])
    .with_budget(budget);
    transcription.add(0, stretch(1), Speech::Sustained);
    assert!(
      transcription.pause(Duration::from_secs(1)),
      "hands-free stop phrase must be heard at the first pause even when a recording is at its limit"
    );
  }

  #[test]
  fn thirteen_quick_pauses_still_hear_stop_phrase_within_four_seconds() {
    let (clock_ms, clock) = fake_clock();
    let mut transcription = Transcription::new(
      saying(vec![(13, "word end dictation"), (14, "end dictation")]),
      Destination::Cloud,
      false,
    )
    .listening_for(vec!["end dictation".to_string()])
    .with_clock(clock);
    for i in 0..13 {
      let at = Duration::from_secs(i as u64 + 1);
      clock_ms.store(at.as_millis() as u64, Ordering::Relaxed);
      transcription.add(i, stretch(i + 1), Speech::Sustained);
      assert!(!transcription.pause(at));
    }
    // Say the stop phrase and pause; within 4 s of additional recorded time it is heard.
    clock_ms.store(14_000, Ordering::Relaxed);
    transcription.add(13, stretch(14), Speech::Sustained);
    let mut heard = transcription.pause(Duration::from_secs(14));
    if !heard {
      clock_ms.store(18_000, Ordering::Relaxed);
      heard = transcription.pause(Duration::from_secs(18));
    }
    assert!(
      heard,
      "stop phrase after 13 quick pauses must be heard within 4 s"
    );
  }

  #[test]
  fn recording_dictation_repairs_and_retries_never_exceed_thirty_requests_per_minute() {
    let (clock_ms, clock) = fake_clock();
    let budget = CloudBudget::with_clock(clock);
    let all_requests = Arc::new(Mutex::new(Vec::<Duration>::new()));

    struct MixedCloud {
      clock: Arc<std::sync::atomic::AtomicU64>,
      all_requests: Arc<Mutex<Vec<Duration>>>,
      call: usize,
    }
    impl Transcribe for MixedCloud {
      fn cloud(&mut self, _samples: &[f32]) -> CloudOutcome {
        self.call += 1;
        self
          .all_requests
          .lock()
          .unwrap()
          .push(Duration::from_millis(self.clock.load(Ordering::Relaxed)));
        match self.call % 4 {
          // Periodic empty reply to trigger gap repairs.
          1 => CloudOutcome::Text(String::new()),
          // Periodic transient refusal to trigger retries.
          2 => CloudOutcome::Busy,
          _ => CloudOutcome::Text(format!("word{}", self.call)),
        }
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        panic!("cloud-only dictation")
      }
    }

    let mut transcription = Transcription::new(
      MixedCloud {
        clock: Arc::clone(&clock_ms),
        all_requests: Arc::clone(&all_requests),
        call: 0,
      },
      Destination::Cloud,
      false,
    )
    .listening_for(vec!["end dictation".to_string()])
    .with_budget(budget.clone())
    .with_sleep({
      let clock_ms = Arc::clone(&clock_ms);
      move |step| {
        clock_ms.fetch_add(step.as_millis() as u64, Ordering::Relaxed);
      }
    });

    // Interleave recording uploads, dictation stretches, pauses, repairs, and retries over 120 s.
    for sec in 1..=120u64 {
      let at = Duration::from_secs(sec);
      clock_ms.store(at.as_millis() as u64, Ordering::Relaxed);
      if budget.try_take(RECORDING_BUDGET_RESERVE) {
        all_requests.lock().unwrap().push(at);
      }
      transcription.add(sec as usize - 1, stretch(sec as usize), Speech::Sustained);
      transcription.upload_due();
      let _ = transcription.pause(at);
      transcription.resume(sec as usize);
    }
    let (_result, _cloud) = transcription.finish();

    let mut times = all_requests.lock().unwrap().clone();
    times.sort();
    assert!(!times.is_empty());
    for (i, &start) in times.iter().enumerate() {
      let in_minute = times[i..]
        .iter()
        .take_while(|&&t| t < start + CLOUD_WINDOW)
        .count();
      assert!(
        in_minute <= CLOUD_REQUESTS_PER_MINUTE,
        "exceeded 30 requests/min across recording+dictation+repairs+retries: {in_minute} starting at {start:?}"
      );
    }
  }

  /// The words right before a pause came back empty. They are decoded again
  /// with what follows the resume, also once the dictation is too long to be
  /// decoded again as a whole.
  #[test]
  fn an_empty_answer_right_before_a_resume_is_repaired_with_what_follows() {
    for longer_than_recovery in [false, true] {
      for destination in [Destination::Local, Destination::Cloud] {
        let scripted =
          Scripted::new([Some(""), Some("the deposit"), Some("pay back the deposit")]);
        let mut transcription =
          Transcription::new(scripted, destination, destination == Destination::Local)
            .listening_for(vec!["konec diktátu".to_string()]);
        // What more than two minutes of earlier audio leaves behind.
        transcription.recovery_overflow = longer_than_recovery;
        transcription.add(0, long(1), Speech::Sustained);
        transcription.upload_due();
        transcription.resume(1);
        transcription.add(1, long(2), Speech::Sustained);
        transcription.upload_due();
        assert!(!transcription.pause(Duration::from_secs(6)));
        let (result, _) = transcription.finish();
        assert_eq!(
          result,
          Ok("pay back the deposit".to_string()),
          "{longer_than_recovery} {destination:?}"
        );
      }
    }
  }

  #[test]
  fn a_repair_across_a_resume_keeps_the_stop_phrase_rule() {
    let heard = |replies: Vec<Option<&'static str>>, stretches: usize| {
      let mut transcription =
        Transcription::new(Scripted::new(replies), Destination::Local, true)
          .listening_for(vec!["end dictation".to_string()]);
      transcription.add(0, stretch(1), Speech::Sustained);
      transcription.resume(1);
      for index in 1..=stretches {
        transcription.add(index, stretch(index + 1), Speech::Sustained);
      }
      let heard = transcription.pause(Duration::from_secs(stretches as u64 + 1));
      transcription.resume(stretches + 1);
      // What was said before a resume never ends the dictation after it.
      assert!(!transcription.pause(Duration::from_secs(stretches as u64 + 2)));
      heard
    };
    // Said after the resume, and still there once repaired.
    assert!(heard(
      vec![Some(""), Some("end dictation"), Some("pay end dictation")],
      1
    ));
    // The phrase runs on into the stretch after the repaired one.
    assert!(heard(
      vec![Some(""), Some("end"), Some("pay end"), Some("dictation")],
      2
    ));
    // Only the words from before the resume make it a stop phrase.
    assert!(!heard(
      vec![Some(""), Some("dictation"), Some("end dictation")],
      1
    ));
    // The repair reads it differently: not a stop phrase.
    assert!(!heard(
      vec![
        Some(""),
        Some("end dictation"),
        Some("pay and the dictation went on")
      ],
      1
    ));
    // A second repair takes the first one in.
    assert!(heard(
      vec![
        Some(""),
        Some("end"),
        Some("pay end"),
        Some(""),
        Some("dictation"),
        Some("pay back end dictation"),
      ],
      3
    ));
  }

  /// Records speech, a pause on a quiet microphone and then `after` at a
  /// capture rate, cut by the pause gate as recording does, and transcribes
  /// it at `destination`.
  fn record(after: fn(u32) -> Vec<f32>, destination: Destination) -> (Ended, Fake) {
    use crate::{dictation_audio::tone_at_dbfs, dictation_pauses::Segmenter};

    const CAPTURE_RATE: u32 = 48_000;
    let mut samples = tone_at_dbfs(-30.0, 1_200, CAPTURE_RATE);
    samples.extend(tone_at_dbfs(-72.0, 600, CAPTURE_RATE));
    samples.extend(after(CAPTURE_RATE));
    let transcription = Transcription::new(Fake::default(), destination, true);
    let mut live = Live::start(transcription, CAPTURE_RATE, Arc::default()).unwrap();
    let mut segmenter = Segmenter::new(CAPTURE_RATE);
    for block in samples.chunks(4_800) {
      for stretch in segmenter.push(block) {
        live.send(stretch);
      }
    }
    live.send_rest(segmenter.finish());
    live.finish().unwrap()
  }

  fn quiet_rest(rate: u32) -> Vec<f32> {
    crate::dictation_audio::tone_at_dbfs(-72.0, 500, rate)
  }

  #[test]
  fn a_soft_last_word_after_the_last_pause_is_transcribed() {
    use crate::dictation_audio::soft_last_word;

    let (ended, fake) = record(soft_last_word, Destination::Local);
    assert!(matches!(ended, Ended::Text(_)));
    assert_eq!(fake.local_calls.len(), 2);

    // stella AI gets the word with the speech before it, in one request.
    let (_, fake) = record(soft_last_word, Destination::Cloud);
    let (_, quiet) = record(quiet_rest, Destination::Cloud);
    assert_eq!(fake.cloud_calls.len(), 1);
    assert_eq!(quiet.cloud_calls.len(), 1);
    assert!(fake.cloud_lengths[0] > quiet.cloud_lengths[0]);
  }

  #[test]
  fn a_long_recording_of_steady_noise_sends_nothing_to_be_transcribed() {
    use crate::{
      dictation_pauses::Segmenter,
      dictation_test_sounds::{Noise, Seeded, Voice, length, noise, over, speech},
    };

    // Longer than one chunk, so the recording is cut while it goes on.
    let whole = length(80.0);
    let transcribed = |audio: &[f32], destination: Destination| {
      let transcription = Transcription::new(Fake::default(), destination, true);
      let mut live =
        Live::start(transcription, MODEL_SAMPLE_RATE, Arc::default()).unwrap();
      let mut segmenter = Segmenter::new(MODEL_SAMPLE_RATE);
      for block in audio.chunks(1_600) {
        for stretch in segmenter.push(block) {
          live.send(stretch);
        }
      }
      live.send_rest(segmenter.finish());
      assert_eq!(live.sent(), 2, "cut once");
      let (_, fake) = live.finish().unwrap();
      fake.local_calls.len() + fake.cloud_calls.len()
    };
    for (seed, kind) in [(1, Noise::White), (2, Noise::Hum)] {
      for destination in [Destination::Local, Destination::Cloud] {
        let mut random = Seeded::new(seed);
        let steady = noise(&mut random, kind, whole, -35.0);
        assert_eq!(transcribed(&steady, destination), 0, "{kind:?}");
        let sentence = speech(&mut random, Voice::Voiced, length(3.0), -30.0);
        let spoken = over(steady, length(10.0), &sentence);
        assert_eq!(transcribed(&spoken, destination), 1, "{kind:?}");
      }
    }
  }

  /// Room noise with the click of the key coming up in it.
  fn release_click(rate: u32) -> Vec<f32> {
    use crate::dictation_audio::tone_at_dbfs;

    let mut samples = tone_at_dbfs(-72.0, 250, rate);
    samples.extend(tone_at_dbfs(-40.0, 30, rate));
    samples.extend(tone_at_dbfs(-72.0, 150, rate));
    samples
  }

  #[test]
  fn a_quiet_rest_after_the_last_pause_is_not_transcribed() {
    for after in [quiet_rest, release_click] {
      let (ended, fake) = record(after, Destination::Local);
      assert!(matches!(ended, Ended::Text(_)));
      assert_eq!(fake.local_calls.len(), 1);
      let (_, fake) = record(after, Destination::Cloud);
      let (_, word) =
        record(crate::dictation_audio::soft_last_word, Destination::Cloud);
      assert!(fake.cloud_lengths[0] < word.cloud_lengths[0]);
    }
  }

  /// Soft audio admitted only by `Speech::Gated` (fails `Speech::Sustained`),
  /// tagged with `name` in its first sample so `Fake` can answer by name.
  fn gated_only_audio(name: usize) -> Vec<f32> {
    let mut samples = crate::dictation_audio::soft_last_word(MODEL_SAMPLE_RATE);
    assert!(!holds_speech(&samples, Speech::Sustained));
    assert!(holds_speech(&samples, Speech::Gated));
    samples[0] = name as f32 / 100.0;
    samples
  }

  #[test]
  fn silence_hallucination_matcher_normalizes_case_and_punctuation() {
    for phrase in [
      "Thank you.",
      "Thank you",
      "THANK YOU!",
      "  thank you... ",
      "Okay.",
      "Okay",
      "OK.",
      "Thanks for watching.",
      "Thanks, for watching!",
      "Bye.",
      "Bye",
      "Bye-bye.",
      "Goodbye.",
      "...",
    ] {
      assert!(is_silence_hallucination(phrase), "expected match: {phrase}");
    }
    for real in [
      "Thank you for sending the contract.",
      "Okay let's proceed with clause four.",
      "Schedule the hearing.",
      "Bye is not what we agreed.",
    ] {
      assert!(!is_silence_hallucination(real), "unexpected match: {real}");
    }
  }

  #[test]
  fn gated_only_silence_hallucinations_are_dropped_while_sustained_speech_stays() {
    let fake = saying(vec![
      (1, "Please review section four."),
      (2, "Thank you."),
      (3, "Thanks for watching!"),
      (4, "Bye."),
    ]);
    let mut transcription = Transcription::new(fake, Destination::Local, true);
    transcription.add(0, stretch(1), Speech::Sustained);
    // Quiet gated-only release tails with stock hallucinations are discarded.
    transcription.add(1, gated_only_audio(2), Speech::Gated);
    transcription.add(2, gated_only_audio(3), Speech::Gated);
    transcription.add(3, gated_only_audio(4), Speech::Gated);
    let (result, _) = transcription.finish();
    assert_eq!(result, Ok("Please review section four.".to_string()));

    // Sustained speech saying "Thank you." is never dropped, even if passed
    // with `Speech::Gated` or `Speech::Sustained`.
    for speech_mode in [Speech::Sustained, Speech::Gated] {
      let mut transcription =
        Transcription::new(saying(vec![(1, "Thank you.")]), Destination::Local, true);
      transcription.add(0, stretch(1), speech_mode);
      let (result, _) = transcription.finish();
      assert_eq!(result, Ok("Thank you.".to_string()), "{speech_mode:?}");
    }

    // Real soft words admitted via `Speech::Gated` are still preserved.
    let mut transcription = Transcription::new(
      saying(vec![(1, "Draft the motion."), (2, "Tomorrow.")]),
      Destination::Local,
      true,
    );
    transcription.add(0, stretch(1), Speech::Sustained);
    transcription.add(1, gated_only_audio(2), Speech::Gated);
    let (result, _) = transcription.finish();
    assert_eq!(result, Ok("Draft the motion. Tomorrow.".to_string()));
  }

  #[test]
  fn cloud_drops_hallucinated_gated_only_tail_after_earlier_upload() {
    let fake = saying(vec![(1, "First sentence."), (2, "Thank you.")]);
    let mut transcription = Transcription::new(fake, Destination::Cloud, true);
    transcription.add(0, long(1), Speech::Sustained);
    transcription.upload_due();
    transcription.add(1, gated_only_audio(2), Speech::Gated);
    let (result, fake) = transcription.finish();
    assert_eq!(result, Ok("First sentence.".to_string()));
    assert_eq!(fake.cloud_calls, vec![1, 2]);
  }

  #[test]
  fn question_seam_windows_detect_non_final_questions_and_skip_final_ones() {
    assert!(question_seam_windows::<usize>(&[]).is_empty());
    assert!(question_seam_windows(&[(0, "Only a question?")]).is_empty());
    assert!(question_seam_windows(&[(0, "First."), (1, "Final?")]).is_empty());
    assert_eq!(
      question_seam_windows(&[(0, "Clause four?"), (1, "applies here.")]),
      vec![vec![0, 1]]
    );
    assert_eq!(
      question_seam_windows(&[(0, "Clause four？"), (1, "applies here.")]),
      vec![vec![0, 1]]
    );
    assert_eq!(
      question_seam_windows(&[
        (0, "Start."),
        (1, "Wait?"),
        (2, "maybe?"),
        (3, "yes."),
        (4, "Done?"),
      ]),
      vec![vec![1, 2, 3]]
    );
    assert_eq!(
      question_seam_windows(&[(0, "A?"), (1, "b."), (2, "C？"), (3, "d."),]),
      vec![vec![0, 1], vec![2, 3]]
    );
  }

  /// Answers a scripted sequence of transcripts and records the length of each
  /// audio clip passed to local or cloud transcription.
  struct Scripted {
    replies: std::collections::VecDeque<Option<String>>,
    local_lengths: Vec<usize>,
    cloud_lengths: Vec<usize>,
  }

  impl Scripted {
    fn new(replies: impl IntoIterator<Item = Option<&'static str>>) -> Self {
      Self {
        replies: replies
          .into_iter()
          .map(|reply| reply.map(str::to_string))
          .collect(),
        local_lengths: Vec::new(),
        cloud_lengths: Vec::new(),
      }
    }
  }

  impl Transcribe for Scripted {
    fn cloud(&mut self, samples: &[f32]) -> CloudOutcome {
      self.cloud_lengths.push(samples.len());
      self.replies.pop_front().flatten().into()
    }

    fn local(&mut self, samples: &[f32]) -> Option<String> {
      self.local_lengths.push(samples.len());
      self.replies.pop_front().flatten()
    }
  }

  #[test]
  fn question_seam_redecodes_adjacent_window_and_splices_locally() {
    let scripted = Scripted::new([
      Some("Intro."),
      Some("If the tenant pays?"),
      Some("before Friday."),
      Some("Closing."),
      // Re-decoded seam for chunks 1 + 2.
      Some("If the tenant pays before Friday."),
    ]);
    let mut transcription = Transcription::new(scripted, Destination::Local, true);
    transcription.add(0, speech(1, SECOND), Speech::Sustained);
    transcription.add(1, speech(2, 2 * SECOND), Speech::Sustained);
    transcription.add(2, speech(3, SECOND), Speech::Sustained);
    transcription.add(3, speech(4, SECOND), Speech::Sustained);
    let (result, scripted) = transcription.finish();
    assert_eq!(
      result,
      Ok("Intro. If the tenant pays before Friday. Closing.".to_string())
    );
    // 4 initial stretches + 1 seam re-decode carrying chunks 1 and 2 together.
    assert_eq!(
      scripted.local_lengths,
      vec![SECOND, 2 * SECOND, SECOND, SECOND, 3 * SECOND]
    );
  }

  #[test]
  fn question_seam_redecodes_for_cloud_and_skips_when_no_seam_exists() {
    // Cloud with a non-final full-width `？` seam re-decodes once at finish.
    let scripted = Scripted::new([
      Some("Clause two？"),
      Some("remains binding."),
      Some("Clause two remains binding."),
    ]);
    let mut transcription = Transcription::new(scripted, Destination::Cloud, true);
    transcription.add(0, long(1), Speech::Sustained);
    transcription.upload_due();
    transcription.add(1, long(2), Speech::Sustained);
    let (result, scripted, tally) = transcription.finish_tallied();
    assert_eq!(result, Ok("Clause two remains binding.".to_string()));
    assert_eq!(scripted.cloud_lengths, vec![UPLOAD, UPLOAD, 2 * UPLOAD]);
    assert_eq!(tally.requests, 3);

    // Cloud with only a final `?` makes no redundant seam request.
    let scripted = Scripted::new([Some("First part."), Some("Is that clear?")]);
    let mut transcription = Transcription::new(scripted, Destination::Cloud, true);
    transcription.add(0, long(1), Speech::Sustained);
    transcription.upload_due();
    transcription.add(1, long(2), Speech::Sustained);
    let (result, scripted, tally) = transcription.finish_tallied();
    assert_eq!(result, Ok("First part. Is that clear?".to_string()));
    assert_eq!(scripted.cloud_lengths, vec![UPLOAD, UPLOAD]);
    assert_eq!(tally.requests, 2);
  }

  #[test]
  fn failed_seam_redecode_keeps_original_chunk_texts() {
    let scripted = Scripted::new([Some("Are we ready?"), Some("to sign today."), None]);
    let mut transcription = Transcription::new(scripted, Destination::Local, true);
    transcription.add(0, stretch(1), Speech::Sustained);
    transcription.add(1, stretch(2), Speech::Sustained);
    let (result, _) = transcription.finish();
    assert_eq!(result, Ok("Are we ready? to sign today.".to_string()));
  }

  #[test]
  fn seam_audio_retention_respects_window_memory_bound() {
    let oversized = MAX_SEAM_WINDOW_SAMPLES / 2 + SECOND;
    let scripted = Scripted::new([
      Some("Long first part?"),
      Some("long second part."),
      Some("should not be used"),
    ]);
    let mut transcription = Transcription::new(scripted, Destination::Local, true);
    transcription.add(0, speech(1, oversized), Speech::Sustained);
    transcription.add(1, speech(2, oversized), Speech::Sustained);
    let (result, scripted) = transcription.finish();
    assert_eq!(result, Ok("Long first part? long second part.".to_string()));
    assert_eq!(scripted.local_lengths.len(), 2);
  }

  #[test]
  fn question_seam_includes_intervening_and_trailing_empty_audio_chunks() {
    assert_eq!(
      question_seam_windows(&[(0, "Please send?"), (1, ""), (2, "tomorrow.")]),
      vec![vec![0, 1, 2]]
    );
    assert_eq!(
      question_seam_windows(&[(0, "Please send?"), (1, "")]),
      vec![vec![0, 1]]
    );

    let scripted = Scripted::new([
      Some("Please send?"),
      Some(""),
      Some("tomorrow."),
      Some("Please send it tomorrow."),
    ]);
    let mut transcription = Transcription::new(scripted, Destination::Local, true);
    transcription.add(0, speech(1, SECOND), Speech::Sustained);
    transcription.add(1, speech(2, SECOND), Speech::Sustained);
    transcription.add(2, speech(3, SECOND), Speech::Sustained);
    let (result, scripted) = transcription.finish();
    assert_eq!(result, Ok("Please send it tomorrow.".to_string()));
    // Re-decode clip includes all three chunks (0, 1, and 2).
    assert_eq!(
      scripted.local_lengths,
      vec![SECOND, SECOND, SECOND, 3 * SECOND]
    );
  }

  #[test]
  fn fallback_clears_discarded_cloud_preview_when_local_replay_is_empty() {
    let fake = Fake {
      cloud_fails: vec![2],
      said: vec![(1, ""), (2, "")],
      ..Fake::default()
    };
    let mut transcription = Transcription::new(fake, Destination::Cloud, true);
    // First upload succeeds on cloud with text, updating preview.
    transcription.transcriber.said.clear();
    transcription.add(0, long(1), Speech::Sustained);
    transcription.upload_due();
    assert_eq!(transcription.transcriber.previews, previews(&["cloud1"]));
    // Second upload fails on cloud and local replay returns empty strings.
    transcription.transcriber.said = vec![(1, ""), (2, "")];
    transcription.add(1, long(2), Speech::Sustained);
    transcription.upload_due();
    assert_eq!(
      transcription.transcriber.previews,
      previews(&["cloud1", ""])
    );
    let (result, _) = transcription.finish();
    assert_eq!(result, Ok(String::new()));
  }

  #[test]
  fn question_seam_grows_through_next_chunk_when_redecode_still_asks() {
    let scripted = Scripted::new([
      Some("Does the first page?"),
      Some("need a signature."),
      Some("before closing."),
      // First seam re-decode (chunks 0 + 1) still ends in `?`.
      Some("Does the first page need a signature?"),
      // Grown seam re-decode (chunks 0 + 1 + 2) resolves the sentence.
      Some("Does the first page need a signature before closing?"),
    ]);
    let mut transcription = Transcription::new(scripted, Destination::Local, true);
    transcription.add(0, speech(1, SECOND), Speech::Sustained);
    transcription.add(1, speech(2, SECOND), Speech::Sustained);
    transcription.add(2, speech(3, SECOND), Speech::Sustained);
    let (result, scripted) = transcription.finish();
    assert_eq!(
      result,
      Ok("Does the first page need a signature before closing?".to_string())
    );
    assert_eq!(
      scripted.local_lengths,
      vec![SECOND, SECOND, SECOND, 2 * SECOND, 3 * SECOND]
    );
  }

  #[test]
  fn question_seam_merges_with_adjacent_queued_window_when_growing() {
    let scripted = Scripted::new([
      Some("First?"),
      Some("second."),
      Some("Third?"),
      Some("fourth."),
      // First window [0, 1] still asks -> merges with queued [2, 3].
      Some("First second?"),
      // Merged window [0, 1, 2, 3] resolves all four chunks.
      Some("First second third fourth."),
    ]);
    let mut transcription = Transcription::new(scripted, Destination::Local, true);
    transcription.add(0, speech(1, SECOND), Speech::Sustained);
    transcription.add(1, speech(2, SECOND), Speech::Sustained);
    transcription.add(2, speech(3, SECOND), Speech::Sustained);
    transcription.add(3, speech(4, SECOND), Speech::Sustained);
    let (result, scripted) = transcription.finish();
    assert_eq!(result, Ok("First second third fourth.".to_string()));
    assert_eq!(
      scripted.local_lengths,
      vec![SECOND, SECOND, SECOND, SECOND, 2 * SECOND, 4 * SECOND]
    );
  }

  #[test]
  fn oversized_seam_growth_preserves_next_queued_window_repair() {
    let ten_seconds = 10 * SECOND;
    let scripted = Scripted::new([
      Some("First?"),
      Some("second."),
      Some("Third?"),
      Some("fourth."),
      // Window [0, 1] (20s) still asks, but merging with [2, 3] would be 40s (> 30s limit).
      Some("First second?"),
      // Window [2, 3] (20s) must still be repaired independently.
      Some("Third fourth."),
    ]);
    let mut transcription = Transcription::new(scripted, Destination::Local, true);
    transcription.add(0, speech(1, ten_seconds), Speech::Sustained);
    transcription.add(1, speech(2, ten_seconds), Speech::Sustained);
    transcription.add(2, speech(3, ten_seconds), Speech::Sustained);
    transcription.add(3, speech(4, ten_seconds), Speech::Sustained);
    let (result, scripted) = transcription.finish();
    assert_eq!(result, Ok("First second? Third fourth.".to_string()));
    assert_eq!(
      scripted.local_lengths,
      vec![
        ten_seconds,
        ten_seconds,
        ten_seconds,
        ten_seconds,
        2 * ten_seconds,
        2 * ten_seconds,
      ]
    );
  }

  #[test]
  fn question_seam_rejects_silence_hallucination_over_existing_words() {
    let scripted = Scripted::new([
      Some("Are we ready?"),
      Some("to sign today."),
      Some("Thank you for watching."),
    ]);
    let mut transcription = Transcription::new(scripted, Destination::Local, true);
    transcription.add(0, speech(1, SECOND), Speech::Sustained);
    transcription.add(1, speech(2, SECOND), Speech::Sustained);
    let (result, _) = transcription.finish();
    assert_eq!(result, Ok("Are we ready? to sign today.".to_string()));
  }

  #[test]
  fn sustained_speech_empty_chunk_retries_whole_clip_on_finish() {
    let scripted = Scripted::new([
      Some("The agreement"),
      Some(""),
      Some("takes effect Monday."),
      // Whole-clip recovery re-transcribes all three stretches together.
      Some("The agreement between both parties takes effect Monday."),
    ]);
    let mut transcription = Transcription::new(scripted, Destination::Local, true);
    transcription.add(0, speech(1, SECOND), Speech::Sustained);
    transcription.add(1, speech(2, SECOND), Speech::Sustained);
    transcription.add(2, speech(3, SECOND), Speech::Sustained);
    let (result, scripted) = transcription.finish();
    assert_eq!(
      result,
      Ok("The agreement between both parties takes effect Monday.".to_string())
    );
    assert_eq!(
      scripted.local_lengths,
      vec![SECOND, SECOND, SECOND, 3 * SECOND]
    );
  }

  /// How a [`Reader`] answers a clip that holds more than one stretch.
  #[derive(Debug, Clone, Copy, PartialEq, Eq)]
  enum Redecode {
    Words,
    Fails,
    Empty,
    Stock,
  }

  /// What a [`Reader`] says of one stretch by itself.
  #[derive(Debug, Clone, Copy, PartialEq, Eq)]
  enum Said {
    Word,
    Question,
    Nothing,
  }

  /// Reads one word per second-long stretch: a stretch by itself says what
  /// `alone` lists for it, a longer clip every word it holds.
  struct Reader {
    alone: Vec<Said>,
    redecode: Redecode,
    calls: Vec<(Attempt, usize)>,
  }

  impl Reader {
    fn read(&mut self, attempt: Attempt, samples: &[f32]) -> Option<String> {
      self.calls.push((attempt, samples.len()));
      let names = samples.chunks(SECOND).map(name).collect::<Vec<_>>();
      if let [only] = names.as_slice() {
        return Some(match self.alone[*only] {
          Said::Word => format!("w{only}"),
          Said::Question => format!("w{only}?"),
          Said::Nothing => String::new(),
        });
      }
      match self.redecode {
        Redecode::Words => Some(words(names)),
        Redecode::Fails => None,
        Redecode::Empty => Some(String::new()),
        Redecode::Stock => Some("Thank you.".to_string()),
      }
    }
  }

  impl Transcribe for Reader {
    fn cloud(&mut self, samples: &[f32]) -> CloudOutcome {
      self.read(Attempt::Cloud, samples).into()
    }

    fn local(&mut self, samples: &[f32]) -> Option<String> {
      self.read(Attempt::Local, samples)
    }
  }

  fn words(names: impl IntoIterator<Item = usize>) -> String {
    names
      .into_iter()
      .map(|name| format!("w{name}"))
      .collect::<Vec<_>>()
      .join(" ")
  }

  /// Every way `count` stretches can each say a word, a question or nothing.
  fn every_dictation(count: u32) -> impl Iterator<Item = Vec<Said>> {
    (0..3usize.pow(count)).map(move |case| {
      (0..count)
        .map(|place| match case / 3usize.pow(place) % 3 {
          0 => Said::Word,
          1 => Said::Question,
          _ => Said::Nothing,
        })
        .collect()
    })
  }

  #[test]
  fn an_empty_stretch_is_recovered_or_leaves_every_other_word_in_place() {
    for alone in every_dictation(5) {
      for destination in [Destination::Local, Destination::Cloud] {
        for longer_than_recovery in [false, true] {
          for redecode in [
            Redecode::Words,
            Redecode::Fails,
            Redecode::Empty,
            Redecode::Stock,
          ] {
            let case =
              format!("{alone:?} {destination:?} {longer_than_recovery} {redecode:?}");
            let reader = Reader {
              alone: alone.clone(),
              redecode,
              calls: Vec::new(),
            };
            let mut transcription = Transcription::new(reader, destination, true);
            // What more than two minutes of earlier audio leaves behind.
            transcription.recovery_overflow = longer_than_recovery;
            for index in 0..alone.len() {
              transcription.add(index, stretch(index), Speech::Sustained);
              let _sent = transcription.upload_front(0);
            }
            let (result, reader, tally) = transcription.finish_tallied();
            let expected = words((0..alone.len()).filter(|&index| {
              redecode == Redecode::Words || alone[index] != Said::Nothing
            }));
            assert_eq!(result.unwrap().replace('?', ""), expected, "{case}");
            let cloud = reader
              .calls
              .iter()
              .filter(|(attempt, _)| *attempt == Attempt::Cloud)
              .count();
            assert_eq!(tally.requests, cloud, "{case}");
            assert!(!tally.fell_back, "{case}");
            if destination == Destination::Cloud {
              assert_eq!(cloud, reader.calls.len(), "{case}");
            }
          }
        }
      }
    }
  }

  #[test]
  fn an_empty_stretch_late_in_a_long_dictation_is_decoded_with_its_neighbours() {
    let long_stretch = 25 * SECOND;
    let scripted = Scripted::new([
      Some("One."),
      Some("Two."),
      Some("Three."),
      Some("Four."),
      Some("Five."),
      Some("Six"),
      Some(""),
      Some("eight."),
      Some("Six seven eight."),
      Some("Nine."),
    ]);
    let mut transcription = Transcription::new(scripted, Destination::Local, true);
    for index in 0..9 {
      transcription.add(index, speech(index, long_stretch), Speech::Sustained);
    }
    let (result, scripted) = transcription.finish();
    assert_eq!(
      result,
      Ok("One. Two. Three. Four. Five. Six seven eight. Nine.".to_string())
    );
    assert_eq!(
      scripted.local_lengths.iter().max(),
      Some(&(3 * long_stretch)),
      "only the empty stretch and its neighbours are decoded again"
    );
  }

  #[test]
  fn audio_held_for_empty_stretches_stays_bounded() {
    // Nothing, every other and every third stretch says something.
    for every in [usize::MAX, 2, 3] {
      for redecode in [Redecode::Words, Redecode::Fails] {
        let count = 40;
        let reader = Reader {
          alone: vec![Said::Nothing; count],
          redecode,
          calls: Vec::new(),
        };
        let mut transcription = Transcription::new(reader, Destination::Local, true);
        for index in 0..count {
          let text = if index % every == 1 { "word" } else { "" };
          transcription.record_chunk(index, &speech(index, 25 * SECOND), text, false);
          let held = transcription
            .gap_window
            .iter()
            .map(|span| span.samples.len())
            .sum::<usize>();
          assert!(held <= MAX_RECOVERY_AUDIO_SAMPLES);
        }
        let reader = transcription.discard();
        assert!(
          reader
            .calls
            .iter()
            .all(|(_, length)| *length <= MAX_RECOVERY_AUDIO_SAMPLES)
        );
      }
    }
  }

  #[test]
  fn trailing_norwegian_subtitle_credits_are_stripped() {
    assert_eq!(
      strip_trailing_subtitle_credit("Vi møtes i morgen, Teksting av Nicolai Winther."),
      "Vi møtes i morgen"
    );
    assert_eq!(
      strip_trailing_subtitle_credit("Norsk teksting av Nicolai Winther"),
      ""
    );
    assert_eq!(
      strip_trailing_subtitle_credit("God dag. Undertekster av AI-Media."),
      "God dag."
    );
    assert!(is_silence_hallucination("Takk for at du så på."));
  }

  #[test]
  fn final_upload_wait_steps_at_most_100ms_and_stops_when_cancelled() {
    let now = Arc::new(Mutex::new(Duration::ZERO));
    let budget = CloudBudget::with_clock({
      let now = Arc::clone(&now);
      move || *now.lock().unwrap()
    });
    for _ in 0..CLOUD_REQUESTS_PER_MINUTE {
      assert!(budget.try_take(0));
    }
    let steps = Arc::new(Mutex::new(Vec::<Duration>::new()));
    let mut transcription =
      Transcription::new(Scripted::new([Some("hello")]), Destination::Cloud, true)
        .with_budget(budget)
        .with_sleep({
          let now = Arc::clone(&now);
          let steps = Arc::clone(&steps);
          move |step| {
            steps.lock().unwrap().push(step);
            *now.lock().unwrap() += step;
          }
        });
    transcription.add(0, speech(0, SECOND), Speech::Sustained);
    let (_result, _scripted) = transcription.finish();
    let recorded = steps.lock().unwrap().clone();
    assert!(!recorded.is_empty());
    assert!(
      recorded
        .iter()
        .all(|&step| step <= Duration::from_millis(100)),
      "expected every wait step <= 100ms, got {recorded:?}"
    );

    // Cancelling during the wait stops immediately without calling local fallback.
    let now2 = Arc::new(Mutex::new(Duration::ZERO));
    let budget2 = CloudBudget::with_clock({
      let now2 = Arc::clone(&now2);
      move || *now2.lock().unwrap()
    });
    for _ in 0..CLOUD_REQUESTS_PER_MINUTE {
      assert!(budget2.try_take(0));
    }
    let cancelled = Arc::new(AtomicBool::new(false));
    let steps2 = Arc::new(Mutex::new(Vec::<Duration>::new()));
    let mut t_cancel =
      Transcription::new(Scripted::new([Some("never")]), Destination::Cloud, true)
        .with_budget(budget2)
        .with_cancelled(Arc::clone(&cancelled))
        .with_sleep({
          let now2 = Arc::clone(&now2);
          let steps2 = Arc::clone(&steps2);
          let cancelled = Arc::clone(&cancelled);
          move |step| {
            let mut s = steps2.lock().unwrap();
            s.push(step);
            *now2.lock().unwrap() += step;
            if s.len() >= 2 {
              cancelled.store(true, Ordering::SeqCst);
            }
          }
        });
    t_cancel.add(0, speech(0, SECOND), Speech::Sustained);
    let (_res, scripted) = t_cancel.finish();
    assert_eq!(steps2.lock().unwrap().len(), 2);
    assert!(scripted.cloud_lengths.is_empty());
    assert!(
      scripted.local_lengths.is_empty(),
      "cancelled dictation must not fall back to local model"
    );
  }

  #[test]
  fn refused_for_now_requeues_front_and_retries_without_losing_text() {
    let now = Arc::new(Mutex::new(Duration::ZERO));
    let budget = CloudBudget::with_clock({
      let now = Arc::clone(&now);
      move || *now.lock().unwrap()
    });
    struct RetryOnceCloud {
      budget: CloudBudget,
      outcomes: VecDeque<CloudOutcome>,
      calls: usize,
    }
    impl Transcribe for RetryOnceCloud {
      fn cloud(&mut self, _samples: &[f32]) -> CloudOutcome {
        self.calls += 1;
        let out = self.outcomes.pop_front().unwrap_or(CloudOutcome::No);
        if out == CloudOutcome::Busy {
          self.budget.note_retry_after(Duration::from_secs(5));
        }
        out
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        panic!("cloud-only dictation must not call local")
      }
    }
    let mut transcription = Transcription::new(
      RetryOnceCloud {
        budget: budget.clone(),
        outcomes: VecDeque::from([
          CloudOutcome::Text("first".into()),
          CloudOutcome::Busy,
          CloudOutcome::Text("second".into()),
        ]),
        calls: 0,
      },
      Destination::Cloud,
      false,
    )
    .with_budget(budget)
    .with_sleep({
      let now = Arc::clone(&now);
      move |step| {
        *now.lock().unwrap() += step;
      }
    });
    transcription.add(0, speech(0, 3 * SECOND), Speech::Sustained);
    transcription.upload_due();
    assert_eq!(transcription.texts.joined(), "first");
    transcription.add(1, speech(1, 5 * SECOND), Speech::Sustained);
    // Refused for now: requeued at front, no failure, recording not blocked.
    transcription.upload_due();
    assert!(transcription.wants_audio());
    assert_eq!(transcription.waiting.len(), 1);
    assert_eq!(transcription.texts.joined(), "first");
    // Finish waits out Retry-After and delivers both stretches in order.
    let (result, cloud) = transcription.finish();
    assert_eq!(result, Ok("first second".to_string()));
    assert_eq!(cloud.calls, 3);
  }

  #[test]
  fn repair_refused_for_now_skips_cleanly_without_failing() {
    struct RetryRepairCloud;
    impl Transcribe for RetryRepairCloud {
      fn cloud(&mut self, _samples: &[f32]) -> CloudOutcome {
        CloudOutcome::Busy
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        panic!("cloud-only")
      }
    }
    let mut transcription =
      Transcription::new(RetryRepairCloud, Destination::Cloud, false);
    transcription.record_chunk(0, &speech(0, SECOND), "", false);
    transcription.record_chunk(1, &speech(1, SECOND), "after", false);
    assert!(transcription.wants_audio());
    assert_eq!(transcription.texts.joined(), "after");
  }

  #[test]
  fn decode_again_during_recording_leaves_final_upload_reserve_free() {
    let budget = CloudBudget::with_clock(|| Duration::ZERO);
    for _ in 0..(CLOUD_REQUESTS_PER_MINUTE - FINAL_UPLOAD_RESERVE) {
      assert!(budget.try_take(0));
    }
    let mut transcription =
      Transcription::new(Scripted::new([Some("repaired")]), Destination::Cloud, false)
        .with_budget(budget.clone());
    // Trigger a gap + neighbour during recording: must NOT take the last reserved slot.
    transcription.record_chunk(0, &speech(0, SECOND), "", false);
    transcription.record_chunk(1, &speech(1, SECOND), "next", false);
    assert!(
      budget.try_take(0),
      "FINAL_UPLOAD_RESERVE slot must remain free during recording"
    );
  }

  #[test]
  fn cross_resume_stop_phrase_requires_repaired_text_to_end_with_it() {
    // Post-resume "end dictation" repaired to "don't end dictation now" must NOT end the dictation.
    let mut t1 = Transcription::new(
      Scripted::new([Some("don't end dictation now")]),
      Destination::Local,
      true,
    )
    .listening_for(vec!["end dictation".into()]);
    t1.record_chunk(0, &speech(0, SECOND), "", false);
    t1.resume(1);
    t1.record_chunk(1, &speech(1, SECOND), "end dictation", false);
    assert!(
      !t1.pause(Duration::from_secs(2)),
      "repaired text 'don't end dictation now' does not end with stop phrase"
    );

    // Post-resume "end dictation" repaired to "gap words end dictation" MUST end the dictation.
    let mut t2 = Transcription::new(
      Scripted::new([Some("gap words end dictation")]),
      Destination::Local,
      true,
    )
    .listening_for(vec!["end dictation".into()]);
    t2.record_chunk(0, &speech(0, SECOND), "", false);
    t2.resume(1);
    t2.record_chunk(1, &speech(1, SECOND), "end dictation", false);
    assert!(
      t2.pause(Duration::from_secs(2)),
      "repaired text 'gap words end dictation' ends with stop phrase"
    );

    // A stop phrase said BEFORE resume must still never end the dictation.
    let mut t3 = Transcription::new(
      Scripted::new([Some("end dictation")]),
      Destination::Local,
      true,
    )
    .listening_for(vec!["end dictation".into()]);
    t3.record_chunk(0, &speech(0, SECOND), "end dictation", false);
    t3.resume(1);
    assert!(
      !t3.pause(Duration::from_secs(2)),
      "pre-resume stop phrase must never end dictation"
    );
  }

  #[test]
  fn local_model_installed_falls_back_after_5s_wait_instead_of_60s() {
    let now = Arc::new(Mutex::new(Duration::ZERO));
    let budget = CloudBudget::with_clock({
      let now = Arc::clone(&now);
      move || *now.lock().unwrap()
    });
    for _ in 0..CLOUD_REQUESTS_PER_MINUTE {
      assert!(budget.try_take(0));
    }
    let waited = Arc::new(Mutex::new(Duration::ZERO));
    let mut transcription = Transcription::new(
      Scripted::new([Some("local fallback text")]),
      Destination::Cloud,
      true,
    )
    .with_budget(budget)
    .with_sleep({
      let now = Arc::clone(&now);
      let waited = Arc::clone(&waited);
      move |step| {
        *waited.lock().unwrap() += step;
        *now.lock().unwrap() += step;
      }
    });
    transcription.add(0, speech(0, SECOND), Speech::Sustained);
    let (result, scripted) = transcription.finish();
    assert_eq!(result, Ok("local fallback text".to_string()));
    assert_eq!(
      *waited.lock().unwrap(),
      Duration::from_secs(5),
      "with local model installed, final wait must cap at 5 s before local fallback"
    );
    assert!(scripted.cloud_lengths.is_empty());
    assert_eq!(scripted.local_lengths, vec![SECOND]);
  }

  #[test]
  fn stop_phrase_spanning_repaired_stretch_and_next_stretch_still_ends_dictation() {
    // Repaired stretch ends with "end", next stretch is "dictation" -> matches "end dictation".
    let mut t1 = Transcription::new(
      Scripted::new([Some("gap words end")]),
      Destination::Local,
      true,
    )
    .listening_for(vec!["end dictation".into()]);
    t1.record_chunk(0, &speech(0, SECOND), "", false);
    t1.resume(1);
    t1.record_chunk(1, &speech(1, SECOND), "end", false);
    t1.record_chunk(2, &speech(2, SECOND), "dictation", false);
    assert!(
      t1.pause(Duration::from_secs(3)),
      "stop phrase spanning repaired stretch ('end') + next stretch ('dictation') must match"
    );

    // If repaired text changed "end" to "start", repaired + rest does NOT end with "end dictation".
    let mut t2 = Transcription::new(
      Scripted::new([Some("gap words start")]),
      Destination::Local,
      true,
    )
    .listening_for(vec!["end dictation".into()]);
    t2.record_chunk(0, &speech(0, SECOND), "", false);
    t2.resume(1);
    t2.record_chunk(1, &speech(1, SECOND), "end", false);
    t2.record_chunk(2, &speech(2, SECOND), "dictation", false);
    assert!(
      !t2.pause(Duration::from_secs(3)),
      "repaired text 'gap words start dictation' does not end with stop phrase"
    );
  }

  #[test]
  fn cloud_only_refused_for_whole_wait_delivers_prior_stretches_as_partial() {
    let now = Arc::new(Mutex::new(Duration::ZERO));
    let budget = CloudBudget::with_clock({
      let now = Arc::clone(&now);
      move || *now.lock().unwrap()
    });
    struct RefusedAtEnd {
      budget: CloudBudget,
      replies: VecDeque<CloudOutcome>,
    }
    impl Transcribe for RefusedAtEnd {
      fn cloud(&mut self, _samples: &[f32]) -> CloudOutcome {
        let out = self.replies.pop_front().unwrap_or(CloudOutcome::Busy);
        if out == CloudOutcome::Busy {
          self.budget.note_retry_after(Duration::from_secs(60));
        }
        out
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        panic!("cloud-only must not call local")
      }
    }
    let mut t = Transcription::new(
      RefusedAtEnd {
        budget: budget.clone(),
        replies: VecDeque::from([
          CloudOutcome::Text("first stretch.".into()),
          CloudOutcome::Text("second stretch.".into()),
          CloudOutcome::Busy,
        ]),
      },
      Destination::Cloud,
      false,
    )
    .with_budget(budget)
    .with_sleep({
      let now = Arc::clone(&now);
      move |step| {
        *now.lock().unwrap() += step;
      }
    });
    t.add(0, speech(0, 3 * SECOND), Speech::Sustained);
    t.upload_due();
    t.add(1, speech(1, 5 * SECOND), Speech::Sustained);
    t.upload_due();
    t.add(2, speech(2, 2 * SECOND), Speech::Sustained);
    let (result, _transcriber, tally) = t.finish_tallied();
    assert_eq!(result, Ok("first stretch. second stretch.".to_string()));
    assert_eq!(tally.cut_short, Some(Failure::CloudTranscription));
  }

  #[test]
  fn cloud_only_failure_in_middle_keeps_prior_text_as_partial() {
    let mut t = Transcription::new(
      Scripted::new([Some("already transcribed."), None]),
      Destination::Cloud,
      false,
    );
    t.add(0, speech(0, 3 * SECOND), Speech::Sustained);
    t.upload_due();
    t.add(1, speech(1, 5 * SECOND), Speech::Sustained);
    t.upload_due();
    assert!(!t.wants_audio(), "stops taking further audio after failure");
    let (result, _scripted, tally) = t.finish_tallied();
    assert_eq!(result, Ok("already transcribed.".to_string()));
    assert_eq!(tally.cut_short, Some(Failure::CloudTranscription));
  }

  #[test]
  fn cloud_only_failure_with_nothing_transcribed_stays_failure() {
    let mut t = Transcription::new(Scripted::new([None]), Destination::Cloud, false);
    t.add(0, speech(0, 3 * SECOND), Speech::Sustained);
    t.upload_due();
    let (result, _scripted, tally) = t.finish_tallied();
    assert_eq!(result, Err(Failure::CloudTranscription));
    assert_eq!(tally.cut_short, None);
  }

  #[test]
  fn local_model_installed_still_transcribes_everything_on_cloud_failure() {
    struct CloudFailLocalAll {
      cloud_calls: usize,
      local_calls: usize,
    }
    impl Transcribe for CloudFailLocalAll {
      fn cloud(&mut self, _samples: &[f32]) -> CloudOutcome {
        self.cloud_calls += 1;
        if self.cloud_calls == 1 {
          CloudOutcome::Text("cloud one".into())
        } else {
          CloudOutcome::No
        }
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        self.local_calls += 1;
        Some(format!("local {}", self.local_calls))
      }
    }
    let mut t = Transcription::new(
      CloudFailLocalAll {
        cloud_calls: 0,
        local_calls: 0,
      },
      Destination::Cloud,
      true,
    );
    t.add(0, speech(0, 3 * SECOND), Speech::Sustained);
    t.upload_due();
    t.add(1, speech(1, 5 * SECOND), Speech::Sustained);
    t.upload_due();
    let (result, transcriber, tally) = t.finish_tallied();
    assert_eq!(result, Ok("local 1 local 2".to_string()));
    assert_eq!(tally.cut_short, None);
    assert_eq!(transcriber.local_calls, 2);
  }

  #[test]
  fn finish_interruptible_returns_cancelled_while_request_blocks_and_waits_otherwise() {
    struct BlockedCloud {
      entered: Option<Sender<()>>,
      release: Receiver<()>,
    }
    impl Transcribe for BlockedCloud {
      fn cloud(&mut self, _samples: &[f32]) -> CloudOutcome {
        if let Some(entered) = self.entered.take() {
          entered.send(()).unwrap();
        }
        self.release.recv().unwrap();
        CloudOutcome::Text("after release".into())
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        None
      }
    }

    // 1. Cancelled while cloud request is blocked: finish_interruptible returns
    // Cancelled without the channel being released.
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let cancelled = Arc::new(AtomicBool::new(false));
    let transcription = Transcription::new(
      BlockedCloud {
        entered: Some(entered_tx),
        release: release_rx,
      },
      Destination::Cloud,
      false,
    );
    let mut live =
      Live::start(transcription, MODEL_SAMPLE_RATE, Arc::clone(&cancelled)).unwrap();
    live.send(speech(0, SECOND));
    let cancelled_for_poll = Arc::clone(&cancelled);
    let outcome = live.finish_interruptible_with(move || {
      if entered_rx.try_recv().is_ok() {
        cancelled_for_poll.store(true, Ordering::SeqCst);
      }
      thread::yield_now();
    });
    let FinishRun::Cancelled(returning) = outcome else {
      panic!("expected Cancelled while request is blocked");
    };
    assert!(!returning.is_finished());
    release_tx.send(()).unwrap();
    assert!(returning.wait().is_some());

    // 2. Without cancel, finish_interruptible waits for the text as before.
    let (entered_tx2, entered_rx2) = mpsc::channel();
    let (release_tx2, release_rx2) = mpsc::channel();
    let cancelled2 = Arc::new(AtomicBool::new(false));
    let transcription2 = Transcription::new(
      BlockedCloud {
        entered: Some(entered_tx2),
        release: release_rx2,
      },
      Destination::Cloud,
      false,
    );
    let mut live2 = Live::start(transcription2, MODEL_SAMPLE_RATE, cancelled2).unwrap();
    live2.send(speech(0, SECOND));
    let mut released = false;
    let outcome2 = live2.finish_interruptible_with(move || {
      if !released && entered_rx2.try_recv().is_ok() {
        release_tx2.send(()).unwrap();
        released = true;
      }
      thread::yield_now();
    });
    match outcome2 {
      FinishRun::Done(Ended::Text(text), _, _) => assert_eq!(text, "after release"),
      _ => panic!("expected Done(Text) when not cancelled"),
    }
  }

  #[test]
  fn cross_resume_keeps_pre_resume_gap_when_first_post_resume_is_also_a_gap() {
    let mut transcription = Transcription::new(
      Scripted::new([Some("before middle after")]),
      Destination::Local,
      true,
    );
    transcription.record_chunk(0, &speech(0, SECOND), "", false);
    transcription.resume(1);
    transcription.record_chunk(1, &speech(1, SECOND), "", false);
    transcription.record_chunk(2, &speech(2, SECOND), "after", false);
    assert_eq!(transcription.texts.joined(), "before middle after");
    assert_eq!(
      transcription.transcriber.local_lengths,
      vec![3 * SECOND],
      "pre-resume gap + post-resume gap + post-resume text must all be decoded together"
    );
  }

  #[test]
  fn post_resume_gap_after_cross_resume_repair_leaves_out_pre_resume_span() {
    let mut transcription = Transcription::new(
      Scripted::new([Some("before first"), Some("middle second")]),
      Destination::Local,
      true,
    );
    transcription.record_chunk(0, &speech(0, SECOND), "", false);
    transcription.resume(1);
    transcription.record_chunk(1, &speech(1, SECOND), "first", false);
    assert_eq!(transcription.texts.joined(), "before first");
    // Next stretch is a gap; stretch 3 arrives with text and repairs on the
    // post-resume side without pulling pre-resume text back in.
    transcription.record_chunk(2, &speech(2, SECOND), "", false);
    transcription.record_chunk(3, &speech(3, SECOND), "second", false);
    assert_eq!(transcription.texts.joined(), "before first middle second");
  }

  #[test]
  fn retry_after_zero_pauses_at_least_one_second_and_leaves_slots_free() {
    struct AlwaysRefusedZero {
      budget: CloudBudget,
      attempts: usize,
    }

    impl Transcribe for AlwaysRefusedZero {
      fn cloud(&mut self, _samples: &[f32]) -> CloudOutcome {
        self.attempts += 1;
        self.budget.note_retry_after(Duration::ZERO);
        CloudOutcome::Busy
      }

      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        Some("local fallback".to_string())
      }
    }

    let now = Arc::new(std::sync::Mutex::new(Duration::ZERO));
    let budget = CloudBudget::with_clock({
      let now = Arc::clone(&now);
      move || *now.lock().unwrap()
    });
    let mut transcription = Transcription::new(
      AlwaysRefusedZero {
        budget: budget.clone(),
        attempts: 0,
      },
      Destination::Cloud,
      true,
    )
    .with_budget(budget.clone())
    .with_sleep({
      let now = Arc::clone(&now);
      move |step| *now.lock().unwrap() += step
    });
    transcription.add(0, speech(0, SECOND), Speech::Sustained);
    let (result, transcriber) = transcription.finish();
    assert_eq!(result, Ok("local fallback".to_string()));
    // `Retry-After: 0` clamps to 1 s in CloudBudget: attempts at 0, 1, 2, 3, 4 s,
    // then local fallback at 5 s without a 6th request, leaving 25 of 30 slots free.
    assert_eq!(transcriber.attempts, 5);
    assert_eq!(*now.lock().unwrap(), LOCAL_FALLBACK_MAX_WAIT);
    // Advance past the last attempt's 1 s Retry-After: slots remain free.
    *now.lock().unwrap() += Duration::from_secs(1);
    assert!(
      budget.try_take(0),
      "slots must remain free in the 30-slot window after Retry-After: 0 refusals"
    );
  }

  #[test]
  fn upload_final_shares_deadline_with_cloud_within() {
    struct SpendWaitCloud {
      budget: CloudBudget,
      now: Arc<std::sync::Mutex<Duration>>,
      seen_limit: Option<Duration>,
    }

    impl Transcribe for SpendWaitCloud {
      fn cloud(&mut self, _samples: &[f32]) -> CloudOutcome {
        panic!("expected cloud_within to be called");
      }

      fn cloud_within(
        &mut self,
        _samples: &[f32],
        limit: Option<Duration>,
      ) -> CloudOutcome {
        self.seen_limit = limit;
        if let Some(spend) = limit {
          *self.now.lock().unwrap() += spend;
        }
        self.budget.note_retry_after(Duration::from_secs(5));
        CloudOutcome::Busy
      }

      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        Some("local".to_string())
      }
    }

    let now = Arc::new(std::sync::Mutex::new(Duration::ZERO));
    let budget = CloudBudget::with_clock({
      let now = Arc::clone(&now);
      move || *now.lock().unwrap()
    });
    // Delay the first slot by 3 s so only 2 s of the 5 s local-fallback wait remain.
    budget.note_retry_after(Duration::from_secs(3));
    let mut transcription = Transcription::new(
      SpendWaitCloud {
        budget: budget.clone(),
        now: Arc::clone(&now),
        seen_limit: None,
      },
      Destination::Cloud,
      true,
    )
    .with_budget(budget)
    .with_sleep({
      let now = Arc::clone(&now);
      move |step| *now.lock().unwrap() += step
    });
    transcription.add(0, speech(0, SECOND), Speech::Sustained);
    let (result, transcriber) = transcription.finish();
    assert_eq!(result, Ok("local".to_string()));
    assert_eq!(
      transcriber.seen_limit,
      Some(Duration::from_secs(2)),
      "cloud_within must receive only the remaining 2 s of the 5 s local-fallback deadline"
    );
    assert_eq!(
      *now.lock().unwrap(),
      LOCAL_FALLBACK_MAX_WAIT,
      "total time across upload_final and cloud_within must never exceed 5 s"
    );
  }

  #[test]
  fn passing_failures_grow_pauses_keep_audio_and_end_after_sixty_second_stall() {
    struct AlwaysAway {
      at: Vec<Duration>,
      clock: Arc<Mutex<Duration>>,
    }
    impl Transcribe for AlwaysAway {
      fn cloud(&mut self, _samples: &[f32]) -> CloudOutcome {
        self.at.push(*self.clock.lock().unwrap());
        CloudOutcome::Away
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        panic!("cloud-only dictation")
      }
    }

    let now = Arc::new(Mutex::new(Duration::ZERO));
    let budget = CloudBudget::with_clock({
      let now = Arc::clone(&now);
      move || *now.lock().unwrap()
    });
    let mut transcription = Transcription::new(
      AlwaysAway {
        at: Vec::new(),
        clock: Arc::clone(&now),
      },
      Destination::Cloud,
      false,
    )
    .with_budget(budget);

    // First stretch fails transiently at t = 0 s; recording continues and keeps audio.
    transcription.add(0, long(1), Speech::Sustained);
    transcription.upload_due();
    assert!(
      !transcription.cloud_failed_permanently(),
      "a single AWAY failure must not end the recording"
    );
    assert_eq!(transcription.transcriber.at, vec![Duration::ZERO]);

    // Advance second by second up to 60 s: pauses are 1, 2, 4, 8, then every 8 s,
    // and at 60 s without one OK the stall becomes final.
    for sec in 1..=60u64 {
      *now.lock().unwrap() = Duration::from_secs(sec);
      transcription.upload_due();
    }
    assert!(
      transcription.cloud_failed_permanently(),
      "after 60 s without one OK, the failure must count as final"
    );
    assert_eq!(
      transcription.transcriber.at,
      vec![
        Duration::from_secs(0),
        Duration::from_secs(1),
        Duration::from_secs(3),
        Duration::from_secs(7),
        Duration::from_secs(15),
        Duration::from_secs(23),
        Duration::from_secs(31),
        Duration::from_secs(39),
        Duration::from_secs(47),
        Duration::from_secs(55),
      ]
    );
  }

  #[test]
  fn passing_failure_recovery_keeps_audio_and_resets_stall_timer() {
    struct FlakyThenOk {
      replies: VecDeque<CloudOutcome>,
    }
    impl Transcribe for FlakyThenOk {
      fn cloud(&mut self, _samples: &[f32]) -> CloudOutcome {
        self
          .replies
          .pop_front()
          .unwrap_or(CloudOutcome::Text("ok".into()))
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        panic!("cloud-only dictation")
      }
    }

    let now = Arc::new(Mutex::new(Duration::ZERO));
    let budget = CloudBudget::with_clock({
      let now = Arc::clone(&now);
      move || *now.lock().unwrap()
    });
    let mut transcription = Transcription::new(
      FlakyThenOk {
        replies: VecDeque::from([
          CloudOutcome::Away,
          CloudOutcome::Text("first".into()),
          CloudOutcome::Away,
          CloudOutcome::Text("second".into()),
        ]),
      },
      Destination::Cloud,
      false,
    )
    .with_budget(budget);

    transcription.add(0, long(1), Speech::Sustained);
    transcription.upload_due();
    assert!(!transcription.cloud_failed_permanently());
    // After 1 s backoff, retry succeeds and resets stall timer.
    *now.lock().unwrap() = Duration::from_secs(1);
    transcription.upload_due();
    assert!(!transcription.cloud_failed_permanently());

    // 70 s later, another AWAY failure starts a fresh 60 s stall window and recovers.
    *now.lock().unwrap() = Duration::from_secs(71);
    transcription.add(1, long(2), Speech::Sustained);
    transcription.upload_due();
    assert!(!transcription.cloud_failed_permanently());
    *now.lock().unwrap() = Duration::from_secs(72);
    transcription.upload_due();
    assert!(!transcription.cloud_failed_permanently());

    let (result, _) = transcription.finish();
    assert_eq!(result, Ok("first second".to_string()));
  }

  #[test]
  fn second_dictation_after_away_failure_inherits_no_pause() {
    let now = Arc::new(Mutex::new(Duration::ZERO));
    let budget = CloudBudget::with_clock({
      let now = Arc::clone(&now);
      move || *now.lock().unwrap()
    });
    struct AlwaysAway;
    impl Transcribe for AlwaysAway {
      fn cloud(&mut self, _samples: &[f32]) -> CloudOutcome {
        CloudOutcome::Away
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        panic!("cloud-only")
      }
    }
    let mut first = Transcription::new(AlwaysAway, Destination::Cloud, false)
      .with_budget(budget.clone());
    first.add(0, long(1), Speech::Sustained);
    first.upload_due();
    // Advance through 4 AWAY failures (0, 1, 3, 7 s -> 8 s per-dictation pause active).
    for sec in 1..=7u64 {
      *now.lock().unwrap() = Duration::from_secs(sec);
      first.upload_due();
    }
    // Abandon first dictation right when its 8 s AWAY pause starts.
    let _ = first.discard();

    // Second dictation starts immediately at t = 7 s on the same shared budget.
    let slept = Arc::new(Mutex::new(Duration::ZERO));
    struct OkCloud;
    impl Transcribe for OkCloud {
      fn cloud(&mut self, _samples: &[f32]) -> CloudOutcome {
        CloudOutcome::Text("recovered".into())
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        panic!("cloud-only")
      }
    }
    let mut second = Transcription::new(OkCloud, Destination::Cloud, false)
      .with_budget(budget)
      .with_sleep({
        let slept = Arc::clone(&slept);
        let now = Arc::clone(&now);
        move |step| {
          *slept.lock().unwrap() += step;
          *now.lock().unwrap() += step;
        }
      });
    second.add(0, speech(0, SECOND), Speech::Sustained);
    let (result, _, tally) = second.finish_tallied();
    assert_eq!(result, Ok("recovered".to_string()));
    assert_eq!(tally.requests, 1);
    assert_eq!(
      *slept.lock().unwrap(),
      Duration::ZERO,
      "second dictation must not inherit any AWAY pause from the first"
    );
  }

  #[test]
  fn unready_cloud_session_takes_no_slot() {
    let budget = CloudBudget::with_clock(|| Duration::ZERO);
    struct UnreadyCloud {
      calls: usize,
    }
    impl Transcribe for UnreadyCloud {
      fn cloud(&mut self, _samples: &[f32]) -> CloudOutcome {
        self.calls += 1;
        CloudOutcome::No
      }
      fn cloud_ready(&self) -> bool {
        false
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        Some("local".into())
      }
    }
    let mut t = Transcription::new(UnreadyCloud { calls: 0 }, Destination::Cloud, true)
      .with_budget(budget.clone());
    t.add(0, speech(0, SECOND), Speech::Sustained);
    let (result, tr, tally) = t.finish_tallied();
    assert_eq!(result, Ok("local".to_string()));
    assert_eq!(tr.calls, 0);
    assert_eq!(tally.requests, 0);
    assert_eq!(budget.lock().sent.len(), 0);
  }

  #[test]
  fn cloud_rule_generated_table_covers_every_case() {
    use crate::dictation_cloud::{
      AWAY, BUSY, CloudError, CloudSessionCore, FAILURE, TIMED_OUT,
    };

    fn wav_audio_duration(wav_bytes: &[u8]) -> Duration {
      let samples = wav_bytes.len().saturating_sub(44) / 2;
      Duration::from_millis((samples as u64 * 1000) / u64::from(MODEL_SAMPLE_RATE))
    }

    fn answer_cost(wav_bytes: &[u8]) -> Duration {
      let audio_ms = wav_audio_duration(wav_bytes).as_millis() as u64;
      Duration::from_millis(audio_ms.div_ceil(30).max(100))
    }

    struct TestClockState {
      now: Duration,
      waiting_until: Option<Duration>,
      idle: bool,
      woken: bool,
      closed: bool,
    }

    #[derive(Clone)]
    struct TestClock {
      inner: Arc<(Mutex<TestClockState>, std::sync::Condvar)>,
    }

    impl TestClock {
      fn new() -> Self {
        Self {
          inner: Arc::new((
            Mutex::new(TestClockState {
              now: Duration::ZERO,
              waiting_until: None,
              idle: false,
              woken: false,
              closed: false,
            }),
            std::sync::Condvar::new(),
          )),
        }
      }

      fn now(&self) -> Duration {
        self.inner.0.lock().unwrap().now
      }

      fn advance(&self, delta: Duration) {
        let mut st = self.inner.0.lock().unwrap();
        st.now += delta;
        drop(st);
        self.inner.1.notify_all();
      }

      fn advance_to_at_least(&self, at: Duration) {
        let mut st = self.inner.0.lock().unwrap();
        if at > st.now {
          st.now = at;
          drop(st);
          self.inner.1.notify_all();
        }
      }

      fn wake(&self) {
        let mut st = self.inner.0.lock().unwrap();
        st.woken = true;
        drop(st);
        self.inner.1.notify_all();
      }

      fn close(&self) {
        let mut st = self.inner.0.lock().unwrap();
        st.closed = true;
        drop(st);
        self.inner.1.notify_all();
      }

      /// Waits until `Live::start` is parked in a timed wait, then advances the
      /// clock by `delta` and closes the input wait atomically so recording
      /// ends directly without an intermediate `upload_due` look at the clock.
      fn jump_and_close(&self, delta: Duration) {
        let mut st = self.inner.0.lock().unwrap();
        while st.waiting_until.is_none() {
          st = self.inner.1.wait(st).unwrap();
        }
        st.now += delta;
        st.closed = true;
        drop(st);
        self.inner.1.notify_all();
      }

      fn wait_input(
        &self,
        rx: &Receiver<Input>,
        wait: Option<Duration>,
      ) -> Result<Input, mpsc::RecvTimeoutError> {
        let target = wait.map(|w| self.now() + w);
        loop {
          match rx.try_recv() {
            Ok(input) => return Ok(input),
            Err(mpsc::TryRecvError::Disconnected) => {
              return Err(mpsc::RecvTimeoutError::Disconnected);
            }
            Err(mpsc::TryRecvError::Empty) => {}
          }
          let mut st = self.inner.0.lock().unwrap();
          if let Some(t) = target
            && st.now >= t
          {
            return Err(mpsc::RecvTimeoutError::Timeout);
          }
          if st.closed {
            drop(st);
            return rx
              .recv()
              .map_err(|_disconnected| mpsc::RecvTimeoutError::Disconnected);
          }
          st.waiting_until = target;
          st.idle = target.is_none();
          self.inner.1.notify_all();
          while !st.woken && !st.closed && target.is_none_or(|t| st.now < t) {
            st = self.inner.1.wait(st).unwrap();
          }
          st.waiting_until = None;
          st.idle = false;
          let woken = std::mem::take(&mut st.woken);
          if st.closed {
            drop(st);
            return rx
              .recv()
              .map_err(|_disconnected| mpsc::RecvTimeoutError::Disconnected);
          }
          if let Some(t) = target
            && st.now >= t
            && !woken
          {
            return Err(mpsc::RecvTimeoutError::Timeout);
          }
        }
      }

      /// Drives `Live::start`'s real timed wakes up to `target`, returning as
      /// soon as `Live::start` parks idle (no timer) or no wake remains at/before `target`.
      fn drive_until(&self, target: Duration, stop_when: impl Fn() -> bool) {
        loop {
          if stop_when() {
            return;
          }
          let mut st = self.inner.0.lock().unwrap();
          while st.waiting_until.is_none() && !st.idle && !stop_when() {
            st = self.inner.1.wait(st).unwrap();
          }
          if stop_when() || st.idle {
            return;
          }
          let Some(wake_at) = st.waiting_until else {
            return;
          };
          if wake_at > target {
            st.now = st.now.max(target);
            drop(st);
            self.inner.1.notify_all();
            return;
          }
          st.now = wake_at;
          st.waiting_until = None;
          drop(st);
          self.inner.1.notify_all();
        }
      }
    }

    #[derive(Clone, Copy)]
    enum Kind {
      Ok,
      Busy,
      Away,
      No,
      Hang30s,
      AwayThenOk,
      BusyThenNo,
    }
    impl Kind {
      const fn name(self) -> &'static str {
        match self {
          Self::Ok => "OK",
          Self::Busy => "BUSY(2s)",
          Self::Away => "AWAY",
          Self::No => "NO",
          Self::Hang30s => "HANG(30s)",
          Self::AwayThenOk => "AWAY->OK",
          Self::BusyThenNo => "BUSY->NO",
        }
      }
    }
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Phase {
      During,
      After,
    }
    impl Phase {
      const fn name(self) -> &'static str {
        match self {
          Self::During => "during",
          Self::After => "after",
        }
      }
    }

    struct RealPathCloud<H> {
      core: CloudSessionCore,
      clock: Arc<Mutex<Duration>>,
      http: H,
      http_calls: usize,
      local_calls: usize,
      waiting_events: Vec<bool>,
    }

    impl<H> Transcribe for RealPathCloud<H>
    where
      H: FnMut(&[u8], Duration) -> Result<String, String> + Send,
    {
      fn cloud(&mut self, samples: &[f32]) -> CloudOutcome {
        self.cloud_within(samples, None)
      }

      fn cloud_within(
        &mut self,
        samples: &[f32],
        limit: Option<Duration>,
      ) -> CloudOutcome {
        let clock = Arc::clone(&self.clock);
        let http = &mut self.http;
        let http_calls = &mut self.http_calls;
        let result = self.core.transcribe_with(
          samples,
          limit,
          |wav_bytes, timeout| {
            *http_calls += 1;
            (http)(wav_bytes, timeout)
          },
          |step| *clock.lock().unwrap() += step,
        );
        match result {
          Ok(text) => CloudOutcome::Text(text),
          Err(CloudError::Busy) => CloudOutcome::Busy,
          Err(CloudError::Away) => CloudOutcome::Away,
          Err(CloudError::No(_)) => CloudOutcome::No,
        }
      }

      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        self.local_calls += 1;
        Some(if self.local_calls == 1 {
          "L1".into()
        } else {
          "L2".into()
        })
      }

      fn cloud_waiting(&mut self, waiting: bool) {
        self.waiting_events.push(waiting);
      }
    }

    let kinds = [
      Kind::Ok,
      Kind::Busy,
      Kind::Away,
      Kind::No,
      Kind::Hang30s,
      Kind::AwayThenOk,
      Kind::BusyThenNo,
    ];
    let mut rows = Vec::new();
    rows.push(format!(
      "{:<28} {:<5} {:<7} {:<6} | {:<10} {:>6} {:>4} {:>5} | {}",
      "scenario", "local", "phase", "cancel", "ended", "time", "reqs", "slots", "words"
    ));
    let mut failures = Vec::new();

    for &kind in &kinds {
      for local in [true, false] {
        for phase in [Phase::During, Phase::After] {
          for cancel in [false, true] {
            let now = Arc::new(Mutex::new(Duration::ZERO));
            let budget = CloudBudget::with_clock({
              let now = Arc::clone(&now);
              move || *now.lock().unwrap()
            });
            let cancelled = Arc::new(AtomicBool::new(false));
            let mut cloud_ok_count = 0usize;
            let mut phase2_calls = 0usize;
            let http_clock = Arc::clone(&now);
            let http_budget = budget.clone();
            let http_cancelled = Arc::clone(&cancelled);
            let cloud = RealPathCloud {
              core: CloudSessionCore::new(budget.clone(), Arc::clone(&cancelled)),
              clock: Arc::clone(&now),
              http_calls: 0,
              local_calls: 0,
              waiting_events: Vec::new(),
              http: move |wav_bytes: &[u8], timeout: Duration| {
                let cost = answer_cost(wav_bytes);
                if cloud_ok_count == 0 {
                  cloud_ok_count += 1;
                  *http_clock.lock().unwrap() += cost.min(timeout);
                  return Ok("one".into());
                }
                phase2_calls += 1;
                let call = phase2_calls;
                if cancel {
                  http_cancelled.store(true, Ordering::SeqCst);
                  *http_clock.lock().unwrap() +=
                    Duration::from_millis(100).min(timeout);
                  return Err(FAILURE.to_string());
                }
                match kind {
                  Kind::Ok => {
                    *http_clock.lock().unwrap() += cost.min(timeout);
                    Ok("two".into())
                  }
                  Kind::Busy => {
                    *http_clock.lock().unwrap() +=
                      Duration::from_millis(100).min(timeout);
                    http_budget.note_retry_after(Duration::from_secs(2));
                    Err(BUSY.to_string())
                  }
                  Kind::Away => {
                    *http_clock.lock().unwrap() +=
                      Duration::from_millis(100).min(timeout);
                    Err(AWAY.to_string())
                  }
                  Kind::No => {
                    *http_clock.lock().unwrap() +=
                      Duration::from_millis(100).min(timeout);
                    Err(FAILURE.to_string())
                  }
                  Kind::Hang30s => {
                    let hang = Duration::from_secs(30);
                    *http_clock.lock().unwrap() += hang.min(timeout);
                    Err(TIMED_OUT.to_string())
                  }
                  Kind::AwayThenOk => {
                    if call == 1 {
                      *http_clock.lock().unwrap() +=
                        Duration::from_millis(100).min(timeout);
                      Err(AWAY.to_string())
                    } else {
                      *http_clock.lock().unwrap() += cost.min(timeout);
                      Ok("two".into())
                    }
                  }
                  Kind::BusyThenNo => {
                    *http_clock.lock().unwrap() +=
                      Duration::from_millis(100).min(timeout);
                    if call == 1 {
                      http_budget.note_retry_after(Duration::from_secs(2));
                      Err(BUSY.to_string())
                    } else {
                      Err(FAILURE.to_string())
                    }
                  }
                }
              },
            };

            let transcription = Transcription::new(cloud, Destination::Cloud, local)
              .with_budget(budget.clone())
              .with_cancelled(Arc::clone(&cancelled))
              .with_sleep({
                let now = Arc::clone(&now);
                move |step| *now.lock().unwrap() += step
              });
            let mut live =
              Live::start(transcription, MODEL_SAMPLE_RATE, Arc::clone(&cancelled))
                .expect("start live thread");

            // Stretch 0 succeeds on cloud ("one") at t = 0 s.
            live.send(speech(0, 3 * SECOND));
            live.sync();

            // Stretch 1 triggers the tested answer either during recording or after.
            if phase == Phase::During {
              live.send(speech(1, 5 * SECOND));
              live.sync();
              if !cancel && matches!(kind, Kind::AwayThenOk | Kind::BusyThenNo) {
                *now.lock().unwrap() += Duration::from_secs(2);
                live.send(Vec::new());
                live.sync();
              }
            } else {
              // Queue 2 s (below UPLOAD_MILLIS=5 s) so it uploads only at finish.
              live.send(speech(1, 2 * SECOND));
              live.sync();
            }

            let finish_start = *now.lock().unwrap();
            let (ended, tr, tally) = live.finish_tallied().expect("finish live thread");
            let total_time = *now.lock().unwrap();
            let finish_time = total_time.saturating_sub(finish_start);
            let slots = budget.lock().sent.len();
            let (ended_label, words) = match &ended {
              Ended::Cancelled => ("Cancelled", String::new()),
              Ended::Text(text) if tally.fell_back => ("Local", text.clone()),
              Ended::Text(text) => ("Text", text.clone()),
              Ended::Partial { text, .. } => ("Partial", text.clone()),
              Ended::Failed(f) => ("Failed", format!("Err({f:?})")),
            };
            let row = format!(
              "{:<28} {:<5} {:<7} {:<6} | {:<10} {:>5}s {:>4} {:>5} | {}",
              kind.name(),
              local,
              phase.name(),
              cancel,
              ended_label,
              total_time.as_secs(),
              tr.http_calls,
              slots,
              words
            );
            rows.push(row.clone());

            if slots > tr.http_calls {
              failures
                .push(format!("slots ({slots}) > reqs ({}): {row}", tr.http_calls));
            }
            if cancel {
              if ended_label != "Cancelled" {
                failures.push(format!("cancel did not end Cancelled: {row}"));
              }
              if finish_time > Duration::from_millis(200) {
                failures.push(format!("cancel waited {finish_time:?}: {row}"));
              }
              continue;
            }
            match (kind, local) {
              (Kind::Ok, _) => {
                if words != "one two"
                  || ended_label != "Text"
                  || total_time == Duration::ZERO
                  || tr.http_calls != 2
                {
                  failures.push(format!("OK mismatch: {row}"));
                }
              }
              (Kind::No, true) | (Kind::Away, true) => {
                if words != "L1 L2"
                  || ended_label != "Local"
                  || finish_time > Duration::from_millis(200)
                  || tr.http_calls != 2
                {
                  failures.push(format!("immediate local fallback mismatch: {row}"));
                }
              }
              (Kind::No, false) => {
                if words != "one"
                  || ended_label != "Partial"
                  || finish_time > Duration::from_millis(200)
                  || tr.http_calls != 2
                {
                  failures.push(format!("immediate NO partial mismatch: {row}"));
                }
              }
              (Kind::Busy, true) => {
                // Rule (CAN WAIT 3): 5 s starts at the first BUSY after end,
                // or at end if already BUSY; never fires an extra attempt past 5 s.
                if words != "L1 L2"
                  || ended_label != "Local"
                  || finish_time > LOCAL_FALLBACK_MAX_WAIT + Duration::from_millis(200)
                  || tr.http_calls > 4
                {
                  failures.push(format!(
                    "BUSY+local 5s fallback mismatch (finish={finish_time:?}): {row}"
                  ));
                }
              }
              (Kind::Busy, false) => {
                if words != "one"
                  || ended_label != "Partial"
                  || finish_time < CLOUD_WINDOW - Duration::from_secs(2)
                  || finish_time > CLOUD_WINDOW + Duration::from_millis(200)
                  || tr.http_calls > 30
                {
                  failures.push(format!(
                    "BUSY+cloud-only 60s partial mismatch (finish={finish_time:?}): {row}"
                  ));
                }
              }
              (Kind::Away, false) => {
                if words != "one"
                  || ended_label != "Partial"
                  || total_time < CLOUD_STALL_LIMIT
                  || total_time > CLOUD_STALL_LIMIT + Duration::from_secs(1)
                {
                  failures.push(format!(
                    "AWAY+cloud-only 60s stall mismatch (total={total_time:?}): {row}"
                  ));
                }
              }
              (Kind::Hang30s, true) => {
                // Rule (CAN WAIT 3): healthy first upload keeps normal 30 s CHUNK_TIMEOUT,
                // then falls back at once on AWAY.
                if words != "L1 L2"
                  || ended_label != "Local"
                  || total_time < Duration::from_secs(30)
                  || total_time > Duration::from_secs(31)
                  || tr.http_calls != 2
                {
                  failures
                    .push(format!("HANG+local mismatch (total={total_time:?}): {row}"));
                }
              }
              (Kind::Hang30s, false) => {
                if words != "one"
                  || ended_label != "Partial"
                  || total_time < CLOUD_STALL_LIMIT
                  || total_time > CLOUD_STALL_LIMIT + Duration::from_secs(1)
                  || tr.http_calls != 3
                {
                  failures.push(format!(
                    "HANG+cloud-only 60s cap mismatch (total={total_time:?}): {row}"
                  ));
                }
              }
              (Kind::AwayThenOk, true) => {
                if words != "L1 L2" || ended_label != "Local" || tr.http_calls != 2 {
                  failures.push(format!("AWAY->OK+local mismatch: {row}"));
                }
              }
              (Kind::AwayThenOk, false) => {
                if words != "one two" || ended_label != "Text" || tr.http_calls != 3 {
                  failures.push(format!("AWAY->OK+cloud-only mismatch: {row}"));
                }
              }
              (Kind::BusyThenNo, true) => {
                if words != "L1 L2"
                  || ended_label != "Local"
                  || tr.http_calls != 3
                  || total_time < Duration::from_secs(2)
                  || total_time > Duration::from_secs(4)
                {
                  failures.push(format!("BUSY->NO+local mismatch: {row}"));
                }
              }
              (Kind::BusyThenNo, false) => {
                if words != "one"
                  || ended_label != "Partial"
                  || tr.http_calls != 3
                  || total_time < Duration::from_secs(2)
                  || total_time > Duration::from_secs(4)
                {
                  failures.push(format!("BUSY->NO+cloud-only mismatch: {row}"));
                }
              }
            }
          }
        }
      }
    }

    // Row: a last upload of 6 s with a local model (CAN WAIT 3).
    {
      let now = Arc::new(Mutex::new(Duration::ZERO));
      let budget = CloudBudget::with_clock({
        let now = Arc::clone(&now);
        move || *now.lock().unwrap()
      });
      let cancelled = Arc::new(AtomicBool::new(false));
      let http_clock = Arc::clone(&now);
      let mut call = 0usize;
      let cloud = RealPathCloud {
        core: CloudSessionCore::new(budget.clone(), Arc::clone(&cancelled)),
        clock: Arc::clone(&now),
        http_calls: 0,
        local_calls: 0,
        waiting_events: Vec::new(),
        http: move |wav_bytes: &[u8], timeout: Duration| {
          call += 1;
          if call == 1 {
            *http_clock.lock().unwrap() += answer_cost(wav_bytes).min(timeout);
            return Ok("one".into());
          }
          let slow = Duration::from_secs(6);
          if slow > timeout {
            *http_clock.lock().unwrap() += timeout;
            return Err(TIMED_OUT.to_string());
          }
          *http_clock.lock().unwrap() += slow;
          Ok("slow_ok".into())
        },
      };
      let transcription = Transcription::new(cloud, Destination::Cloud, true)
        .with_budget(budget.clone())
        .with_cancelled(Arc::clone(&cancelled))
        .with_sleep({
          let now = Arc::clone(&now);
          move |step| *now.lock().unwrap() += step
        });
      let mut live =
        Live::start(transcription, MODEL_SAMPLE_RATE, cancelled).expect("start live");
      live.send(speech(0, 3 * SECOND));
      live.sync();
      live.send(speech(1, 2 * SECOND));
      live.sync();
      let (ended, tr, tally) = live.finish_tallied().expect("finish live");
      let total_time = *now.lock().unwrap();
      let (ended_label, words) = match &ended {
        Ended::Text(t) if tally.fell_back => ("Local", t.clone()),
        Ended::Text(t) => ("Text", t.clone()),
        _ => ("Other", format!("{ended:?}")),
      };
      let row = format!(
        "{:<28} {:<5} {:<7} {:<6} | {:<10} {:>5}s {:>4} {:>5} | {}",
        "LAST_UPLOAD(6s)",
        true,
        "after",
        false,
        ended_label,
        total_time.as_secs(),
        tr.http_calls,
        budget.lock().sent.len(),
        words
      );
      rows.push(row.clone());
      if ended_label != "Text" || words != "one slow_ok" || tr.http_calls != 2 {
        failures.push(format!("6s last upload with local model failed: {row}"));
      }
    }

    // Row: 3 minutes of audio with OK, then 90 s BUSY, then OK (during and across end).
    for across_end in [false, true] {
      let now = Arc::new(Mutex::new(Duration::ZERO));
      let budget = CloudBudget::with_clock({
        let now = Arc::clone(&now);
        move || *now.lock().unwrap()
      });
      let cancelled = Arc::new(AtomicBool::new(false));
      let (busy_start, busy_end) = if across_end {
        (Duration::from_secs(135), Duration::from_secs(225))
      } else {
        (Duration::from_secs(60), Duration::from_secs(150))
      };
      let http_clock = Arc::clone(&now);
      let http_budget = budget.clone();
      let mut ok_n = 0usize;
      let max_piece_ms = Arc::new(Mutex::new(0u64));
      let max_piece_ref = Arc::clone(&max_piece_ms);
      let cloud = RealPathCloud {
        core: CloudSessionCore::new(budget.clone(), Arc::clone(&cancelled)),
        clock: Arc::clone(&now),
        http_calls: 0,
        local_calls: 0,
        waiting_events: Vec::new(),
        http: move |wav_bytes: &[u8], timeout: Duration| {
          let t = *http_clock.lock().unwrap();
          if t >= busy_start && t < busy_end {
            *http_clock.lock().unwrap() += Duration::from_millis(100).min(timeout);
            http_budget.note_retry_after(Duration::from_secs(5));
            return Err(BUSY.to_string());
          }
          let dur = wav_audio_duration(wav_bytes);
          {
            let mut m = max_piece_ref.lock().unwrap();
            *m = (*m).max(dur.as_millis() as u64);
          }
          let cost = answer_cost(wav_bytes);
          if cost > timeout {
            *http_clock.lock().unwrap() += timeout;
            return Err(TIMED_OUT.to_string());
          }
          *http_clock.lock().unwrap() += cost;
          ok_n += 1;
          Ok(format!("ok{}:{}ms", ok_n, dur.as_millis()))
        },
      };
      let transcription = Transcription::new(cloud, Destination::Cloud, false)
        .with_budget(budget.clone())
        .with_cancelled(Arc::clone(&cancelled))
        .with_sleep({
          let now = Arc::clone(&now);
          move |step| *now.lock().unwrap() += step
        });
      let mut live =
        Live::start(transcription, MODEL_SAMPLE_RATE, cancelled).expect("start live");
      for i in 0..36usize {
        {
          let mut g = now.lock().unwrap();
          *g = (*g).max(Duration::from_secs((i as u64) * 5));
        }
        live.send(speech(i, 5 * SECOND));
        live.sync();
      }
      {
        let mut g = now.lock().unwrap();
        *g = (*g).max(Duration::from_secs(180));
      }
      let (ended, tr, tally) = live.finish_tallied().expect("finish live");
      let total_time = *now.lock().unwrap();
      let words = match &ended {
        Ended::Text(t) | Ended::Partial { text: t, .. } => t.clone(),
        _ => String::new(),
      };
      let accounted_ms: u64 = words
        .split_whitespace()
        .filter_map(|tok| {
          tok
            .split(':')
            .nth(1)?
            .strip_suffix("ms")?
            .parse::<u64>()
            .ok()
        })
        .sum();
      let label = if across_end {
        "3m+90sBUSY->OK(across)"
      } else {
        "3m+90sBUSY->OK(during)"
      };
      let row = format!(
        "{:<28} {:<5} {:<7} {:<6} | {:<10} {:>5}s {:>4} {:>5} | {}s/180s",
        label,
        false,
        if across_end { "across" } else { "during" },
        false,
        if matches!(ended, Ended::Text(_)) && tally.cut_short.is_none() {
          "Text"
        } else {
          "Partial"
        },
        total_time.as_secs(),
        tr.http_calls,
        budget.lock().sent.len(),
        accounted_ms / 1000
      );
      rows.push(row.clone());
      if accounted_ms != 180_000
        || tally.cut_short.is_some()
        || *max_piece_ms.lock().unwrap() > 59_000
      {
        failures.push(format!("3m+90s BUSY lost audio ({accounted_ms}ms): {row}"));
      }
    }

    // Row: 10 minutes BUSY, then OK (all words, all pieces, inside the hard end).
    {
      let now = Arc::new(Mutex::new(Duration::ZERO));
      let budget = CloudBudget::with_clock({
        let now = Arc::clone(&now);
        move || *now.lock().unwrap()
      });
      let cancelled = Arc::new(AtomicBool::new(false));
      let http_clock = Arc::clone(&now);
      let http_budget = budget.clone();
      let max_single_call_ms = Arc::new(Mutex::new(0u64));
      let max_seen = Arc::clone(&max_single_call_ms);
      let mut piece_n = 0usize;
      let cloud = RealPathCloud {
        core: CloudSessionCore::new(budget.clone(), Arc::clone(&cancelled)),
        clock: Arc::clone(&now),
        http_calls: 0,
        local_calls: 0,
        waiting_events: Vec::new(),
        http: move |wav_bytes: &[u8], timeout: Duration| {
          let t = *http_clock.lock().unwrap();
          if t < Duration::from_secs(600) {
            *http_clock.lock().unwrap() += Duration::from_millis(100).min(timeout);
            http_budget.note_retry_after(Duration::from_secs(10));
            return Err(BUSY.to_string());
          }
          let dur = wav_audio_duration(wav_bytes);
          let ms = dur.as_millis() as u64;
          {
            let mut m = max_seen.lock().unwrap();
            *m = (*m).max(ms);
          }
          let cost = answer_cost(wav_bytes);
          if cost > timeout {
            *http_clock.lock().unwrap() += timeout;
            return Err(TIMED_OUT.to_string());
          }
          *http_clock.lock().unwrap() += cost;
          piece_n += 1;
          Ok(format!("p{piece_n}:{ms}ms"))
        },
      };
      let transcription = Transcription::new(cloud, Destination::Cloud, false)
        .with_budget(budget.clone())
        .with_cancelled(Arc::clone(&cancelled))
        .with_sleep({
          let now = Arc::clone(&now);
          move |step| *now.lock().unwrap() += step
        });
      let mut live =
        Live::start(transcription, MODEL_SAMPLE_RATE, cancelled).expect("start live");
      for i in 0..120usize {
        {
          let mut g = now.lock().unwrap();
          *g = (*g).max(Duration::from_secs((i as u64) * 5));
        }
        live.send(speech(i, 5 * SECOND));
        live.sync();
      }
      {
        let mut g = now.lock().unwrap();
        *g = (*g).max(Duration::from_secs(600));
      }
      let finish_start = *now.lock().unwrap();
      let (ended, tr, tally) = live.finish_tallied().expect("finish live");
      let total_time = *now.lock().unwrap();
      let finish_time = total_time.saturating_sub(finish_start);
      let words = match &ended {
        Ended::Text(t) | Ended::Partial { text: t, .. } => t.clone(),
        _ => String::new(),
      };
      let accounted_ms: u64 = words
        .split_whitespace()
        .filter_map(|tok| {
          tok
            .split(':')
            .nth(1)?
            .strip_suffix("ms")?
            .parse::<u64>()
            .ok()
        })
        .sum();
      let pieces_ok = words.split_whitespace().count();
      let max_ms = *max_single_call_ms.lock().unwrap();
      let row = format!(
        "{:<28} {:<5} {:<7} {:<6} | {:<10} {:>5}s {:>4} {:>5} | {}s/600s ({}p, max {}s)",
        "10m_BUSY->OK",
        false,
        "across",
        false,
        if matches!(ended, Ended::Text(_)) && tally.cut_short.is_none() {
          "Text"
        } else {
          "Partial"
        },
        total_time.as_secs(),
        tr.http_calls,
        budget.lock().sent.len(),
        accounted_ms / 1000,
        pieces_ok,
        max_ms / 1000
      );
      rows.push(row.clone());
      // Hard end = 60 s + 600 s / 2 = 360 s; each piece must be <= 59 s.
      if accounted_ms != 600_000
        || !matches!(ended, Ended::Text(_))
        || tally.cut_short.is_some()
        || finish_time > Duration::from_secs(360)
        || pieces_ok < 11
        || max_ms > 59_000
      {
        failures.push(format!(
          "10m BUSY->OK mismatch ({accounted_ms}ms, max={max_ms}ms): {row}"
        ));
      }
    }

    // Row: 10 minutes of audio, the 7th piece fails twice (only 7th piece retried).
    {
      let now = Arc::new(Mutex::new(Duration::ZERO));
      let budget = CloudBudget::with_clock({
        let now = Arc::clone(&now);
        move || *now.lock().unwrap()
      });
      let cancelled = Arc::new(AtomicBool::new(false));
      let http_clock = Arc::clone(&now);
      let http_budget = budget.clone();
      let finish_calls = Arc::new(Mutex::new(0usize));
      let finish_calls_ref = Arc::clone(&finish_calls);
      let mut ok_pieces = 0usize;
      let mut seventh_fails = 0usize;
      let cloud = RealPathCloud {
        core: CloudSessionCore::new(budget.clone(), Arc::clone(&cancelled)),
        clock: Arc::clone(&now),
        http_calls: 0,
        local_calls: 0,
        waiting_events: Vec::new(),
        http: move |wav_bytes: &[u8], timeout: Duration| {
          let t = *http_clock.lock().unwrap();
          if t < Duration::from_secs(600) {
            *http_clock.lock().unwrap() += Duration::from_millis(100).min(timeout);
            http_budget.note_retry_after(Duration::from_secs(10));
            return Err(BUSY.to_string());
          }
          *finish_calls_ref.lock().unwrap() += 1;
          if ok_pieces == 6 && seventh_fails < 2 {
            seventh_fails += 1;
            *http_clock.lock().unwrap() += Duration::from_millis(100).min(timeout);
            return Err(AWAY.to_string());
          }
          let dur = wav_audio_duration(wav_bytes);
          let cost = answer_cost(wav_bytes);
          if cost > timeout {
            *http_clock.lock().unwrap() += timeout;
            return Err(TIMED_OUT.to_string());
          }
          *http_clock.lock().unwrap() += cost;
          ok_pieces += 1;
          Ok(format!("p{ok_pieces}:{}ms", dur.as_millis()))
        },
      };
      let transcription = Transcription::new(cloud, Destination::Cloud, false)
        .with_budget(budget.clone())
        .with_cancelled(Arc::clone(&cancelled))
        .with_sleep({
          let now = Arc::clone(&now);
          move |step| *now.lock().unwrap() += step
        });
      let mut live =
        Live::start(transcription, MODEL_SAMPLE_RATE, cancelled).expect("start live");
      for i in 0..120usize {
        {
          let mut g = now.lock().unwrap();
          *g = (*g).max(Duration::from_secs((i as u64) * 5));
        }
        live.send(speech(i, 5 * SECOND));
        live.sync();
      }
      {
        let mut g = now.lock().unwrap();
        *g = (*g).max(Duration::from_secs(600));
      }
      let (ended, tr, tally) = live.finish_tallied().expect("finish live");
      let total_time = *now.lock().unwrap();
      let words = match &ended {
        Ended::Text(t) | Ended::Partial { text: t, .. } => t.clone(),
        _ => String::new(),
      };
      let accounted_ms: u64 = words
        .split_whitespace()
        .filter_map(|tok| {
          tok
            .split(':')
            .nth(1)?
            .strip_suffix("ms")?
            .parse::<u64>()
            .ok()
        })
        .sum();
      let pieces_ok = words.split_whitespace().count();
      let f_calls = *finish_calls.lock().unwrap();
      let row = format!(
        "{:<28} {:<5} {:<7} {:<6} | {:<10} {:>5}s {:>4} {:>5} | {}s/600s ({}p, {}fin)",
        "10m_7th_FAILS_TWICE",
        false,
        "after",
        false,
        if matches!(ended, Ended::Text(_)) && tally.cut_short.is_none() {
          "Text"
        } else {
          "Partial"
        },
        total_time.as_secs(),
        tr.http_calls,
        budget.lock().sent.len(),
        accounted_ms / 1000,
        pieces_ok,
        f_calls
      );
      rows.push(row.clone());
      // Exactly pieces_ok + 2 retries of the 7th piece during finish (pieces 1..6 never re-uploaded).
      if accounted_ms != 600_000
        || !matches!(ended, Ended::Text(_))
        || tally.cut_short.is_some()
        || pieces_ok < 11
        || f_calls != pieces_ok + 2
      {
        failures.push(format!(
          "10m 7th-piece retry mismatch (finish_calls={f_calls}, pieces={pieces_ok}): {row}"
        ));
      }
    }

    // Rows: AWAY from 3 s on while speaking continuously for 70 s, and while silent for 70 s.
    for (label, continuous_speech) in [
      ("AWAY_3s_SPEAKING_70s", true),
      ("AWAY_3s_SILENT_70s", false),
    ] {
      let clock = TestClock::new();
      let budget = CloudBudget::with_clock({
        let clock = clock.clone();
        move || clock.now()
      });
      let cancelled = Arc::new(AtomicBool::new(false));
      let http_clock = clock.clone();
      let mut call = 0usize;
      let cloud = RealPathCloud {
        core: CloudSessionCore::new(budget.clone(), Arc::clone(&cancelled)),
        clock: Arc::new(Mutex::new(Duration::ZERO)),
        http_calls: 0,
        local_calls: 0,
        waiting_events: Vec::new(),
        http: move |wav_bytes: &[u8], timeout: Duration| {
          call += 1;
          if call == 1 {
            http_clock.advance(answer_cost(wav_bytes).min(timeout));
            return Ok("one".into());
          }
          http_clock.advance(Duration::from_millis(100).min(timeout));
          Err(AWAY.to_string())
        },
      };
      let transcription = Transcription::new(cloud, Destination::Cloud, false)
        .with_budget(budget.clone())
        .with_cancelled(Arc::clone(&cancelled))
        .with_sleep({
          let clock = clock.clone();
          move |step| clock.advance(step)
        })
        .with_wait_input(
          {
            let clock = clock.clone();
            move |rx, wait| clock.wait_input(rx, wait)
          },
          {
            let clock = clock.clone();
            move || clock.wake()
          },
        );
      let mut live =
        Live::start(transcription, MODEL_SAMPLE_RATE, cancelled).expect("start live");
      // Stretch 0 succeeds at t = 0 s.
      live.send(speech(0, 3 * SECOND));
      live.sync();
      // Stretch 1 fails with AWAY at t = 3 s.
      clock.advance_to_at_least(Duration::from_secs(3));
      live.send(speech(1, 5 * SECOND));
      live.sync();
      // Drive Live::start's real timed wakes from t = 3 s to t = 73 s.
      if continuous_speech {
        // Person speaks without a pause: segmenter cuts a 59 s stretch at t = 62 s.
        clock.drive_until(Duration::from_secs(62), || live.cloud_failed());
        if !live.cloud_failed() {
          live.send(speech(2, 59 * SECOND));
          live.sync();
          clock.drive_until(Duration::from_secs(73), || live.cloud_failed());
        }
      } else {
        // Person is silent: zero stretches arrive for 70 s.
        clock.drive_until(Duration::from_secs(73), || live.cloud_failed());
      }
      let self_ended_at = live.cloud_failed().then(|| clock.now());
      clock.close();
      let (ended, tr, _tally) = live.finish_tallied().expect("finish live");
      let total_time = clock.now();
      let (ended_label, words) = match &ended {
        Ended::Partial { text, .. } => ("Partial", text.clone()),
        Ended::Text(t) => ("Text", t.clone()),
        Ended::Failed(f) => ("Failed", format!("Err({f:?})")),
        Ended::Cancelled => ("Cancelled", String::new()),
      };
      let row = format!(
        "{:<28} {:<5} {:<7} {:<6} | {:<10} {:>5}s {:>4} {:>5} | self_end={:?} {}",
        label,
        false,
        "during",
        false,
        ended_label,
        total_time.as_secs(),
        tr.http_calls,
        budget.lock().sent.len(),
        self_ended_at.map(|d| d.as_secs()),
        words
      );
      rows.push(row.clone());
      if self_ended_at.is_none()
        || self_ended_at.unwrap() < Duration::from_secs(63)
        || self_ended_at.unwrap() > Duration::from_secs(64)
        || ended_label != "Partial"
        || words != "one"
      {
        failures.push(format!(
          "{label} did not self-end at 63 s without new stretches: {row}"
        ));
      }
    }

    // Row: Clock jump of 2 hours while waiting, during and after recording, then OK and then AWAY.
    for phase in [Phase::During, Phase::After] {
      for recover_ok in [true, false] {
        let now = Arc::new(Mutex::new(Duration::ZERO));
        let budget = CloudBudget::with_clock({
          let now = Arc::clone(&now);
          move || *now.lock().unwrap()
        });
        let cancelled = Arc::new(AtomicBool::new(false));
        let seen_post_jump_limit = Arc::new(Mutex::new(None));
        let seen_limit_ref = Arc::clone(&seen_post_jump_limit);
        let http_clock = Arc::clone(&now);
        let mut calls = 0usize;
        let cloud = RealPathCloud {
          core: CloudSessionCore::new(budget.clone(), Arc::clone(&cancelled)),
          clock: Arc::clone(&now),
          http_calls: 0,
          local_calls: 0,
          waiting_events: Vec::new(),
          http: move |wav_bytes: &[u8], timeout: Duration| {
            calls += 1;
            match calls {
              1 => {
                *http_clock.lock().unwrap() += answer_cost(wav_bytes).min(timeout);
                Ok("one".into())
              }
              2 => {
                *http_clock.lock().unwrap() += Duration::from_millis(100).min(timeout);
                Err(AWAY.to_string())
              }
              _ => {
                *seen_limit_ref.lock().unwrap() = Some(timeout);
                if recover_ok {
                  *http_clock.lock().unwrap() += answer_cost(wav_bytes).min(timeout);
                  Ok("two".into())
                } else {
                  *http_clock.lock().unwrap() +=
                    Duration::from_millis(100).min(timeout);
                  Err(AWAY.to_string())
                }
              }
            }
          },
        };
        let jumped = Arc::new(AtomicBool::new(false));
        let transcription = Transcription::new(cloud, Destination::Cloud, false)
          .with_budget(budget.clone())
          .with_cancelled(Arc::clone(&cancelled))
          .with_sleep({
            let now = Arc::clone(&now);
            let jumped = Arc::clone(&jumped);
            move |step| {
              if !jumped.swap(true, Ordering::SeqCst) {
                *now.lock().unwrap() += Duration::from_secs(7200);
              } else {
                *now.lock().unwrap() += step;
              }
            }
          });
        let mut live =
          Live::start(transcription, MODEL_SAMPLE_RATE, cancelled).expect("start live");
        live.send(speech(0, 3 * SECOND));
        live.sync();
        if phase == Phase::During {
          live.send(speech(1, 5 * SECOND));
          live.sync();
          jumped.store(true, Ordering::SeqCst);
          *now.lock().unwrap() += Duration::from_secs(7200);
          live.send(Vec::new());
          live.sync();
        } else {
          live.send(speech(1, 2 * SECOND));
          live.sync();
        }
        let (ended, tr, _tally) = live.finish_tallied().expect("finish live");
        let total_time = *now.lock().unwrap();
        let (ended_label, words) = match &ended {
          Ended::Partial { text, .. } => ("Partial", text.clone()),
          Ended::Text(t) => ("Text", t.clone()),
          _ => ("Other", format!("{ended:?}")),
        };
        let label = format!("JUMP(2h)->{}", if recover_ok { "OK" } else { "AWAY" });
        let row = format!(
          "{:<28} {:<5} {:<7} {:<6} | {:<10} {:>5}s {:>4} {:>5} | {}",
          label,
          false,
          phase.name(),
          false,
          ended_label,
          total_time.as_secs(),
          tr.http_calls,
          budget.lock().sent.len(),
          words
        );
        rows.push(row.clone());
        let seen = *seen_post_jump_limit.lock().unwrap();
        if seen != Some(MIN_POST_JUMP_ATTEMPT) {
          failures.push(format!(
            "post-jump probe must get at least 5 s (got {seen:?}): {row}"
          ));
        }
        if recover_ok && (words != "one two" || ended_label != "Text") {
          failures.push(format!("post-jump OK should recover: {row}"));
        }
        if !recover_ok
          && (words != "one" || ended_label != "Partial" || tr.http_calls != 3)
        {
          failures.push(format!("post-jump AWAY should give up after probe: {row}"));
        }
      }
    }

    // Row: BUSY(5s) with local model — wait ends exactly at the 5 s deadline,
    // so it must give up at the deadline without starting a new request.
    {
      let now = Arc::new(Mutex::new(Duration::ZERO));
      let budget = CloudBudget::with_clock({
        let now = Arc::clone(&now);
        move || *now.lock().unwrap()
      });
      let cancelled = Arc::new(AtomicBool::new(false));
      let http_clock = Arc::clone(&now);
      let http_budget = budget.clone();
      let mut call = 0usize;
      let cloud = RealPathCloud {
        core: CloudSessionCore::new(budget.clone(), Arc::clone(&cancelled)),
        clock: Arc::clone(&now),
        http_calls: 0,
        local_calls: 0,
        waiting_events: Vec::new(),
        http: move |wav_bytes: &[u8], timeout: Duration| {
          call += 1;
          if call == 1 {
            *http_clock.lock().unwrap() += answer_cost(wav_bytes).min(timeout);
            return Ok("one".into());
          }
          *http_clock.lock().unwrap() += Duration::from_millis(100).min(timeout);
          http_budget.note_retry_after(Duration::from_secs(5));
          Err(BUSY.to_string())
        },
      };
      let transcription = Transcription::new(cloud, Destination::Cloud, true)
        .with_budget(budget.clone())
        .with_cancelled(Arc::clone(&cancelled))
        .with_sleep({
          let now = Arc::clone(&now);
          move |step| *now.lock().unwrap() += step
        });
      let mut live =
        Live::start(transcription, MODEL_SAMPLE_RATE, cancelled).expect("start live");
      live.send(speech(0, 3 * SECOND));
      live.sync();
      live.send(speech(1, 2 * SECOND));
      live.sync();
      let finish_start = *now.lock().unwrap();
      let (ended, tr, tally) = live.finish_tallied().expect("finish live");
      let total_time = *now.lock().unwrap();
      let finish_time = total_time.saturating_sub(finish_start);
      let (ended_label, words) = match &ended {
        Ended::Text(t) if tally.fell_back => ("Local", t.clone()),
        Ended::Text(t) => ("Text", t.clone()),
        _ => ("Other", format!("{ended:?}")),
      };
      let row = format!(
        "{:<28} {:<5} {:<7} {:<6} | {:<10} {:>5}s {:>4} {:>5} | {}",
        "BUSY(5s)_EXACT_DEADLINE",
        true,
        "after",
        false,
        ended_label,
        total_time.as_secs(),
        tr.http_calls,
        budget.lock().sent.len(),
        words
      );
      rows.push(row.clone());
      // Exactly 2 HTTP calls (initial OK + single BUSY(5s)); no extra request at t=5s.
      if ended_label != "Local"
        || words != "L1 L2"
        || tr.http_calls != 2
        || finish_time > LOCAL_FALLBACK_MAX_WAIT + Duration::from_millis(200)
      {
        failures.push(format!(
          "BUSY(5s) exact deadline fired extra request (calls={}, finish={finish_time:?}): {row}",
          tr.http_calls
        ));
      }
    }

    // Row: 11 pieces after 10 minutes BUSY with 12 s per answer (all words, inside 360 s).
    {
      let now = Arc::new(Mutex::new(Duration::ZERO));
      let budget = CloudBudget::with_clock({
        let now = Arc::clone(&now);
        move || *now.lock().unwrap()
      });
      let cancelled = Arc::new(AtomicBool::new(false));
      let http_clock = Arc::clone(&now);
      let http_budget = budget.clone();
      let mut piece_n = 0usize;
      let cloud = RealPathCloud {
        core: CloudSessionCore::new(budget.clone(), Arc::clone(&cancelled)),
        clock: Arc::clone(&now),
        http_calls: 0,
        local_calls: 0,
        waiting_events: Vec::new(),
        http: move |wav_bytes: &[u8], timeout: Duration| {
          let t = *http_clock.lock().unwrap();
          if t < Duration::from_secs(600) {
            *http_clock.lock().unwrap() += Duration::from_millis(100).min(timeout);
            http_budget.note_retry_after(Duration::from_secs(10));
            return Err(BUSY.to_string());
          }
          let dur = wav_audio_duration(wav_bytes);
          let cost = Duration::from_secs(12);
          if cost > timeout {
            *http_clock.lock().unwrap() += timeout;
            return Err(TIMED_OUT.to_string());
          }
          *http_clock.lock().unwrap() += cost;
          piece_n += 1;
          Ok(format!("p{piece_n}:{}ms", dur.as_millis()))
        },
      };
      let transcription = Transcription::new(cloud, Destination::Cloud, false)
        .with_budget(budget.clone())
        .with_cancelled(Arc::clone(&cancelled))
        .with_sleep({
          let now = Arc::clone(&now);
          move |step| *now.lock().unwrap() += step
        });
      let mut live =
        Live::start(transcription, MODEL_SAMPLE_RATE, cancelled).expect("start live");
      for i in 0..120usize {
        {
          let mut g = now.lock().unwrap();
          *g = (*g).max(Duration::from_secs((i as u64) * 5));
        }
        live.send(speech(i, 5 * SECOND));
        live.sync();
      }
      {
        let mut g = now.lock().unwrap();
        *g = (*g).max(Duration::from_secs(600));
      }
      let finish_start = *now.lock().unwrap();
      let (ended, tr, tally) = live.finish_tallied().expect("finish live");
      let total_time = *now.lock().unwrap();
      let finish_time = total_time.saturating_sub(finish_start);
      let words = match &ended {
        Ended::Text(t) | Ended::Partial { text: t, .. } => t.clone(),
        _ => String::new(),
      };
      let accounted_ms: u64 = words
        .split_whitespace()
        .filter_map(|tok| {
          tok
            .split(':')
            .nth(1)?
            .strip_suffix("ms")?
            .parse::<u64>()
            .ok()
        })
        .sum();
      let pieces_ok = words.split_whitespace().count();
      let row = format!(
        "{:<28} {:<5} {:<7} {:<6} | {:<10} {:>5}s {:>4} {:>5} | {}s/600s ({}p, fin={}s)",
        "10m_BUSY_11p_12s",
        false,
        "across",
        false,
        if matches!(ended, Ended::Text(_)) && tally.cut_short.is_none() {
          "Text"
        } else {
          "Partial"
        },
        total_time.as_secs(),
        tr.http_calls,
        budget.lock().sent.len(),
        accounted_ms / 1000,
        pieces_ok,
        finish_time.as_secs()
      );
      rows.push(row.clone());
      if accounted_ms != 600_000
        || !matches!(ended, Ended::Text(_))
        || tally.cut_short.is_some()
        || finish_time > Duration::from_secs(360)
        || pieces_ok < 11
      {
        failures.push(format!(
          "10m BUSY 11p@12s failed ({accounted_ms}ms, {pieces_ok}p, fin={finish_time:?}): {row}"
        ));
      }
    }

    // Row: 10 minutes of ordinary dictation with 1.5 s per answer (all words).
    {
      let now = Arc::new(Mutex::new(Duration::ZERO));
      let budget = CloudBudget::with_clock({
        let now = Arc::clone(&now);
        move || *now.lock().unwrap()
      });
      let cancelled = Arc::new(AtomicBool::new(false));
      let http_clock = Arc::clone(&now);
      let mut piece_n = 0usize;
      let cloud = RealPathCloud {
        core: CloudSessionCore::new(budget.clone(), Arc::clone(&cancelled)),
        clock: Arc::clone(&now),
        http_calls: 0,
        local_calls: 0,
        waiting_events: Vec::new(),
        http: move |wav_bytes: &[u8], timeout: Duration| {
          let dur = wav_audio_duration(wav_bytes);
          let cost = Duration::from_millis(1500);
          if cost > timeout {
            *http_clock.lock().unwrap() += timeout;
            return Err(TIMED_OUT.to_string());
          }
          *http_clock.lock().unwrap() += cost;
          piece_n += 1;
          Ok(format!("p{piece_n}:{}ms", dur.as_millis()))
        },
      };
      let transcription = Transcription::new(cloud, Destination::Cloud, false)
        .with_budget(budget.clone())
        .with_cancelled(Arc::clone(&cancelled))
        .with_sleep({
          let now = Arc::clone(&now);
          move |step| *now.lock().unwrap() += step
        });
      let mut live =
        Live::start(transcription, MODEL_SAMPLE_RATE, cancelled).expect("start live");
      for i in 0..120usize {
        {
          let mut g = now.lock().unwrap();
          *g = (*g).max(Duration::from_secs((i as u64) * 5));
        }
        live.send(speech(i, 5 * SECOND));
        live.sync();
      }
      let (ended, tr, tally) = live.finish_tallied().expect("finish live");
      let total_time = *now.lock().unwrap();
      let words = match &ended {
        Ended::Text(t) | Ended::Partial { text: t, .. } => t.clone(),
        _ => String::new(),
      };
      let accounted_ms: u64 = words
        .split_whitespace()
        .filter_map(|tok| {
          tok
            .split(':')
            .nth(1)?
            .strip_suffix("ms")?
            .parse::<u64>()
            .ok()
        })
        .sum();
      let row = format!(
        "{:<28} {:<5} {:<7} {:<6} | {:<10} {:>5}s {:>4} {:>5} | {}s/600s",
        "10m_ORDINARY_1.5s",
        false,
        "during",
        false,
        if matches!(ended, Ended::Text(_)) && tally.cut_short.is_none() {
          "Text"
        } else {
          "Partial"
        },
        total_time.as_secs(),
        tr.http_calls,
        budget.lock().sent.len(),
        accounted_ms / 1000
      );
      rows.push(row.clone());
      if accounted_ms != 600_000
        || !matches!(ended, Ended::Text(_))
        || tally.cut_short.is_some()
      {
        failures.push(format!(
          "10m ordinary 1.5s/req lost words ({accounted_ms}ms): {row}"
        ));
      }
    }

    // Row: five hangs of 30 s with an OK after each, spread over 10 minutes (all words).
    {
      let now = Arc::new(Mutex::new(Duration::ZERO));
      let budget = CloudBudget::with_clock({
        let now = Arc::clone(&now);
        move || *now.lock().unwrap()
      });
      let cancelled = Arc::new(AtomicBool::new(false));
      let http_clock = Arc::clone(&now);
      let mut ok_count = 0usize;
      let mut hangs_done = [false; 5];
      let hang_at = [10usize, 30, 50, 70, 90];
      let cloud = RealPathCloud {
        core: CloudSessionCore::new(budget.clone(), Arc::clone(&cancelled)),
        clock: Arc::clone(&now),
        http_calls: 0,
        local_calls: 0,
        waiting_events: Vec::new(),
        http: move |wav_bytes: &[u8], timeout: Duration| {
          if let Some(pos) = hang_at.iter().position(|&n| n == ok_count)
            && !hangs_done[pos]
          {
            hangs_done[pos] = true;
            *http_clock.lock().unwrap() += timeout;
            return Err(TIMED_OUT.to_string());
          }
          let dur = wav_audio_duration(wav_bytes);
          let cost = Duration::from_millis(500);
          if cost > timeout {
            *http_clock.lock().unwrap() += timeout;
            return Err(TIMED_OUT.to_string());
          }
          *http_clock.lock().unwrap() += cost;
          ok_count += 1;
          Ok(format!("p{ok_count}:{}ms", dur.as_millis()))
        },
      };
      let transcription = Transcription::new(cloud, Destination::Cloud, false)
        .with_budget(budget.clone())
        .with_cancelled(Arc::clone(&cancelled))
        .with_sleep({
          let now = Arc::clone(&now);
          move |step| *now.lock().unwrap() += step
        });
      let mut live =
        Live::start(transcription, MODEL_SAMPLE_RATE, cancelled).expect("start live");
      for i in 0..120usize {
        {
          let mut g = now.lock().unwrap();
          *g = (*g).max(Duration::from_secs((i as u64) * 5));
        }
        live.send(speech(i, 5 * SECOND));
        live.sync();
      }
      let (ended, tr, tally) = live.finish_tallied().expect("finish live");
      let total_time = *now.lock().unwrap();
      let words = match &ended {
        Ended::Text(t) | Ended::Partial { text: t, .. } => t.clone(),
        _ => String::new(),
      };
      let accounted_ms: u64 = words
        .split_whitespace()
        .filter_map(|tok| {
          tok
            .split(':')
            .nth(1)?
            .strip_suffix("ms")?
            .parse::<u64>()
            .ok()
        })
        .sum();
      let row = format!(
        "{:<28} {:<5} {:<7} {:<6} | {:<10} {:>5}s {:>4} {:>5} | {}s/600s",
        "10m_FIVE_30s_HANGS",
        false,
        "during",
        false,
        if matches!(ended, Ended::Text(_)) && tally.cut_short.is_none() {
          "Text"
        } else {
          "Partial"
        },
        total_time.as_secs(),
        tr.http_calls,
        budget.lock().sent.len(),
        accounted_ms / 1000
      );
      rows.push(row.clone());
      if accounted_ms != 600_000
        || !matches!(ended, Ended::Text(_))
        || tally.cut_short.is_some()
      {
        failures.push(format!(
          "10m five 30s hangs lost words ({accounted_ms}ms): {row}"
        ));
      }
    }

    // Rows: jump of 2 h in the wait of the recording, then the end without
    // another look (OK: all words; AWAY: partial after one attempt).
    for recover_ok in [true, false] {
      let clock = TestClock::new();
      let budget = CloudBudget::with_clock({
        let clock = clock.clone();
        move || clock.now()
      });
      let cancelled = Arc::new(AtomicBool::new(false));
      let seen_post_jump_limit = Arc::new(Mutex::new(None));
      let seen_limit_ref = Arc::clone(&seen_post_jump_limit);
      let http_clock = clock.clone();
      let mut calls = 0usize;
      let cloud = RealPathCloud {
        core: CloudSessionCore::new(budget.clone(), Arc::clone(&cancelled)),
        clock: Arc::new(Mutex::new(Duration::ZERO)),
        http_calls: 0,
        local_calls: 0,
        waiting_events: Vec::new(),
        http: move |wav_bytes: &[u8], timeout: Duration| {
          calls += 1;
          match calls {
            1 => {
              http_clock.advance(answer_cost(wav_bytes).min(timeout));
              Ok("one".into())
            }
            2 => {
              http_clock.advance(Duration::from_millis(100).min(timeout));
              Err(AWAY.to_string())
            }
            _ => {
              *seen_limit_ref.lock().unwrap() = Some(timeout);
              if recover_ok {
                http_clock.advance(answer_cost(wav_bytes).min(timeout));
                Ok("two".into())
              } else {
                http_clock.advance(Duration::from_millis(100).min(timeout));
                Err(AWAY.to_string())
              }
            }
          }
        },
      };
      let transcription = Transcription::new(cloud, Destination::Cloud, false)
        .with_budget(budget.clone())
        .with_cancelled(Arc::clone(&cancelled))
        .with_sleep({
          let clock = clock.clone();
          move |step| clock.advance(step)
        })
        .with_wait_input(
          {
            let clock = clock.clone();
            move |rx, wait| clock.wait_input(rx, wait)
          },
          {
            let clock = clock.clone();
            move || clock.wake()
          },
        );
      let mut live =
        Live::start(transcription, MODEL_SAMPLE_RATE, cancelled).expect("start live");
      live.send(speech(0, 3 * SECOND));
      live.sync();
      clock.advance_to_at_least(Duration::from_secs(10));
      live.send(speech(1, 5 * SECOND));
      live.sync();
      // Jump 2 h while parked in the recording wait, then end recording
      // immediately without another look at the clock (no upload_due first).
      clock.jump_and_close(Duration::from_secs(7200));
      let (ended, tr, _tally) = live.finish_tallied().expect("finish live");
      let total_time = clock.now();
      let (ended_label, words) = match &ended {
        Ended::Partial { text, .. } => ("Partial", text.clone()),
        Ended::Text(t) => ("Text", t.clone()),
        _ => ("Other", format!("{ended:?}")),
      };
      let label = if recover_ok {
        "JUMP(2h)_BEFORE_END->OK"
      } else {
        "JUMP(2h)_BEFORE_END->AWAY"
      };
      let row = format!(
        "{:<28} {:<5} {:<7} {:<6} | {:<10} {:>5}s {:>4} {:>5} | {}",
        label,
        false,
        "end",
        false,
        ended_label,
        total_time.as_secs(),
        tr.http_calls,
        budget.lock().sent.len(),
        words
      );
      rows.push(row.clone());
      let seen = *seen_post_jump_limit.lock().unwrap();
      if seen != Some(MIN_POST_JUMP_ATTEMPT) {
        failures.push(format!(
          "{label} must get 5 s post-jump probe (got {seen:?}, calls={}): {row}",
          tr.http_calls
        ));
      }
      if recover_ok && (words != "one two" || ended_label != "Text") {
        failures.push(format!("{label} should recover all words: {row}"));
      }
      if !recover_ok
        && (words != "one" || ended_label != "Partial" || tr.http_calls != 3)
      {
        failures.push(format!(
          "{label} should give partial after one attempt (calls={}): {row}",
          tr.http_calls
        ));
      }
    }

    // Row: a gap repair of 6 s near the hard end gives no extra attempt.
    {
      let now = Arc::new(Mutex::new(Duration::ZERO));
      let budget = CloudBudget::with_clock({
        let now = Arc::clone(&now);
        move || *now.lock().unwrap()
      });
      let cancelled = Arc::new(AtomicBool::new(false));
      let http_clock = Arc::clone(&now);
      let http_budget = budget.clone();
      let mut call = 0usize;
      let cloud = RealPathCloud {
        core: CloudSessionCore::new(budget.clone(), Arc::clone(&cancelled)),
        clock: Arc::clone(&now),
        http_calls: 0,
        local_calls: 0,
        waiting_events: Vec::new(),
        http: move |_wav_bytes: &[u8], timeout: Duration| {
          call += 1;
          match call {
            1 => {
              *http_clock.lock().unwrap() += Duration::from_millis(500).min(timeout);
              Ok("w1".into())
            }
            2 => {
              *http_clock.lock().unwrap() += Duration::from_millis(500).min(timeout);
              Ok("w2".into())
            }
            3 => {
              // Piece 1 first try: BUSY for 45 s (inside 60 s no_ok_deadline).
              *http_clock.lock().unwrap() += Duration::from_millis(100).min(timeout);
              http_budget.note_retry_after(Duration::from_secs(45));
              Err(BUSY.to_string())
            }
            4 => {
              // Piece 1 retry: empty gap at t=70 s (resets no_ok_deadline to 130 s).
              *http_clock.lock().unwrap() += Duration::from_millis(14_900).min(timeout);
              Ok(String::new())
            }
            5 => {
              // Piece 2 first try: BUSY for 15 s -> waits until t=85.1 s.
              *http_clock.lock().unwrap() += Duration::from_millis(100).min(timeout);
              http_budget.note_retry_after(Duration::from_secs(15));
              Err(BUSY.to_string())
            }
            6 => {
              // Piece 2 retry: OK, takes 23.9 s -> lands at t=109 s (6 s before hard end 115 s).
              *http_clock.lock().unwrap() += Duration::from_millis(23_900).min(timeout);
              Ok("p2".into())
            }
            7 | 8 => {
              // Gap repair (decode_again on 65 s -> 2 WAV chunks): 3 s each = 6 s -> t=115 s (hard end).
              *http_clock.lock().unwrap() += Duration::from_secs(3).min(timeout);
              Ok("w2 gap p2".into())
            }
            _ => {
              // Piece 3 must never get an extra post-jump attempt.
              *http_clock.lock().unwrap() += Duration::from_secs(1).min(timeout);
              Ok("extra".into())
            }
          }
        },
      };
      let transcription = Transcription::new(cloud, Destination::Cloud, false)
        .with_budget(budget.clone())
        .with_cancelled(Arc::clone(&cancelled))
        .with_sleep({
          let now = Arc::clone(&now);
          move |step| *now.lock().unwrap() += step
        });
      let mut live =
        Live::start(transcription, MODEL_SAMPLE_RATE, cancelled).expect("start live");
      live.send(speech(0, 5 * SECOND));
      live.sync();
      *now.lock().unwrap() = Duration::from_secs(5);
      live.send(speech(1, 5 * SECOND));
      live.sync();
      *now.lock().unwrap() = Duration::from_secs(10);
      // Fill remaining non-reserve rolling slots so 3x30 s = 90 s wait for finish
      // (hard end = 10 s + 60 s + 45 s = 115 s).
      for _ in 0..27 {
        assert!(budget.try_take(FINAL_UPLOAD_RESERVE));
      }
      live.send(speech(2, 30 * SECOND));
      live.send(speech(3, 30 * SECOND));
      live.send(speech(4, 30 * SECOND));
      live.sync();
      let (ended, tr, _tally) = live.finish_tallied().expect("finish live");
      let total_time = *now.lock().unwrap();
      let (ended_label, words) = match &ended {
        Ended::Partial { text, .. } => ("Partial", text.clone()),
        Ended::Text(t) => ("Text", t.clone()),
        _ => ("Other", format!("{ended:?}")),
      };
      let row = format!(
        "{:<28} {:<5} {:<7} {:<6} | {:<10} {:>5}s {:>4} {:>5} | calls={}",
        "GAP_REPAIR_6s_AT_HARD_END",
        false,
        "after",
        false,
        ended_label,
        total_time.as_secs(),
        tr.http_calls,
        budget.lock().sent.len(),
        tr.http_calls
      );
      rows.push(row.clone());
      if ended_label != "Partial" || tr.http_calls != 8 || words.contains("extra") {
        failures.push(format!(
          "6s gap repair near hard end triggered extra attempt (calls={}): {row}",
          tr.http_calls
        ));
      }
    }

    // Row: local model with 3 minutes waiting and slow healthy answers ends at
    // its hard end (60 s + 180 s / 2 = 150 s) with local text.
    {
      let now = Arc::new(Mutex::new(Duration::ZERO));
      let budget = CloudBudget::with_clock({
        let now = Arc::clone(&now);
        move || *now.lock().unwrap()
      });
      let cancelled = Arc::new(AtomicBool::new(false));
      let http_clock = Arc::clone(&now);
      let mut call = 0usize;
      let cloud = RealPathCloud {
        core: CloudSessionCore::new(budget.clone(), Arc::clone(&cancelled)),
        clock: Arc::clone(&now),
        http_calls: 0,
        local_calls: 0,
        waiting_events: Vec::new(),
        http: move |_wav_bytes: &[u8], timeout: Duration| {
          call += 1;
          if call == 1 {
            *http_clock.lock().unwrap() += Duration::from_millis(500).min(timeout);
            return Ok("w1".into());
          }
          // Slow healthy answers: 28 s each (<= CHUNK_TIMEOUT 30 s).
          let cost = Duration::from_secs(28);
          if cost > timeout {
            *http_clock.lock().unwrap() += timeout;
            return Err(TIMED_OUT.to_string());
          }
          *http_clock.lock().unwrap() += cost;
          Ok(format!("p{}", call - 1))
        },
      };
      let transcription = Transcription::new(cloud, Destination::Cloud, true)
        .with_budget(budget.clone())
        .with_cancelled(Arc::clone(&cancelled))
        .with_sleep({
          let now = Arc::clone(&now);
          move |step| *now.lock().unwrap() += step
        });
      let mut live =
        Live::start(transcription, MODEL_SAMPLE_RATE, cancelled).expect("start live");
      live.send(speech(0, 5 * SECOND));
      live.sync();
      // Fill remaining non-reserve rolling slots at t=0..1s, then advance to
      // t=50s so 6x30 s = 180 s wait for finish (final reserve slot is free,
      // and older slots expire at t=60s while piece 1 is in flight).
      for _ in 0..28 {
        assert!(budget.try_take(FINAL_UPLOAD_RESERVE));
      }
      *now.lock().unwrap() = Duration::from_secs(50);
      for i in 0..6usize {
        live.send(speech(1 + i, 30 * SECOND));
      }
      live.sync();
      let finish_start = *now.lock().unwrap();
      let (ended, tr, tally) = live.finish_tallied().expect("finish live");
      let total_time = *now.lock().unwrap();
      let finish_time = total_time.saturating_sub(finish_start);
      let (ended_label, words) = match &ended {
        Ended::Text(t) if tally.fell_back => ("Local", t.clone()),
        Ended::Text(t) => ("Text", t.clone()),
        _ => ("Other", format!("{ended:?}")),
      };
      let row = format!(
        "{:<28} {:<5} {:<7} {:<6} | {:<10} {:>5}s {:>4} {:>5} | fin={}s local={}",
        "LOCAL_3m_SLOW_HARD_END",
        true,
        "after",
        false,
        ended_label,
        total_time.as_secs(),
        tr.http_calls,
        budget.lock().sent.len(),
        finish_time.as_secs(),
        tr.local_calls
      );
      rows.push(row.clone());
      // Hard end = 60 s + 180 s / 2 = 150 s; 5 pieces take 140 s, 6th times out
      // at 150 s and falls back to local.
      if ended_label != "Local"
        || finish_time != Duration::from_secs(150)
        || tr.local_calls == 0
        || !words.starts_with("L1 ")
      {
        failures.push(format!(
          "local 3m slow healthy did not end at 150s hard end with local text (fin={finish_time:?}): {row}"
        ));
      }
    }

    if !failures.is_empty() {
      panic!(
        "cloud rule table failed ({} mismatches):\n{}\n\nFull table:\n{}",
        failures.len(),
        failures.join("\n"),
        rows.join("\n")
      );
    }
  }

  #[test]
  fn busy_ten_minutes_while_recording_keeps_all_audio_until_end() {
    let now = Arc::new(Mutex::new(Duration::ZERO));
    let budget = CloudBudget::with_clock({
      let now = Arc::clone(&now);
      move || *now.lock().unwrap()
    });
    struct TenMinBusy {
      budget: CloudBudget,
      clock: Arc<Mutex<Duration>>,
      waiting_events: Vec<bool>,
    }
    impl Transcribe for TenMinBusy {
      fn cloud(&mut self, samples: &[f32]) -> CloudOutcome {
        let t = *self.clock.lock().unwrap();
        if t < Duration::from_secs(600) {
          self.budget.note_retry_after(Duration::from_secs(10));
          return CloudOutcome::Busy;
        }
        CloudOutcome::Text(format!("samples={}", samples.len()))
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        panic!("cloud-only")
      }
      fn cloud_waiting(&mut self, waiting: bool) {
        self.waiting_events.push(waiting);
      }
    }
    let mut t = Transcription::new(
      TenMinBusy {
        budget: budget.clone(),
        clock: Arc::clone(&now),
        waiting_events: Vec::new(),
      },
      Destination::Cloud,
      false,
    )
    .with_budget(budget)
    .with_sleep({
      let now = Arc::clone(&now);
      move |step| *now.lock().unwrap() += step
    });
    // 120 stretches * 5 s = 600 s (10 minutes = MAX_RECORDING_SECONDS).
    for i in 0..120usize {
      *now.lock().unwrap() = Duration::from_secs((i as u64) * 5);
      t.add(i, speech(i, 5 * SECOND), Speech::Sustained);
      t.upload_due();
      assert!(
        t.wants_audio(),
        "BUSY while recording must never drop audio or end early (at stretch {i})"
      );
    }
    *now.lock().unwrap() = Duration::from_secs(600);
    let (result, tr, tally) = t.finish_tallied();
    let text = result.expect("all 10 minutes should transcribe piece by piece");
    let piece_samples: Vec<usize> = text
      .split_whitespace()
      .map(|tok| {
        tok
          .strip_prefix("samples=")
          .expect("samples token")
          .parse::<usize>()
          .expect("sample count")
      })
      .collect();
    assert!(
      piece_samples.len() >= 11,
      "600 s must go up piece by piece (<= 59 s each), got {} pieces",
      piece_samples.len()
    );
    assert!(
      piece_samples
        .iter()
        .all(|&n| n <= dictation_cloud::chunk_limit(MODEL_SAMPLE_RATE)),
      "no upload may hold more than 59 s of audio: {piece_samples:?}"
    );
    assert_eq!(piece_samples.iter().sum::<usize>(), 600 * SECOND);
    assert_eq!(tally.cut_short, None);
    assert_eq!(
      tr.waiting_events,
      vec![true, false],
      "cloud_waiting must flip true on first BUSY and false on OK"
    );
  }

  #[test]
  fn the_first_words_show_before_the_wait_ends() {
    #[derive(Debug, PartialEq)]
    enum Shown {
      Waiting(bool),
      Text(String),
    }
    struct BusyOnce {
      answers: VecDeque<CloudOutcome>,
      shown: Vec<Shown>,
    }
    impl Transcribe for BusyOnce {
      fn cloud(&mut self, _samples: &[f32]) -> CloudOutcome {
        self.answers.pop_front().unwrap_or(CloudOutcome::No)
      }
      fn local(&mut self, _samples: &[f32]) -> Option<String> {
        None
      }
      fn preview(&mut self, text: &str) {
        self.shown.push(Shown::Text(text.to_string()));
      }
      fn cloud_waiting(&mut self, waiting: bool) {
        self.shown.push(Shown::Waiting(waiting));
      }
    }
    let now = Arc::new(Mutex::new(Duration::ZERO));
    let mut t = Transcription::new(
      BusyOnce {
        answers: [
          CloudOutcome::Busy,
          CloudOutcome::Text("Good morning".into()),
        ]
        .into(),
        shown: Vec::new(),
      },
      Destination::Cloud,
      false,
    )
    .with_clock({
      let now = Arc::clone(&now);
      move || *now.lock().unwrap()
    })
    .with_sleep({
      let now = Arc::clone(&now);
      move |step| *now.lock().unwrap() += step
    });
    t.add(0, speech(1, 2 * SECOND), Speech::Sustained);
    let (result, t, _) = t.finish_tallied();
    assert_eq!(result, Ok("Good morning".to_string()));
    assert_eq!(
      t.shown,
      vec![
        Shown::Waiting(true),
        Shown::Text("Good morning".into()),
        Shown::Waiting(false),
      ]
    );
  }

  #[test]
  fn cloud_gate_hard_end_includes_half_waiting_audio_and_shifts_on_jump() {
    let mut gate = CloudGate::new(false);
    // Recording ends at t=0 with 120 s of audio waiting:
    // deadline (1) = 60 s, hard end (2) = 60 s + 60 s = 120 s.
    gate.begin_finish(Duration::ZERO, Duration::from_secs(120), Duration::ZERO);
    assert_eq!(gate.no_ok_deadline, Some(Duration::from_secs(60)));
    assert_eq!(gate.finish_hard_end, Some(Duration::from_secs(120)));
    assert_eq!(gate.deadline(), Some(Duration::from_secs(60)));

    // An OK at t=50 s resets deadline (1) to 110 s; hard end stays 120 s.
    assert!(!gate.on_outcome(
      &CloudOutcome::Text("part1".into()),
      Duration::from_secs(49),
      Duration::from_secs(50),
    ));
    assert_eq!(gate.no_ok_deadline, Some(Duration::from_secs(110)));
    assert_eq!(gate.finish_hard_end, Some(Duration::from_secs(120)));

    // Clock jumps 2 hours (7200 s) to t=7250 s: probe gets at least 5 s.
    assert_eq!(
      gate.next_step(Duration::from_secs(7250), Duration::ZERO),
      CloudStep::Send {
        max_duration: Some(MIN_POST_JUMP_ATTEMPT)
      }
    );
    // Probe succeeds at t=7251 s: deadline (1) starts anew (7311 s), hard end
    // moves by the 7200 s jump (120 + 7200 = 7320 s).
    assert!(!gate.on_outcome(
      &CloudOutcome::Text("part2".into()),
      Duration::from_secs(7250),
      Duration::from_secs(7251),
    ));
    assert_eq!(gate.no_ok_deadline, Some(Duration::from_secs(7311)));
    assert_eq!(gate.finish_hard_end, Some(Duration::from_secs(7320)));
  }

  // -- Automatic short-piece language guard tests --

  struct LanguageMock {
    replies: VecDeque<CloudAnswer>,
    calls: Vec<(usize, Option<&'static str>, Option<Duration>)>,
    previews: Vec<String>,
    on_call: Option<Box<dyn FnMut(usize) + Send>>,
  }

  impl LanguageMock {
    fn new(replies: impl IntoIterator<Item = CloudAnswer>) -> Self {
      Self {
        replies: replies.into_iter().collect(),
        calls: Vec::new(),
        previews: Vec::new(),
        on_call: None,
      }
    }
  }

  impl Transcribe for LanguageMock {
    fn cloud(&mut self, samples: &[f32]) -> CloudOutcome {
      match self.cloud_with_language(samples, None, None) {
        CloudAnswer::Text { text, .. } => CloudOutcome::Text(text),
        CloudAnswer::Busy => CloudOutcome::Busy,
        CloudAnswer::Away => CloudOutcome::Away,
        CloudAnswer::No => CloudOutcome::No,
      }
    }

    fn cloud_with_language(
      &mut self,
      samples: &[f32],
      limit: Option<Duration>,
      language_override: Option<&'static str>,
    ) -> CloudAnswer {
      let idx = self.calls.len();
      self.calls.push((samples.len(), language_override, limit));
      if let Some(hook) = &mut self.on_call {
        hook(idx);
      }
      self.replies.pop_front().unwrap_or(CloudAnswer::No)
    }

    fn local(&mut self, _samples: &[f32]) -> Option<String> {
      None
    }

    fn preview(&mut self, text: &str) {
      self.previews.push(text.to_string());
    }
  }

  #[test]
  fn short_piece_detected_ukrainian_with_cs_and_en_retries_with_cs_before_preview() {
    let mock = LanguageMock::new([
      CloudAnswer::Text {
        text: "Привіт друже".into(),
        detected_language: Some("uk"),
      },
      CloudAnswer::Text {
        text: "Ahoj kamaráde".into(),
        detected_language: Some("cs"),
      },
    ]);
    let mut tr = Transcription::new(mock, Destination::Cloud, false)
      .with_own_languages(vec!["cs", "en"], None);
    tr.add(0, speech(1, 2 * SECOND), Speech::Sustained);
    let (result, mock, tally) = tr.finish_tallied();
    assert_eq!(result, Ok("Ahoj kamaráde".to_string()));
    assert_eq!(mock.calls.len(), 2);
    assert_eq!(mock.calls[0].1, None);
    assert_eq!(mock.calls[1].1, Some("cs"));
    assert!(
      mock.calls[1]
        .2
        .is_some_and(|limit| limit <= LANGUAGE_RETRY_TIMEOUT)
    );
    assert_eq!(mock.calls[0].0, mock.calls[1].0);
    assert_eq!(mock.previews, vec!["Ahoj kamaráde"]);
    assert_eq!(tally.requests, 2);
  }

  #[test]
  fn long_piece_detected_ukrainian_is_kept_and_accepted_for_rest_of_dictation() {
    let mock = LanguageMock::new([
      CloudAnswer::Text {
        text: "Це довге речення українською мовою для перевірки".into(),
        detected_language: Some("uk"),
      },
      CloudAnswer::Text {
        text: "Дякую".into(),
        detected_language: Some("uk"),
      },
    ]);
    let mut tr = Transcription::new(mock, Destination::Cloud, false)
      .with_own_languages(vec!["cs", "en"], None);
    // Piece 1: 6 s (> 5 s limit) and 7 words (> 6 words) -> kept, "uk" accepted.
    tr.add(0, speech(1, 6 * SECOND), Speech::Sustained);
    tr.upload_due();
    // Piece 2: 2 s, 1 word in Ukrainian -> "uk" is now accepted for this dictation.
    tr.add(1, speech(2, 2 * SECOND), Speech::Sustained);
    let (result, mock, tally) = tr.finish_tallied();
    assert_eq!(
      result,
      Ok("Це довге речення українською мовою для перевірки Дякую".to_string())
    );
    assert_eq!(mock.calls.len(), 2);
    assert_eq!(mock.calls[0].1, None);
    assert_eq!(mock.calls[1].1, None);
    assert_eq!(tally.requests, 2);
  }

  #[test]
  fn short_piece_detected_english_when_speaker_has_cs_and_en_is_kept() {
    let mock = LanguageMock::new([CloudAnswer::Text {
      text: "Hello world".into(),
      detected_language: Some("en"),
    }]);
    let mut tr = Transcription::new(mock, Destination::Cloud, false)
      .with_own_languages(vec!["cs", "en"], None);
    tr.add(0, speech(1, 2 * SECOND), Speech::Sustained);
    let (result, mock, tally) = tr.finish_tallied();
    assert_eq!(result, Ok("Hello world".to_string()));
    assert_eq!(mock.calls.len(), 1);
    assert_eq!(tally.requests, 1);
  }

  #[test]
  fn short_piece_in_the_speakers_script_is_kept_whatever_its_language() {
    for (own, text, detected) in [
      ("cs", "Ďakujem pekne", "sk"),
      ("sk", "Děkuji pěkně", "cs"),
      ("cs", "Dziękuję", "pl"),
      ("cs", "Guten Tag", "de"),
    ] {
      let mock = LanguageMock::new([CloudAnswer::Text {
        text: text.into(),
        detected_language: Some(detected),
      }]);
      let mut tr = Transcription::new(mock, Destination::Cloud, false)
        .with_own_languages(vec![own, "en"], None);
      tr.add(0, speech(1, 2 * SECOND), Speech::Sustained);
      let (result, mock, tally) = tr.finish_tallied();
      assert_eq!(result, Ok(text.to_string()));
      assert_eq!(mock.calls.len(), 1, "{text}");
      assert_eq!(tally.requests, 1, "{text}");
    }
  }

  #[test]
  fn a_long_piece_without_real_foreign_words_keeps_the_check_on() {
    for (text, detected) in [
      ("", "ru"),
      ("Агов агов", "uk"),
      ("Kupující zaplatí zálohu do deseti dnů od podpisu", "uk"),
    ] {
      let mock = LanguageMock::new([
        CloudAnswer::Text {
          text: text.into(),
          detected_language: Some(detected),
        },
        CloudAnswer::Text {
          text: "Привіт".into(),
          detected_language: Some("uk"),
        },
        CloudAnswer::Text {
          text: "Ahoj".into(),
          detected_language: Some("cs"),
        },
      ]);
      let mut tr = Transcription::new(mock, Destination::Cloud, false)
        .with_own_languages(vec!["cs", "en"], None);
      tr.add(0, speech(1, 6 * SECOND), Speech::Sustained);
      tr.upload_due();
      tr.add(1, speech(2, 2 * SECOND), Speech::Sustained);
      let (result, mock, _) = tr.finish_tallied();
      assert_eq!(result, Ok(format!("{text} Ahoj").trim().to_string()));
      // An empty stretch is also asked again to fill its gap, without a hint.
      let hinted = mock.calls.iter().filter(|call| call.1 == Some("cs"));
      assert_eq!(hinted.count(), 1, "{text}");
    }
  }

  #[test]
  fn the_second_request_leaves_the_last_slot_to_a_queued_piece() {
    let budget = CloudBudget::with_clock(|| Duration::ZERO);
    for _ in 0..CLOUD_REQUESTS_PER_MINUTE - 2 {
      assert!(budget.try_take(0));
    }
    let long = 58 * SECOND;
    let mock = LanguageMock::new([
      CloudAnswer::Text {
        text: "Привіт".into(),
        detected_language: Some("uk"),
      },
      CloudAnswer::Text {
        text: "druhá část".into(),
        detected_language: Some("cs"),
      },
    ]);
    let mut tr = Transcription::new(mock, Destination::Cloud, false)
      .with_budget(budget)
      .with_own_languages(vec!["cs", "en"], None);
    tr.add(0, speech(1, 3 * SECOND), Speech::Sustained);
    tr.add(1, speech(2, long), Speech::Sustained);
    let (result, mock, tally) = tr.finish_tallied();
    assert_eq!(result, Ok("Привіт druhá část".to_string()));
    assert_eq!(mock.calls.len(), 2);
    assert_eq!(mock.calls[1].1, None);
    assert_eq!(tally.cut_short, None);
  }

  #[test]
  fn the_second_answer_may_be_in_any_script_of_the_speaker() {
    let mock = LanguageMock::new([
      CloudAnswer::Text {
        text: "Γεια σου".into(),
        detected_language: Some("el"),
      },
      CloudAnswer::Text {
        text: "Good day".into(),
        detected_language: Some("en"),
      },
    ]);
    let mut tr = Transcription::new(mock, Destination::Cloud, false)
      .with_own_languages(vec!["uk", "en"], None);
    tr.add(0, speech(1, 2 * SECOND), Speech::Sustained);
    let (result, mock, _) = tr.finish_tallied();
    assert_eq!(result, Ok("Good day".to_string()));
    assert_eq!(mock.calls.len(), 2);
  }

  #[test]
  fn chosen_language_never_retries_even_on_mismatched_detected_language() {
    // Empty own_languages models Choice::Language("cs") (or Automatic with no inferred).
    let mock = LanguageMock::new([CloudAnswer::Text {
      text: "Привіт".into(),
      detected_language: Some("uk"),
    }]);
    let mut tr = Transcription::new(mock, Destination::Cloud, false)
      .with_own_languages(vec![], Some("cs"));
    tr.add(0, speech(1, 2 * SECOND), Speech::Sustained);
    let (result, mock, tally) = tr.finish_tallied();
    assert_eq!(result, Ok("Привіт".to_string()));
    assert_eq!(mock.calls.len(), 1);
    assert_eq!(tally.requests, 1);
  }

  #[test]
  fn second_request_failure_keeps_first_text_once_without_failing_dictation() {
    for failure in [CloudAnswer::No, CloudAnswer::Away, CloudAnswer::Busy] {
      let mock = LanguageMock::new([
        CloudAnswer::Text {
          text: "Привіт".into(),
          detected_language: Some("uk"),
        },
        failure.clone(),
      ]);
      let mut tr = Transcription::new(mock, Destination::Cloud, false)
        .with_own_languages(vec!["cs", "en"], None);
      tr.add(0, speech(1, 2 * SECOND), Speech::Sustained);
      let (result, mock, tally) = tr.finish_tallied();
      assert_eq!(result, Ok("Привіт".to_string()), "{failure:?}");
      assert_eq!(mock.calls.len(), 2, "{failure:?}");
      assert_eq!(mock.previews, vec!["Привіт"], "{failure:?}");
      assert_eq!(tally.cut_short, None, "{failure:?}");
    }
  }

  #[test]
  fn second_request_skipped_when_deadline_expired_keeps_first_text_once() {
    let now = Arc::new(Mutex::new(Duration::ZERO));
    let clock_now = Arc::clone(&now);
    let mut mock = LanguageMock::new([
      CloudAnswer::Text {
        text: "Привіт".into(),
        detected_language: Some("uk"),
      },
      CloudAnswer::Text {
        text: "Ahoj".into(),
        detected_language: Some("cs"),
      },
    ]);
    // Advance clock past the finish deadline (60 s + 1 s) during the first call.
    mock.on_call = Some(Box::new(move |idx| {
      if idx == 0 {
        *clock_now.lock().unwrap() += Duration::from_secs(65);
      }
    }));
    let mut tr = Transcription::new(mock, Destination::Cloud, false)
      .with_clock({
        let now = Arc::clone(&now);
        move || *now.lock().unwrap()
      })
      .with_own_languages(vec!["cs", "en"], None);
    tr.add(0, speech(1, 2 * SECOND), Speech::Sustained);
    let (result, mock, tally) = tr.finish_tallied();
    assert_eq!(result, Ok("Привіт".to_string()));
    assert_eq!(mock.calls.len(), 1);
    assert_eq!(mock.previews, vec!["Привіт"]);
    assert_eq!(tally.requests, 1);
  }

  #[test]
  fn second_request_cancelled_keeps_first_text_once() {
    let cancelled = Arc::new(AtomicBool::new(false));
    let cancel_on_second = Arc::clone(&cancelled);
    let mut mock = LanguageMock::new([
      CloudAnswer::Text {
        text: "Привіт".into(),
        detected_language: Some("uk"),
      },
      CloudAnswer::No,
    ]);
    mock.on_call = Some(Box::new(move |idx| {
      if idx == 1 {
        cancel_on_second.store(true, Ordering::SeqCst);
      }
    }));
    let mut tr = Transcription::new(mock, Destination::Cloud, false)
      .with_cancelled(Arc::clone(&cancelled))
      .with_own_languages(vec!["cs", "en"], None);
    tr.add(0, speech(1, 2 * SECOND), Speech::Sustained);
    let (result, mock, tally) = tr.finish_tallied();
    assert_eq!(result, Ok("Привіт".to_string()));
    assert_eq!(mock.calls.len(), 2);
    assert_eq!(tally.requests, 2);
  }

  #[test]
  fn null_detected_language_with_cyrillic_retries_with_primary_language() {
    let mock = LanguageMock::new([
      CloudAnswer::Text {
        text: "Привіт світ".into(),
        detected_language: None,
      },
      CloudAnswer::Text {
        text: "Ahoj světe".into(),
        detected_language: Some("cs"),
      },
    ]);
    let mut tr = Transcription::new(mock, Destination::Cloud, false)
      .with_own_languages(vec!["cs", "en"], None);
    tr.add(0, speech(1, 2 * SECOND), Speech::Sustained);
    let (result, mock, _) = tr.finish_tallied();
    assert_eq!(result, Ok("Ahoj světe".to_string()));
    assert_eq!(mock.calls.len(), 2);
    assert_eq!(mock.calls[1].1, Some("cs"));
  }

  #[test]
  fn retry_preserves_piece_order_across_multiple_stretches() {
    let mock = LanguageMock::new([
      // Piece 0 (3 s, first upload): misdetected as Ukrainian -> retried with cs.
      CloudAnswer::Text {
        text: "Перший".into(),
        detected_language: Some("uk"),
      },
      CloudAnswer::Text {
        text: "První".into(),
        detected_language: Some("cs"),
      },
      // Piece 1 (5 s): Czech -> kept.
      CloudAnswer::Text {
        text: "druhý".into(),
        detected_language: Some("cs"),
      },
      // Piece 2 (2 s, final): misdetected as Russian -> retried with cs.
      CloudAnswer::Text {
        text: "третий".into(),
        detected_language: Some("ru"),
      },
      CloudAnswer::Text {
        text: "třetí".into(),
        detected_language: Some("cs"),
      },
    ]);
    let mut tr = Transcription::new(mock, Destination::Cloud, false)
      .with_own_languages(vec!["cs", "en"], None);
    tr.add(0, speech(1, 3 * SECOND), Speech::Sustained);
    tr.upload_due();
    tr.add(1, speech(2, 5 * SECOND), Speech::Sustained);
    tr.upload_due();
    tr.add(2, speech(3, 2 * SECOND), Speech::Sustained);
    let (result, mock, tally) = tr.finish_tallied();
    assert_eq!(result, Ok("První druhý třetí".to_string()));
    assert_eq!(mock.calls.len(), 5);
    assert_eq!(
      mock.previews,
      vec!["První", "První druhý", "První druhý třetí"]
    );
    assert_eq!(tally.requests, 5);
  }

  #[test]
  fn empty_second_answer_keeps_first_text() {
    let mock = LanguageMock::new([
      CloudAnswer::Text {
        text: "Привіт".into(),
        detected_language: Some("uk"),
      },
      CloudAnswer::Text {
        text: "   ".into(),
        detected_language: Some("cs"),
      },
    ]);
    let mut tr = Transcription::new(mock, Destination::Cloud, false)
      .with_own_languages(vec!["cs", "en"], None);
    tr.add(0, speech(1, 2 * SECOND), Speech::Sustained);
    let (result, mock, _) = tr.finish_tallied();
    assert_eq!(result, Ok("Привіт".to_string()));
    assert_eq!(mock.calls.len(), 2);
  }

  #[test]
  fn language_retry_is_capped_per_dictation_and_log_has_codes_only() {
    let mut replies = Vec::new();
    for i in 0..5 {
      replies.push(CloudAnswer::Text {
        text: format!("Привіт{i}"),
        detected_language: Some("uk"),
      });
      if i < MAX_LANGUAGE_RETRIES_PER_DICTATION {
        replies.push(CloudAnswer::Text {
          text: format!("Ahoj{i}"),
          detected_language: Some("cs"),
        });
      }
    }
    let mock = LanguageMock::new(replies);
    let mut tr = Transcription::new(mock, Destination::Cloud, false)
      .with_own_languages(vec!["cs", "en"], None);
    for i in 0..5 {
      tr.add(i, speech(i + 1, 5 * SECOND), Speech::Sustained);
      tr.upload_due();
    }
    let (result, mock, _) = tr.finish_tallied();
    assert_eq!(result, Ok("Ahoj0 Ahoj1 Ahoj2 Привіт3 Привіт4".to_string()));
    // 5 initial requests + MAX_LANGUAGE_RETRIES_PER_DICTATION (3) retries = 8.
    assert_eq!(mock.calls.len(), 5 + MAX_LANGUAGE_RETRIES_PER_DICTATION);

    let line = format_language_retry_log(
      &["cs", "en"],
      Some("uk"),
      "cs",
      LanguageRetryOutcome::Replaced,
    );
    assert_eq!(line, "speaker=cs,en detected=uk retry=cs outcome=Replaced");
  }
}
