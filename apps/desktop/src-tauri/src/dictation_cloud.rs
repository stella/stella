//! Optional transcription by stella AI. Only when the server enables cloud
//! dictation for the linked account and the user chose it does the captured
//! audio leave this computer: it goes, as WAV chunks the API's limits admit,
//! to that account, with a model its region offers, the dictation language
//! and, for a model that reads vocabulary, the speaker's custom words.
//! Audio, text and custom words are never logged or stored here.
//!
//! Each stretch of speech is uploaded as soon as the speaker pauses, through
//! one [`CloudSession`] per dictation. The choice is read again before every
//! chunk; once it is no longer stella AI, or dictation is off, no further
//! chunk is sent. When stella AI cannot transcribe and the speech model is
//! installed, the whole dictation is transcribed on this computer instead:
//! the more private destination. A dictation set to this computer never goes
//! to stella AI.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine transcribe")
)]

use std::{
  cell::{Cell, RefCell},
  future::Future,
  ops::Range,
  sync::{
    Arc, OnceLock,
    atomic::{AtomicBool, Ordering},
  },
  time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::{
  account::AccountRequest,
  dictation::{self, Failure},
  dictation_ai::{Binding, Permission},
  dictation_audio::{MODEL_SAMPLE_RATE, samples_in},
  dictation_cleanup::dictation_account,
  dictation_live::{CLOUD_WINDOW, CloudBudget, RECORDING_BUDGET_RESERVE, SlotWait},
  dictation_models::{self, ListRead, Looked},
  feature_gate::{DesktopFeature, FeatureGates},
  http_client::{DesktopHttpClient, HttpClientOptions},
  logging::{json_cause_logged, request_cause_logged},
};

pub(crate) const FAILURE: &str = "dictation transcription request failed";
const UNAVAILABLE: &str = "stella AI transcription is not enabled for this account";
const STOPPED: &str = "dictation no longer goes to stella AI";
pub(crate) const TIMED_OUT: &str = "stella AI transcription timed out";
/// stella AI returned 429 or non-model-refusal 503: server says wait.
pub(crate) const BUSY: &str = "stella AI is temporarily busy";
/// Network error, reset, timeout, 408, or other 5xx: server is away.
pub(crate) const AWAY: &str = "stella AI is temporarily unreachable";
/// stella AI returned 401/403: refresh sign-in/feature access once before
/// treating the refusal as final.
const AUTH_REFUSED: &str = "stella AI refused sign-in";
/// Maximum transient retries for one recording piece before failing.
const RECORDING_RETRY_ATTEMPTS: usize = 4;
/// stella AI does not take the model a chunk named: the model list changed.
const MODEL_REFUSED: &str = "stella AI refused the transcription model";
/// The stored model is no longer offered and no model of its class is:
/// nothing goes to stella AI until the speaker picks another.
const MODEL_WITHDRAWN: &str =
  "the chosen stella AI transcription model is no longer offered";
/// The stored model could not be read: nothing goes to stella AI, never the
/// region's default in its place, until the speaker picks a model.
const MODEL_UNREADABLE: &str =
  "the chosen stella AI transcription model could not be read";
/// The code the API answers with when it no longer offers a named model.
const MODEL_UNAVAILABLE_CODE: &str = "transcription_model_unavailable";
/// The longest refusal read for its code.
const MAX_REFUSAL_BYTES: usize = 16 * 1024;
/// One chunk's upload and transcription.
pub const CHUNK_TIMEOUT: Duration = Duration::from_secs(30);
/// The account read of a live dictation, whatever the dictation's length.
const ACCOUNT_TIMEOUT: Duration = Duration::from_secs(5);
const MODELS_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;
const WAV_HEADER_BYTES: usize = 44;
/// The stretch a chunk boundary is cut in, and how far before the limit it
/// is looked for.
const QUIET_WINDOW_MILLIS: usize = 200;
const CUT_SEARCH_MILLIS: usize = 5_000;
/// A final chunk shorter than this joins the one before it.
const MIN_CHUNK_MILLIS: usize = 1_000;
/// How much of the second a cut keeps in reserve a joined chunk may use.
const JOIN_RESERVE_MILLIS: usize = 500;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
  models_path: String,
  /// Asks for the labeled model list this version shows.
  models_labeled_query: String,
  /// Asks also for models whose provider keeps the audio, which this
  /// version shows only with a warning.
  models_retention_query: String,
  transcribe_path: String,
  /// Where a recording's transcript is filed in a matter.
  transcripts_path: String,
  /// Where the recording uploaded into a transcript's folder is finalized.
  transcript_audio_path: String,
  max_audio_bytes: usize,
  max_audio_seconds: usize,
  /// How many custom words one chunk may carry, and how long each may be in
  /// UTF-16 code units.
  max_vocabulary_terms: usize,
  max_vocabulary_term_length: usize,
  /// The largest recording a transcript's folder takes.
  max_transcript_audio_bytes: u64,
}

const CONTRACT: &str = include_str!(
  "../../../../packages/api-contract/src/desktop-dictation-transcription.json"
);

/// How many custom words the API takes, and how long each may be.
pub(crate) fn vocabulary_limits() -> crate::dictation_words::Limits {
  crate::dictation_words::Limits {
    words: contract().max_vocabulary_terms,
    length: contract().max_vocabulary_term_length,
  }
}

/// Where a recording's transcript is filed in a matter.
pub(crate) fn transcripts_path() -> &'static str {
  &contract().transcripts_path
}

/// The largest recording a transcript's folder takes.
pub(crate) fn max_transcript_audio_bytes() -> u64 {
  contract().max_transcript_audio_bytes
}

fn contract() -> &'static Contract {
  static PARSED: OnceLock<Contract> = OnceLock::new();
  PARSED.get_or_init(|| {
    serde_json::from_str(CONTRACT)
      .expect("the committed dictation transcription contract must be valid")
  })
}

/// Where the user asked dictation to be transcribed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Destination {
  /// The speech model on this computer; audio never leaves it.
  Local,
  /// stella AI; audio goes to stella and the chosen model's provider.
  Cloud,
}

impl Destination {
  /// The stored preference; anything but `cloud` is this computer.
  pub fn parse(stored: Option<&str>) -> Self {
    if stored == Some("cloud") {
      Self::Cloud
    } else {
      Self::Local
    }
  }

  pub const fn stored(self) -> &'static str {
    match self {
      Self::Local => "local",
      Self::Cloud => "cloud",
    }
  }

  /// The destination a dictation actually uses: stella AI only while the
  /// server enables it and managed policy allows it, whatever the stored
  /// preference says.
  pub const fn effective(self, cloud_enabled: bool) -> Self {
    match self {
      Self::Cloud if cloud_enabled => Self::Cloud,
      Self::Cloud | Self::Local => Self::Local,
    }
  }
}

/// Synchronous pre-capture access decision for cloud dictation.
///
/// Only `AiUse::Unknown` requires a network refresh; every other decision is
/// already known and never delays opening the microphone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CaptureAccess {
  /// Access is already known: start immediately with this destination.
  Known(Destination),
  /// Access is `AiUse::Unknown`: open the microphone first and run
  /// [`before_capture`] beside it while audio waits in memory.
  Pending,
}

/// Checks cached feature-gate state synchronously before opening the
/// microphone. Returns `Err` only for known refusals when no local fallback
/// model exists, so the microphone never opens for a known refusal.
pub(crate) fn check_before_capture(
  gates: &FeatureGates,
  binding: Option<&Binding>,
  local_fallback: bool,
) -> Result<CaptureAccess, Failure> {
  use crate::feature_gate::AiUse;

  let Some(binding) = binding else {
    return if local_fallback {
      Ok(CaptureAccess::Known(Destination::Local))
    } else {
      Err(Failure::CloudTranscription)
    };
  };
  match gates.dictation_ai(binding, false) {
    Some(AiUse::Permitted) => {
      if gates.dictation_ai(binding, true) == Some(AiUse::Permitted) {
        Ok(CaptureAccess::Known(Destination::Cloud))
      } else if local_fallback {
        Ok(CaptureAccess::Known(Destination::Local))
      } else {
        Err(Failure::CloudTranscription)
      }
    }
    Some(AiUse::Unknown) => Ok(CaptureAccess::Pending),
    Some(AiUse::ServerUpdate) => {
      if local_fallback {
        Ok(CaptureAccess::Known(Destination::Local))
      } else {
        Err(Failure::ServerUpdate)
      }
    }
    Some(AiUse::Withheld) => {
      if local_fallback {
        Ok(CaptureAccess::Known(Destination::Local))
      } else {
        Err(Failure::AiNotPermitted)
      }
    }
    None => {
      if local_fallback {
        Ok(CaptureAccess::Known(Destination::Local))
      } else {
        Err(Failure::CloudTranscription)
      }
    }
  }
}

/// Decide before opening the microphone. Only ordinary dictation has
/// an automatic fallback to an installed model. Transcribe uses exactly
/// the model the speaker confirmed in its window.
pub(crate) async fn before_capture(
  gates: &FeatureGates,
  binding: Option<&Binding>,
  local_fallback: bool,
) -> Result<Destination, Failure> {
  if let Some(binding) = binding
    && let Some(permission) = Permission::obtain(gates, binding).await
    && permission.for_audio().allows(&binding.1)
  {
    return Ok(Destination::Cloud);
  }
  if local_fallback {
    return Ok(Destination::Local);
  }
  Err(
    match binding.and_then(|owner| gates.dictation_ai(owner, false)) {
      Some(crate::feature_gate::AiUse::ServerUpdate) => Failure::ServerUpdate,
      Some(crate::feature_gate::AiUse::Withheld) => Failure::AiNotPermitted,
      _ => Failure::CloudTranscription,
    },
  )
}

/// One attempt at turning the audio into text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Attempt {
  Local,
  Cloud,
}

/// The attempts, in order: stella AI first when chosen, then this computer
/// when its model is installed. This computer never falls back to stella AI.
pub fn attempts(destination: Destination, local_installed: bool) -> Vec<Attempt> {
  match destination {
    Destination::Local => vec![Attempt::Local],
    Destination::Cloud if local_installed => vec![Attempt::Cloud, Attempt::Local],
    Destination::Cloud => vec![Attempt::Cloud],
  }
}

/// What a dictation reports once no attempt produced its text: a local
/// dictation whose model is missing says so; anything else reports the
/// failure of the destination the user chose.
pub const fn failure(destination: Destination, local_installed: bool) -> Failure {
  match destination {
    Destination::Local if !local_installed => Failure::ModelMissing,
    Destination::Local => Failure::Transcription,
    Destination::Cloud => Failure::CloudTranscription,
  }
}

/// 16-bit PCM WAV of mono samples, the format the API reads exactly.
pub fn wav(samples: &[f32], rate: u32) -> Vec<u8> {
  let data_bytes = u32::try_from(samples.len() * 2).unwrap_or(u32::MAX);
  let mut bytes = Vec::with_capacity(WAV_HEADER_BYTES + samples.len() * 2);
  bytes.extend_from_slice(b"RIFF");
  bytes.extend_from_slice(&(36 + data_bytes).to_le_bytes());
  bytes.extend_from_slice(b"WAVEfmt ");
  bytes.extend_from_slice(&16_u32.to_le_bytes());
  bytes.extend_from_slice(&1_u16.to_le_bytes());
  bytes.extend_from_slice(&1_u16.to_le_bytes());
  bytes.extend_from_slice(&rate.to_le_bytes());
  bytes.extend_from_slice(&(rate * 2).to_le_bytes());
  bytes.extend_from_slice(&2_u16.to_le_bytes());
  bytes.extend_from_slice(&16_u16.to_le_bytes());
  bytes.extend_from_slice(b"data");
  bytes.extend_from_slice(&data_bytes.to_le_bytes());
  for sample in samples {
    // The clamped sample scaled to the i16 range fits by construction.
    let value = (sample.clamp(-1.0, 1.0) * f32::from(i16::MAX)) as i16;
    bytes.extend_from_slice(&value.to_le_bytes());
  }
  bytes
}

/// The longest chunk: a second under the API's limit, so a container
/// rounding a boundary never pushes one over it.
pub(crate) fn chunk_limit(rate: u32) -> usize {
  contract().max_audio_seconds.saturating_sub(1).max(1) * rate as usize
}

/// The longest chunk a short final piece may join into: the chunk limit plus
/// part of the second it keeps in reserve.
fn join_limit(rate: u32) -> usize {
  chunk_limit(rate) + samples_in(JOIN_RESERVE_MILLIS, rate)
}

/// Where to cut inside `search`: the middle of its quietest `window`-long
/// stretch, so a boundary falls in a pause rather than inside a word.
fn quietest_cut(samples: &[f32], search: Range<usize>, window: usize) -> usize {
  let search = search.start.min(samples.len())..search.end.min(samples.len());
  if window == 0 || search.len() <= window {
    return search.start + search.len() / 2;
  }
  let hop = (window / 4).max(1);
  let energy = |start: usize| {
    samples[start..start + window]
      .iter()
      .map(|sample| f64::from(*sample).powi(2))
      .sum::<f64>()
  };
  let quietest = (search.start..=search.end - window)
    .step_by(hop)
    .min_by(|left, right| energy(*left).total_cmp(&energy(*right)))
    .unwrap_or(search.start);
  quietest + window / 2
}

/// How far before the chunk limit a cut is looked for.
fn cut_search(rate: u32) -> usize {
  samples_in(CUT_SEARCH_MILLIS, rate).min(chunk_limit(rate) / 2)
}

/// Where audio longer than one chunk is cut: the quietest moment of the last
/// seconds before the chunk limit, so the first piece always fits. `None`
/// while the audio still fits one chunk. Recording cuts a stretch that grows
/// this long the same way, so no stretch is longer than a chunk.
pub fn cap_cut(samples: &[f32], rate: u32) -> Option<usize> {
  let limit = chunk_limit(rate);
  (samples.len() > limit).then(|| {
    quietest_cut(
      samples,
      limit - cut_search(rate)..limit,
      samples_in(QUIET_WINDOW_MILLIS, rate),
    )
  })
}

/// The pieces a dictation is uploaded in: each at most the chunk limit, cut
/// at the quietest moment of the last seconds before it. A final piece too
/// short to transcribe well joins the one before it when the two still fit
/// the API's limit; otherwise the two are split again around their middle.
pub fn chunk_bounds(samples: &[f32], rate: u32) -> Vec<Range<usize>> {
  let window = samples_in(QUIET_WINDOW_MILLIS, rate);
  let search = cut_search(rate);
  let mut bounds = Vec::new();
  let mut start = 0;
  while let Some(cut) = cap_cut(&samples[start..], rate) {
    bounds.push(start..start + cut);
    start += cut;
  }
  bounds.push(start..samples.len());
  let short_tail = bounds.len() >= 2
    && bounds
      .last()
      .is_some_and(|last| last.len() < samples_in(MIN_CHUNK_MILLIS, rate));
  if short_tail && let (Some(last), Some(previous)) = (bounds.pop(), bounds.pop()) {
    if last.end - previous.start <= join_limit(rate) {
      bounds.push(previous.start..last.end);
    } else {
      let middle = previous.start + (last.end - previous.start) / 2;
      let cut = quietest_cut(samples, middle - search / 2..middle + search / 2, window);
      bounds.push(previous.start..cut);
      bounds.push(cut..last.end);
    }
  }
  bounds
}

/// The chunks a stretch is uploaded in. Every one goes: the stretch was
/// already found to hold speech when it was taken
/// (`dictation_live::Transcription::add`), and judging a piece again
/// here by a stricter rule would drop the soft last word the pause gate
/// heard.
pub fn chunks(samples: &[f32], rate: u32) -> Vec<&[f32]> {
  chunk_bounds(samples, rate)
    .into_iter()
    .map(|range| &samples[range])
    .collect()
}

fn client(timeout: Duration) -> Result<DesktopHttpClient, String> {
  DesktopHttpClient::new(HttpClientOptions {
    redirect: reqwest::redirect::Policy::none(),
    timeout: Some(timeout),
  })
  .map_err(request_cause_logged(FAILURE))
}

fn refused(status: reqwest::StatusCode) -> String {
  format!("stella AI refused the request: {status}")
}

async fn read_bounded(response: reqwest::Response) -> Result<Vec<u8>, String> {
  let status = response.status();
  if !status.is_success() {
    if matches!(
      status,
      reqwest::StatusCode::TOO_MANY_REQUESTS | reqwest::StatusCode::SERVICE_UNAVAILABLE
    ) {
      let delay = retry_after_delay(response.headers());
      crate::dictation_live::CloudBudget::shared().note_retry_after(delay);
    }
    return Err(classify_status_error(status, &[]));
  }
  read_body(response, MAX_RESPONSE_BYTES).await
}

async fn read_body(
  mut response: reqwest::Response,
  limit: usize,
) -> Result<Vec<u8>, String> {
  let mut body = Vec::new();
  while let Some(chunk) = response.chunk().await.map_err(request_cause_logged(AWAY))? {
    if body.len() + chunk.len() > limit {
      return Err("stella AI answer is too large".to_string());
    }
    body.extend_from_slice(&chunk);
  }
  Ok(body)
}

#[derive(Deserialize)]
struct Refusal {
  code: Option<String>,
}

/// Whether a refused chunk was refused for its model: the API no longer
/// offers it (503 with its code), or does not know it (422, the request's
/// shape; the model id is the only field taken from the model list).
fn refuses_model(status: reqwest::StatusCode, body: &[u8]) -> bool {
  status == reqwest::StatusCode::UNPROCESSABLE_ENTITY
    || (status == reqwest::StatusCode::SERVICE_UNAVAILABLE
      && serde_json::from_slice::<Refusal>(body)
        .ok()
        .and_then(|refusal| refusal.code)
        .is_some_and(|code| code == MODEL_UNAVAILABLE_CODE))
}

/// Delay to honor after a transient 429/503 refusal, using the shared retry
/// rule in [`crate::dictation_live::retry_after_from_header`].
fn retry_after_delay(headers: &reqwest::header::HeaderMap) -> Duration {
  let raw = headers
    .get(reqwest::header::RETRY_AFTER)
    .and_then(|value| value.to_str().ok());
  crate::dictation_live::retry_after_from_header(raw, chrono::Utc::now())
}

/// Maps a non-success HTTP status and body to a model refusal, BUSY (429/503),
/// AWAY (408/5xx), one-shot auth refresh (401/403), or permanent 4xx refusal.
fn classify_status_error(status: reqwest::StatusCode, body: &[u8]) -> String {
  if refuses_model(status, body) {
    return MODEL_REFUSED.to_string();
  }
  if matches!(
    status,
    reqwest::StatusCode::TOO_MANY_REQUESTS | reqwest::StatusCode::SERVICE_UNAVAILABLE
  ) {
    return BUSY.to_string();
  }
  if status == reqwest::StatusCode::REQUEST_TIMEOUT || status.is_server_error() {
    return AWAY.to_string();
  }
  if matches!(
    status,
    reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN
  ) {
    return AUTH_REFUSED.to_string();
  }
  refused(status)
}

/// Classifies an internal transcription error into [`CloudError::Busy`],
/// [`CloudError::Away`], or [`CloudError::No`]. A 401/403 triggers at most one
/// sign-in/feature refresh before counting as `No`.
fn classify_transcribe_error(
  err: String,
  auth_refreshed: &mut bool,
  on_auth_refresh: impl FnOnce(),
) -> CloudError {
  if err == BUSY {
    return CloudError::Busy;
  }
  if err == AWAY || err == TIMED_OUT {
    return CloudError::Away;
  }
  if err == AUTH_REFUSED && !*auth_refreshed {
    *auth_refreshed = true;
    on_auth_refresh();
    return CloudError::Away;
  }
  CloudError::No(err)
}

/// A chunk's answer: [`MODEL_REFUSED`], [`BUSY`] (noting server `Retry-After`
/// in [`CloudBudget::shared`]), [`AWAY`], [`AUTH_REFUSED`], or permanent 4xx.
async fn read_chunk_answer(response: reqwest::Response) -> Result<Vec<u8>, String> {
  let status = response.status();
  if status.is_success() {
    return read_body(response, MAX_RESPONSE_BYTES).await;
  }
  let delay = matches!(
    status,
    reqwest::StatusCode::TOO_MANY_REQUESTS | reqwest::StatusCode::SERVICE_UNAVAILABLE
  )
  .then(|| retry_after_delay(response.headers()));
  let body = read_body(response, MAX_REFUSAL_BYTES)
    .await
    .unwrap_or_default();
  let classified = classify_status_error(status, &body);
  if classified == BUSY
    && let Some(delay) = delay
  {
    crate::dictation_live::CloudBudget::shared().note_retry_after(delay);
  }
  Err(classified)
}

/// `future`'s result, or `elapsed` once `limit` passes.
async fn within<T>(
  limit: Duration,
  elapsed: &str,
  future: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
  tokio::time::timeout(limit, future)
    .await
    .unwrap_or_else(|_elapsed| Err(elapsed.to_string()))
}

/// The dictation account, read within [`ACCOUNT_TIMEOUT`], and only while the
/// server enables stella AI transcription for that same account.
async fn cloud_account(app: &AppHandle) -> Result<AccountRequest, String> {
  cloud_account_within(app, ACCOUNT_TIMEOUT).await
}

/// The dictation account within `limit`. Every request holds the account
/// lease while it runs, so a recording piece queued behind others waits for
/// them inside its own budget rather than the live dictation bound.
async fn cloud_account_within(
  app: &AppHandle,
  limit: Duration,
) -> Result<AccountRequest, String> {
  let account = within(limit, TIMED_OUT, dictation_account(app)).await?;
  let bound = app
    .try_state::<FeatureGates>()
    .and_then(|gates| gates.account_binding(DesktopFeature::DictationCloud))
    .is_some_and(|(_, namespace)| account.local_data_namespace() == namespace);
  if bound {
    Ok(account)
  } else {
    Err(UNAVAILABLE.to_string())
  }
}

/// One transcribed cloud chunk and its normalized detected language, if any.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CloudTranscript {
  pub text: String,
  pub detected_language: Option<&'static str>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Transcript {
  text: String,
  #[serde(default)]
  detected_language: Option<String>,
}

fn parse_transcript(body: &[u8]) -> Result<CloudTranscript, String> {
  // A serde error is never logged with its message: it can quote the text.
  serde_json::from_slice::<Transcript>(body)
    .map(|transcript| CloudTranscript {
      text: transcript.text,
      detected_language: crate::dictation_language::normalize_detected(
        transcript.detected_language.as_deref(),
      ),
    })
    .map_err(|_error| FAILURE.to_string())
}

/// Where a chunk goes besides its audio: the model, the language, the
/// speaker's custom words for a model that reads them and, for a recording
/// filed under a matter, that matter, whose names the API adds to the
/// vocabulary. A recording's piece also names itself, the same on every
/// attempt, so a retried piece is counted once.
struct ChunkRequest<'a> {
  model_id: Option<&'a str>,
  language: Option<&'a str>,
  /// Empty: no vocabulary field, as an older API expects.
  vocabulary: &'a [String],
  matter_id: Option<&'a str>,
  piece_id: Option<&'a str>,
  timeout: Duration,
}

fn chunk_form(
  wav: Vec<u8>,
  chunk: &ChunkRequest<'_>,
) -> Result<reqwest::multipart::Form, String> {
  let file = reqwest::multipart::Part::bytes(wav)
    .file_name("dictation.wav")
    .mime_str("audio/wav")
    .map_err(request_cause_logged(FAILURE))?;
  let mut form = reqwest::multipart::Form::new().part("file", file);
  if let Some(model_id) = chunk.model_id {
    form = form.text("modelId", model_id.to_string());
  }
  if let Some(language) = chunk.language {
    form = form.text("language", language.to_string());
  }
  if !chunk.vocabulary.is_empty() {
    // Never logged: the words are the speaker's own.
    let vocabulary =
      serde_json::to_string(chunk.vocabulary).map_err(|_error| FAILURE.to_string())?;
    form = form.text("vocabulary", vocabulary);
  }
  if let Some(matter_id) = chunk.matter_id {
    form = form.text("matterId", matter_id.to_string());
  }
  if let Some(piece_id) = chunk.piece_id {
    form = form.text("pieceId", piece_id.to_string());
  }
  Ok(form)
}

async fn send_chunk(
  permission: Permission<'_>,
  account: &AccountRequest,
  wav: Vec<u8>,
  chunk: ChunkRequest<'_>,
) -> Result<CloudTranscript, String> {
  let permission = permission.for_audio();
  if !permission.allows(&account.local_data_namespace()) {
    return Err(UNAVAILABLE.to_string());
  }
  let form = chunk_form(wav, &chunk)?;
  let response = permission
    .send_ai(
      account,
      &client(chunk.timeout)?,
      &contract().transcribe_path,
      |request| request.multipart(form),
      request_cause_logged(AWAY),
    )
    .await?;
  chunk_transcript(response).await
}

async fn send_recording_chunk(
  account: &AccountRequest,
  wav: Vec<u8>,
  chunk: ChunkRequest<'_>,
) -> Result<String, String> {
  let form = chunk_form(wav, &chunk)?;
  let response = crate::http_client::device_proof_request(
    client(chunk.timeout)?
      .post(format!(
        "{}{}",
        account.api_base_url,
        contract().transcribe_path
      ))
      .multipart(form),
    &account.device_key,
    Some(&account.credential.key),
    None,
  )?
  .send()
  .await
  .map_err(request_cause_logged(AWAY))?;
  chunk_transcript(response)
    .await
    .map(|transcript| transcript.text)
}

async fn chunk_transcript(
  response: reqwest::Response,
) -> Result<CloudTranscript, String> {
  let body = read_chunk_answer(response).await?;
  parse_transcript(&body)
}

fn deadline_after(limit: Duration) -> tokio::time::Instant {
  tokio::time::Instant::now() + limit
}

/// Runs one active request within `min(max_cap, deadline_left)` using
/// `now` as the clock. Hitting `max_cap` or `deadline` returns [`TIMED_OUT`]
/// (`Away`).
async fn run_timed_with<T, F>(
  max_cap: Duration,
  deadline: Option<Duration>,
  now: impl Fn() -> Duration,
  make: impl FnOnce(Duration) -> F,
) -> Result<T, String>
where
  F: Future<Output = Result<T, String>>,
{
  let cap = match deadline {
    Some(dl) => max_cap.min(dl.saturating_sub(now())),
    None => max_cap,
  };
  if cap.is_zero() {
    return Err(TIMED_OUT.to_string());
  }
  make(cap).await
}

/// Runs one active request within `min(max_cap, deadline_left)`. Hitting
/// `max_cap` or `deadline` returns [`TIMED_OUT`] (`Away`).
async fn run_timed<T, F>(
  max_cap: Duration,
  deadline: Option<tokio::time::Instant>,
  make: impl FnOnce(Duration) -> F,
) -> Result<T, String>
where
  F: Future<Output = Result<T, String>>,
{
  let epoch = tokio::time::Instant::now();
  let deadline_dur = deadline.map(|dl| dl.saturating_duration_since(epoch));
  run_timed_with(
    max_cap,
    deadline_dur,
    || epoch.elapsed(),
    |cap| within(cap, TIMED_OUT, make(cap)),
  )
  .await
}

/// Sends `pieces` in order, acquiring a budget slot via `acquire_slot` before
/// each piece outside any upload timeout, preserving the normalized detected
/// language.
async fn upload_transcripts_with_slots<SF, F>(
  pieces: Vec<Vec<u8>>,
  allowed: impl Fn() -> bool,
  mut acquire_slot: impl FnMut() -> SF,
  mut send: impl FnMut(Vec<u8>) -> F,
) -> Result<CloudTranscript, String>
where
  SF: Future<Output = Result<(), String>>,
  F: Future<Output = Result<CloudTranscript, String>>,
{
  let mut texts = Vec::with_capacity(pieces.len());
  let mut detected_language = None;
  for piece in pieces {
    acquire_slot().await?;
    if !allowed() {
      return Err(STOPPED.to_string());
    }
    let transcript = send(piece).await?;
    if detected_language.is_none() && !transcript.text.trim().is_empty() {
      detected_language = transcript.detected_language;
    }
    texts.push(transcript.text.trim().to_string());
  }
  Ok(CloudTranscript {
    text: texts
      .into_iter()
      .filter(|text| !text.is_empty())
      .collect::<Vec<_>>()
      .join(" "),
    detected_language,
  })
}

/// Sends `pieces` in order, acquiring a budget slot via `acquire_slot` before
/// each piece outside any upload timeout.
#[cfg(test)]
async fn upload_with_slots<SF, F>(
  pieces: Vec<Vec<u8>>,
  allowed: impl Fn() -> bool,
  acquire_slot: impl FnMut() -> SF,
  mut send: impl FnMut(Vec<u8>) -> F,
) -> Result<String, String>
where
  SF: Future<Output = Result<(), String>>,
  F: Future<Output = Result<String, String>>,
{
  upload_transcripts_with_slots(pieces, allowed, acquire_slot, |piece| {
    let fut = send(piece);
    async move {
      fut.await.map(|text| CloudTranscript {
        text,
        detected_language: None,
      })
    }
  })
  .await
  .map(|transcript| transcript.text)
}

/// The model a dictation uses: the stored one while the region still offers
/// it; a model of its class when it was withdrawn; the region's default
/// when none is stored. A replacement then becomes the stored one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelChoice {
  pub model_id: String,
  /// The stored model is missing or no longer offered.
  pub replaces_stored: bool,
}

/// Why a dictation has no stella AI model.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoModel {
  /// The region offers nothing to choose from.
  NoneOffered,
  /// The stored model is no longer offered and none of its class is: the
  /// speaker picks another, so nothing goes to a provider, place or
  /// retention they did not choose.
  Withdrawn,
}

pub fn choose_model(
  stored: Option<&str>,
  stored_class: Option<&ModelClass>,
  offered: &CloudModels,
) -> Result<ModelChoice, NoModel> {
  if let Some(stored) = stored {
    if offered.offers(stored) {
      return Ok(ModelChoice {
        model_id: stored.to_string(),
        replaces_stored: false,
      });
    }
    return stored_class
      .and_then(|class| same_class_model(class, stored, offered))
      .map(|model_id| ModelChoice {
        model_id: model_id.to_string(),
        replaces_stored: true,
      })
      .ok_or(NoModel::Withdrawn);
  }
  // Never starts on a model whose provider keeps the audio: that one is
  // used only once picked where its warning shows.
  let without_warning = |model_id: &str| {
    offered
      .models
      .iter()
      .any(|model| model.id == model_id && !model.retains_data)
  };
  offered
    .default_model_id
    .as_deref()
    .filter(|default| without_warning(default))
    .or_else(|| {
      offered
        .models
        .iter()
        .find(|model| !model.retains_data)
        .map(|model| model.id.as_str())
    })
    .map(|model_id| ModelChoice {
      model_id: model_id.to_string(),
      replaces_stored: true,
    })
    .ok_or(NoModel::NoneOffered)
}

/// A model other than `except` of the same provider, on the same side of
/// the region and keeping the audio exactly when `class` does, the region's
/// default first.
fn same_class_model<'a>(
  class: &ModelClass,
  except: &str,
  offered: &'a CloudModels,
) -> Option<&'a str> {
  let same_class = |model_id: &str| {
    model_id != except && offered.class_of(model_id).as_ref() == Some(class)
  };
  offered
    .default_model_id
    .as_deref()
    .filter(|default| same_class(default))
    .or_else(|| {
      offered
        .models
        .iter()
        .map(|model| model.id.as_str())
        .find(|model_id| same_class(model_id))
    })
}

/// Runs `future` until it finishes or `cancelled` becomes true, dropping an
/// in-flight request immediately on cancel.
async fn run_cancellable<T>(
  cancelled: &AtomicBool,
  future: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
  let cancel = async {
    while !cancelled.load(Ordering::SeqCst) {
      tokio::time::sleep(crate::dictation_live::WAIT_POLL_STEP).await;
    }
  };
  tokio::select! {
    biased;
    () = cancel => Err(STOPPED.to_string()),
    result = future => result,
  }
}

/// Outcome of [`CloudSession::transcribe`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CloudError {
  /// 429 or non-model-refusal 503 (or slot wait exhausted): server says wait.
  Busy,
  /// Network error, reset, timeout, 5xx, account lease unavailable, or first
  /// 401/403 refresh.
  Away,
  /// Permanent refusal or cancellation.
  No(String),
}

/// One dictation's way to stella AI. Every stretch is uploaded the way a
/// whole recording once was: chunk by chunk, each within [`CHUNK_TIMEOUT`]
/// and only while stella AI is still chosen. The model is chosen once, from
/// the model list the press looked up. A model the API refuses has the list
/// read again once, and the refused chunk goes again with the model it then
/// gives, if that is another one.
pub struct CloudSession {
  app: AppHandle,
  binding: Option<Binding>,
  stored_model: Option<String>,
  /// The stored model could not be read at the press, so `stored_model`
  /// says nothing about the speaker's choice: this dictation sends nothing
  /// to stella AI, even if a model is picked while it records.
  stored_model_unreadable: bool,
  language: Option<&'static str>,
  /// The speaker's custom words, sent only if the chosen model reads them.
  vocabulary: Vec<String>,
  model: Option<ChosenModel>,
  /// Shared cancellation flag for interrupting slot waits.
  cancelled: Arc<AtomicBool>,
  /// The model list lookup the press started, until the first request.
  pressed: Option<tauri::async_runtime::JoinHandle<Result<Looked, String>>>,
  /// When the model list was at hand, once a request chose the model.
  list_read: Option<ListRead>,
  /// The list was read again after the API refused the model.
  read_again: bool,
  /// Sign-in / feature access was refreshed once after a 401/403 refusal.
  auth_refreshed: bool,
}

/// The model a dictation uses, whether it reads vocabulary, and where its
/// audio goes as the list said when it was chosen.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ChosenModel {
  id: String,
  takes_vocabulary: bool,
  class: Option<ModelClass>,
}

/// Where a model's audio goes: who runs it, on which side of the
/// organization's region, and whether its provider keeps the audio.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelClass {
  provider: String,
  outside_region: bool,
  retains_data: bool,
}

impl CloudSession {
  pub fn new(
    app: AppHandle,
    binding: Option<Binding>,
    stored_model: Option<String>,
    language: Option<&'static str>,
    vocabulary: Vec<String>,
  ) -> Self {
    let stored_model_unreadable = dictation::cloud_model_unreadable(&app);
    Self {
      app,
      binding,
      stored_model,
      stored_model_unreadable,
      language,
      vocabulary,
      model: None,
      cancelled: Arc::new(AtomicBool::new(false)),
      pressed: None,
      list_read: None,
      read_again: false,
      auth_refreshed: false,
    }
  }

  /// Attaches the dictation's shared cancellation flag so async slot waits
  /// stop promptly on cancel, sign-out, off, or quit.
  pub fn with_cancelled(mut self, cancelled: Arc<AtomicBool>) -> Self {
    self.cancelled = cancelled;
    self
  }

  /// Starts looking up the model list now, at the press, so the first
  /// request does not wait for it: the kept list answers at once, otherwise
  /// it is read beside recording.
  pub fn look_up_models(&mut self) {
    let app = self.app.clone();
    self.pressed = Some(tauri::async_runtime::spawn(
      async move { looked_up(&app).await },
    ));
  }

  /// Whether this session can attempt a cloud request at all.
  pub(crate) fn is_ready(&self) -> bool {
    !self.stored_model_unreadable && self.binding.is_some()
  }

  /// Splits `samples` into WAV pieces bounded by the API contract, rejecting
  /// cancelled sessions or oversized pieces before any request.
  fn prepare_pieces(
    cancelled: &AtomicBool,
    samples: &[f32],
  ) -> Result<Vec<Vec<u8>>, CloudError> {
    if samples.is_empty() {
      return Ok(Vec::new());
    }
    if cancelled.load(Ordering::SeqCst) {
      return Err(CloudError::No(STOPPED.to_string()));
    }
    let pieces = chunks(samples, MODEL_SAMPLE_RATE)
      .into_iter()
      .map(|piece| wav(piece, MODEL_SAMPLE_RATE))
      .collect::<Vec<_>>();
    if pieces
      .iter()
      .any(|piece| piece.len() > contract().max_audio_bytes)
    {
      return Err(CloudError::No(
        "dictation audio is larger than stella AI accepts".to_string(),
      ));
    }
    Ok(pieces)
  }

  /// The text and normalized detected language of one stretch of 16 kHz audio,
  /// or an error that names no audio and no text. When `limit` is `Some`, the
  /// entire attempt (including any extra piece or model-refusal retry) is
  /// bounded to at most `limit`. When `language_override` is `Some`, it
  /// overrides this session's default language hint for this call only.
  pub(crate) fn transcribe_with_language(
    &mut self,
    samples: &[f32],
    limit: Option<Duration>,
    language_override: Option<&'static str>,
  ) -> Result<CloudTranscript, CloudError> {
    let pieces = Self::prepare_pieces(&self.cancelled, samples)?;
    if pieces.is_empty() {
      return Ok(CloudTranscript {
        text: String::new(),
        detected_language: None,
      });
    }
    let cancelled = Arc::clone(&self.cancelled);
    let transcript = tauri::async_runtime::block_on(run_cancellable(
      &cancelled,
      self.send_within(limit, pieces, language_override),
    ));
    match transcript {
      Ok(transcript) => {
        self.auth_refreshed = false;
        Ok(transcript)
      }
      Err(err) => Err(classify_transcribe_error(
        err,
        &mut self.auth_refreshed,
        || {
          crate::feature_access::refresh_now(
            crate::feature_access::RefreshCause::DictationAiRefused,
          );
        },
      )),
    }
  }

  /// The model this dictation uses, once a request chose it.
  pub fn model_id(&self) -> Option<&str> {
    self.model.as_ref().map(|model| model.id.as_str())
  }

  /// When the model list was at hand, and whether it was read again after
  /// the API refused the model; `None` before a request chose the model.
  pub fn list_read(&self) -> Option<(ListRead, bool)> {
    self.list_read.map(|read| (read, self.read_again))
  }

  /// The model [`choose_model`] gives. A withdrawn model with none of its
  /// class offered sends nothing to stella AI: the speaker is told to pick
  /// another, and this computer transcribes the dictation.
  async fn model(&mut self) -> Result<ChosenModel, String> {
    if let Some(model) = &self.model {
      return Ok(model.clone());
    }
    let pressed = match self.pressed.take() {
      Some(lookup) => Some(
        lookup
          .await
          .unwrap_or_else(|_stopped| Err(FAILURE.to_string())),
      ),
      None => None,
    };
    // The list the press read is used only for the account this request
    // goes to.
    let (namespace, fetch) = models_read(cloud_account(&self.app).await?);
    let (looked, read) = dictation_models::at_request(
      dictation_models::shared(),
      pressed,
      namespace,
      || fetch,
    )
    .await?;
    self.list_read = Some(read);
    if self.stored_model_unreadable || dictation::cloud_model_unreadable(&self.app) {
      return Err(MODEL_UNREADABLE.to_string());
    }
    let stored_class = dictation::cloud_model_class(&self.app);
    let choice = choose_model(
      self.stored_model.as_deref(),
      stored_class.as_ref(),
      &looked.models,
    )
    .map_err(|missing| no_model(&self.app, missing))?;
    self.adopt(&choice, &looked.models)
  }

  /// Makes `choice` this dictation's model, and the stored one where it
  /// replaces it.
  fn adopt(
    &mut self,
    choice: &ModelChoice,
    offered: &CloudModels,
  ) -> Result<ChosenModel, String> {
    // Also for the stored model itself: its class is kept, as for one
    // stored before classes were; nothing is written when it is.
    dictation::adopt_cloud_model(
      &self.app,
      &choice.model_id,
      offered.class_of(&choice.model_id),
    )?;
    if choice.replaces_stored {
      self.stored_model = Some(choice.model_id.clone());
    }
    let model = ChosenModel {
      id: choice.model_id.clone(),
      takes_vocabulary: offered.takes_vocabulary(&choice.model_id),
      class: offered.class_of(&choice.model_id),
    };
    self.model = Some(model.clone());
    Ok(model)
  }

  async fn send_within(
    &mut self,
    limit: Option<Duration>,
    pieces: Vec<Vec<u8>>,
    language_override: Option<&'static str>,
  ) -> Result<CloudTranscript, String> {
    let deadline = limit.map(deadline_after);
    let model = RefCell::new(
      run_timed(ACCOUNT_TIMEOUT + MODELS_TIMEOUT, deadline, |_| self.model()).await?,
    );
    let may_read_again = Cell::new(!self.read_again);
    let replacement = RefCell::new(None);
    let app = &self.app;
    let language = language_override.or(self.language);
    let words = &self.vocabulary;
    let stored = self.stored_model.as_deref();
    let refused_model = model.borrow().clone();
    let binding = self.binding.as_ref().ok_or(UNAVAILABLE)?;
    let cancelled = &self.cancelled;
    let shared_budget = CloudBudget::shared();
    let first_slot_taken = Cell::new(true);
    let take_extra_slot = || {
      let shared_budget = &shared_budget;
      let first_slot_taken = &first_slot_taken;
      async move {
        if first_slot_taken.replace(false) {
          return Ok(());
        }
        let max_wait = deadline.map_or(CLOUD_WINDOW, |dl| {
          dl.saturating_duration_since(tokio::time::Instant::now())
        });
        match shared_budget.wait_and_take(0, max_wait, cancelled).await {
          SlotWait::Taken => Ok(()),
          SlotWait::Cancelled => Err(STOPPED.to_string()),
          SlotWait::TimedOut => Err(BUSY.to_string()),
        }
      }
    };
    let transcript = upload_transcripts_with_slots(
      pieces,
      || dictation::cloud_chosen(app) && !cancelled.load(Ordering::SeqCst),
      take_extra_slot,
      |piece| {
        let refused_model = &refused_model;
        send_replacing(
          piece,
          &model,
          &may_read_again,
          &replacement,
          move |piece, model| async move {
            run_timed(CHUNK_TIMEOUT, deadline, |timeout| {
              send_piece(app, binding, piece, &model, language, words, timeout)
            })
            .await
          },
          move || {
            replace_for_retry(
              deadline,
              move || replacing(app, stored, refused_model),
              take_extra_slot,
              move || dictation::cloud_chosen(app) && !cancelled.load(Ordering::SeqCst),
            )
          },
        )
      },
    )
    .await;
    self.read_again |= !may_read_again.get();
    if let Some((choice, offered)) = replacement.into_inner() {
      self.adopt(&choice, &offered)?;
    }
    transcript
  }
}

/// Real [`CloudSession`] upload pipeline (`chunks`, `wav`, `upload_with_slots`,
/// `run_timed_with`, `CloudBudget` slots, `CHUNK_TIMEOUT`, and
/// `classify_transcribe_error`) parameterized only by the HTTP transport and
/// injected clock for deterministic tests.
#[cfg(test)]
pub(crate) struct CloudSessionCore {
  cancelled: Arc<AtomicBool>,
  auth_refreshed: bool,
  cloud_budget: CloudBudget,
}

#[cfg(test)]
impl CloudSessionCore {
  pub(crate) fn new(cloud_budget: CloudBudget, cancelled: Arc<AtomicBool>) -> Self {
    Self {
      cancelled,
      auth_refreshed: false,
      cloud_budget,
    }
  }

  pub(crate) fn transcribe_with<SendPiece, Sleep>(
    &mut self,
    samples: &[f32],
    limit: Option<Duration>,
    mut send_piece: SendPiece,
    mut sleep: Sleep,
  ) -> Result<String, CloudError>
  where
    SendPiece: FnMut(&[u8], Duration) -> Result<String, String>,
    Sleep: FnMut(Duration),
  {
    let pieces = CloudSession::prepare_pieces(&self.cancelled, samples)?;
    if pieces.is_empty() {
      return Ok(String::new());
    }
    let deadline = limit.map(|l| self.cloud_budget.now() + l);
    let first_slot_taken = Cell::new(true);
    let cloud_budget = &self.cloud_budget;
    let cancelled = &self.cancelled;
    let sleep_cell = RefCell::new(&mut sleep);
    let send_cell = RefCell::new(&mut send_piece);
    let take_extra_slot = || {
      let first_slot_taken = &first_slot_taken;
      let sleep_cell = &sleep_cell;
      async move {
        if first_slot_taken.replace(false) {
          return Ok(());
        }
        let max_wait =
          deadline.map_or(CLOUD_WINDOW, |dl| dl.saturating_sub(cloud_budget.now()));
        let outcome = cloud_budget
          .wait_and_take_with(0, max_wait, cancelled, |step| {
            (sleep_cell.borrow_mut())(step);
            std::future::ready(())
          })
          .await;
        match outcome {
          SlotWait::Taken => Ok(()),
          SlotWait::Cancelled => Err(STOPPED.to_string()),
          SlotWait::TimedOut => Err(BUSY.to_string()),
        }
      }
    };
    let future = upload_with_slots(
      pieces,
      || !cancelled.load(Ordering::SeqCst),
      take_extra_slot,
      |piece| {
        let send_cell = &send_cell;
        async move {
          run_timed_with(
            CHUNK_TIMEOUT,
            deadline,
            || cloud_budget.now(),
            |timeout| {
              let res = (send_cell.borrow_mut())(&piece, timeout);
              std::future::ready(res)
            },
          )
          .await
        }
      },
    );
    let waker = std::task::Waker::noop();
    let mut cx = std::task::Context::from_waker(waker);
    let mut pinned = std::pin::pin!(future);
    let outcome = match pinned.as_mut().poll(&mut cx) {
      std::task::Poll::Ready(res) => res,
      std::task::Poll::Pending => {
        unreachable!("synchronous test transport future must complete immediately")
      }
    };
    match outcome {
      Ok(text) => {
        self.auth_refreshed = false;
        Ok(text)
      }
      Err(err) => Err(classify_transcribe_error(
        err,
        &mut self.auth_refreshed,
        || {},
      )),
    }
  }
}

/// Reads a replacement model within `ACCOUNT_TIMEOUT + MODELS_TIMEOUT` and
/// `deadline`, then acquires a retry slot and re-checks whether cloud
/// transcription is allowed.
async fn replace_for_retry<X, R, RFut, S, SFut, A>(
  deadline: Option<tokio::time::Instant>,
  find_replacement: R,
  take_retry_slot: S,
  still_allowed: A,
) -> Result<Option<(ChosenModel, X)>, String>
where
  R: FnOnce() -> RFut,
  RFut: Future<Output = Result<Option<(ChosenModel, X)>, String>>,
  S: FnOnce() -> SFut,
  SFut: Future<Output = Result<(), String>>,
  A: FnOnce() -> bool,
{
  let next = run_timed(ACCOUNT_TIMEOUT + MODELS_TIMEOUT, deadline, |_| {
    find_replacement()
  })
  .await?;
  if next.is_some() {
    take_retry_slot().await?;
    if !still_allowed() {
      return Err(STOPPED.to_string());
    }
  }
  Ok(next)
}

/// The model list for the dictation account: the kept one while it is
/// fresh and was read for that account, otherwise the list as the API
/// gives it now, which is then kept.
async fn looked_up(app: &AppHandle) -> Result<Looked, String> {
  let (namespace, fetch) = models_read(cloud_account(app).await?);
  dictation_models::look_up(dictation_models::shared(), namespace, || fetch).await
}

/// After the API refused `refused`: the model list read again, and the model
/// [`replacement_choice`] allows, with the choice and the list for
/// [`CloudSession::adopt`].
async fn replacing(
  app: &AppHandle,
  stored: Option<&str>,
  refused: &ChosenModel,
) -> Result<Option<(ChosenModel, (ModelChoice, CloudModels))>, String> {
  let (namespace, fetch) = models_read(cloud_account(app).await?);
  let looked =
    dictation_models::read_again(dictation_models::shared(), namespace, || fetch)
      .await?;
  Ok(
    replacement_choice(stored, refused, &looked.models).map(|choice| {
      let model = ChosenModel {
        id: choice.model_id.clone(),
        takes_vocabulary: looked.models.takes_vocabulary(&choice.model_id),
        class: looked.models.class_of(&choice.model_id),
      };
      (model, (choice, looked.models))
    }),
  )
}

/// The model a piece the API refused may go to once more: the stored one
/// while the list still offers it, otherwise only one of the same provider,
/// on the same side of the region and keeping the audio exactly when the
/// refused one did, the region's default first. The audio then reaches no
/// party, place or retention the speaker did not choose; without such a
/// model, or with the refused one's provider unknown, it goes to no other
/// model.
fn replacement_choice(
  stored: Option<&str>,
  refused: &ChosenModel,
  offered: &CloudModels,
) -> Option<ModelChoice> {
  if let Some(stored) = stored.filter(|stored| offered.offers(stored)) {
    return Some(ModelChoice {
      model_id: stored.to_string(),
      replaces_stored: false,
    });
  }
  let class = refused.class.as_ref()?;
  same_class_model(class, &refused.id, offered).map(|model_id| ModelChoice {
    model_id: model_id.to_string(),
    replaces_stored: true,
  })
}

/// Sends `piece` with the model in `model`. When the API refuses that model
/// and the list may still be read again, `replace` reads it once; if it
/// gives another model, the piece goes again with that one, which becomes
/// `model`, and what came with it is kept in `replaced`.
async fn send_replacing<T, X, S, F, R, G>(
  piece: Vec<u8>,
  model: &RefCell<ChosenModel>,
  may_read_again: &Cell<bool>,
  replaced: &RefCell<Option<X>>,
  mut send: S,
  replace: R,
) -> Result<T, String>
where
  S: FnMut(Vec<u8>, ChosenModel) -> F,
  F: Future<Output = Result<T, String>>,
  R: FnOnce() -> G,
  G: Future<Output = Result<Option<(ChosenModel, X)>, String>>,
{
  let current = model.borrow().clone();
  let spare = may_read_again.get().then(|| piece.clone());
  let text = send(piece, current.clone()).await;
  let refused = matches!(&text, Err(error) if error == MODEL_REFUSED);
  let Some(piece) = spare.filter(|_spare| refused) else {
    return text;
  };
  may_read_again.set(false);
  let Some((next, extra)) = replace()
    .await?
    .filter(|(next, _extra)| next.id != current.id)
  else {
    return text;
  };
  model.replace(next.clone());
  replaced.replace(Some(extra));
  send(piece, next).await
}

/// One chunk of a dictation, bound to the account that started it.
async fn send_piece(
  app: &AppHandle,
  binding: &Binding,
  piece: Vec<u8>,
  model: &ChosenModel,
  language: Option<&str>,
  words: &[String],
  timeout: Duration,
) -> Result<CloudTranscript, String> {
  let gates = app.try_state::<FeatureGates>().ok_or(UNAVAILABLE)?;
  let permission = Permission::obtain(&gates, binding)
    .await
    .ok_or(UNAVAILABLE)?;
  let account = cloud_account(app).await?;
  let transcript = send_chunk(
    permission,
    &account,
    piece,
    ChunkRequest {
      model_id: Some(&model.id),
      language,
      vocabulary: chunk_vocabulary(model.takes_vocabulary, words),
      matter_id: None,
      piece_id: None,
      timeout,
    },
  )
  .await;
  drop(account);
  transcript
}

/// The error for a dictation with no model; a withdrawn one tells the
/// speaker to pick another in Settings → Dictation.
fn no_model(app: &AppHandle, missing: NoModel) -> String {
  match missing {
    NoModel::NoneOffered => UNAVAILABLE.to_string(),
    NoModel::Withdrawn => {
      crate::dictation_notice::on_model_withdrawn(app);
      MODEL_WITHDRAWN.to_string()
    }
  }
}

/// The custom words a chunk carries: none for a model that does not read
/// vocabulary, or from an API too old to say which models do.
fn chunk_vocabulary(takes_vocabulary: bool, words: &[String]) -> &[String] {
  if takes_vocabulary { words } else { &[] }
}

/// The model a recording is transcribed with: the one dictation uses, the
/// region's default where none is stored, one of its class where the
/// stored one is gone ([`choose_model`]). It
/// names the account it was read for, which every piece is sent for.
pub(crate) async fn recording_model(app: &AppHandle) -> Result<RecordingModel, String> {
  if dictation::cloud_model_unreadable(app) {
    return Err(MODEL_UNREADABLE.to_string());
  }
  let (namespace, offered) = namespaced_models(cloud_account(app).await?).await?;
  let (_, stored) = dictation::destination(app);
  let stored_class = dictation::cloud_model_class(app);
  let choice = choose_model(stored.as_deref(), stored_class.as_ref(), &offered)
    .map_err(|missing| no_model(app, missing))?;
  if choice.replaces_stored {
    dictation::adopt_cloud_model(
      app,
      &choice.model_id,
      offered.class_of(&choice.model_id),
    )?;
  }
  let model = offered
    .models
    .iter()
    .find(|model| model.id == choice.model_id)
    .ok_or_else(|| UNAVAILABLE.to_string())?;
  Ok(RecordingModel {
    id: model.id.clone(),
    display_name: model.display_name.clone(),
    provider: model.provider.clone(),
    retains_data: model.retains_data,
    takes_vocabulary: model.takes_vocabulary,
    account: namespace,
  })
}

/// The model a recording goes to, as its window names it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecordingModel {
  pub id: String,
  pub display_name: String,
  /// Who runs the model, as a name to show.
  pub provider: Option<String>,
  /// The provider keeps the audio; the window warns.
  pub retains_data: bool,
  /// The model reads vocabulary, so a piece carries the custom words.
  #[serde(skip)]
  pub takes_vocabulary: bool,
  /// The account the model was read for; never shown.
  #[serde(skip)]
  pub account: String,
}

/// A recording's piece, and where it goes.
pub(crate) struct RecordingPiece<'a> {
  pub model: &'a RecordingModel,
  /// The same on every attempt at this piece.
  pub piece_id: &'a str,
  pub language: Option<&'a str>,
  pub matter_id: Option<&'a str>,
  pub timeout: Duration,
}

/// Why a recording's piece has no text.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PieceFailure {
  /// The dictation account is no longer the one the recording started
  /// for; nothing was sent.
  AccountChanged,
  /// The API refused the recording's model; later pieces with the same model
  /// will be refused too.
  ModelRefused,
  /// stella AI did not transcribe it; trying again may.
  Failed(String),
}

fn classify_piece_error(error: String) -> PieceFailure {
  if error == MODEL_REFUSED {
    PieceFailure::ModelRefused
  } else {
    PieceFailure::Failed(error)
  }
}

/// The longest reply a saved transcript sends back.
const MAX_SAVED_REPLY_BYTES: usize = 64 * 1024;

/// How long the API may take to check, scan and file an uploaded recording:
/// it reads the whole file, up to the largest matter document.
const AUDIO_FINALIZE_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// Capture the window binding before preparing any documents. Each signed
/// request checks it again under the request lease. The presigned stream
/// checks between reads without holding that lease for a long upload.
#[derive(Clone)]
pub(crate) struct TranscriptFiling {
  pub app: AppHandle,
  owner: (u64, String),
  revision: u64,
}

fn filing_link_active(started: u64, current: u64, reconnect: bool) -> bool {
  started == current && !reconnect
}

impl TranscriptFiling {
  pub fn begin(app: &AppHandle) -> Result<Self, String> {
    Ok(Self {
      app: app.clone(),
      revision: crate::account::link_revision(),
      owner: crate::transcribe_history::filing_binding(app)?,
    })
  }

  fn binding(&self) -> Option<(u64, String)> {
    if !filing_link_active(
      self.revision,
      crate::account::link_revision(),
      crate::account::reconnect_needed(),
    ) {
      return None;
    }
    crate::transcribe_history::filing_binding(&self.app).ok()
  }

  pub fn current(&self) -> bool {
    self.binding().as_ref() == Some(&self.owner)
  }
}

/// Saves a transcribed recording to a matter for the dictation account,
/// whose lease is held until the reply has been read. Returns the reply.
pub(crate) async fn save_transcript(
  filing: &TranscriptFiling,
  body: &impl Serialize,
  failure: &'static str,
) -> Result<Vec<u8>, String> {
  post_for_account(
    filing,
    transcripts_path(),
    body,
    Duration::from_secs(60),
    failure,
  )
  .await
}

/// Finalizes the recording uploaded into a transcript's folder, for the
/// dictation account. Returns the reply.
pub(crate) async fn finalize_transcript_audio(
  filing: &TranscriptFiling,
  body: &impl Serialize,
  failure: &'static str,
) -> Result<Vec<u8>, String> {
  post_for_account(
    filing,
    &contract().transcript_audio_path,
    body,
    AUDIO_FINALIZE_TIMEOUT,
    failure,
  )
  .await
}

async fn post_for_account(
  filing: &TranscriptFiling,
  path: &str,
  body: &impl Serialize,
  timeout: Duration,
  failure: &'static str,
) -> Result<Vec<u8>, String> {
  let account = dictation_account(&filing.app).await?;
  let current = filing.binding().ok_or(failure)?;
  let client = DesktopHttpClient::new(HttpClientOptions {
    redirect: reqwest::redirect::Policy::none(),
    timeout: Some(timeout),
  })
  .map_err(request_cause_logged(failure))?;
  let response = save_request(&filing.owner, &current, &account, &client, path, body)?
    .send()
    .await
    .map_err(request_cause_logged(failure))?;
  if !response.status().is_success() {
    return Err(failure.to_string());
  }
  let bytes = response
    .bytes()
    .await
    .map_err(request_cause_logged(failure))?;
  drop(account);
  if bytes.len() > MAX_SAVED_REPLY_BYTES {
    return Err(failure.to_string());
  }
  Ok(bytes.to_vec())
}

fn save_request(
  owner: &(u64, String),
  current: &(u64, String),
  account: &AccountRequest,
  client: &DesktopHttpClient,
  path: &str,
  body: &impl Serialize,
) -> Result<crate::http_client::DeviceProofRequest, String> {
  if owner != current || account.local_data_namespace() != owner.1 {
    return Err("the transcript account changed".to_owned());
  }
  crate::http_client::device_proof_request(
    client
      .post(format!("{}{}", account.api_base_url, path))
      .json(body),
    &account.device_key,
    Some(&account.credential.key),
    None,
  )
}

/// Retries one recording piece up to [`RECORDING_RETRY_ATTEMPTS`] times:
/// `BUSY` relies on `CloudBudget` (`Retry-After`), while `AWAY` waits
/// 1, 2, 4 s between tries, never zero.
async fn retry_recording_attempts<A, AFut, S, SFut>(
  mut attempt_once: A,
  mut sleep_away: S,
) -> Result<String, PieceFailure>
where
  A: FnMut() -> AFut,
  AFut: Future<Output = Result<String, PieceFailure>>,
  S: FnMut(Duration) -> SFut,
  SFut: Future<Output = ()>,
{
  let mut last_err = BUSY.to_string();
  for attempt in 0..RECORDING_RETRY_ATTEMPTS {
    match attempt_once().await {
      Ok(text) => return Ok(text),
      Err(PieceFailure::Failed(err)) if err == BUSY => {
        last_err = err;
      }
      Err(PieceFailure::Failed(err)) if err == AWAY || err == TIMED_OUT => {
        last_err = err;
        if attempt + 1 < RECORDING_RETRY_ATTEMPTS {
          sleep_away(crate::dictation_live::away_backoff((attempt + 1) as u32)).await;
        }
      }
      Err(other) => return Err(other),
    }
  }
  Err(PieceFailure::Failed(last_err))
}

/// One piece of a recording, already 16 kHz WAV, transcribed by stella AI,
/// and only for the account the recording started for while the server
/// still enables it. Waits for a [`CloudBudget`] slot leaving
/// [`RECORDING_BUDGET_RESERVE`] free for live dictation and honors
/// `Retry-After` outside `piece.timeout`.
pub(crate) async fn transcribe_recording_piece(
  app: &AppHandle,
  wav: Vec<u8>,
  piece: RecordingPiece<'_>,
) -> Result<String, PieceFailure> {
  if wav.len() > contract().max_audio_bytes {
    return Err(PieceFailure::Failed(
      "the piece is larger than stella AI accepts".to_string(),
    ));
  }
  static NEVER_CANCELLED: AtomicBool = AtomicBool::new(false);
  retry_recording_attempts(
    || async {
      // Wait for a rate-limit slot BEFORE holding the account lease or starting
      // `piece.timeout` so a recording waiting for budget never loses its piece.
      match CloudBudget::shared()
        .wait_and_take(RECORDING_BUDGET_RESERVE, CLOUD_WINDOW * 2, &NEVER_CANCELLED)
        .await
      {
        SlotWait::Taken => {}
        SlotWait::Cancelled => return Err(PieceFailure::Failed(STOPPED.to_string())),
        SlotWait::TimedOut => return Err(PieceFailure::Failed(TIMED_OUT.to_string())),
      }
      let waited = std::time::Instant::now();
      let account = cloud_account_within(app, piece.timeout)
        .await
        .map_err(PieceFailure::Failed)?;
      if account.local_data_namespace() != piece.model.account {
        return Err(PieceFailure::AccountChanged);
      }
      let timeout = upload_budget(piece.timeout, waited.elapsed());
      let words = crate::dictation_words::stored_for(&piece.model.account);
      let text = send_recording_chunk(
        &account,
        wav.clone(),
        ChunkRequest {
          model_id: Some(&piece.model.id),
          language: piece.language,
          vocabulary: chunk_vocabulary(piece.model.takes_vocabulary, &words),
          matter_id: piece.matter_id,
          piece_id: Some(piece.piece_id),
          timeout,
        },
      )
      .await;
      drop(account);
      text.map_err(classify_piece_error)
    },
    tokio::time::sleep,
  )
  .await
}

/// What is left of a piece's budget for its upload once it had to wait for
/// the account lease.
fn upload_budget(piece_timeout: Duration, waited: Duration) -> Duration {
  piece_timeout.saturating_sub(waited)
}

/// One model stella AI offers this organization. Fields a newer API adds are
/// ignored, so a model list with them still reads on this version.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudModel {
  id: String,
  display_name: String,
  /// Who runs the model, as a name to show; absent from older APIs.
  #[serde(default)]
  provider: Option<String>,
  /// Whether the model processes audio outside the organization's region.
  #[serde(default)]
  outside_region: bool,
  /// Whether the provider keeps the audio and transcript; the settings
  /// window warns where such a model is chosen.
  #[serde(default)]
  retains_data: bool,
  /// Whether the model reads vocabulary, so chunks carry the custom words;
  /// absent from older APIs, which take none.
  #[serde(default)]
  takes_vocabulary: bool,
}

/// The models stella AI offers this organization, as the API lists them.
/// Fields a newer API adds are ignored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudModels {
  models: Vec<CloudModel>,
  default_model_id: Option<String>,
  unavailable: Option<String>,
}

impl CloudModels {
  pub fn offers(&self, model_id: &str) -> bool {
    self.models.iter().any(|model| model.id == model_id)
  }

  /// Where the model's audio goes; `None` when it is not listed or the list
  /// names no provider for it.
  pub fn class_of(&self, model_id: &str) -> Option<ModelClass> {
    self
      .models
      .iter()
      .find(|model| model.id == model_id)
      .and_then(|model| {
        Some(ModelClass {
          provider: model.provider.clone()?,
          outside_region: model.outside_region,
          retains_data: model.retains_data,
        })
      })
  }

  fn takes_vocabulary(&self, model_id: &str) -> bool {
    self
      .models
      .iter()
      .any(|model| model.id == model_id && model.takes_vocabulary)
  }
}

/// The account's models as the API lists them now, for the Settings
/// window; the list is kept for the next dictation.
pub async fn models(app: &AppHandle) -> Result<CloudModels, String> {
  let (namespace, fetch) = models_read(cloud_account(app).await?);
  dictation_models::read_again(dictation_models::shared(), namespace, || fetch)
    .await
    .map(|looked| looked.models)
}

/// The account's models, with the namespace that names the account.
async fn namespaced_models(
  account: AccountRequest,
) -> Result<(String, CloudModels), String> {
  let namespace = account.local_data_namespace();
  models_for(account).await.map(|models| (namespace, models))
}

/// The namespace that names the account, and the read of its models.
fn models_read(
  account: AccountRequest,
) -> (String, impl Future<Output = Result<CloudModels, String>>) {
  let namespace = account.local_data_namespace();
  (namespace, models_for(account))
}

async fn models_for(account: AccountRequest) -> Result<CloudModels, String> {
  let response = crate::http_client::device_proof_request(
    client(MODELS_TIMEOUT)?
      .get(format!(
        "{}{}",
        account.api_base_url,
        contract().models_path
      ))
      .query(&[
        (contract().models_labeled_query.as_str(), "1"),
        (contract().models_retention_query.as_str(), "1"),
      ]),
    &account.device_key,
    Some(&account.credential.key),
    None,
  )?
  .send()
  .await
  .map_err(request_cause_logged(AWAY));
  drop(account);
  let body = read_bounded(response?).await?;
  serde_json::from_slice(&body).map_err(json_cause_logged(FAILURE))
}

#[cfg(test)]
mod tests {
  use std::sync::atomic::{AtomicUsize, Ordering};

  use super::*;

  async fn upload<F>(
    pieces: Vec<Vec<u8>>,
    allowed: impl Fn() -> bool,
    mut send: impl FnMut(Vec<u8>) -> F,
  ) -> Result<String, String>
  where
    F: Future<Output = Result<String, String>>,
  {
    upload_with_slots(
      pieces,
      allowed,
      || async { Ok(()) },
      |piece| {
        let fut = send(piece);
        async move { run_timed(CHUNK_TIMEOUT, None, |_cap| fut).await }
      },
    )
    .await
  }
  use crate::dictation_format::{AppClass, Stroke, is_untyped};

  const RATE: u32 = 16_000;

  fn seconds(value: f64) -> usize {
    (value * f64::from(RATE)) as usize
  }

  /// A steady tone loud enough to count as speech, with a silent stretch of
  /// `pause` samples starting at each of `pauses`.
  fn speech(total: usize, pauses: &[usize], pause: usize) -> Vec<f32> {
    (0..total)
      .map(|index| {
        if pauses
          .iter()
          .any(|start| (*start..*start + pause).contains(&index))
        {
          0.0
        } else {
          0.3 * ((index as f32) * 0.05).sin()
        }
      })
      .collect()
  }

  #[test]
  fn reconnect_allows_a_new_press_without_restarting_an_old_upload() {
    assert!(filing_link_active(5, 5, false));
    assert!(!filing_link_active(5, 5, true));
    assert!(!filing_link_active(5, 6, false));
    assert!(filing_link_active(6, 6, false));
  }

  #[tokio::test]
  async fn transcript_filing_checks_the_original_account_before_each_signed_request() {
    fn linked(server: &str, user: &str, org: &str) -> crate::account::LinkedAccount {
      serde_json::from_value(serde_json::json!({
        "apiBaseUrl":server, "webOrigin":"https://example.test",
        "account":{"email":"sample@example.test","verifiedAt":"2026-01-01T00:00:00Z"},
        "identity":{"userId":user,"organizationId":org},
        "credential":{"key":"sample","expiresAt":"2099-01-01T00:00:00Z"}
      }))
      .unwrap()
    }
    let server = "https://first.example.test";
    let original = (7, linked(server, "one", "firm").local_data_namespace());
    let client = DesktopHttpClient::new(HttpClientOptions::default()).unwrap();
    // Model the lease obtained after hashing or uploading. No requests are sent.
    for (generation, account, allowed) in [
      (7, linked(server, "one", "firm"), true),
      (8, linked(server, "two", "firm"), false),
      (8, linked(server, "one", "other"), false),
      (
        8,
        linked("https://other.example.test", "one", "firm"),
        false,
      ),
      (9, linked(server, "one", "firm"), false),
    ] {
      let lease = AccountRequest::fixture(account).await;
      let current = (generation, lease.local_data_namespace());
      assert_eq!(current == original, allowed);
      for path in [transcripts_path(), &contract().transcript_audio_path] {
        let request = save_request(
          &original,
          &current,
          &lease,
          &client,
          path,
          &serde_json::json!({}),
        );
        assert_eq!(request.is_ok(), allowed);
        // The account lease may already differ while a previous decision
        // is still installed. Check it independently of the generation.
        let stale = save_request(
          &original,
          &original,
          &lease,
          &client,
          path,
          &serde_json::json!({}),
        );
        assert_eq!(stale.is_ok(), lease.local_data_namespace() == original.1);
      }
    }
  }

  fn models_fixture(default: Option<&str>) -> CloudModels {
    CloudModels {
      models: [
        "mistralai/voxtral-mini-transcribe",
        "openai/whisper-large-v3",
      ]
      .map(|id| CloudModel {
        id: id.to_string(),
        display_name: id.to_string(),
        provider: None,
        outside_region: false,
        retains_data: false,
        takes_vocabulary: false,
      })
      .to_vec(),
      default_model_id: default.map(ToString::to_string),
      unavailable: None,
    }
  }

  #[test]
  fn check_before_capture_returns_pending_only_when_unknown_and_rejects_known_refusals()
  {
    use crate::{dictation_ai::tests::install, feature_gate::AiUse};

    let gates = FeatureGates::default();

    // Known refusals without a local model fail immediately (mic never opens).
    let withheld = install(&gates, "a", AiUse::Withheld);
    assert_eq!(
      check_before_capture(&gates, Some(&withheld), false),
      Err(Failure::AiNotPermitted)
    );
    assert_eq!(
      check_before_capture(&gates, Some(&withheld), true),
      Ok(CaptureAccess::Known(Destination::Local))
    );

    let update = install(&gates, "a", AiUse::ServerUpdate);
    assert_eq!(
      check_before_capture(&gates, Some(&update), false),
      Err(Failure::ServerUpdate)
    );
    assert_eq!(
      check_before_capture(&gates, Some(&update), true),
      Ok(CaptureAccess::Known(Destination::Local))
    );

    // No account binding is a known refusal without a local model.
    assert_eq!(
      check_before_capture(&gates, None, false),
      Err(Failure::CloudTranscription)
    );
    assert_eq!(
      check_before_capture(&gates, None, true),
      Ok(CaptureAccess::Known(Destination::Local))
    );

    // Unknown is the only state that defers to a background check beside the mic.
    let unknown = install(&gates, "a", AiUse::Unknown);
    assert_eq!(
      check_before_capture(&gates, Some(&unknown), false),
      Ok(CaptureAccess::Pending)
    );
    assert_eq!(
      check_before_capture(&gates, Some(&unknown), true),
      Ok(CaptureAccess::Pending)
    );

    // Permitted without DictationCloud feature is known refused / local fallback.
    let role_only = install(&gates, "a", AiUse::Permitted);
    assert_eq!(
      check_before_capture(&gates, Some(&role_only), false),
      Err(Failure::CloudTranscription)
    );
    assert_eq!(
      check_before_capture(&gates, Some(&role_only), true),
      Ok(CaptureAccess::Known(Destination::Local))
    );

    // Permitted with DictationCloud feature is known Cloud (no wait).
    let mut granted = crate::dictation_ai::tests::decision("a", AiUse::Permitted);
    let crate::feature_gate::AccountDecision::Answered { enabled, .. } = &mut granted
    else {
      unreachable!()
    };
    enabled.insert(DesktopFeature::DictationCloud);
    gates.install(role_only.0, granted).unwrap();
    assert_eq!(
      check_before_capture(&gates, Some(&role_only), false),
      Ok(CaptureAccess::Known(Destination::Cloud))
    );
  }

  #[tokio::test]
  async fn a_cloud_capture_needs_permission_before_the_microphone_opens() {
    use crate::{dictation_ai::tests::install, feature_gate::AiUse};
    let gates = FeatureGates::default();
    let binding = install(&gates, "a", AiUse::Withheld);
    assert!(matches!(
      before_capture(&gates, Some(&binding), false).await,
      Err(Failure::AiNotPermitted)
    ));
    assert!(matches!(
      before_capture(&gates, Some(&binding), true).await,
      Ok(Destination::Local)
    ));
    let binding = install(&gates, "a", AiUse::ServerUpdate);
    assert!(matches!(
      before_capture(&gates, Some(&binding), false).await,
      Err(Failure::ServerUpdate)
    ));
    assert!(matches!(
      before_capture(&gates, None, false).await,
      Err(Failure::CloudTranscription)
    ));
    assert!(matches!(
      before_capture(&gates, Some(&binding), true).await,
      Ok(Destination::Local)
    ));
    // A role grant does not make up for the cloud feature being off.
    let binding = install(&gates, "a", AiUse::Permitted);
    assert!(matches!(
      before_capture(&gates, Some(&binding), false).await,
      Err(Failure::CloudTranscription)
    ));
    let mut granted = crate::dictation_ai::tests::decision("a", AiUse::Permitted);
    let crate::feature_gate::AccountDecision::Answered { enabled, .. } = &mut granted
    else {
      unreachable!()
    };
    enabled.insert(DesktopFeature::DictationCloud);
    gates.install(binding.0, granted).unwrap();
    assert!(matches!(
      before_capture(&gates, Some(&binding), false).await,
      Ok(Destination::Cloud)
    ));
    let first = Permission::obtain(&gates, &binding).await.unwrap();
    assert!(first.for_audio().allows("a"));
    let _still_permitted = install(&gates, "a", AiUse::Permitted);
    assert!(!first.for_audio().allows("a"));
    let _next = install(&gates, "a", AiUse::Withheld);
    assert!(!first.allows("a"));
    assert!(Permission::obtain(&gates, &binding).await.is_none());
  }

  #[test]
  fn a_model_list_from_a_newer_api_still_reads() {
    let newer: CloudModels = serde_json::from_str(
      r#"{
        "models": [
          {"id": "mistralai/voxtral-mini-transcribe", "displayName": "Voxtral Mini Transcribe"},
          {"id": "google/chirp-3", "displayName": "Chirp 3", "provider": "Google",
           "outsideRegion": true, "pricePerHour": 0.96},
          {"id": "elevenlabs-direct/scribe-v3", "displayName": "Scribe v3",
           "provider": "ElevenLabs", "outsideRegion": false, "retainsData": true}
        ],
        "defaultModelId": "mistralai/voxtral-mini-transcribe",
        "unavailable": null,
        "environment": "eu"
      }"#,
    )
    .expect("a newer model list reads");
    assert!(newer.offers("google/chirp-3"));
    assert_eq!(newer.models[1].provider.as_deref(), Some("Google"));
    assert!(newer.models[1].outside_region);
    assert!(!newer.models[0].outside_region);
    let shown = serde_json::to_value(&newer.models[1]).expect("serializes");
    assert_eq!(shown["outsideRegion"], true);
    assert_eq!(shown["retainsData"], false);
    let retaining = serde_json::to_value(&newer.models[2]).expect("serializes");
    assert_eq!(retaining["retainsData"], true);
  }

  #[test]
  fn custom_words_go_only_to_a_model_the_api_says_reads_them() {
    let listed: CloudModels = serde_json::from_str(
      r#"{
        "models": [
          {"id": "openai/whisper-large-v3", "displayName": "Whisper",
           "provider": "OpenAI", "outsideRegion": false, "takesVocabulary": true},
          {"id": "elevenlabs-direct/scribe-v3", "displayName": "Scribe v3",
           "provider": "ElevenLabs", "outsideRegion": false, "takesVocabulary": false},
          {"id": "mistralai/voxtral-mini-transcribe", "displayName": "Voxtral"}
        ],
        "defaultModelId": "openai/whisper-large-v3",
        "unavailable": null
      }"#,
    )
    .expect("a model list reads");
    assert!(listed.takes_vocabulary("openai/whisper-large-v3"));
    assert!(!listed.takes_vocabulary("elevenlabs-direct/scribe-v3"));
    // An older API lists no such field: no model gets the words.
    assert!(!listed.takes_vocabulary("mistralai/voxtral-mini-transcribe"));
    assert!(!listed.takes_vocabulary("google/chirp-3"));
    let words = vec!["custom terms list".to_string()];
    assert_eq!(chunk_vocabulary(true, &words), words.as_slice());
    assert!(chunk_vocabulary(false, &words).is_empty());
  }

  #[test]
  fn the_vocabulary_limits_are_the_contracts() {
    let limits = vocabulary_limits();
    assert_eq!(limits.words, 100);
    assert_eq!(limits.length, 100);
  }

  #[test]
  fn this_computer_never_falls_back_to_stella_ai() {
    assert_eq!(attempts(Destination::Local, true), vec![Attempt::Local]);
    assert_eq!(attempts(Destination::Local, false), vec![Attempt::Local]);
    assert_eq!(failure(Destination::Local, true), Failure::Transcription);
  }

  #[test]
  fn stella_ai_falls_back_to_this_computer_only_with_the_model_installed() {
    assert_eq!(
      attempts(Destination::Cloud, true),
      vec![Attempt::Cloud, Attempt::Local]
    );
    assert_eq!(attempts(Destination::Cloud, false), vec![Attempt::Cloud]);
    for installed in [true, false] {
      assert_eq!(
        failure(Destination::Cloud, installed),
        Failure::CloudTranscription
      );
    }
  }

  #[test]
  fn a_missing_model_is_reported_for_this_computer() {
    assert_eq!(failure(Destination::Local, false), Failure::ModelMissing);
  }

  #[test]
  fn recording_cuts_a_long_stretch_where_the_upload_would() {
    let limit = chunk_limit(RATE);
    let pause = limit - seconds(2.5);
    let audio = speech(limit + seconds(20.0), &[pause], seconds(0.3));
    assert_eq!(cap_cut(&audio[..limit], RATE), None);
    let cut = cap_cut(&audio, RATE).unwrap();
    assert_eq!(cut, chunk_bounds(&audio, RATE)[0].end);
    assert!((pause..pause + seconds(0.3)).contains(&cut), "cut at {cut}");
    // The cut reads only the audio before the limit, so how much more has
    // arrived by the time it is taken never moves it.
    assert_eq!(cap_cut(&audio[..=limit], RATE), Some(cut));
  }

  #[test]
  fn a_piece_that_waited_for_the_lease_uploads_in_what_is_left() {
    let piece = Duration::from_secs(90);
    // Queued behind two slow pieces: far past the live dictation bound, yet
    // the piece still runs.
    let waited = ACCOUNT_TIMEOUT * 2;
    assert!(waited < piece);
    assert_eq!(upload_budget(piece, waited), piece - waited);
    assert_eq!(upload_budget(piece, piece * 2), Duration::ZERO);
  }

  #[test]
  fn only_cloud_is_stored_as_stella_ai() {
    assert_eq!(Destination::parse(Some("cloud")), Destination::Cloud);
    for stored in [None, Some("local"), Some("Cloud"), Some("")] {
      assert_eq!(Destination::parse(stored), Destination::Local);
    }
    assert_eq!(
      Destination::parse(Some(Destination::Cloud.stored())),
      Destination::Cloud
    );
  }

  #[test]
  fn a_stored_stella_ai_choice_stays_local_without_the_server_decision() {
    assert_eq!(Destination::Cloud.effective(false), Destination::Local);
    assert_eq!(Destination::Local.effective(false), Destination::Local);
    assert_eq!(Destination::Local.effective(true), Destination::Local);
    assert_eq!(Destination::Cloud.effective(true), Destination::Cloud);
  }

  #[test]
  fn wav_is_a_16_bit_mono_pcm_file_of_the_samples() {
    let bytes = wav(&[0.0, 1.0, -1.0, 2.0], RATE);
    assert_eq!(bytes.len(), WAV_HEADER_BYTES + 8);
    assert_eq!(&bytes[0..4], b"RIFF");
    assert_eq!(
      u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize + 8,
      bytes.len()
    );
    assert_eq!(&bytes[8..16], b"WAVEfmt ");
    assert_eq!(u16::from_le_bytes([bytes[20], bytes[21]]), 1);
    assert_eq!(u16::from_le_bytes([bytes[22], bytes[23]]), 1);
    assert_eq!(u32::from_le_bytes(bytes[24..28].try_into().unwrap()), RATE);
    assert_eq!(
      u32::from_le_bytes(bytes[28..32].try_into().unwrap()),
      RATE * 2
    );
    assert_eq!(&bytes[36..40], b"data");
    let samples = bytes[44..]
      .chunks(2)
      .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
      .collect::<Vec<_>>();
    assert_eq!(samples, vec![0, i16::MAX, -i16::MAX, i16::MAX]);
  }

  #[test]
  fn every_chunk_fits_the_api_limits_and_the_pieces_cover_the_audio() {
    let ten_minutes = speech(seconds(600.0), &[], 0);
    let bounds = chunk_bounds(&ten_minutes, RATE);
    assert_eq!(bounds.first().map(|range| range.start), Some(0));
    assert_eq!(
      bounds.last().map(|range| range.end),
      Some(ten_minutes.len())
    );
    for pair in bounds.windows(2) {
      assert_eq!(pair[0].end, pair[1].start);
    }
    for range in &bounds {
      assert!(range.len() <= join_limit(RATE));
      assert!(range.len() >= seconds(1.0));
      assert!(
        wav(&ten_minutes[range.clone()], RATE).len() <= contract().max_audio_bytes
      );
    }
    assert!(join_limit(RATE) < contract().max_audio_seconds * RATE as usize);
    assert_eq!(chunk_bounds(&[0.0; 10], RATE), vec![0..10]);
  }

  #[test]
  fn a_chunk_is_cut_in_the_quietest_moment_before_the_limit() {
    let limit = chunk_limit(RATE);
    // A pause two and a half seconds before the limit.
    let pause = limit - seconds(2.5);
    let audio = speech(limit + seconds(20.0), &[pause], seconds(0.3));
    let bounds = chunk_bounds(&audio, RATE);
    assert_eq!(bounds.len(), 2);
    let cut = bounds[0].end;
    assert!(
      (pause..pause + seconds(0.3)).contains(&cut),
      "cut at {cut}, pause at {pause}"
    );
    // Without a pause the cut still falls within the last five seconds.
    let steady = speech(limit + seconds(20.0), &[], 0);
    let cut = chunk_bounds(&steady, RATE)[0].end;
    assert!((limit - seconds(5.0)..=limit).contains(&cut));
  }

  #[test]
  fn a_final_piece_under_a_second_joins_or_rebalances_the_one_before() {
    let limit = chunk_limit(RATE);
    // A pause right before the limit leaves a tail of half a second, and the
    // two still fit the API's limit together: one chunk.
    let joined = speech(limit + seconds(0.4), &[limit - seconds(0.2)], seconds(0.2));
    assert_eq!(chunk_bounds(&joined, RATE), vec![0..joined.len()]);
    // A longer total does not fit: the two are split again near the middle.
    let full = speech(limit + seconds(0.8), &[limit - seconds(0.2)], seconds(0.2));
    let bounds = chunk_bounds(&full, RATE);
    assert_eq!(bounds.len(), 2, "{bounds:?}");
    assert_eq!(bounds[0].start, 0);
    assert_eq!(bounds[0].end, bounds[1].start);
    assert_eq!(bounds[1].end, full.len());
    for range in &bounds {
      assert!(range.len() >= seconds(25.0), "{range:?}");
      assert!(range.len() <= limit);
    }
  }

  #[test]
  fn a_soft_last_word_is_uploaded() {
    let word = crate::dictation_audio::soft_last_word(RATE);
    assert_eq!(chunks(&word, RATE), vec![&word[..]]);
    // At the end of a stretch longer than one chunk, it goes in the last.
    let mut audio = speech(chunk_limit(RATE) + seconds(10.0), &[], 0);
    audio.extend_from_slice(&word);
    let uploaded = chunks(&audio, RATE);
    assert_eq!(uploaded.len(), 2);
    assert!(uploaded[1].ends_with(&word));
    assert_eq!(uploaded.concat(), audio);
  }

  #[test]
  fn the_stored_model_is_used_only_while_the_region_offers_it() {
    let offered = models_fixture(Some("openai/whisper-large-v3"));
    assert_eq!(
      choose_model(Some("mistralai/voxtral-mini-transcribe"), None, &offered),
      Ok(ModelChoice {
        model_id: "mistralai/voxtral-mini-transcribe".to_string(),
        replaces_stored: false,
      })
    );
    // None stored: the region's default.
    assert_eq!(
      choose_model(None, None, &offered),
      Ok(ModelChoice {
        model_id: "openai/whisper-large-v3".to_string(),
        replaces_stored: true,
      })
    );
    // Withdrawn, its class unknown: no other model.
    assert_eq!(
      choose_model(Some("retired/model"), None, &offered),
      Err(NoModel::Withdrawn)
    );
    let none = CloudModels {
      models: Vec::new(),
      default_model_id: None,
      unavailable: Some("region".to_string()),
    };
    assert_eq!(choose_model(None, None, &none), Err(NoModel::NoneOffered));
  }

  #[test]
  fn a_withdrawn_model_gives_way_only_to_one_of_its_class() {
    let class = ModelClass {
      provider: "A".to_string(),
      outside_region: false,
      retains_data: false,
    };
    let offered = |models: Vec<CloudModel>, default: Option<&str>| CloudModels {
      models,
      default_model_id: default.map(str::to_string),
      unavailable: None,
    };
    let others = offered(
      vec![
        listed("other", "B", false, false),
        listed("outside", "A", true, false),
        listed("keeps", "A", false, true),
      ],
      Some("other"),
    );
    assert_eq!(
      choose_model(Some("retired"), Some(&class), &others),
      Err(NoModel::Withdrawn)
    );
    let siblings = offered(
      vec![
        listed("other", "B", false, false),
        listed("sibling", "A", false, false),
        listed("default", "A", false, false),
      ],
      Some("default"),
    );
    assert_eq!(
      choose_model(Some("retired"), Some(&class), &siblings),
      Ok(ModelChoice {
        model_id: "default".to_string(),
        replaces_stored: true,
      })
    );
  }

  #[test]
  fn a_model_class_survives_being_stored() {
    let class = ModelClass {
      provider: "A".to_string(),
      outside_region: true,
      retains_data: false,
    };
    let stored = serde_json::to_string(&class).unwrap();
    assert_eq!(serde_json::from_str::<ModelClass>(&stored).unwrap(), class);
  }

  #[test]
  fn a_model_that_keeps_audio_is_used_only_once_picked() {
    let mut offered = models_fixture(None);
    for model in &mut offered.models {
      model.retains_data = model.id == "mistralai/voxtral-mini-transcribe";
    }
    assert_eq!(
      choose_model(None, None, &offered).map(|choice| choice.model_id),
      Ok("openai/whisper-large-v3".to_string())
    );
    assert_eq!(
      choose_model(Some("mistralai/voxtral-mini-transcribe"), None, &offered),
      Ok(ModelChoice {
        model_id: "mistralai/voxtral-mini-transcribe".to_string(),
        replaces_stored: false,
      })
    );
    for model in &mut offered.models {
      model.retains_data = true;
    }
    assert_eq!(
      choose_model(None, None, &offered),
      Err(NoModel::NoneOffered)
    );
  }

  #[tokio::test]
  async fn the_choice_is_read_again_before_every_chunk() {
    let checks = AtomicUsize::new(0);
    let sent = AtomicUsize::new(0);
    let result = upload(
      vec![vec![1], vec![2], vec![3]],
      // stella AI stays chosen for the first chunk only.
      || checks.fetch_add(1, Ordering::SeqCst) == 0,
      |_piece| {
        sent.fetch_add(1, Ordering::SeqCst);
        async { Ok("first".to_string()) }
      },
    )
    .await;
    assert_eq!(result, Err(STOPPED.to_string()));
    assert_eq!(sent.load(Ordering::SeqCst), 1);
    assert_eq!(checks.load(Ordering::SeqCst), 2);
  }

  #[tokio::test]
  async fn every_chunk_answers_in_order_while_the_choice_holds() {
    let mut order = 0;
    let result = upload(
      vec![vec![1], vec![2], vec![3]],
      || true,
      |_piece| {
        order += 1;
        let text = if order == 2 {
          " ".to_string()
        } else {
          format!(" part {order} ")
        };
        async move { Ok(text) }
      },
    )
    .await;
    assert_eq!(result, Ok("part 1 part 3".to_string()));
  }

  #[tokio::test(start_paused = true)]
  async fn a_chunk_that_never_answers_fails_by_the_chunk_timeout() {
    let sent = AtomicUsize::new(0);
    let result = upload(
      vec![vec![1], vec![2]],
      || true,
      |_piece| {
        sent.fetch_add(1, Ordering::SeqCst);
        std::future::pending::<Result<String, String>>()
      },
    )
    .await;
    // A pending answer ends only by a timer; the paused clock runs it.
    assert_eq!(result, Err(TIMED_OUT.to_string()));
    assert_eq!(sent.load(Ordering::SeqCst), 1);
    assert_eq!(CHUNK_TIMEOUT, Duration::from_secs(30));
  }

  #[tokio::test]
  async fn a_cloud_transcript_typed_raw_never_presses_return_or_types_a_control() {
    let answers = [
      "ls\r\n-la\n",
      "pwd\u{2028}rm\u{2029}\u{202E}x\u{2066}\u{1b}[A",
    ];
    let mut next = answers.iter();
    let transcript = upload(
      vec![vec![1], vec![2]],
      || true,
      |_piece| {
        let text = next.next().copied().unwrap_or_default().to_string();
        async move { Ok(text) }
      },
    )
    .await
    .unwrap();
    assert!(transcript.contains(['\r', '\n', '\u{2028}', '\u{202E}']));
    // Cleanup off, refused, timed out or skipped: the transcript is typed raw.
    for class in [
      AppClass::Terminal,
      AppClass::Other,
      AppClass::Chat,
      AppClass::Rich,
    ] {
      let strokes = crate::dictation_cleanup::strokes(&transcript, None, class);
      let [Stroke::Text(text)] = strokes.as_slice() else {
        panic!("{class:?} gets a keystroke from a raw transcript");
      };
      assert_eq!(text.as_str(), "ls  -la pwd rm x [A ", "{class:?}");
      assert!(!text.as_str().chars().any(is_untyped), "{class:?}");
    }
  }

  fn chosen(id: &str) -> ChosenModel {
    ChosenModel {
      id: id.to_string(),
      takes_vocabulary: false,
      class: None,
    }
  }

  /// A listed model: `provider`, outside the region or not, keeping the
  /// audio or not.
  fn listed(
    id: &str,
    provider: &str,
    outside_region: bool,
    retains_data: bool,
  ) -> CloudModel {
    CloudModel {
      id: id.to_string(),
      display_name: id.to_string(),
      provider: Some(provider.to_string()),
      outside_region,
      retains_data,
      takes_vocabulary: false,
    }
  }

  fn chosen_from(id: &str, offered: &CloudModels) -> ChosenModel {
    ChosenModel {
      id: id.to_string(),
      takes_vocabulary: false,
      class: offered.class_of(id),
    }
  }

  #[test]
  fn a_refused_model_is_replaced_only_within_its_provider_region_and_retention() {
    let before = CloudModels {
      models: vec![listed("picked", "A", false, false)],
      default_model_id: None,
      unavailable: None,
    };
    let picked = chosen_from("picked", &before);
    let replacing_with = |models: Vec<CloudModel>, default: Option<&str>| {
      replacement_choice(
        Some("picked"),
        &picked,
        &CloudModels {
          models,
          default_model_id: default.map(str::to_string),
          unavailable: None,
        },
      )
      .map(|choice| choice.model_id)
    };
    // Another provider, outside the region, or keeping the audio: never.
    assert_eq!(
      replacing_with(
        vec![
          listed("other", "B", false, false),
          listed("outside", "A", true, false),
          listed("keeps", "A", false, true),
        ],
        Some("other"),
      ),
      None
    );
    // The same class, the default first.
    assert_eq!(
      replacing_with(
        vec![
          listed("first", "A", false, false),
          listed("default", "A", false, false)
        ],
        Some("default"),
      ),
      Some("default".to_string())
    );
    assert_eq!(
      replacing_with(
        vec![
          listed("other", "B", false, false),
          listed("sibling", "A", false, false)
        ],
        Some("other"),
      ),
      Some("sibling".to_string())
    );
  }

  #[test]
  fn a_refused_model_of_unknown_provider_goes_nowhere_else_and_a_listed_stored_one_stays()
   {
    let offered = CloudModels {
      models: vec![
        listed("picked", "A", false, false),
        listed("sibling", "A", false, false),
      ],
      default_model_id: Some("sibling".to_string()),
      unavailable: None,
    };
    assert_eq!(
      replacement_choice(Some("gone"), &chosen("gone"), &offered),
      None
    );
    assert_eq!(
      replacement_choice(Some("picked"), &chosen_from("picked", &offered), &offered),
      Some(ModelChoice {
        model_id: "picked".to_string(),
        replaces_stored: false,
      })
    );
  }

  /// Sends one piece the way a dictation does: `refusing` names the models
  /// the API refuses, `replacement` is the model the list gives when read
  /// again. Returns the text, the models each send named, how often the
  /// list was read and the model the dictation goes on with.
  async fn send_with(
    model: &str,
    may_read_again: bool,
    refusing: &[&str],
    replacement: Option<&str>,
  ) -> (
    Result<String, String>,
    Vec<String>,
    usize,
    ChosenModel,
    bool,
  ) {
    let model = RefCell::new(chosen(model));
    let may_read_again = Cell::new(may_read_again);
    let replaced = RefCell::new(None);
    let sent = RefCell::new(Vec::new());
    let reads = Cell::new(0);
    let text = send_replacing(
      vec![1, 2, 3],
      &model,
      &may_read_again,
      &replaced,
      |piece, model| {
        assert_eq!(piece, vec![1, 2, 3]);
        sent.borrow_mut().push(model.id.clone());
        let refused = refusing.contains(&model.id.as_str());
        async move {
          if refused {
            Err(MODEL_REFUSED.to_string())
          } else {
            Ok(format!("text from {}", model.id))
          }
        }
      },
      || {
        reads.set(reads.get() + 1);
        std::future::ready(Ok(replacement.map(|id| (chosen(id), ()))))
      },
    )
    .await;
    let replaced = replaced.into_inner().is_some();
    (
      text,
      sent.into_inner(),
      reads.get(),
      model.into_inner(),
      replaced,
    )
  }

  #[tokio::test]
  async fn a_refused_model_has_the_list_read_again_and_the_piece_sent_once_more() {
    let (text, sent, reads, model, replaced) =
      send_with("retired", true, &["retired"], Some("scribe")).await;
    assert_eq!(text, Ok("text from scribe".to_string()));
    assert_eq!(sent, vec!["retired", "scribe"]);
    assert_eq!((reads, model, replaced), (1, chosen("scribe"), true));
  }

  #[tokio::test]
  async fn the_list_is_read_again_only_once_a_dictation_and_only_on_a_refusal() {
    // Read again already: the refusal fails the piece as before.
    let (text, sent, reads, _, _) =
      send_with("retired", false, &["retired"], Some("scribe")).await;
    assert_eq!(text, Err(MODEL_REFUSED.to_string()));
    assert_eq!((sent.len(), reads), (1, 0));
    // The replacement is refused too: no third request.
    let (text, sent, reads, _, _) =
      send_with("retired", true, &["retired", "scribe"], Some("scribe")).await;
    assert_eq!(text, Err(MODEL_REFUSED.to_string()));
    assert_eq!((sent.len(), reads), (2, 1));
    // An answered piece never reads the list.
    let (text, _, reads, model, _) = send_with("scribe", true, &[], None).await;
    assert_eq!((text.is_ok(), reads, model), (true, 0, chosen("scribe")));
  }

  #[tokio::test]
  async fn a_refused_model_the_list_still_gives_is_not_sent_again() {
    for replacement in [Some("retired"), None] {
      let (text, sent, reads, model, replaced) =
        send_with("retired", true, &["retired"], replacement).await;
      assert_eq!(text, Err(MODEL_REFUSED.to_string()));
      assert_eq!(sent, vec!["retired"]);
      assert_eq!((reads, model, replaced), (1, chosen("retired"), false));
    }
  }

  #[test]
  fn only_a_refusal_of_the_model_reads_the_list_again() {
    use reqwest::StatusCode;
    let unavailable = br#"{"code":"transcription_model_unavailable","message":"x"}"#;
    assert!(refuses_model(StatusCode::SERVICE_UNAVAILABLE, unavailable));
    assert!(refuses_model(StatusCode::UNPROCESSABLE_ENTITY, b""));
    assert!(!refuses_model(
      StatusCode::SERVICE_UNAVAILABLE,
      br#"{"code":"service_unavailable"}"#
    ));
    assert!(!refuses_model(StatusCode::SERVICE_UNAVAILABLE, b"<html>"));
    assert!(!refuses_model(StatusCode::TOO_MANY_REQUESTS, unavailable));
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(reqwest::header::RETRY_AFTER, "12".parse().unwrap());
    assert_eq!(retry_after_delay(&headers), Duration::from_secs(12));
    assert!(!refuses_model(StatusCode::FORBIDDEN, unavailable));
  }

  #[test]
  fn the_contract_paths_are_versioned_desktop_routes() {
    assert!(contract().models_path.starts_with("/v1/desktop/"));
    assert!(contract().transcribe_path.starts_with("/v1/desktop/"));
  }

  #[test]
  fn a_listed_model_is_offered_and_a_malformed_answer_is_refused() {
    let models: CloudModels = serde_json::from_str(
      r#"{"models":[{"id":"mistralai/voxtral-mini-transcribe","displayName":"Voxtral Mini Transcribe"}],"defaultModelId":"mistralai/voxtral-mini-transcribe","unavailable":null}"#,
    )
    .unwrap();
    assert!(models.offers("mistralai/voxtral-mini-transcribe"));
    assert!(!models.offers("openai/whisper-large-v3"));
    // Fields a newer API adds are read past (see the test above); an answer
    // without the model list is still refused.
    assert!(
      serde_json::from_str::<CloudModels>(
        r#"{"defaultModelId":null,"unavailable":null}"#
      )
      .is_err()
    );
    assert!(
      serde_json::from_str::<CloudModels>(
        r#"{"models":[{"id":"x"}],"defaultModelId":null,"unavailable":null}"#
      )
      .is_err()
    );
  }

  #[test]
  fn model_refusal_is_classified_separately_from_transient_piece_failure() {
    assert_eq!(
      classify_piece_error(MODEL_REFUSED.to_string()),
      PieceFailure::ModelRefused
    );
    assert_eq!(
      classify_piece_error("request timed out".to_string()),
      PieceFailure::Failed("request timed out".to_string())
    );
  }

  #[test]
  fn retry_after_defaults_to_5s_when_missing_or_http_date() {
    let empty = reqwest::header::HeaderMap::new();
    assert_eq!(retry_after_delay(&empty), Duration::from_secs(5));

    let mut date_headers = reqwest::header::HeaderMap::new();
    date_headers.insert(
      reqwest::header::RETRY_AFTER,
      "Wed, 21 Oct 2015 07:28:00 GMT".parse().unwrap(),
    );
    assert_eq!(
      retry_after_delay(&date_headers),
      crate::dictation_live::MIN_RETRY_AFTER
    );

    let mut secs_headers = reqwest::header::HeaderMap::new();
    secs_headers.insert(reqwest::header::RETRY_AFTER, "12".parse().unwrap());
    assert_eq!(retry_after_delay(&secs_headers), Duration::from_secs(12));
  }

  #[test]
  fn retry_after_table_bounds_every_server_value() {
    let min = crate::dictation_live::MIN_RETRY_AFTER;
    let max = crate::dictation_live::CLOUD_WINDOW;
    let default = crate::dictation_live::DEFAULT_RETRY_AFTER;
    let cases: [(&str, Option<&str>, Duration); 8] = [
      ("missing", None, default),
      ("zero", Some("0"), min),
      ("negative", Some("-5"), default),
      ("unreadable", Some("not-a-number"), default),
      ("huge", Some("86400"), max),
      ("valid_seconds", Some("12"), Duration::from_secs(12)),
      ("past_http_date", Some("Wed, 21 Oct 2015 07:28:00 GMT"), min),
      (
        "far_ahead_http_date",
        Some("Wed, 21 Oct 2099 07:28:00 GMT"),
        max,
      ),
    ];
    for (name, raw, expected) in cases {
      let mut headers = reqwest::header::HeaderMap::new();
      if let Some(value) = raw {
        headers.insert(reqwest::header::RETRY_AFTER, value.parse().unwrap());
      }
      let actual = retry_after_delay(&headers);
      assert_eq!(actual, expected, "case {name}");
      assert!(
        actual >= min && actual <= max,
        "case {name} out of bounds: {actual:?}"
      );
    }
  }

  #[tokio::test(start_paused = true)]
  async fn slot_wait_does_not_exhaust_upload_deadline_and_respects_recording_reserve() {
    // 1. Recording reserve leaves RECORDING_BUDGET_RESERVE slots free for dictation.
    let now = Arc::new(std::sync::Mutex::new(Duration::ZERO));
    let budget = crate::dictation_live::CloudBudget::with_clock({
      let now = Arc::clone(&now);
      move || *now.lock().unwrap()
    });
    for _ in 0..(30 - crate::dictation_live::RECORDING_BUDGET_RESERVE) {
      assert!(budget.try_take(0));
    }
    assert!(
      !budget.try_take(crate::dictation_live::RECORDING_BUDGET_RESERVE),
      "recording must wait when only RECORDING_BUDGET_RESERVE slots remain"
    );
    let cancelled = AtomicBool::new(false);
    let outcome = budget
      .wait_and_take_with(
        crate::dictation_live::RECORDING_BUDGET_RESERVE,
        crate::dictation_live::CLOUD_WINDOW * 2,
        &cancelled,
        {
          let now = Arc::clone(&now);
          move |step| {
            *now.lock().unwrap() += step;
            async {}
          }
        },
      )
      .await;
    assert_eq!(outcome, crate::dictation_live::SlotWait::Taken);

    // 2. Waiting 45 s per piece (> CHUNK_TIMEOUT 30 s) outside `run_timed`
    // does not trip the per-piece timeout.
    let result = upload_with_slots(
      vec![vec![1], vec![2]],
      || true,
      || async {
        tokio::time::advance(Duration::from_secs(45)).await;
        Ok(())
      },
      |_piece| {
        run_timed(CHUNK_TIMEOUT, None, |_| async {
          tokio::time::advance(Duration::from_secs(2)).await;
          Ok("ok".to_string())
        })
      },
    )
    .await;
    assert_eq!(result, Ok("ok ok".to_string()));
  }

  #[tokio::test(start_paused = true)]
  async fn model_retry_slot_wait_longer_than_chunk_timeout_succeeds() {
    let model = RefCell::new(ChosenModel {
      id: "old".to_string(),
      takes_vocabulary: false,
      class: None,
    });
    let may_read_again = Cell::new(true);
    let replacement = RefCell::new(None);
    let result = upload_with_slots(
      vec![vec![1]],
      || true,
      || async { Ok(()) },
      |piece| {
        send_replacing(
          piece,
          &model,
          &may_read_again,
          &replacement,
          move |_piece, chosen| {
            run_timed(CHUNK_TIMEOUT, None, |_| async move {
              tokio::time::advance(Duration::from_secs(1)).await;
              if chosen.id == "old" {
                Err(MODEL_REFUSED.to_string())
              } else {
                Ok("recovered".to_string())
              }
            })
          },
          move || {
            replace_for_retry(
              None,
              || async move {
                Ok(Some((
                  ChosenModel {
                    id: "new".to_string(),
                    takes_vocabulary: false,
                    class: None,
                  },
                  (),
                )))
              },
              || async move {
                // Model retry waits 45 s (> CHUNK_TIMEOUT 30 s) for a slot;
                // must succeed outside `run_timed`.
                tokio::time::advance(Duration::from_secs(45)).await;
                Ok(())
              },
              || true,
            )
          },
        )
      },
    )
    .await;
    assert_eq!(result, Ok("recovered".to_string()));
  }

  #[tokio::test(start_paused = true)]
  async fn cloud_error_table_classifies_busy_away_and_no_through_real_paths() {
    use reqwest::StatusCode;

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Kind {
      Busy,
      Away,
      No,
    }
    let kind_of = |err: &CloudError| match err {
      CloudError::Busy => Kind::Busy,
      CloudError::Away => Kind::Away,
      CloudError::No(_) => Kind::No,
    };

    // 1. HTTP status classification (read_chunk_answer / read_bounded path).
    let status_cases: &[(&str, StatusCode, &[u8], Kind, Kind)] = &[
      (
        "429_rate_limit",
        StatusCode::TOO_MANY_REQUESTS,
        b"",
        Kind::Busy,
        Kind::Busy,
      ),
      (
        "503_busy",
        StatusCode::SERVICE_UNAVAILABLE,
        b"",
        Kind::Busy,
        Kind::Busy,
      ),
      (
        "503_model_unavailable",
        StatusCode::SERVICE_UNAVAILABLE,
        br#"{"code":"transcription_model_unavailable"}"#,
        Kind::No,
        Kind::No,
      ),
      (
        "500_internal",
        StatusCode::INTERNAL_SERVER_ERROR,
        b"",
        Kind::Away,
        Kind::Away,
      ),
      (
        "502_bad_gateway",
        StatusCode::BAD_GATEWAY,
        b"",
        Kind::Away,
        Kind::Away,
      ),
      (
        "504_gateway_timeout",
        StatusCode::GATEWAY_TIMEOUT,
        b"",
        Kind::Away,
        Kind::Away,
      ),
      (
        "408_request_timeout",
        StatusCode::REQUEST_TIMEOUT,
        b"",
        Kind::Away,
        Kind::Away,
      ),
      (
        "401_unauthorized",
        StatusCode::UNAUTHORIZED,
        b"",
        Kind::Away,
        Kind::No,
      ),
      (
        "403_forbidden",
        StatusCode::FORBIDDEN,
        b"",
        Kind::Away,
        Kind::No,
      ),
      (
        "400_bad_request",
        StatusCode::BAD_REQUEST,
        b"",
        Kind::No,
        Kind::No,
      ),
      (
        "404_not_found",
        StatusCode::NOT_FOUND,
        b"",
        Kind::No,
        Kind::No,
      ),
      (
        "405_method_not_allowed",
        StatusCode::METHOD_NOT_ALLOWED,
        b"",
        Kind::No,
        Kind::No,
      ),
      (
        "413_payload_too_large",
        StatusCode::PAYLOAD_TOO_LARGE,
        b"",
        Kind::No,
        Kind::No,
      ),
      (
        "415_unsupported_media",
        StatusCode::UNSUPPORTED_MEDIA_TYPE,
        b"",
        Kind::No,
        Kind::No,
      ),
      (
        "422_unprocessable",
        StatusCode::UNPROCESSABLE_ENTITY,
        b"",
        Kind::No,
        Kind::No,
      ),
    ];

    for &(name, status, body, expected_first, expected_second) in status_cases {
      let mut auth_refreshed = false;
      let mut refresh_calls = 0usize;
      let first = classify_transcribe_error(
        classify_status_error(status, body),
        &mut auth_refreshed,
        || refresh_calls += 1,
      );
      assert_eq!(kind_of(&first), expected_first, "{name}: first attempt");
      let second = classify_transcribe_error(
        classify_status_error(status, body),
        &mut auth_refreshed,
        || refresh_calls += 1,
      );
      assert_eq!(kind_of(&second), expected_second, "{name}: second attempt");
      let expected_refreshes = usize::from(matches!(
        status,
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
      ));
      assert_eq!(refresh_calls, expected_refreshes, "{name}: refresh count");
    }

    // 2. Real timeout, deadline-cap, and cancel paths.
    let mut refreshed = false;
    // 2a. Chunk timeout (30 s) -> Away.
    let err = run_timed(CHUNK_TIMEOUT, None, |cap| async move {
      assert_eq!(cap, CHUNK_TIMEOUT);
      std::future::pending::<Result<String, String>>().await
    })
    .await
    .unwrap_err();
    assert_eq!(
      kind_of(&classify_transcribe_error(err, &mut refreshed, || {})),
      Kind::Away
    );
    // 2b. Finish deadline shorter than CHUNK_TIMEOUT caps request to min(30 s, time_left) -> Away.
    let deadline = deadline_after(Duration::from_secs(4));
    let err = run_timed(CHUNK_TIMEOUT, Some(deadline), |cap| async move {
      assert!(cap <= Duration::from_secs(4));
      std::future::pending::<Result<String, String>>().await
    })
    .await
    .unwrap_err();
    assert_eq!(
      kind_of(&classify_transcribe_error(err, &mut refreshed, || {})),
      Kind::Away
    );
    // 2c. Cancelled in-flight request stops immediately -> No.
    let cancelled = AtomicBool::new(true);
    let err =
      run_cancellable(&cancelled, std::future::pending::<Result<String, String>>())
        .await
        .unwrap_err();
    assert_eq!(
      kind_of(&classify_transcribe_error(err, &mut refreshed, || {})),
      Kind::No
    );
  }

  #[tokio::test(start_paused = true)]
  async fn recording_piece_away_waits_one_two_four_seconds_never_zero() {
    let sleeps = RefCell::new(Vec::new());
    let mut attempts = 0usize;
    let res = retry_recording_attempts(
      || {
        attempts += 1;
        async { Err(PieceFailure::Failed(AWAY.to_string())) }
      },
      |delay| {
        sleeps.borrow_mut().push(delay);
        async {}
      },
    )
    .await;
    assert_eq!(res, Err(PieceFailure::Failed(AWAY.to_string())));
    assert_eq!(attempts, RECORDING_RETRY_ATTEMPTS);
    assert_eq!(
      sleeps.into_inner(),
      vec![
        Duration::from_secs(1),
        Duration::from_secs(2),
        Duration::from_secs(4),
      ]
    );
  }

  #[test]
  fn parse_transcript_normalizes_detected_language_in_one_place() {
    let ces =
      parse_transcript(r#"{"text":"Dobrý den","detectedLanguage":"ces"}"#.as_bytes())
        .expect("valid json");
    assert_eq!(ces.text, "Dobrý den");
    assert_eq!(ces.detected_language, Some("cs"));

    let full = parse_transcript(
      r#"{"text":"Привіт","detectedLanguage":"ukrainian"}"#.as_bytes(),
    )
    .expect("valid json");
    assert_eq!(full.detected_language, Some("uk"));

    let null_lang =
      parse_transcript(r#"{"text":"Hello","detectedLanguage":null}"#.as_bytes())
        .expect("valid json");
    assert_eq!(null_lang.detected_language, None);

    let omitted =
      parse_transcript(r#"{"text":"Hello"}"#.as_bytes()).expect("valid json");
    assert_eq!(omitted.detected_language, None);
  }
}
