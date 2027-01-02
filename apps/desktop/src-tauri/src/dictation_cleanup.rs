//! Optional AI cleanup of a dictation. Only the text this computer
//! transcribed goes through stella to the linked organization's AI provider,
//! never the audio, and only while the server enables dictation for that same
//! account. With it goes the kind of app the text is for and, when the
//! speaker shares them, the window title and the text before the cursor
//! (`dictation_context`), which set the register and are never typed, and the
//! speaker's custom words (`dictation_words`) as the spellings to use, and
//! the style and language the speaker chose for the text (`CleanupForm`). The
//! answer is a list of typed segments; any failure, timeout, or malformed or
//! implausible answer leaves the raw transcript, so cleanup never blocks or
//! loses a dictation. Neither the transcript, the custom words nor the answer
//! is logged or stored.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine clean up text")
)]

use std::{
  collections::{BTreeMap, BTreeSet},
  sync::OnceLock,
  time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;

use crate::{
  account::{self, AccountRequest, AccountState},
  dictation,
  dictation_ai::{Binding, Permission},
  dictation_cleanup_skip::{CleanupId, SkipKeyReport, Skipped, Waited, wait_for},
  dictation_context::CleanupContext,
  dictation_format::{self, AppClass, Segment, Stroke},
  dictation_gesture::CleanupClaim,
  dictation_local_cleanup::{
    self, End, HEAD_START, LocalMiss, LocalSkip, Missed, Race, Run,
  },
  dictation_preview,
  dictation_trace::{Cleanup, CleanupSides, CloudEnd, CloudRun},
  feature_gate::{DesktopFeature, FeatureGates},
  http_client::{DesktopHttpClient, HttpClientOptions},
  logging::request_cause_logged,
};

/// The list of models for the Settings window.
const MODELS_TIMEOUT: Duration = Duration::from_secs(5);
/// The longest refusal read for its code.
const MAX_REFUSAL_BYTES: usize = 16 * 1024;
const FAILURE: &str = "dictation cleanup request failed";
const UNAVAILABLE: &str = "dictation cleanup has no linked account";
const INVALID: &str = "dictation cleanup answer is invalid";
const IMPLAUSIBLE: &str = "dictation cleanup answer lost part of the dictation";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
  path: String,
  max_transcript_length: usize,
  max_locale_length: usize,
  max_languages: usize,
  max_segments: usize,
  max_window_title_length: usize,
  max_text_before_cursor_length: usize,
  /// In characters, as the API counts them.
  max_custom_instructions_length: usize,
  /// In UTF-16 code units, as the API counts them.
  max_model_length: usize,
  models_path: String,
  max_models: usize,
  max_model_display_name_length: usize,
  time_limit: TimeLimit,
  /// `dictation_context::AppKind` names the same kinds; a test binds them.
  #[cfg(test)]
  app_kinds: Vec<String>,
  /// `CleanupStyle` names the same styles; a test binds them.
  #[cfg(test)]
  styles: Vec<String>,
  translation_languages: Vec<String>,
  min_answer_text_percent: usize,
  /// What notes and translations must keep, which word the dictation anew.
  condensed_min_answer_text_percent: usize,
  min_break_allowance: usize,
  transcript_characters_per_break: usize,
  sentence_end_marks: String,
  /// Phrases by the mark, break or bold they become; every kind counts.
  formatting_commands: BTreeMap<String, Vec<String>>,
  correction_markers: Vec<String>,
  hesitations: BTreeSet<String>,
  /// The negations each cleanup language writes; every language counts.
  negations: BTreeMap<String, Negations>,
  /// Characters that join a number to the next three digits of a thousands
  /// group ("2 000").
  digit_group_separators: String,
}

/// How long one cleanup may take, as `dictationCleanupTimeLimitMs` in the API
/// contract says.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TimeLimit {
  base_ms: u64,
  per_character_ms: u64,
  max_ms: u64,
  /// The code the API answers when its own, earlier deadline passed.
  timed_out_code: String,
}

/// Why a cleanup gave no text.
#[derive(Debug, PartialEq, Eq)]
enum Failure {
  /// Out of time, whichever timer said so: the whole wait's, the request's or
  /// the API's.
  TimedOut,
  Failed(String),
}

impl From<String> for Failure {
  fn from(reason: String) -> Self {
    Self::Failed(reason)
  }
}

/// Logs a request error, and keeps apart the one that ran out of time.
fn request_failure(error: reqwest::Error) -> Failure {
  let timed_out = error.is_timeout();
  let reason = request_cause_logged(FAILURE)(error);
  if timed_out {
    Failure::TimedOut
  } else {
    Failure::Failed(reason)
  }
}

/// A language's negation words, and the prefixes that negate the word they
/// open ("ne" in "nesouhlasí"), lowercased letters only.
#[derive(Deserialize)]
struct Negations {
  words: Vec<String>,
  prefixes: Vec<String>,
}

/// The contract's phrases as the words a transcript is matched on.
struct Phrases {
  formatting_commands: Vec<Vec<String>>,
  correction_markers: Vec<Vec<String>>,
  negation_words: BTreeSet<String>,
  negation_prefixes: BTreeSet<String>,
}

const CONTRACT: &str =
  include_str!("../../../../packages/api-contract/src/desktop-dictation-cleanup.json");

fn contract() -> &'static Contract {
  static PARSED: OnceLock<Contract> = OnceLock::new();
  PARSED.get_or_init(|| {
    serde_json::from_str(CONTRACT)
      .expect("the committed dictation cleanup contract must be valid")
  })
}

fn phrases() -> &'static Phrases {
  static PARSED: OnceLock<Phrases> = OnceLock::new();
  PARSED.get_or_init(|| {
    let contract = contract();
    Phrases {
      formatting_commands: contract
        .formatting_commands
        .values()
        .flatten()
        .map(String::as_str)
        .map(phrase_words)
        .collect(),
      correction_markers: contract
        .correction_markers
        .iter()
        .map(String::as_str)
        .map(phrase_words)
        .collect(),
      negation_words: contract
        .negations
        .values()
        .flat_map(|negations| negations.words.iter().cloned())
        .collect(),
      negation_prefixes: contract
        .negations
        .values()
        .flat_map(|negations| negations.prefixes.iter().cloned())
        .collect(),
    }
  })
}

/// How much of the window title and of the text before the cursor cleanup
/// may get, in characters.
pub struct ContextLimits {
  pub window_title: usize,
  pub text_before_cursor: usize,
}

pub fn context_limits() -> ContextLimits {
  let contract = contract();
  ContextLimits {
    window_title: contract.max_window_title_length,
    text_before_cursor: contract.max_text_before_cursor_length,
  }
}

#[cfg(test)]
pub fn contract_app_kinds() -> &'static [String] {
  &contract().app_kinds
}

/// How cleanup writes the text; `polished` (the default) is cleanup as it
/// was before styles, and a request leaves it out.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CleanupStyle {
  #[default]
  Polished,
  Casual,
  Notes,
  Verbatim,
}

impl CleanupStyle {
  pub const ALL: [Self; 4] =
    [Self::Polished, Self::Casual, Self::Notes, Self::Verbatim];

  pub const fn stored(self) -> &'static str {
    match self {
      Self::Polished => "polished",
      Self::Casual => "casual",
      Self::Notes => "notes",
      Self::Verbatim => "verbatim",
    }
  }

  /// The stored preference; anything unknown reads as polished.
  pub fn parse(stored: Option<&str>) -> Self {
    Self::ALL
      .into_iter()
      .find(|style| Some(style.stored()) == stored)
      .unwrap_or_default()
  }

  fn is_polished(&self) -> bool {
    *self == Self::Polished
  }
}

/// A language the contract lets cleanup write the text in, as it lists it.
pub fn translation_language(tag: &str) -> Option<&'static str> {
  contract()
    .translation_languages
    .iter()
    .map(String::as_str)
    .find(|language| *language == tag)
}

/// How the speaker asked cleanup to write a dictation: its style, and the
/// language to write it in when not the spoken one.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CleanupForm {
  pub style: CleanupStyle,
  pub translate_to: Option<&'static str>,
}

impl CleanupForm {
  /// Notes and translations word the dictation anew, so they need to keep only
  /// the contract's condensed share of it.
  fn min_answer_text_percent(self) -> usize {
    let contract = contract();
    if self.style == CleanupStyle::Notes || self.translate_to.is_some() {
      contract.condensed_min_answer_text_percent
    } else {
      contract.min_answer_text_percent
    }
  }
}

const INSTRUCTIONS_CONTROL: &str = "cleanup instructions cannot hold a control character other than a line break or a tab";
const INSTRUCTIONS_TOO_LONG: &str =
  "cleanup instructions are longer than stella AI accepts";
const MODEL_INVALID: &str = "this cleanup model cannot be chosen";
const INSTRUCTIONS_EMPTY: &str = "a spoken cleanup instruction has no words";

/// What the speaker set for cleanup beyond its form: their own instructions,
/// style guidance the server ranks below its rules, and the model they chose
/// (`None`: automatic, the organization's fast model). Like the transcript,
/// neither is logged.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CleanupPreferences {
  pub custom_instructions: Option<String>,
  pub model: Option<String>,
}

/// Instructions as stored: line endings as `\n`, trimmed, none when blank.
/// Text beyond the contract's bound or with a control character other than a
/// line break or a tab is refused whole, so nothing the speaker typed is cut
/// without a word. The error names the bound, never the text.
pub fn custom_instructions(raw: &str) -> Result<Option<String>, &'static str> {
  let text = raw.replace("\r\n", "\n").replace('\r', "\n");
  let text = text.trim();
  if text.is_empty() {
    return Ok(None);
  }
  if text
    .chars()
    .any(|character| character.is_control() && character != '\n' && character != '\t')
  {
    return Err(INSTRUCTIONS_CONTROL);
  }
  if text.chars().count() > contract().max_custom_instructions_length {
    return Err(INSTRUCTIONS_TOO_LONG);
  }
  Ok(Some(text.to_string()))
}

/// The preferences for a dictation that carries a spoken instruction:
/// after the speaker's own instructions, or in their place where both would
/// not fit the contract's bound. Refused like stored instructions.
pub fn with_spoken_instruction(
  preferences: &CleanupPreferences,
  spoken: &str,
) -> Result<CleanupPreferences, &'static str> {
  let spoken = custom_instructions(spoken)?.ok_or(INSTRUCTIONS_EMPTY)?;
  let joined = preferences
    .custom_instructions
    .as_deref()
    .map(|own| format!("{own}\n{spoken}"))
    .filter(|joined| {
      joined.chars().count() <= contract().max_custom_instructions_length
    })
    .unwrap_or(spoken);
  Ok(CleanupPreferences {
    custom_instructions: Some(joined),
    model: preferences.model.clone(),
  })
}

/// A chosen model as stored: a picker value within the contract's bound, or
/// none for automatic. Whether the organization offers it is the server's
/// call on every cleanup.
pub fn cleanup_model(raw: &str) -> Result<Option<String>, &'static str> {
  let value = raw.trim();
  if value.is_empty() {
    return Ok(None);
  }
  if value.chars().any(char::is_control)
    || value.encode_utf16().count() > contract().max_model_length
  {
    return Err(MODEL_INVALID);
  }
  Ok(Some(value.to_string()))
}

/// One model cleanup may run on, as the API lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CleanupModel {
  pub value: String,
  pub display_name: String,
  pub provider: String,
}

/// The models besides automatic, in the chat model picker's order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CleanupModels {
  pub models: Vec<CleanupModel>,
}

/// The list, held to the contract's bounds.
pub fn parse_models(body: &[u8]) -> Result<CleanupModels, String> {
  let listed = serde_json::from_slice::<CleanupModels>(body)
    .map_err(|_error| INVALID.to_string())?;
  let contract = contract();
  let bounded = |text: &str, limit: usize| {
    !text.is_empty()
      && text.encode_utf16().count() <= limit
      && !text.chars().any(char::is_control)
  };
  let valid = listed.models.len() <= contract.max_models
    && listed.models.iter().all(|model| {
      bounded(&model.value, contract.max_model_length)
        && bounded(&model.display_name, contract.max_model_display_name_length)
        && bounded(&model.provider, contract.max_model_display_name_length)
    });
  if valid {
    Ok(listed)
  } else {
    Err(INVALID.to_string())
  }
}

/// The dictation account's cleanup models, for the Settings window.
pub async fn models(app: &AppHandle) -> Result<CleanupModels, String> {
  let account = dictation_account(app).await?;
  let response = crate::http_client::device_proof_request(
    client()?
      .get(format!(
        "{}{}",
        account.api_base_url,
        contract().models_path
      ))
      .timeout(MODELS_TIMEOUT),
    &account.device_key,
    Some(&account.credential.key),
    None,
  )?
  .send()
  .await
  .map_err(request_cause_logged(FAILURE));
  drop(account);
  let mut response = response?;
  if !response.status().is_success() {
    return Err(format!(
      "dictation cleanup models were refused: {}",
      response.status()
    ));
  }
  let limit = contract().max_models
    * (contract().max_model_length + 2 * contract().max_model_display_name_length)
    * 6
    + 64;
  let mut body = Vec::new();
  while let Some(chunk) = response
    .chunk()
    .await
    .map_err(request_cause_logged(FAILURE))?
  {
    if body.len() + chunk.len() > limit {
      return Err(INVALID.to_string());
    }
    body.extend_from_slice(&chunk);
  }
  parse_models(&body)
}

/// The whole round trip for `transcript`, account read included; past it the
/// raw transcript is typed. The answer is the whole text again, so a longer
/// dictation gets longer, up to a cap.
fn time_limit(transcript: &str) -> Duration {
  let limit = &contract().time_limit;
  let characters = u64::try_from(transcript.chars().count()).unwrap_or(u64::MAX);
  Duration::from_millis(
    limit
      .base_ms
      .saturating_add(limit.per_character_ms.saturating_mul(characters))
      .min(limit.max_ms),
  )
}

/// Every segment's text is at most a transcript long, and JSON spends at
/// most six bytes on a character; the field names fit in the rest.
fn max_response_bytes() -> usize {
  let contract = contract();
  contract.max_transcript_length * 6 * 2 + contract.max_segments * 64
}

/// What either side is sent: the API as JSON, and Claude Code on this
/// computer with no model.
#[derive(Serialize)]
struct CleanupRequest<'a> {
  transcript: &'a str,
  #[serde(skip_serializing_if = "Option::is_none")]
  locale: Option<&'a str>,
  /// The languages the speaker uses, so cleanup keeps the text in them.
  #[serde(skip_serializing_if = "<[_]>::is_empty")]
  languages: &'a [&'a str],
  /// Where the text goes: the kind of app, and the window title and the
  /// text before the cursor when the speaker shares them.
  context: &'a CleanupContext,
  /// The speaker's custom words; absent when there are none, as an older
  /// API expects.
  #[serde(skip_serializing_if = "<[_]>::is_empty")]
  vocabulary: &'a [String],
  /// Absent when polished, as an older API expects.
  #[serde(skip_serializing_if = "CleanupStyle::is_polished")]
  style: CleanupStyle,
  #[serde(rename = "translateTo", skip_serializing_if = "Option::is_none")]
  translate_to: Option<&'a str>,
  /// The speaker's own instructions; absent when there are none.
  #[serde(rename = "customInstructions", skip_serializing_if = "Option::is_none")]
  custom_instructions: Option<&'a str>,
  /// The model the speaker chose; absent for automatic.
  #[serde(skip_serializing_if = "Option::is_none")]
  model: Option<&'a str>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CleanupResponse {
  segments: Vec<WireSegment>,
}

/// One segment exactly as the contract shapes it. The breaks are empty
/// struct variants because serde checks unknown fields only on those: a
/// unit variant would accept a break that carries text the contract
/// refuses.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum WireSegment {
  Text { text: String, bold: bool },
  LineBreak {},
  ParagraphBreak {},
}

impl From<WireSegment> for Segment {
  fn from(segment: WireSegment) -> Self {
    match segment {
      WireSegment::Text { text, bold } => Self::Text { text, bold },
      WireSegment::LineBreak {} => Self::LineBreak,
      WireSegment::ParagraphBreak {} => Self::ParagraphBreak,
    }
  }
}

/// The answer's segments, held to the contract's bounds. A serde error is
/// never logged: its message can quote the text.
pub fn parse_segments(body: &[u8]) -> Result<Vec<Segment>, String> {
  let response = serde_json::from_slice::<CleanupResponse>(body)
    .map_err(|_error| INVALID.to_string())?;
  let contract = contract();
  let valid = response.segments.len() <= contract.max_segments
    && response.segments.iter().all(|segment| match segment {
      WireSegment::Text { text, .. } => {
        !text.is_empty()
          && text.chars().count() <= contract.max_transcript_length
          && !text.chars().any(dictation_format::is_untyped)
      }
      WireSegment::LineBreak {} | WireSegment::ParagraphBreak {} => true,
    });
  if valid {
    Ok(response.segments.into_iter().map(Segment::from).collect())
  } else {
    Err(INVALID.to_string())
  }
}

/// Letters and digits, the part of a text cleanup must keep.
fn content_length(text: &str) -> usize {
  text
    .chars()
    .filter(|character| character.is_alphanumeric())
    .count()
}

/// A word lowercased and reduced to its letters and digits.
fn word_content(word: &str) -> String {
  word
    .chars()
    .filter(|character| character.is_alphanumeric())
    .collect()
}

fn phrase_words(phrase: &str) -> Vec<String> {
  phrase
    .to_lowercase()
    .split_whitespace()
    .map(word_content)
    .filter(|word| !word.is_empty())
    .collect()
}

/// What a negation prefix must leave of a word to read as its opposite.
const MIN_NEGATED_STEM_LENGTH: usize = 2;

/// A run of the transcript between whitespace, by its byte offsets, and
/// whether punctuation opens or closes it ("42," closes with a comma).
struct Chunk {
  start: usize,
  end: usize,
  opens: bool,
  closes: bool,
}

/// A word of the transcript, lowercased and reduced to letters and digits,
/// with the chunk it came from.
struct Token {
  word: String,
  chunk: usize,
}

/// The runs of `text` between whitespace, with their byte offsets.
fn chunks_of(text: &str) -> Vec<(usize, &str)> {
  let mut chunks = Vec::new();
  let mut start = None;
  for (at, character) in text.char_indices().chain([(text.len(), ' ')]) {
    if character.is_whitespace() {
      if let Some(from) = start.take() {
        chunks.push((from, &text[from..at]));
      }
    } else if start.is_none() {
      start = Some(at);
    }
  }
  chunks
}

/// The transcript's chunks and words, with a sentence end (`None`) after
/// each word that a sentence end mark follows ("weeks." ends a sentence,
/// "3.5" does not).
fn transcript_tokens(transcript: &str) -> (Vec<Chunk>, Vec<Option<Token>>) {
  let marks = &contract().sentence_end_marks;
  let mut chunks = Vec::new();
  let mut tokens = Vec::new();
  for (start, raw) in chunks_of(transcript) {
    let text = raw.to_lowercase();
    let chunk = chunks.len();
    chunks.push(Chunk {
      start,
      end: start + raw.len(),
      opens: !text.chars().next().is_some_and(char::is_alphanumeric),
      closes: !text.chars().next_back().is_some_and(char::is_alphanumeric),
    });
    let word = word_content(&text);
    let mut ends = false;
    for character in text.chars() {
      if character.is_alphanumeric() {
        ends = false;
      } else if marks.contains(character) {
        ends = true;
      }
    }
    if !word.is_empty() {
      tokens.push(Some(Token { word, chunk }));
    }
    if ends {
      tokens.push(None);
    }
  }
  (chunks, tokens)
}

/// The longest of `phrases` that the tokens from `start` spell, if any.
fn longest_match<'a>(
  phrases: &'a [Vec<String>],
  tokens: &[Option<Token>],
  start: usize,
) -> &'a [String] {
  phrases.iter().fold(&[][..], |longest, words| {
    let spelled = words.iter().enumerate().all(|(offset, word)| {
      tokens
        .get(start + offset)
        .and_then(Option::as_ref)
        .is_some_and(|token| token.word == *word)
    });
    if words.len() > longest.len() && spelled {
      words.as_slice()
    } else {
      longest
    }
  })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
  Content,
  Marker,
}

/// Dictated content or a correction marker, by its words and the chunks
/// they came from.
struct Said {
  kind: Kind,
  words: Vec<String>,
  chunks: Vec<usize>,
}

impl Said {
  fn length(&self) -> usize {
    self.words.iter().map(|word| word.chars().count()).sum()
  }
}

/// The transcript as cleanup measures it: its chunks and words, what it
/// said (`None` for a formatting command or a sentence end), its letters
/// and digits outside complete formatting commands, how many of them a
/// correct answer may drop, and the chunks an explicit correction consumes.
struct Dictation {
  chunks: Vec<Chunk>,
  tokens: Vec<Option<Token>>,
  spoken: Vec<Option<Said>>,
  dictated: usize,
  discardable: usize,
  consumed: BTreeSet<usize>,
}

/// A correction marker with dictated words on both sides within its
/// sentence drops itself and at most as much of the words before it as the
/// correction after it holds. A formatting command, another marker or a
/// sentence end closes the words a marker reaches. The marker consumes
/// itself and the words before it back to the previous punctuation, unless
/// it is a negation word that no mark closes ("42 ne 24", "no later than",
/// "the buyer, not the seller"), which is dictated, not a correction.
/// `dictation-cleanup-model.ts` measures the same way.
fn dictated_content(transcript: &str) -> Dictation {
  let phrases = phrases();
  let (chunks, tokens) = transcript_tokens(transcript);
  let mut spoken: Vec<Option<Said>> = Vec::new();
  let mut index = 0;
  while index < tokens.len() {
    let command = longest_match(&phrases.formatting_commands, &tokens, index);
    let marker = longest_match(&phrases.correction_markers, &tokens, index);
    match &tokens[index] {
      None => {
        spoken.push(None);
        index += 1;
      }
      Some(_) if !command.is_empty() && command.len() >= marker.len() => {
        spoken.push(None);
        index += command.len();
      }
      Some(token) => {
        let (kind, words) = if marker.is_empty() {
          (Kind::Content, vec![token.word.clone()])
        } else {
          (Kind::Marker, marker.to_vec())
        };
        let chunks = tokens[index..index + words.len()]
          .iter()
          .flatten()
          .map(|spelled| spelled.chunk)
          .collect();
        index += words.len();
        spoken.push(Some(Said {
          kind,
          words,
          chunks,
        }));
      }
    }
  }
  let content = |item: &Option<Said>| match item {
    Some(said) if said.kind == Kind::Content => Some(said.length()),
    Some(_) | None => None,
  };
  let opens = |said: &Said| {
    said
      .chunks
      .first()
      .is_some_and(|&chunk| chunks[chunk].opens)
  };
  let closes = |said: &Said| {
    said
      .chunks
      .last()
      .is_some_and(|&chunk| chunks[chunk].closes)
  };
  let mut dictated = 0;
  let mut discardable = 0;
  let mut consumed = BTreeSet::new();
  for (at, item) in spoken.iter().enumerate() {
    let Some(said) = item else { continue };
    dictated += said.length();
    if said.kind == Kind::Content {
      continue;
    }
    let before: usize = spoken[..at].iter().rev().map_while(content).sum();
    let after: usize = spoken[at + 1..].iter().map_while(content).sum();
    if before == 0 || after == 0 {
      continue;
    }
    discardable += said.length() + before.min(after);
    // "42, ne, 24" corrects a number; "42 ne 24" and "42, ne 24" are
    // dictated.
    if !closes(said)
      && said
        .words
        .iter()
        .any(|word| phrases.negation_words.contains(word))
    {
      continue;
    }
    consumed.extend(said.chunks.iter().copied());
    let mut back = at;
    while let Some(Some(reached)) =
      back.checked_sub(1).and_then(|from| spoken.get(from))
    {
      if reached.kind != Kind::Content {
        break;
      }
      let next = spoken[back].as_ref();
      if back < at && (closes(reached) || next.is_some_and(opens)) {
        break;
      }
      consumed.extend(reached.chunks.iter().copied());
      back -= 1;
    }
  }
  Dictation {
    chunks,
    tokens,
    spoken,
    dictated,
    discardable,
    consumed,
  }
}

/// The numeric value of a decimal digit (ASCII or Arabic-Indic), or `None`
/// for any other character.
fn digit_value(character: Option<char>) -> Option<u32> {
  let code = u32::from(character?);
  [0x30, 0x660, 0x6F0]
    .into_iter()
    .find(|zero| (*zero..=*zero + 9).contains(&code))
    .map(|zero| code - zero)
}

/// The numbers of a text as their digits, each with the byte offset it
/// starts at. A group separator followed by exactly three digits joins them
/// to the number ("2 000" is 2000); any other character ends it, so "20:24"
/// is two numbers. `dictation-cleanup-model.ts` reads numbers the same way.
fn digit_runs(text: &str) -> Vec<(String, usize)> {
  let separators = &contract().digit_group_separators;
  let characters: Vec<(usize, char)> = text.char_indices().collect();
  let ahead =
    |index: usize| digit_value(characters.get(index).map(|&(_, character)| character));
  let mut runs = Vec::new();
  let mut run: Option<(String, usize)> = None;
  for (index, &(at, character)) in characters.iter().enumerate() {
    if let Some(value) = digit_value(Some(character)) {
      run
        .get_or_insert_with(|| (String::new(), at))
        .0
        .push_str(&value.to_string());
    } else {
      let groups = run.is_some()
        && separators.contains(character)
        && (1..=3).all(|offset| ahead(index + offset).is_some())
        && ahead(index + 4).is_none();
      if !groups && let Some(done) = run.take() {
        runs.push(done);
      }
    }
  }
  runs.extend(run);
  runs
}

fn tally<'a>(values: impl IntoIterator<Item = &'a str>) -> BTreeMap<&'a str, usize> {
  let mut counts = BTreeMap::new();
  for value in values {
    *counts.entry(value).or_insert(0) += 1;
  }
  counts
}

/// Whether the answer changed what the dictation meant: a number the
/// transcript holds outside an explicit correction is missing as the same
/// digits, a negation word is missing (unless the answer is a translation,
/// which words a negation anew), or a word a negation prefix opens gave way
/// to the word without it ("nesouhlasí" to "souhlasí").
fn changed_meaning(
  transcript: &str,
  dictation: &Dictation,
  answer: &str,
  translated: bool,
) -> bool {
  let phrases = phrases();
  let consumed = |offset: usize| {
    dictation.consumed.iter().any(|&chunk| {
      let chunk = &dictation.chunks[chunk];
      (chunk.start..chunk.end).contains(&offset)
    })
  };
  let answer_runs = digit_runs(answer);
  let answer_numbers = tally(answer_runs.iter().map(|(digits, _)| digits.as_str()));
  let transcript_runs = digit_runs(transcript);
  let held_numbers = tally(
    transcript_runs
      .iter()
      .filter(|(_, start)| !consumed(*start))
      .map(|(digits, _)| digits.as_str()),
  );
  if held_numbers
    .iter()
    .any(|(digits, count)| answer_numbers.get(digits).copied().unwrap_or(0) < *count)
  {
    return true;
  }
  let answer_text: Vec<String> = answer
    .split_whitespace()
    .map(|chunk| word_content(&chunk.to_lowercase()))
    .collect();
  let answer_words = tally(answer_text.iter().map(String::as_str));
  let transcript_words = tally(
    dictation
      .tokens
      .iter()
      .flatten()
      .map(|token| token.word.as_str()),
  );
  let held_words = tally(dictation.spoken.iter().flatten().flat_map(|said| {
    said
      .words
      .iter()
      .zip(&said.chunks)
      .filter(|(_, chunk)| !dictation.consumed.contains(*chunk))
      .map(|(word, _)| word.as_str())
  }));
  let negations = |words: &BTreeMap<&str, usize>| -> usize {
    words
      .iter()
      .filter(|(word, _)| phrases.negation_words.contains(**word))
      .map(|(_, count)| count)
      .sum()
  };
  if !translated && negations(&answer_words) < negations(&held_words) {
    return true;
  }
  let count =
    |words: &BTreeMap<&str, usize>, word: &str| words.get(word).copied().unwrap_or(0);
  held_words.iter().any(|(word, held)| {
    phrases.negation_prefixes.iter().any(|prefix| {
      word.strip_prefix(prefix.as_str()).is_some_and(|stem| {
        stem.chars().count() >= MIN_NEGATED_STEM_LENGTH
          && count(&answer_words, word) < *held
          && count(&answer_words, stem) > count(&transcript_words, stem)
      })
    })
  })
}

fn is_negation(said: &Said) -> bool {
  matches!(said.words.as_slice(), [word] if phrases().negation_words.contains(word))
}

impl Dictation {
  fn closes(&self, said: &Said) -> bool {
    said
      .chunks
      .last()
      .is_some_and(|&chunk| self.chunks[chunk].closes)
  }

  /// The words of `said` that no correction consumed; none for a hesitation
  /// or a negation.
  fn kept_words<'a>(&'a self, said: &'a Said) -> Vec<&'a str> {
    let hesitates = said
      .words
      .iter()
      .all(|word| contract().hesitations.contains(word));
    if hesitates || is_negation(said) {
      return Vec::new();
    }
    said
      .words
      .iter()
      .zip(&said.chunks)
      .filter(|(_, chunk)| !self.consumed.contains(*chunk))
      .map(|(word, _)| word.as_str())
      .collect()
  }

  /// The words from `from` on to the next mark, formatting command or
  /// sentence end.
  fn side_after(&self, from: usize) -> Vec<&str> {
    let mut words = Vec::new();
    for said in self.spoken.iter().skip(from).map_while(Option::as_ref) {
      words.extend(self.kept_words(said));
      if !words.is_empty() && self.closes(said) {
        break;
      }
    }
    words
  }

  /// The words before `end` back to the previous mark, formatting command
  /// or sentence end, the nearest first.
  fn side_before(&self, end: usize) -> Vec<&str> {
    let mut words = Vec::new();
    for at in (0..end).rev() {
      let Some(said) = &self.spoken[at] else { break };
      words.extend(self.kept_words(said));
      let ahead = at
        .checked_sub(1)
        .and_then(|before| self.spoken[before].as_ref());
      if !words.is_empty() && ahead.is_some_and(|said| self.closes(said)) {
        break;
      }
    }
    words
  }

  /// What each contrast sets against each other ("the buyer, not the
  /// seller"): the words before the mark and those after the negation.
  fn contrasts(&self) -> Vec<(Vec<&str>, Vec<&str>)> {
    let mut contrasts = Vec::new();
    for (at, item) in self.spoken.iter().enumerate().skip(1) {
      let Some(said) = item else { continue };
      if !is_negation(said) || self.closes(said) {
        continue;
      }
      let end = match &self.spoken[at - 1] {
        // A dictated comma is a command, not a word.
        None => at - 1,
        Some(previous) if self.closes(previous) => at,
        Some(_) => continue,
      };
      let before = self.side_before(end);
      let after = self.side_after(at + 1);
      contrasts.push((
        before
          .iter()
          .copied()
          .filter(|word| !after.contains(word))
          .collect(),
        after
          .iter()
          .copied()
          .filter(|word| !before.contains(word))
          .collect(),
      ));
    }
    contrasts
  }

  /// The words after each negation.
  fn negated(&self) -> Vec<Vec<&str>> {
    self
      .spoken
      .iter()
      .enumerate()
      .filter(|(_, item)| item.as_ref().is_some_and(is_negation))
      .map(|(at, _)| self.side_after(at + 1))
      .collect()
  }
}

/// Whether `typed` can be `said` with its spelling or ending repaired.
fn shares_stem(said: &str, typed: &str) -> bool {
  let shared = said
    .chars()
    .zip(typed.chars())
    .take_while(|(letter, other)| letter == other)
    .count();
  shared * 2 >= said.chars().count()
}

/// Whether the answer swapped the sides of a contrast ("the seller, not the
/// buyer" for "the buyer, not the seller") or cut one short. A side left out
/// whole before the negation may be a filler ("Well, not every buyer"), and
/// spoken numbers may be typed as digits. `dictation-cleanup-model.ts`
/// decides the same way.
fn breaks_contrast(transcript: &str, dictation: &Dictation, answer: &str) -> bool {
  let contrasts = dictation.contrasts();
  if contrasts.is_empty() {
    return false;
  }
  let typed = dictated_content(answer);
  let said_negated: BTreeSet<&str> =
    dictation.negated().into_iter().flatten().collect();
  let typed_negated = typed.negated();
  let spoken_numbers: BTreeSet<String> = digit_runs(transcript)
    .into_iter()
    .map(|(digits, _)| digits)
    .collect();
  let wrote_number = digit_runs(answer)
    .iter()
    .any(|(digits, _)| !spoken_numbers.contains(digits));
  let kept = |word: &str| {
    typed
      .tokens
      .iter()
      .flatten()
      .any(|token| shares_stem(word, &token.word))
  };
  let may_respell =
    |side: &[&str]| wrote_number || !digit_runs(&side.join(" ")).is_empty();
  contrasts.iter().any(|(before, after)| {
    let swapped = typed_negated.iter().any(|side| {
      side
        .iter()
        .any(|word| before.contains(word) && !said_negated.contains(word))
        && !side.iter().any(|word| after.contains(word))
    });
    let cut_before = before.first().is_some_and(|nearest| {
      !may_respell(before) && !kept(nearest) && before.iter().any(|word| kept(word))
    });
    let cut_after =
      !after.is_empty() && !may_respell(after) && !after.iter().any(|word| kept(word));
    swapped || cut_before || cut_after
  })
}

/// Whether the answer kept the dictation: it has text unless only formatting
/// commands were dictated, that text keeps at least the contract's share of
/// the dictated letters and digits a correct answer keeps, it keeps every
/// number, negation and contrast the dictation held, and it breaks lines no more
/// often than the dictation could have asked for. The server applies the
/// same bounds; this side holds them too, so an answer that lost content
/// or changed its meaning is never typed.
pub fn plausible(transcript: &str, segments: &[Segment], form: CleanupForm) -> bool {
  let contract = contract();
  let dictation = dictated_content(transcript);
  let mut kept = 0;
  let mut texts = 0;
  let mut breaks = 0;
  // Breaks part the answer's words and numbers as they part its lines.
  let mut answer = String::new();
  for segment in segments {
    match segment {
      Segment::Text { text, .. } => {
        texts += 1;
        kept += content_length(text);
        answer.push_str(text);
      }
      Segment::LineBreak | Segment::ParagraphBreak => {
        breaks += 1;
        answer.push('\n');
      }
    }
  }
  let allowed_breaks = contract
    .min_break_allowance
    .max(transcript.chars().count() / contract.transcript_characters_per_break);
  // Only a dictation of formatting commands alone ("nový řádek") may become
  // breaks alone; "No, sorry." is dictated text.
  let has_text = texts > 0 || (dictation.dictated == 0 && breaks > 0);
  has_text
    && kept * 100
      >= dictation.dictated.saturating_sub(dictation.discardable)
        * form.min_answer_text_percent()
    && !changed_meaning(transcript, &dictation, &answer, form.translate_to.is_some())
    && (form.translate_to.is_some()
      || !breaks_contrast(transcript, &dictation, &answer))
    && breaks <= allowed_breaks
}

/// What to type: the cleaned segments when there are any, otherwise the
/// transcript exactly as dictation types it without cleanup.
pub fn strokes(
  transcript: &str,
  cleaned: Option<&[Segment]>,
  class: AppClass,
) -> Vec<Stroke> {
  match cleaned {
    Some(segments) if !segments.is_empty() => dictation_format::plan(segments, class),
    _ => dictation_format::raw(transcript),
  }
}

/// The dictation as text, for clipboard history: what `strokes` types, with
/// breaks as newlines and bold as plain text.
pub fn typed_text(transcript: &str, cleaned: Option<&[Segment]>) -> String {
  match cleaned {
    Some(segments) if !segments.is_empty() => dictation_format::plain_text(segments),
    _ => transcript.trim().to_string(),
  }
}

/// A language tag the contract admits, or none.
pub(crate) fn locale_hint(locale: &str) -> Option<&str> {
  let mut parts = locale.split('-');
  let language = parts.next()?;
  let tagged = (2..=3).contains(&language.len())
    && language
      .chars()
      .all(|character| character.is_ascii_alphabetic())
    && parts.all(|part| {
      (2..=8).contains(&part.len())
        && part
          .chars()
          .all(|character| character.is_ascii_alphanumeric())
    });
  (tagged && locale.len() <= contract().max_locale_length).then_some(locale)
}

fn client() -> Result<&'static DesktopHttpClient, String> {
  static CLIENT: OnceLock<DesktopHttpClient> = OnceLock::new();
  if let Some(client) = CLIENT.get() {
    return Ok(client);
  }
  let client = DesktopHttpClient::new(HttpClientOptions {
    redirect: reqwest::redirect::Policy::none(),
    timeout: Some(Duration::from_millis(contract().time_limit.max_ms)),
  })
  .map_err(request_cause_logged(FAILURE))?;
  Ok(CLIENT.get_or_init(|| client))
}

/// What cleanup asks for besides the transcript.
#[derive(Clone, Copy)]
pub(crate) struct Asked<'a> {
  locale: Option<&'a str>,
  languages: &'a [&'a str],
  vocabulary: &'a [String],
  context: &'a CleanupContext,
  form: CleanupForm,
  custom_instructions: Option<&'a str>,
  model: Option<&'a str>,
}

impl<'a> Asked<'a> {
  pub(crate) fn from_preferences(
    locale: Option<&'a str>,
    languages: &'a [&'a str],
    vocabulary: &'a [String],
    context: &'a CleanupContext,
    form: CleanupForm,
    preferences: &'a CleanupPreferences,
  ) -> Self {
    Self {
      locale,
      languages,
      vocabulary,
      context,
      form,
      custom_instructions: preferences.custom_instructions.as_deref(),
      model: preferences.model.as_deref(),
    }
  }
}

fn cleanup_request<'a>(transcript: &'a str, asked: &Asked<'a>) -> CleanupRequest<'a> {
  CleanupRequest {
    transcript,
    locale: asked.locale,
    languages: &asked.languages[..asked.languages.len().min(contract().max_languages)],
    context: asked.context,
    vocabulary: asked.vocabulary,
    style: asked.form.style,
    translate_to: asked.form.translate_to,
    custom_instructions: asked.custom_instructions,
    model: asked.model,
  }
}

pub(crate) fn request_json(
  transcript: &str,
  asked: &Asked<'_>,
) -> Result<serde_json::Value, serde_json::Error> {
  serde_json::to_value(cleanup_request(transcript, asked))
}

async fn post(
  permission: Permission<'_>,
  account: &AccountRequest,
  transcript: &str,
  asked: &Asked<'_>,
) -> Result<reqwest::Response, Failure> {
  permission
    .send_ai(
      account,
      client()?,
      &contract().path,
      |request| request.json(&cleanup_request(transcript, asked)),
      request_failure,
    )
    .await
}

/// What to ask again after `status`: an API from before instructions and a
/// chosen model refuses a request that carries either, one from before styles
/// a request that names a style or a language to write in, and one from before
/// custom words a request with them, so each is dropped in turn, the newest
/// first; asked again without it, the API still cleans up. `None` once nothing
/// is left to drop or the refusal was of another kind.
fn fallback<'a>(status: reqwest::StatusCode, asked: &Asked<'a>) -> Option<Asked<'a>> {
  if status != reqwest::StatusCode::UNPROCESSABLE_ENTITY {
    return None;
  }
  if asked.custom_instructions.is_some() || asked.model.is_some() {
    return Some(Asked {
      custom_instructions: None,
      model: None,
      ..*asked
    });
  }
  if asked.form != CleanupForm::default() {
    return Some(Asked {
      form: CleanupForm::default(),
      ..*asked
    });
  }
  (!asked.vocabulary.is_empty()).then_some(Asked {
    vocabulary: &[],
    ..*asked
  })
}

/// The segments, with what the API was asked for in the end.
async fn send<'a>(
  permission: Permission<'_>,
  account: &AccountRequest,
  transcript: &str,
  asked: &Asked<'a>,
) -> Result<(Vec<Segment>, Asked<'a>), Failure> {
  let mut asked = *asked;
  let mut response = post(permission, account, transcript, &asked).await?;
  while let Some(next) = fallback(response.status(), &asked) {
    asked = next;
    response = post(permission, account, transcript, &asked).await?;
  }
  let status = response.status();
  if !status.is_success() {
    return Err(match read_body(response, MAX_REFUSAL_BYTES).await {
      Ok(body) => refusal(status, &body),
      Err(Failure::TimedOut) => Failure::TimedOut,
      Err(Failure::Failed(_)) => refusal(status, &[]),
    });
  }
  let body = read_body(response, max_response_bytes()).await?;
  Ok((parse_segments(&body)?, asked))
}

async fn read_body(
  mut response: reqwest::Response,
  limit: usize,
) -> Result<Vec<u8>, Failure> {
  let mut body = Vec::new();
  while let Some(chunk) = response.chunk().await.map_err(request_failure)? {
    if body.len() + chunk.len() > limit {
      return Err(Failure::Failed(INVALID.to_string()));
    }
    body.extend_from_slice(&chunk);
  }
  Ok(body)
}

/// What a refusal means: the API names its own deadline by code.
fn refusal(status: reqwest::StatusCode, body: &[u8]) -> Failure {
  #[derive(Deserialize)]
  struct Refusal {
    code: String,
  }
  if serde_json::from_slice::<Refusal>(body)
    .is_ok_and(|refusal| refusal.code == contract().time_limit.timed_out_code)
  {
    return Failure::TimedOut;
  }
  Failure::Failed(format!("dictation cleanup was refused: {status}"))
}

/// Signs and sends a recording cleanup request for the account, which the
/// caller holds until the answer is read, like every account request.
pub(crate) async fn send_recording_cleanup(
  account: &AccountRequest,
  client: &DesktopHttpClient,
  path: &str,
  body: &impl Serialize,
) -> Result<reqwest::Response, String> {
  crate::http_client::device_proof_request(
    client
      .post(format!("{}{}", account.api_base_url, path))
      .json(body),
    &account.device_key,
    Some(&account.credential.key),
    None,
  )?
  .send()
  .await
  .map_err(request_cause_logged(FAILURE))
}

/// The linked account the server enabled dictation for, and no other: what
/// dictation sends goes only there.
pub(crate) async fn dictation_account(
  app: &AppHandle,
) -> Result<AccountRequest, String> {
  let namespace = enabled_account(app).ok_or(UNAVAILABLE)?;
  let accounts = app.try_state::<AccountState>().ok_or(UNAVAILABLE)?;
  let account = account::request_account(&accounts)
    .await?
    .ok_or(UNAVAILABLE)?;
  if account.local_data_namespace() != namespace {
    return Err(UNAVAILABLE.to_string());
  }
  Ok(account)
}

/// The account the server enabled dictation for, as last read; none means
/// that no request can start.
fn enabled_account(app: &AppHandle) -> Option<String> {
  app
    .try_state::<FeatureGates>()
    .and_then(|gates| gates.account_binding(DesktopFeature::Dictation))
    .map(|(_, namespace)| namespace)
}

async fn request(
  permission: Permission<'_>,
  app: &AppHandle,
  transcript: &str,
  asked: &Asked<'_>,
) -> Result<(Vec<Segment>, Cleanup), Failure> {
  let account = dictation_account(app).await?;
  let segments = send(permission, &account, transcript, asked).await;
  drop(account);
  let (segments, answered) = segments?;
  let cleanup =
    if asked.custom_instructions.is_some() && answered.custom_instructions.is_none() {
      Cleanup::AppliedWithoutInstructions
    } else {
      Cleanup::Applied
    };
  if plausible(transcript, &segments, answered.form) {
    Ok((segments, cleanup))
  } else {
    Err(Failure::Failed(IMPLAUSIBLE.to_string()))
  }
}

/// While this lives, the panel says that cleanup runs, and Escape skips it
/// where it can be taken. Dropping it ends both, so neither outlives the
/// request, however that ends.
struct Waiting<'a> {
  app: &'a AppHandle,
  claim: Option<CleanupClaim>,
}

impl<'a> Waiting<'a> {
  fn begin(app: &'a AppHandle) -> (Self, Skipped) {
    let id = CleanupId::next();
    dictation_preview::clean_up(app, id);
    let panel = app.clone();
    let report =
      SkipKeyReport::new(move |key| dictation_preview::skip_key(&panel, id, key));
    // With no listener to take Escape the receiver's other end is gone, and
    // the wait is for the answer alone.
    let (claim, skipped) = dictation::claim_escape_for_cleanup(app, report)
      .map_or_else(
        || (None, oneshot::channel().1),
        |(claim, skipped)| (Some(claim), skipped),
      );
    (Self { app, claim }, skipped)
  }
}

impl Drop for Waiting<'_> {
  fn drop(&mut self) {
    drop(self.claim.take());
    dictation_preview::cleaned_up(self.app);
  }
}

/// The same request in the speaker's own Claude Code, with its answer held to
/// the same check.
async fn request_here(
  permission: Permission<'_>,
  app: &AppHandle,
  transcript: &str,
  asked: &Asked<'_>,
) -> Result<(Vec<Segment>, Cleanup), LocalSkip> {
  let here = Asked {
    model: None,
    ..*asked
  };
  let request = request_json(transcript, &here)
    .map_err(|_error| LocalSkip::Missed(Missed::cold(LocalMiss::Failed)))?;
  let segments = dictation_local_cleanup::clean_up(app, permission, request).await?;
  accepted_here(transcript, segments, asked.form)
    .map(|segments| (segments, Cleanup::Applied))
    .ok_or(LocalSkip::Missed(Missed::warm(LocalMiss::AnswerRefused)))
}

fn accepted_here(
  transcript: &str,
  segments: serde_json::Value,
  form: CleanupForm,
) -> Option<Vec<Segment>> {
  let body = serde_json::to_vec(&serde_json::json!({ "segments": segments })).ok()?;
  parse_segments(&body)
    .ok()
    .filter(|segments| plausible(transcript, segments, form))
}

/// What one cleanup came to.
pub struct CleanedUp {
  /// `None` whenever the raw transcript should be typed instead.
  pub segments: Option<Vec<Segment>>,
  /// How it went, and what each side did, for the local log.
  pub cleanup: Cleanup,
  pub sides: Option<CleanupSides>,
}

impl CleanedUp {
  pub const fn none(cleanup: Cleanup) -> Self {
    Self {
      segments: None,
      cleanup,
      sides: None,
    }
  }
}

/// Cleans up on this computer, with the cloud beside it, or in the cloud
/// alone: see `dictation_local_cleanup`. Blocks the dictation thread for at
/// most [`time_limit`], and until the speaker presses Escape to have the
/// transcript at once. The plausibility check measures the answer against the
/// transcript alone, so nothing from `context` can be typed; `form` says how
/// to write it.
pub fn clean_up(
  app: &AppHandle,
  transcript: &str,
  languages: &[&str],
  vocabulary: &[String],
  context: &CleanupContext,
  binding: Option<&Binding>,
  preferences: &CleanupPreferences,
) -> CleanedUp {
  if transcript.chars().count() > contract().max_transcript_length {
    return CleanedUp::none(Cleanup::TooLong);
  }
  // Reading the account may wait for another request, so the panel shows
  // before it, but never for a request that cannot start.
  let (Some(gates), Some(binding)) = (app.try_state::<FeatureGates>(), binding) else {
    return CleanedUp::none(Cleanup::Skipped);
  };
  let form = dictation::cleanup_form(app);
  let asked = Asked::from_preferences(
    locale_hint(crate::i18n::active_locale()),
    languages,
    vocabulary,
    context,
    form,
    preferences,
  );
  let place = dictation::local_cleanup_settings(app).place;
  let (_waiting, skipped) = Waiting::begin(app);
  let mut race = Race::start();
  let waited = tauri::async_runtime::block_on(wait_for(
    time_limit(transcript),
    skipped,
    Permission::run(&gates, binding, |permission| {
      race.run(
        HEAD_START,
        request_here(permission, app, transcript, &asked),
        request(permission, app, transcript, &asked),
      )
    }),
  ));
  let (computer, cloud) = race.over();
  let cloud = cloud.map(cloud_run);
  let (answered, segments, cleanup) = match waited {
    Waited::Answered(Some((side, (segments, cleanup)))) => {
      (Some(side), Some(segments), cleanup)
    }
    Waited::Answered(None) => (None, None, refused_by_both(cloud)),
    Waited::Skipped => (None, None, Cleanup::SkippedBySpeaker),
    Waited::TimedOut => (None, None, Cleanup::TimedOut),
  };
  dictation::note_cleanup(app, place, answered, &computer.end);
  CleanedUp {
    segments,
    cleanup,
    sides: Some(CleanupSides {
      answered,
      computer,
      cloud,
    }),
  }
}

fn cloud_run(run: Run<Failure>) -> CloudRun {
  CloudRun {
    took: run.took,
    end: match run.end {
      End::Answered => CloudEnd::Answered,
      End::Failed(Failure::TimedOut) => CloudEnd::TimedOut,
      End::Failed(Failure::Failed(error)) => {
        tracing::info!(%error, "stella AI did not clean the dictation up");
        CloudEnd::Failed
      }
      End::Stopped => CloudEnd::Stopped,
    },
  }
}

/// Why the transcript is typed when neither side had an answer: the API ran
/// out of time, or refused it.
fn refused_by_both(cloud: Option<CloudRun>) -> Cleanup {
  match cloud.map(|run| run.end) {
    Some(CloudEnd::TimedOut) => Cleanup::TimedOut,
    Some(CloudEnd::Failed | CloudEnd::Stopped | CloudEnd::Answered) | None => {
      Cleanup::Skipped
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::account::LinkedAccount;

  const FIXTURE: &str = include_str!(
    "../../../../packages/api-contract/src/desktop-dictation-cleanup.fixture.json"
  );

  #[test]
  fn the_shared_fixture_parses_into_segments() {
    let segments = parse_segments(FIXTURE.as_bytes()).unwrap();
    assert_eq!(segments.len(), 8);
    assert_eq!(segments[0], Segment::LineBreak);
    assert_eq!(
      segments[4],
      Segment::Text {
        text: "24".to_string(),
        bold: true
      }
    );
    assert_eq!(segments[6], Segment::ParagraphBreak);
  }

  #[test]
  fn a_malformed_or_unbounded_answer_is_refused() {
    let long = "x".repeat(contract().max_transcript_length + 1);
    let too_many = format!(
      r#"{{"segments":[{}]}}"#,
      vec![r#"{"type":"lineBreak"}"#; contract().max_segments + 1].join(",")
    );
    for body in [
      "not json".to_string(),
      "{}".to_string(),
      r#"{"segments":[{"type":"keystroke","key":"Return"}]}"#.to_string(),
      r#"{"segments":[{"type":"lineBreak","text":"x"}]}"#.to_string(),
      r#"{"segments":[{"type":"text","text":"a"}]}"#.to_string(),
      r#"{"segments":[{"type":"text","text":"","bold":false}]}"#.to_string(),
      r#"{"segments":[{"type":"text","text":"run\n","bold":false}]}"#.to_string(),
      r#"{"segments":[{"type":"text","text":"a\u2028b","bold":false}]}"#.to_string(),
      r#"{"segments":[{"type":"text","text":"a\u2029b","bold":false}]}"#.to_string(),
      r#"{"segments":[{"type":"text","text":"a\u202Eb","bold":false}]}"#.to_string(),
      r#"{"segments":[{"type":"text","text":"a\u2066b","bold":false}]}"#.to_string(),
      r#"{"segments":[],"extra":true}"#.to_string(),
      format!(r#"{{"segments":[{{"type":"text","text":"{long}","bold":false}}]}}"#),
      too_many,
    ] {
      assert!(parse_segments(body.as_bytes()).is_err(), "{body:.80}");
    }
  }

  fn plain(value: &str) -> Segment {
    Segment::Text {
      text: value.to_string(),
      bold: false,
    }
  }

  #[test]
  fn an_answer_that_keeps_too_little_of_the_dictation_is_not_typed() {
    let transcript = "the parties agree to extend the deadline by two weeks";
    assert!(plausible(
      transcript,
      &[plain("The parties agree to extend the deadline.")],
      CleanupForm::default()
    ));
    assert!(!plausible(
      transcript,
      &[plain("The parties agree.")],
      CleanupForm::default()
    ));
  }

  #[test]
  fn spoken_commands_do_not_count_as_content_that_must_be_kept() {
    let transcript = "nový řádek a tedy nový řádek se rozhodl odejít tečka";
    assert!(plausible(
      transcript,
      &[
        Segment::LineBreak,
        plain("a tedy"),
        Segment::LineBreak,
        plain("se rozhodl odejít."),
      ],
      CleanupForm::default()
    ));
    assert!(plausible(
      "tučně 42, ne, 24 dní tečka",
      &[
        Segment::Text {
          text: "24".to_string(),
          bold: true,
        },
        plain(" dní."),
      ],
      CleanupForm::default()
    ));
  }

  const PLAUSIBILITY_CASES: &str = include_str!(
    "../../../../packages/api-contract/src/desktop-dictation-cleanup.plausibility.json"
  );

  #[derive(Deserialize)]
  struct PlausibilityCase {
    name: String,
    transcript: String,
    segments: Vec<WireSegment>,
    plausible: bool,
    #[serde(default)]
    style: CleanupStyle,
    #[serde(default, rename = "translateTo")]
    translate_to: Option<String>,
  }

  /// The shared rules run the same cases (dictation-cleanup-model.test.ts),
  /// so both sides refuse the same answers.
  #[test]
  fn the_shared_plausibility_cases_hold() {
    let cases: Vec<PlausibilityCase> =
      serde_json::from_str(PLAUSIBILITY_CASES).unwrap();
    assert!(!cases.is_empty());
    for case in cases {
      let segments: Vec<Segment> =
        case.segments.into_iter().map(Segment::from).collect();
      let form = CleanupForm {
        style: case.style,
        translate_to: case.translate_to.as_deref().map(|tag| {
          translation_language(tag).expect("a case writes in a contract language")
        }),
      };
      assert_eq!(
        plausible(&case.transcript, &segments, form),
        case.plausible,
        "{}",
        case.name
      );
    }
  }

  #[test]
  fn only_a_dictation_of_commands_may_become_breaks_alone() {
    assert!(plausible(
      "nový řádek",
      &[Segment::LineBreak],
      CleanupForm::default()
    ));
    assert!(plausible(
      "Nový odstavec.",
      &[Segment::ParagraphBreak],
      CleanupForm::default()
    ));
    assert!(!plausible("nový řádek", &[], CleanupForm::default()));
    assert!(!plausible(
      "smlouva nový řádek",
      &[Segment::LineBreak],
      CleanupForm::default()
    ));
  }

  /// The transcript's words, with a line break before each of the first
  /// `breaks` words after the first.
  fn broken(transcript: &str, breaks: usize) -> Vec<Segment> {
    transcript
      .split_whitespace()
      .enumerate()
      .flat_map(|(index, word)| {
        let mut pieces = Vec::new();
        if index > 0 && index <= breaks {
          pieces.push(Segment::LineBreak);
        }
        pieces.push(plain(word));
        pieces
      })
      .collect()
  }

  #[test]
  fn an_answer_that_breaks_far_more_often_than_dictated_is_not_typed() {
    // Four breaks are always allowed; 27 characters allow no more.
    let short = "ano to ano to ano to ano to";
    assert!(plausible(short, &broken(short, 4), CleanupForm::default()));
    assert!(!plausible(short, &broken(short, 5), CleanupForm::default()));
    // 240 characters allow one break per 20 of them.
    let long = "slovo ".repeat(40);
    assert!(plausible(&long, &broken(&long, 12), CleanupForm::default()));
    assert!(!plausible(
      &long,
      &broken(&long, 13),
      CleanupForm::default()
    ));
  }

  #[test]
  fn the_time_limit_grows_with_the_transcript_up_to_its_cap() {
    let lengths = [0, 1, 99, 100, 1_199, 1_200, 5_000, 20_000];
    let limits = lengths.map(|length| time_limit(&"š".repeat(length)));
    assert!(limits.is_sorted(), "{limits:?}");
    // `desktop-dictation-cleanup.test.ts` asserts the same values.
    assert_eq!(time_limit(""), Duration::from_secs(8));
    assert_eq!(time_limit(&"š😀".repeat(50)), Duration::from_secs(9));
    assert_eq!(time_limit(&"a".repeat(5_000)), Duration::from_secs(20));
  }

  #[test]
  fn the_apis_own_deadline_reads_as_a_timeout_and_other_refusals_do_not() {
    let status = reqwest::StatusCode::BAD_GATEWAY;
    assert_eq!(
      refusal(status, br#"{"code":"ai_deadline_exceeded","message":"x"}"#),
      Failure::TimedOut
    );
    for body in [
      br#"{"code":"ai_output_invalid","message":"x"}"#.as_slice(),
      b"<html>",
      b"",
    ] {
      assert!(matches!(refusal(status, body), Failure::Failed(_)));
    }
  }

  #[tokio::test]
  async fn a_request_that_runs_out_of_time_is_told_apart_from_one_that_fails() {
    // Accepts the connection and never answers.
    let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let client = |timeout| {
      DesktopHttpClient::new_direct(HttpClientOptions {
        redirect: reqwest::redirect::Policy::none(),
        timeout: Some(timeout),
      })
      .unwrap()
    };
    let waited = client(Duration::from_millis(50))
      .get(format!("http://{}", silent.local_addr().unwrap()))
      .send()
      .await
      .expect_err("nothing answers");
    assert_eq!(request_failure(waited), Failure::TimedOut);
    let gone = silent.local_addr().unwrap();
    drop(silent);
    // Windows takes a second or two to refuse a closed port.
    let refused = client(Duration::from_secs(30))
      .get(format!("http://{gone}"))
      .send()
      .await
      .expect_err("nothing listens");
    assert!(matches!(request_failure(refused), Failure::Failed(_)));
  }

  #[test]
  fn without_a_cleaned_answer_the_raw_transcript_is_typed_exactly() {
    let raw = dictation_format::raw("nový řádek a tedy");
    for class in [AppClass::Rich, AppClass::Chat, AppClass::Terminal] {
      assert_eq!(strokes("nový řádek a tedy", None, class), raw);
      assert_eq!(strokes("nový řádek a tedy", Some(&[]), class), raw);
    }
    let [Stroke::Text(typed)] = raw.as_slice() else {
      panic!("raw text is one text stroke");
    };
    assert_eq!(typed.as_str(), "nový řádek a tedy ");
  }

  /// Every raw outcome `clean_up` has (cleanup off, refused, timed out,
  /// implausible, or the transcript too long to send) types the transcript
  /// as plain text: no keystroke, and no character that is not typed.
  #[test]
  fn a_raw_transcript_with_controls_types_only_plain_text() {
    let short = "ls\r\n-la\u{2028}pwd\u{2029}\u{202E}ok\u{2066}\u{1b}[A";
    let long = format!(
      "{short} {}",
      "slovo ".repeat(contract().max_transcript_length)
    );
    assert!(long.chars().count() > contract().max_transcript_length);
    for transcript in [short, long.as_str()] {
      assert!(transcript.chars().any(dictation_format::is_untyped));
      for cleaned in [None, Some(&[][..])] {
        for class in [
          AppClass::Rich,
          AppClass::Chat,
          AppClass::Browser,
          AppClass::PlainBrowser,
          AppClass::Terminal,
          AppClass::Remote,
          AppClass::Other,
        ] {
          let typed = strokes(transcript, cleaned, class);
          let [Stroke::Text(text)] = typed.as_slice() else {
            panic!("{class:?} gets a keystroke from raw text");
          };
          assert!(
            !text.as_str().chars().any(dictation_format::is_untyped),
            "{class:?}"
          );
          assert!(text.as_str().starts_with("ls  -la pwd ok [A "), "{class:?}");
        }
      }
    }
  }

  #[test]
  fn clipboard_history_keeps_what_was_dictated_cleaned_or_raw() {
    let segments = vec![
      plain("Lhůta je "),
      Segment::Text {
        text: "24".to_string(),
        bold: true,
      },
      plain(" dní."),
      Segment::LineBreak,
      plain("Konec."),
    ];
    assert_eq!(
      typed_text("lhůta je tučně 24 dní", Some(&segments)),
      "Lhůta je 24 dní.\nKonec."
    );
    // Without a cleaned answer the raw transcript is kept, as it is typed.
    for cleaned in [None, Some(&[][..])] {
      assert_eq!(
        typed_text(" nový řádek a tedy ", cleaned),
        "nový řádek a tedy"
      );
    }
  }

  #[test]
  fn a_cleaned_answer_is_typed_through_the_format_plan() {
    let segments = parse_segments(FIXTURE.as_bytes()).unwrap();
    assert_eq!(
      strokes("ignored", Some(&segments), AppClass::Rich),
      dictation_format::plan(&segments, AppClass::Rich)
    );
  }

  #[test]
  fn only_a_language_tag_is_sent_as_the_locale() {
    assert_eq!(locale_hint("cs"), Some("cs"));
    assert_eq!(locale_hint("pt-BR"), Some("pt-BR"));
    for invalid in ["", "c", "cs_CZ", "cs-", "česky", "cs-CZ-x-very-long-part"] {
      assert_eq!(locale_hint(invalid), None, "{invalid}");
    }
  }

  #[test]
  fn the_contract_path_is_a_versioned_desktop_route() {
    assert!(contract().path.starts_with("/v1/desktop/"));
  }

  fn linked(api_base_url: String, key: &str) -> LinkedAccount {
    LinkedAccount {
      api_base_url,
      web_origin: "https://my.example.test".into(),
      identity: crate::types::DesktopAccountIdentity {
        user_id: "user_fixture".into(),
        organization_id: "org_fixture".into(),
      },
      account: crate::types::LinkedAccountSnapshot {
        organization_name: None,
        email: "desktop@example.test".into(),
        name: None,
        verified_at: chrono::Utc::now().to_rfc3339(),
      },
      credential: crate::types::DesktopAccountCredential {
        key: key.into(),
        expires_at: (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339(),
      },
      device_key: crate::device_proof::DeviceKey::default(),
    }
  }

  #[tokio::test]
  async fn the_request_sends_only_text_with_a_signed_account_key() {
    use axum::{
      Json, Router,
      http::{HeaderMap, StatusCode},
      routing::post,
    };

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let router = Router::new().route(
      &contract().path,
      post(
        |headers: HeaderMap, Json(body): Json<serde_json::Value>| async move {
          let signed = headers
            .get("dpop")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|proof| proof.split('.').count() == 3);
          let authorized = headers
            .get("authorization")
            .and_then(|value| value.to_str().ok())
            == Some("Bearer stella_dr_good");
          let only_text = body
            == serde_json::json!({
              "transcript": "tučně 42",
              "locale": "cs",
              "languages": ["cs", "en"],
              "context": {
                "appKind": "document",
                "windowTitle": "Kupní smlouva.docx",
              },
              "customInstructions": "Use British spelling.\nNever use emoji.",
              "model": "anthropic::claude-sonnet-4-5",
            });
          if signed && authorized && only_text {
            (StatusCode::OK, FIXTURE.to_string())
          } else {
            (StatusCode::FORBIDDEN, "{}".to_string())
          }
        },
      ),
    );
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });

    let context = CleanupContext {
      app_kind: crate::dictation_context::AppKind::Document,
      window_title: Some("Kupní smlouva.docx".to_string()),
      text_before_cursor: None,
    };
    let asked = Asked {
      locale: Some("cs"),
      languages: &["cs", "en"],
      vocabulary: &[],
      context: &context,
      form: CleanupForm::default(),
      custom_instructions: Some("Use British spelling.\nNever use emoji."),
      model: Some("anthropic::claude-sonnet-4-5"),
    };
    let good = AccountRequest::fixture(linked(base.clone(), "stella_dr_good")).await;
    let gates = FeatureGates::default();
    let binding = crate::dictation_ai::tests::install(
      &gates,
      &good.local_data_namespace(),
      crate::feature_gate::AiUse::Permitted,
    );
    let permission = Permission::obtain(&gates, &binding).await.unwrap();
    let (segments, answered) =
      send(permission, &good, "tučně 42", &asked).await.unwrap();
    assert_eq!(segments, parse_segments(FIXTURE.as_bytes()).unwrap());
    assert_eq!(answered.form, CleanupForm::default());
    assert_eq!(answered.custom_instructions, asked.custom_instructions);
    drop(good);
    let bad = AccountRequest::fixture(linked(base, "stella_dr_bad")).await;
    assert!(send(permission, &bad, "tučně 42", &asked).await.is_err());
    assert_eq!(gates.ai_use(), crate::feature_gate::AiUse::Unknown);
    // A grant obtained before the refusal cannot build the next body,
    // whether that would be text or a piece of audio.
    let again = permission
      .send_ai(
        &bad,
        client().unwrap(),
        &contract().path,
        |_| panic!("a new access decision must precede the next body"),
        request_failure,
      )
      .await;
    assert!(again.is_err());
    drop(bad);
    server.abort();
  }

  #[test]
  fn custom_words_are_a_field_of_their_own_and_absent_when_there_are_none() {
    let context = CleanupContext {
      app_kind: crate::dictation_context::AppKind::Email,
      window_title: None,
      text_before_cursor: None,
    };
    let words = vec!["custom terms list".to_string()];
    let body = |vocabulary: &[String]| {
      serde_json::to_value(CleanupRequest {
        transcript: "tam jsem list",
        locale: None,
        languages: &["cs", "en"],
        context: &context,
        vocabulary,
        style: CleanupStyle::Polished,
        translate_to: None,
        custom_instructions: None,
        model: None,
      })
      .unwrap()
    };
    assert_eq!(
      body(&words)["vocabulary"],
      serde_json::json!(["custom terms list"])
    );
    assert!(body(&[]).get("vocabulary").is_none());
  }

  #[test]
  fn a_style_and_a_language_to_write_in_are_fields_absent_when_polished() {
    let context = CleanupContext {
      app_kind: crate::dictation_context::AppKind::Chat,
      window_title: None,
      text_before_cursor: None,
    };
    let body = |style, translate_to| {
      serde_json::to_value(CleanupRequest {
        transcript: "za prvé zavolat za druhé poslat",
        locale: None,
        languages: &["cs"],
        context: &context,
        vocabulary: &[],
        style,
        translate_to,
        custom_instructions: None,
        model: None,
      })
      .unwrap()
    };
    let polished = body(CleanupStyle::Polished, None);
    assert!(polished.get("style").is_none());
    assert!(polished.get("translateTo").is_none());
    let notes = body(CleanupStyle::Notes, Some("en"));
    assert_eq!(notes["style"], "notes");
    assert_eq!(notes["translateTo"], "en");
  }

  #[test]
  fn styles_and_translation_languages_are_the_contract_ones() {
    let names: Vec<&str> = CleanupStyle::ALL
      .iter()
      .map(|style| style.stored())
      .collect();
    assert_eq!(names, contract().styles);
    for style in CleanupStyle::ALL {
      assert_eq!(
        serde_json::to_value(style).unwrap(),
        serde_json::json!(style.stored())
      );
      assert_eq!(CleanupStyle::parse(Some(style.stored())), style);
    }
    assert_eq!(CleanupStyle::parse(Some("formal")), CleanupStyle::Polished);
    assert_eq!(CleanupStyle::parse(None), CleanupStyle::Polished);
    assert_eq!(translation_language("en"), Some("en"));
    assert_eq!(translation_language("pt-BR"), Some("pt-BR"));
    assert_eq!(translation_language("off"), None);
    assert_eq!(translation_language("EN"), None);
  }

  #[test]
  fn notes_and_translations_keep_the_condensed_share() {
    let transcript = "so um basically I think we should probably call the client on Monday and then you know send the draft by Friday";
    let notes = [
      plain("- Call client Monday"),
      Segment::LineBreak,
      plain("- Draft by Friday"),
    ];
    assert!(!plausible(transcript, &notes, CleanupForm::default()));
    let noted = CleanupForm {
      style: CleanupStyle::Notes,
      translate_to: None,
    };
    assert!(plausible(transcript, &notes, noted));
    assert!(!plausible(transcript, &[plain("- Call")], noted));
    let translated = CleanupForm {
      style: CleanupStyle::Polished,
      translate_to: Some("cs"),
    };
    assert!(plausible(transcript, &notes, translated));
  }

  #[test]
  fn a_refused_request_is_asked_again_without_the_newest_fields_first() {
    let context = CleanupContext {
      app_kind: crate::dictation_context::AppKind::Email,
      window_title: None,
      text_before_cursor: None,
    };
    let words = vec!["custom terms list".to_string()];
    let invalid = reqwest::StatusCode::UNPROCESSABLE_ENTITY;
    let asked = Asked {
      locale: None,
      languages: &["cs"],
      vocabulary: &words,
      context: &context,
      form: CleanupForm {
        style: CleanupStyle::Notes,
        translate_to: Some("en"),
      },
      custom_instructions: Some("Keep my sentence fragments."),
      model: Some("model-a"),
    };
    let without_preferences = fallback(invalid, &asked).unwrap();
    assert_eq!(without_preferences.custom_instructions, None);
    assert_eq!(without_preferences.model, None);
    assert_eq!(without_preferences.form, asked.form);
    assert_eq!(without_preferences.vocabulary, words.as_slice());
    let without_form = fallback(invalid, &without_preferences).unwrap();
    assert_eq!(without_form.form, CleanupForm::default());
    assert_eq!(without_form.vocabulary, words.as_slice());
    let without_words = fallback(invalid, &without_form).unwrap();
    assert_eq!(without_words.form, CleanupForm::default());
    assert!(without_words.vocabulary.is_empty());
    assert!(fallback(invalid, &without_words).is_none());
    for status in [
      reqwest::StatusCode::OK,
      reqwest::StatusCode::FORBIDDEN,
      reqwest::StatusCode::TOO_MANY_REQUESTS,
      reqwest::StatusCode::BAD_GATEWAY,
    ] {
      assert!(fallback(status, &asked).is_none(), "{status}");
    }
  }
  #[test]
  fn instructions_and_a_chosen_model_are_fields_absent_when_unset() {
    let context = CleanupContext {
      app_kind: crate::dictation_context::AppKind::Email,
      window_title: None,
      text_before_cursor: None,
    };
    let body = |custom_instructions, model| {
      serde_json::to_value(CleanupRequest {
        transcript: "send the draft",
        locale: None,
        languages: &[],
        context: &context,
        vocabulary: &[],
        style: CleanupStyle::Polished,
        translate_to: None,
        custom_instructions,
        model,
      })
      .unwrap()
    };
    let unset = body(None, None);
    assert!(unset.get("customInstructions").is_none());
    assert!(unset.get("model").is_none());
    let set = body(
      Some("Use British spelling."),
      Some("openrouter::anthropic/claude-sonnet-4.5"),
    );
    assert_eq!(set["customInstructions"], "Use British spelling.");
    assert_eq!(set["model"], "openrouter::anthropic/claude-sonnet-4.5");
  }

  #[test]
  fn instructions_are_held_to_the_contract_bound_in_characters() {
    let limit = contract().max_custom_instructions_length;
    // The bound is the API's: code points, so an astral character counts
    // once, as it does on the server.
    let at_limit = "📝".repeat(limit);
    assert_eq!(at_limit.chars().count(), limit);
    assert!(at_limit.encode_utf16().count() > limit);
    assert_eq!(custom_instructions(&at_limit), Ok(Some(at_limit.clone())));
    assert_eq!(
      custom_instructions(&format!("{at_limit}x")),
      Err(INSTRUCTIONS_TOO_LONG)
    );
    assert_eq!(
      custom_instructions(
        "  Use British spelling.\r\nNever use emoji.\r\tKeep fragments. \n"
      ),
      Ok(Some(
        "Use British spelling.\nNever use emoji.\n\tKeep fragments.".to_string()
      ))
    );
    assert_eq!(custom_instructions(" \n\t "), Ok(None));
    assert_eq!(
      custom_instructions("press \u{1b}[A"),
      Err(INSTRUCTIONS_CONTROL)
    );
  }

  #[test]
  fn a_chosen_model_is_held_to_the_contract_bound() {
    let limit = contract().max_model_length;
    let prefix = "openrouter::";
    let at_limit = format!("{prefix}{}", "x".repeat(limit - prefix.len()));
    assert_eq!(cleanup_model(&at_limit), Ok(Some(at_limit.clone())));
    assert_eq!(cleanup_model(&format!("{at_limit}x")), Err(MODEL_INVALID));
    assert_eq!(cleanup_model("  "), Ok(None));
    assert_eq!(cleanup_model("openrouter::a\nb"), Err(MODEL_INVALID));
  }

  #[test]
  fn the_models_list_is_held_to_the_contract() {
    let model = r#"{"value":"anthropic::claude-sonnet-4-5","displayName":"Claude Sonnet 4.5","provider":"anthropic"}"#;
    assert_eq!(
      parse_models(format!(r#"{{"models":[{model}]}}"#).as_bytes()).unwrap(),
      CleanupModels {
        models: vec![CleanupModel {
          value: "anthropic::claude-sonnet-4-5".to_string(),
          display_name: "Claude Sonnet 4.5".to_string(),
          provider: "anthropic".to_string(),
        }],
      }
    );
    let too_many = format!(
      r#"{{"models":[{}]}}"#,
      vec![model; contract().max_models + 1].join(",")
    );
    for body in [
      "not json".to_string(),
      "{}".to_string(),
      r#"{"models":[{"value":"a::b","displayName":"B","provider":"a","apiKey":"k"}]}"#
        .to_string(),
      r#"{"models":[{"value":"","displayName":"B","provider":"a"}]}"#.to_string(),
      too_many,
    ] {
      assert!(parse_models(body.as_bytes()).is_err(), "{body}");
    }
  }

  #[test]
  fn a_spoken_instruction_follows_the_speakers_own_or_replaces_them_past_the_bound() {
    let own = CleanupPreferences {
      custom_instructions: Some("Use British spelling.".to_string()),
      model: Some("anthropic::claude-haiku-4-5".to_string()),
    };
    let with_spoken = with_spoken_instruction(&own, " formálněji ").unwrap();
    assert_eq!(
      with_spoken.custom_instructions.as_deref(),
      Some("Use British spelling.\nformálněji")
    );
    assert_eq!(with_spoken.model, own.model);
    assert_eq!(
      with_spoken_instruction(&CleanupPreferences::default(), "kratší věty")
        .unwrap()
        .custom_instructions
        .as_deref(),
      Some("kratší věty")
    );
    let full = CleanupPreferences {
      custom_instructions: Some("x".repeat(contract().max_custom_instructions_length)),
      model: None,
    };
    assert_eq!(
      with_spoken_instruction(&full, "kratší")
        .unwrap()
        .custom_instructions
        .as_deref(),
      Some("kratší")
    );
    assert!(with_spoken_instruction(&CleanupPreferences::default(), "  ").is_err());
  }
}
