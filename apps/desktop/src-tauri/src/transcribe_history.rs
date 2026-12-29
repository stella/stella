//! The transcripts the Transcribe window keeps on this computer, so the
//! user can open and revise a past one: each finished or stopped
//! transcription, with its cleaned version, the speaker's edits to it and
//! where it was saved once those exist. Every update names the revision it
//! was made on, so a late or replayed write never replaces a newer one.
//! The recording itself is never kept here, only its name, format and
//! length.
//!
//! Each linked account has its own history under its local data namespace,
//! encrypted at rest under its own keychain key like the other local stores
//! (`apps/desktop/docs/local-only-data.md`): one file for the account's
//! retention choice, one index of what the list shows, and one file for
//! each transcript. A transcript is kept for the account's retention (30
//! days unless the user chose 7, 90, or not to keep any), at most
//! [`MAX_ENTRIES`] of them and [`MAX_TOTAL_BYTES`] of text in all, the
//! oldest going first. Expired transcripts of every account on this
//! computer are deleted at start, when the window opens and hourly.
//! Disconnecting an account deletes its history: an erase marker is
//! written first, so an erasure cut short finishes before that history is
//! opened again.
//!
//! Transcripts are the user's words: they are never logged and never sent
//! anywhere from here.

use std::{
  collections::{HashMap, HashSet},
  fs,
  path::{Path, PathBuf},
  sync::{Mutex, OnceLock, PoisonError},
  time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Window};

use crate::{
  feature_gate::{DesktopFeature, FeatureGates},
  keychain::LocalDataKey,
  local_store::{self, EncryptedJsonFile, EncryptedReadError, StoreKey},
  transcribe_recording::Failure,
};

/// Retention when the account never chose one.
const DEFAULT_RETENTION_DAYS: u16 = 30;
/// The retention choices, in days; 0 keeps nothing.
const RETENTION_CHOICES: [u16; 4] = [0, 7, 30, 90];
/// Transcripts one account keeps; the oldest go first.
const MAX_ENTRIES: usize = 500;
/// Text one account keeps in all; the oldest transcripts go first.
const MAX_TOTAL_BYTES: u64 = 256 * 1024 * 1024;
/// The raw transcript, and the cleaned one, each: what the window copies or
/// saves at most.
const MAX_TEXT_BYTES: usize = 8 * 1024 * 1024;
const MAX_PARAGRAPHS: usize = 100_000;
const MAX_INSTRUCTIONS: usize = 50;
const MAX_INSTRUCTION_CHARS: usize = 2_000;
const MAX_NAME_CHARS: usize = 200;
const MAX_FORMAT_CHARS: usize = 32;
const MAX_ID_CHARS: usize = 200;
/// Room a transcript takes besides its text, counted toward the total.
const ENTRY_OVERHEAD_BYTES: u64 = 1_024;
const DAY_MS: i64 = 24 * 60 * 60 * 1_000;
const SWEEP_INTERVAL: Duration = Duration::from_secs(60 * 60);

const DIRECTORY: &str = "transcribe-history";
const ENTRIES_DIRECTORY: &str = "entries";
const SETTINGS_FILE: &str = "settings.json";
const INDEX_FILE: &str = "index.json";
const ERASE_MARKER: &str = "erase";
const LABEL: &str = "transcript history";
const DEBUG_PERSISTENCE_ENV: &str =
  "STELLA_ENABLE_DEBUG_TRANSCRIBE_HISTORY_PERSISTENCE";

const NO_ACCOUNT: &str = "transcript history needs a linked account";
const ACCOUNT_CHANGED: &str =
  "the linked account changed; open the Transcribe window again";
const NOT_FOUND: &str = "this transcript is no longer kept";
const LOCKED: &str = "transcript history cannot be opened on this computer";
const CHANGED: &str = "this transcript changed since it was opened";

/// One paragraph of the raw transcript, where it starts in the recording.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Paragraph {
  start_ms: u64,
  text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatterRef {
  id: String,
  name: String,
}

/// One part of the cleaned-up text, as cleanup ran it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanedPart {
  markdown: String,
  /// False for a part cleanup could not clean: its transcript text as is.
  cleaned: bool,
}

/// The transcript after AI cleanup, what the user asked cleanup to do, and
/// the speaker's own edits to it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Cleaned {
  /// The AI text, kept apart so the speaker can bring it back.
  markdown: String,
  #[serde(default)]
  instructions: Vec<String>,
  /// The text as the speaker edited it; none while unedited.
  #[serde(default)]
  edited: Option<String>,
  /// The AI text part by part, as it was cleaned up: read apart, so a list
  /// in one part never continues another's numbering.
  #[serde(default)]
  parts: Vec<CleanedPart>,
}

/// Where the transcript was saved in stella.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedToMatter {
  matter_id: String,
  matter_name: String,
  folder_name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
  Done,
  Stopped,
  Failed,
}

/// A transcript as the window hands it over and gets it back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Transcript {
  file_name: String,
  format: String,
  #[serde(default)]
  duration_ms: Option<u64>,
  /// The stella AI model's display name, or `thisComputer`.
  model: String,
  #[serde(default)]
  matter: Option<MatterRef>,
  paragraphs: Vec<Paragraph>,
  #[serde(default)]
  cleaned: Option<Cleaned>,
  #[serde(default)]
  saved_to_matter: Option<SavedToMatter>,
  outcome: Outcome,
  /// Why it failed; only with a failed outcome.
  #[serde(default)]
  failure: Option<Failure>,
}

/// A kept transcript. `created_at` is in milliseconds since the epoch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
  id: String,
  created_at: i64,
  /// Counts the updates: an update names the revision it was made on.
  #[serde(default)]
  revision: u64,
  #[serde(flatten)]
  transcript: Transcript,
}

/// A kept transcript with the moment it will be deleted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryView {
  #[serde(flatten)]
  entry: Entry,
  expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedMatterName {
  matter_name: String,
}

/// A row of the history list: never the text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListItem {
  id: String,
  created_at: i64,
  file_name: String,
  duration_ms: Option<u64>,
  cleaned: bool,
  saved_to_matter: Option<SavedMatterName>,
  expires_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutRequest {
  /// The transcript's id, a UUID the window mints once for a new one: a
  /// new transcript sent twice is kept once.
  id: String,
  /// The revision the update was made on, as the last read or put returned
  /// it; none keeps a new transcript. An update made on an older revision
  /// is refused, never written over a newer one, and one that already
  /// landed is answered as it was.
  #[serde(default)]
  revision: Option<u64>,
  #[serde(flatten)]
  transcript: Transcript,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Kept {
  id: String,
  revision: u64,
  expires_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Retention {
  days: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
  retention_days: u16,
}

impl Default for Settings {
  fn default() -> Self {
    Self {
      retention_days: DEFAULT_RETENTION_DAYS,
    }
  }
}

/// What the list shows of one transcript, newest first in the index.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
  id: String,
  created_at: i64,
  file_name: String,
  duration_ms: Option<u64>,
  cleaned: bool,
  saved_matter_name: Option<String>,
  bytes: u64,
  #[serde(default)]
  revision: u64,
}

impl Summary {
  fn of(entry: &Entry) -> Self {
    let transcript = &entry.transcript;
    let text: usize = transcript
      .paragraphs
      .iter()
      .map(|paragraph| paragraph.text.len())
      .sum::<usize>()
      + transcript.cleaned.as_ref().map_or(0, |cleaned| {
        cleaned.markdown.len()
          + cleaned.edited.as_ref().map_or(0, String::len)
          + cleaned
            .parts
            .iter()
            .map(|part| part.markdown.len())
            .sum::<usize>()
          + cleaned.instructions.iter().map(String::len).sum::<usize>()
      });
    Self {
      id: entry.id.clone(),
      created_at: entry.created_at,
      revision: entry.revision,
      file_name: transcript.file_name.clone(),
      duration_ms: transcript.duration_ms,
      cleaned: transcript.cleaned.is_some(),
      saved_matter_name: transcript
        .saved_to_matter
        .as_ref()
        .map(|saved| saved.matter_name.clone()),
      bytes: u64::try_from(text).unwrap_or(u64::MAX) + ENTRY_OVERHEAD_BYTES,
    }
  }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Index {
  entries: Vec<Summary>,
  /// Transcripts being updated: named here before their file changes, so
  /// an update cut short before the index caught up is read again from
  /// the transcript, which is the truth.
  #[serde(default)]
  updating: Vec<String>,
}

/// Where one account's history lives: encrypted files, or memory alone.
trait Vault {
  fn load_settings(&self) -> Result<Option<Settings>, EncryptedReadError>;
  fn save_settings(&mut self, settings: &Settings) -> Result<(), String>;
  fn load_index(&self) -> Result<Option<Index>, EncryptedReadError>;
  fn save_index(&mut self, index: &Index) -> Result<(), String>;
  fn load_entry(&self, id: &str) -> Result<Option<Entry>, EncryptedReadError>;
  fn save_entry(&mut self, entry: &Entry) -> Result<(), String>;
  fn remove_entry(&mut self, id: &str) -> Result<(), String>;
  /// The transcripts stored, whatever the index says.
  fn entry_ids(&self) -> Result<Vec<String>, String>;
}

/// An id this store minted: a UUID, so it is safe in a file name.
fn parse_id(id: &str) -> Result<String, String> {
  uuid::Uuid::parse_str(id)
    .map(|id| id.hyphenated().to_string())
    .map_err(|_invalid| NOT_FOUND.to_string())
}

fn not_found(error: &std::io::Error) -> bool {
  error.kind() == std::io::ErrorKind::NotFound
}

struct DiskVault {
  directory: PathBuf,
  namespace: String,
  key: [u8; 32],
}

impl DiskVault {
  fn file(&self, path: PathBuf, purpose: &str) -> EncryptedJsonFile {
    EncryptedJsonFile::new(self.key, path, LABEL).with_associated_data(
      format!("transcribe-history:{purpose}:{}", self.namespace).into_bytes(),
    )
  }

  fn settings(&self) -> EncryptedJsonFile {
    self.file(self.directory.join(SETTINGS_FILE), "settings")
  }

  fn index(&self) -> EncryptedJsonFile {
    self.file(self.directory.join(INDEX_FILE), "index")
  }

  fn entries(&self) -> PathBuf {
    self.directory.join(ENTRIES_DIRECTORY)
  }

  fn entry(&self, id: &str) -> EncryptedJsonFile {
    self.file(
      self.entries().join(format!("{id}.json")),
      &format!("entry:{id}"),
    )
  }
}

impl Vault for DiskVault {
  fn load_settings(&self) -> Result<Option<Settings>, EncryptedReadError> {
    self.settings().load_checked()
  }

  fn save_settings(&mut self, settings: &Settings) -> Result<(), String> {
    self.settings().persist(settings)
  }

  fn load_index(&self) -> Result<Option<Index>, EncryptedReadError> {
    self.index().load_checked()
  }

  fn save_index(&mut self, index: &Index) -> Result<(), String> {
    self.index().persist(index)
  }

  fn load_entry(&self, id: &str) -> Result<Option<Entry>, EncryptedReadError> {
    self.entry(id).load_checked()
  }

  fn save_entry(&mut self, entry: &Entry) -> Result<(), String> {
    self.entry(&entry.id).persist(entry)
  }

  fn remove_entry(&mut self, id: &str) -> Result<(), String> {
    match local_store::remove_private(self.entry(id).path()) {
      Ok(()) => Ok(()),
      Err(error) if not_found(&error) => Ok(()),
      Err(error) => Err(format!("{LABEL} entry removal failed: {error}")),
    }
  }

  fn entry_ids(&self) -> Result<Vec<String>, String> {
    let listing = match fs::read_dir(self.entries()) {
      Ok(listing) => listing,
      Err(error) if not_found(&error) => return Ok(Vec::new()),
      Err(error) => return Err(format!("{LABEL} listing failed: {error}")),
    };
    stored_entry_ids(listing.map(|item| item.map(|item| item.path())))
  }
}

/// The transcript ids among the files of an entries directory. A listing
/// that fails partway is an error, never a shorter list: the index is
/// matched to it, and an id missing from it would read as a transcript gone.
fn stored_entry_ids(
  files: impl Iterator<Item = std::io::Result<PathBuf>>,
) -> Result<Vec<String>, String> {
  let mut ids = Vec::new();
  for file in files {
    let path = file.map_err(|error| format!("{LABEL} listing failed: {error}"))?;
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
      continue;
    };
    if let Some(id) = name.strip_suffix(".json")
      && let Ok(parsed) = parse_id(id)
      && parsed == id
    {
      ids.push(parsed);
    } else if name.ends_with(".tmp") {
      // A write cut short; every write here holds the store's lock.
      crate::logging::best_effort(
        local_store::remove_private(&path),
        "transcript history leftover was not removed",
      );
    }
  }
  Ok(ids)
}

/// A history kept for this run only: a debug build, or a keychain that
/// cannot hold the key while no history exists yet.
#[derive(Default)]
struct MemoryVault {
  settings: Option<Settings>,
  index: Option<Index>,
  entries: HashMap<String, Entry>,
}

impl Vault for MemoryVault {
  fn load_settings(&self) -> Result<Option<Settings>, EncryptedReadError> {
    Ok(self.settings)
  }

  fn save_settings(&mut self, settings: &Settings) -> Result<(), String> {
    self.settings = Some(*settings);
    Ok(())
  }

  fn load_index(&self) -> Result<Option<Index>, EncryptedReadError> {
    Ok(self.index.clone())
  }

  fn save_index(&mut self, index: &Index) -> Result<(), String> {
    self.index = Some(index.clone());
    Ok(())
  }

  fn load_entry(&self, id: &str) -> Result<Option<Entry>, EncryptedReadError> {
    Ok(self.entries.get(id).cloned())
  }

  fn save_entry(&mut self, entry: &Entry) -> Result<(), String> {
    self.entries.insert(entry.id.clone(), entry.clone());
    Ok(())
  }

  fn remove_entry(&mut self, id: &str) -> Result<(), String> {
    self.entries.remove(id);
    Ok(())
  }

  fn entry_ids(&self) -> Result<Vec<String>, String> {
    Ok(self.entries.keys().cloned().collect())
  }
}

fn clean_text(value: &str, max_chars: usize) -> String {
  value
    .chars()
    .filter(|character| !character.is_control())
    .take(max_chars)
    .collect::<String>()
    .trim()
    .to_string()
}

fn valid_matter_id(id: &str) -> Result<(), String> {
  if !id.is_empty()
    && id.len() <= MAX_ID_CHARS
    && id.chars().all(|character| {
      character.is_ascii_alphanumeric() || character == '-' || character == '_'
    })
  {
    Ok(())
  } else {
    Err("this matter cannot be kept in the history".to_string())
  }
}

/// The transcript as kept: names trimmed to their limits, sizes checked.
/// Too much text is refused whole, never cut.
fn normalized(mut transcript: Transcript) -> Result<Transcript, String> {
  transcript.file_name = clean_text(&transcript.file_name, MAX_NAME_CHARS);
  transcript.format = clean_text(&transcript.format, MAX_FORMAT_CHARS);
  transcript.model = clean_text(&transcript.model, MAX_NAME_CHARS);
  if let Some(matter) = &mut transcript.matter {
    valid_matter_id(&matter.id)?;
    matter.name = clean_text(&matter.name, MAX_NAME_CHARS);
  }
  if let Some(saved) = &mut transcript.saved_to_matter {
    valid_matter_id(&saved.matter_id)?;
    saved.matter_name = clean_text(&saved.matter_name, MAX_NAME_CHARS);
    saved.folder_name = clean_text(&saved.folder_name, MAX_NAME_CHARS);
  }
  let raw: usize = transcript
    .paragraphs
    .iter()
    .map(|paragraph| paragraph.text.len())
    .sum();
  if transcript.paragraphs.len() > MAX_PARAGRAPHS || raw > MAX_TEXT_BYTES {
    return Err("the transcript is too large to keep".to_string());
  }
  if let Some(cleaned) = &mut transcript.cleaned {
    if cleaned.markdown.len() > MAX_TEXT_BYTES
      || cleaned
        .edited
        .as_ref()
        .is_some_and(|edited| edited.len() > MAX_TEXT_BYTES)
      || cleaned.parts.len() > MAX_PARAGRAPHS
      || cleaned
        .parts
        .iter()
        .map(|part| part.markdown.len())
        .sum::<usize>()
        > MAX_TEXT_BYTES
    {
      return Err("the cleaned transcript is too large to keep".to_string());
    }
    if cleaned.instructions.len() > MAX_INSTRUCTIONS
      || cleaned
        .instructions
        .iter()
        .any(|instruction| instruction.chars().count() > MAX_INSTRUCTION_CHARS)
    {
      return Err("the cleanup instructions are too long to keep".to_string());
    }
  }
  match transcript.outcome {
    Outcome::Failed if transcript.failure.is_none() => {
      return Err("a failed transcript names its failure".to_string());
    }
    Outcome::Failed => {}
    Outcome::Done | Outcome::Stopped => transcript.failure = None,
  }
  Ok(transcript)
}

fn expires_at(created_at: i64, days: u16) -> i64 {
  created_at.saturating_add(i64::from(days).saturating_mul(DAY_MS))
}

fn newest_first(entries: &mut [Summary]) {
  entries.sort_by(|a, b| {
    b.created_at
      .cmp(&a.created_at)
      .then_with(|| b.id.cmp(&a.id))
  });
}

/// How much one account keeps at most.
#[derive(Debug, Clone, Copy)]
struct Limits {
  entries: usize,
  total_bytes: u64,
}

const LIMITS: Limits = Limits {
  entries: MAX_ENTRIES,
  total_bytes: MAX_TOTAL_BYTES,
};

/// One account's history, loaded: its retention and its index.
struct History<'v> {
  vault: &'v mut dyn Vault,
  settings: Settings,
  index: Index,
  limits: Limits,
}

impl<'v> History<'v> {
  /// Opens the history, repairing what an interrupted write or a damaged
  /// file left: a damaged index is rebuilt from the transcripts, a
  /// transcript the index lost is listed again, and one that cannot be
  /// read is deleted. Expired transcripts go.
  fn open(vault: &'v mut dyn Vault, now: i64) -> Result<Self, String> {
    Self::open_within(vault, now, LIMITS)
  }

  fn open_within(
    vault: &'v mut dyn Vault,
    now: i64,
    limits: Limits,
  ) -> Result<Self, String> {
    let settings = match vault.load_settings() {
      Ok(settings) => settings.unwrap_or_default(),
      Err(EncryptedReadError::Unavailable(error)) => return Err(error),
      Err(EncryptedReadError::Unreadable(_) | EncryptedReadError::Incompatible(_)) => {
        tracing::warn!(
          "transcript history settings were unreadable; using the default"
        );
        Settings::default()
      }
    };
    let (index, mut changed) = match vault.load_index() {
      Ok(Some(index)) => (index, false),
      Ok(None) => (Index::default(), false),
      Err(EncryptedReadError::Unavailable(error)) => return Err(error),
      Err(EncryptedReadError::Unreadable(_) | EncryptedReadError::Incompatible(_)) => {
        tracing::warn!("transcript history index was unreadable; rebuilding it");
        (Index::default(), true)
      }
    };
    let mut history = Self {
      vault,
      settings,
      index,
      limits,
    };
    changed |= history.reconcile()?;
    changed |= history.prune(now)?;
    if changed {
      history.vault.save_index(&history.index)?;
    }
    Ok(history)
  }

  /// Matches the index to the transcripts stored.
  fn reconcile(&mut self) -> Result<bool, String> {
    let stored: HashSet<String> = self.vault.entry_ids()?.into_iter().collect();
    let before = self.index.entries.len();
    let mut listed = HashSet::new();
    self.index.entries.retain(|summary| {
      stored.contains(&summary.id) && listed.insert(summary.id.clone())
    });
    let mut changed = self.index.entries.len() != before;
    for id in stored.difference(&listed) {
      match self.vault.load_entry(id) {
        Ok(Some(entry)) if entry.id == *id => {
          self.index.entries.push(Summary::of(&entry));
        }
        Ok(_)
        | Err(
          EncryptedReadError::Unreadable(_) | EncryptedReadError::Incompatible(_),
        ) => {
          tracing::warn!("an unreadable kept transcript was deleted");
          self.vault.remove_entry(id)?;
        }
        Err(EncryptedReadError::Unavailable(error)) => return Err(error),
      }
      changed = true;
    }
    for id in std::mem::take(&mut self.index.updating) {
      changed = true;
      if !stored.contains(&id) {
        continue;
      }
      match self.vault.load_entry(&id) {
        Ok(Some(entry)) if entry.id == id => {
          self.index.entries.retain(|summary| summary.id != id);
          self.index.entries.push(Summary::of(&entry));
        }
        Ok(_)
        | Err(
          EncryptedReadError::Unreadable(_) | EncryptedReadError::Incompatible(_),
        ) => {
          tracing::warn!("an unreadable kept transcript was deleted");
          self.vault.remove_entry(&id)?;
          self.index.entries.retain(|summary| summary.id != id);
        }
        Err(EncryptedReadError::Unavailable(error)) => return Err(error),
      }
    }
    if changed {
      newest_first(&mut self.index.entries);
    }
    Ok(changed)
  }

  /// Deletes expired transcripts and the oldest beyond the limits. The
  /// files go before the index names them no more, so a cut-short prune
  /// never brings a transcript back.
  fn prune(&mut self, now: i64) -> Result<bool, String> {
    let days = self.settings.retention_days;
    let mut kept = 0usize;
    let mut bytes = 0u64;
    let mut dropped = Vec::new();
    for summary in &self.index.entries {
      let expired = days == 0 || expires_at(summary.created_at, days) <= now;
      if expired
        || kept >= self.limits.entries
        || bytes.saturating_add(summary.bytes) > self.limits.total_bytes
      {
        dropped.push(summary.id.clone());
      } else {
        kept += 1;
        bytes = bytes.saturating_add(summary.bytes);
      }
    }
    if dropped.is_empty() {
      return Ok(false);
    }
    for id in &dropped {
      self.vault.remove_entry(id)?;
    }
    let dropped: HashSet<_> = dropped.into_iter().collect();
    self
      .index
      .entries
      .retain(|summary| !dropped.contains(&summary.id));
    self.index.updating.retain(|id| !dropped.contains(id));
    Ok(true)
  }

  fn expires(&self, created_at: i64) -> i64 {
    expires_at(created_at, self.settings.retention_days)
  }

  fn list(&self) -> Vec<ListItem> {
    self
      .index
      .entries
      .iter()
      .map(|summary| ListItem {
        id: summary.id.clone(),
        created_at: summary.created_at,
        file_name: summary.file_name.clone(),
        duration_ms: summary.duration_ms,
        cleaned: summary.cleaned,
        saved_to_matter: summary
          .saved_matter_name
          .clone()
          .map(|matter_name| SavedMatterName { matter_name }),
        expires_at: self.expires(summary.created_at),
      })
      .collect()
  }

  fn forget(&mut self, id: &str) -> Result<(), String> {
    self.vault.remove_entry(id)?;
    self.index.entries.retain(|summary| summary.id != id);
    self.index.updating.retain(|updating| updating != id);
    self.vault.save_index(&self.index)
  }

  fn get(&mut self, id: &str) -> Result<EntryView, String> {
    let id = parse_id(id)?;
    if !self.index.entries.iter().any(|summary| summary.id == id) {
      return Err(NOT_FOUND.to_string());
    }
    match self.vault.load_entry(&id) {
      Ok(Some(entry)) if entry.id == id => Ok(EntryView {
        expires_at: self.expires(entry.created_at),
        entry,
      }),
      Ok(_)
      | Err(EncryptedReadError::Unreadable(_) | EncryptedReadError::Incompatible(_)) => {
        tracing::warn!("an unreadable kept transcript was deleted");
        self.forget(&id)?;
        Err(NOT_FOUND.to_string())
      }
      Err(EncryptedReadError::Unavailable(error)) => Err(error),
    }
  }

  /// Keeps a new transcript, or updates the one `id` names when it is still
  /// at the revision the update was made on. A request that already landed
  /// (its answer lost to a failure after the write) is answered again, not
  /// written twice. None while the account keeps no history. An update of
  /// a transcript no longer kept is refused, never kept again.
  fn put(&mut self, request: PutRequest, now: i64) -> Result<Option<Kept>, String> {
    if self.settings.retention_days == 0 {
      return Ok(None);
    }
    let transcript = normalized(request.transcript)?;
    let id = uuid::Uuid::parse_str(&request.id)
      .map(|id| id.hyphenated().to_string())
      .map_err(|_invalid| "this transcript has no valid id".to_string())?;
    let stored = self
      .index
      .entries
      .iter()
      .find(|summary| summary.id == id)
      .map(|summary| (summary.created_at, summary.revision));
    let (created_at, revision) = match (stored, request.revision) {
      (None, None) => (now, 0),
      // Deleted, expired or pruned since it was opened: the window keeps
      // the change and says it was not kept, never that it was.
      (None, Some(_)) => return Err(NOT_FOUND.to_string()),
      (Some((created_at, at)), Some(made_on)) if made_on == at => {
        (created_at, at.saturating_add(1))
      }
      (Some((created_at, at)), made_on) => {
        let landed = made_on.map_or(0, |made_on| made_on.saturating_add(1));
        if at == landed && self.stored_transcript(&id)? == Some(transcript) {
          return Ok(Some(Kept {
            expires_at: self.expires(created_at),
            revision: at,
            id,
          }));
        }
        return Err(CHANGED.to_string());
      }
    };
    let updates = revision > 0;
    let entry = Entry {
      id,
      created_at,
      revision,
      transcript,
    };
    if updates {
      // The index names the update before the transcript changes: one cut
      // short is repaired from the transcript when the history next opens.
      self.index.updating.push(entry.id.clone());
      self.vault.save_index(&self.index)?;
    }
    self.vault.save_entry(&entry)?;
    let summary = Summary::of(&entry);
    self.index.entries.retain(|kept| kept.id != entry.id);
    self.index.updating.retain(|id| *id != entry.id);
    self.index.entries.push(summary);
    newest_first(&mut self.index.entries);
    self.prune(now)?;
    self.vault.save_index(&self.index)?;
    if !self.index.entries.iter().any(|kept| kept.id == entry.id) {
      // Already past retention, or larger than the limits allow.
      return Ok(None);
    }
    Ok(Some(Kept {
      expires_at: self.expires(entry.created_at),
      revision: entry.revision,
      id: entry.id,
    }))
  }

  /// The transcript kept under `id`, as stored; none when it cannot be read.
  fn stored_transcript(&self, id: &str) -> Result<Option<Transcript>, String> {
    match self.vault.load_entry(id) {
      Ok(Some(entry)) if entry.id == id => Ok(Some(entry.transcript)),
      Ok(_)
      | Err(EncryptedReadError::Unreadable(_) | EncryptedReadError::Incompatible(_)) => {
        Ok(None)
      }
      Err(EncryptedReadError::Unavailable(error)) => Err(error),
    }
  }

  fn delete(&mut self, id: &str) -> Result<(), String> {
    let Ok(id) = parse_id(id) else {
      return Ok(());
    };
    self.forget(&id)
  }

  fn retention(&self) -> Retention {
    Retention {
      days: self.settings.retention_days,
    }
  }

  fn set_retention(&mut self, days: u16, now: i64) -> Result<Retention, String> {
    if !RETENTION_CHOICES.contains(&days) {
      return Err("this retention is not offered".to_string());
    }
    self.settings = Settings {
      retention_days: days,
    };
    // Deleting first: a choice to keep less never waits on a failed write.
    if self.prune(now)? {
      self.vault.save_index(&self.index)?;
    }
    self.vault.save_settings(&self.settings)?;
    Ok(self.retention())
  }
}

/// The time the store runs on, in milliseconds since the epoch.
fn now_ms() -> i64 {
  chrono::Utc::now().timestamp_millis()
}

fn history_root() -> Option<PathBuf> {
  crate::app_data::root_dir().map(|data| data.join(DIRECTORY))
}

fn memory_only() -> bool {
  static MEMORY_ONLY: OnceLock<bool> = OnceLock::new();
  *MEMORY_ONLY
    .get_or_init(|| local_store::debug_build_is_memory_only(DEBUG_PERSISTENCE_ENV))
}

/// Whether `name` is a namespace directory: the account digest.
fn is_namespace(name: &str) -> bool {
  name.len() == 64 && name.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn has_data(directory: &Path) -> bool {
  [SETTINGS_FILE, INDEX_FILE]
    .iter()
    .any(|file| directory.join(file).exists())
    || fs::read_dir(directory.join(ENTRIES_DIRECTORY))
      .is_ok_and(|mut entries| entries.next().is_some())
}

fn remove_file(path: &Path) -> Result<(), String> {
  match fs::remove_file(path) {
    Ok(()) => Ok(()),
    Err(error) if not_found(&error) => Ok(()),
    Err(error) => Err(format!("{LABEL} erase failed: {error}")),
  }
}

fn remove_dir(path: &Path) -> Result<(), String> {
  match fs::remove_dir_all(path) {
    Ok(()) => Ok(()),
    Err(error) if not_found(&error) => Ok(()),
    Err(error) => Err(format!("{LABEL} erase failed: {error}")),
  }
}

// Prepare the intent before credential recovery, which can itself end a
// link. A prepared file can be renamed even when no new file can be made.
const RESERVED: &str = "reserved";
const DISCONNECT: &str = "disconnect";

fn cleanup_unavailable(error: std::io::Error) -> String {
  tracing::warn!(kind = ?error.kind(), "transcript cleanup unavailable");
  if error.kind() == std::io::ErrorKind::StorageFull {
    return "disconnect_storage_full".to_owned();
  }
  LOCKED.to_owned()
}

// Only the existence of this empty file matters. The subsequent private
// rename publishes the intent and syncs its parent.
fn reserve_slot(slot: &Path) -> Result<(), String> {
  local_store::open_private(local_store::OpenMode::CreateNew, slot)
    .and_then(|file| file.sync_all())
    .map_err(cleanup_unavailable)
}

fn reserve_space(
  directory: &Path,
  write: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<(), String> {
  let slot = directory.with_extension(RESERVED);
  if !slot.try_exists().map_err(cleanup_unavailable)? {
    write(&slot)?;
  }
  Ok(())
}

fn prepare(
  directory: &Path,
  write: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<(), String> {
  let staged = directory.with_extension(DISCONNECT);
  if staged.try_exists().map_err(cleanup_unavailable)? {
    return Ok(());
  }
  reserve_space(directory, write)?;
  local_store::rename_private(&directory.with_extension(RESERVED), &staged)
    .map_err(cleanup_unavailable)
}

fn disconnect_target(directory: &Path) -> Option<(&Path, &str)> {
  let root = directory.parent()?;
  let owner = directory.file_name()?.to_str()?;
  if root.file_name()? != DIRECTORY || !is_namespace(owner) {
    return None;
  }
  Some((root.parent()?, owner))
}

fn settle(directory: &Path, disconnected: bool) -> Result<(), String> {
  let staged = directory.with_extension(DISCONNECT);
  if staged.try_exists().map_err(cleanup_unavailable)? {
    // Keep the intent until the owner's learned fixes are gone too. This
    // also runs at startup, even when there was no transcript directory.
    if disconnected && let Some((data, owner)) = disconnect_target(directory) {
      crate::dictation_learned::erase_disconnected(data, owner)
        .map_err(cleanup_unavailable)?;
    }
    if disconnected
      && disconnect_target(directory).is_some()
      && !directory.try_exists().map_err(cleanup_unavailable)?
    {
      return remove_file(&staged);
    }
    let target = if disconnected { ERASE_MARKER } else { RESERVED };
    local_store::rename_private(&staged, &directory.with_extension(target))
      .map_err(cleanup_unavailable)?;
  }
  Ok(())
}

// A history that has never been written needs no on-disk intent. Keep
// writers out until Disconnect either fails or fences the old generation.
pub(crate) struct DisconnectGuard<'a> {
  state: &'a TranscribeHistoryState,
  namespace: String,
}

impl DisconnectGuard<'_> {
  pub(crate) fn cancel(self) -> Result<(), String> {
    if let Some(root) = history_root() {
      settle(&root.join(&self.namespace), false)?;
    }
    Ok(())
  }
}

impl Drop for DisconnectGuard<'_> {
  fn drop(&mut self) {
    self.state.lock().preparing.remove(&self.namespace);
  }
}

pub(crate) fn prepare_disconnect<'a>(
  state: &'a TranscribeHistoryState,
  namespace: &str,
) -> Result<DisconnectGuard<'a>, String> {
  // Even when transcripts are memory-only, learned fixes use the disk.
  let root = history_root().ok_or(LOCKED)?;
  prepare_at(state, namespace, &root, !memory_only())
}

fn prepare_at<'a>(
  state: &'a TranscribeHistoryState,
  namespace: &str,
  root: &Path,
  disk_history: bool,
) -> Result<DisconnectGuard<'a>, String> {
  let guard = DisconnectGuard {
    state,
    namespace: namespace.to_owned(),
  };
  state.lock().preparing.insert(namespace.to_owned());
  let directory = root.join(namespace);
  let learned = disconnect_target(&directory)
    .map(|(data, owner)| {
      crate::dictation_learned::disconnect_file(data, owner).try_exists()
    })
    .transpose()
    .map_err(cleanup_unavailable)?
    .unwrap_or(false);
  if learned {
    local_store::create_private_dir(root).map_err(cleanup_unavailable)?;
  }
  if (learned
    || (disk_history && directory.try_exists().map_err(cleanup_unavailable)?))
    && let Err(error) = prepare(&directory, reserve_slot)
  {
    // A rename can succeed even when syncing its parent then fails.
    settle(&directory, false)?;
    return Err(error);
  }
  Ok(guard)
}

/// The caller holds the same request lease as Disconnect. This also covers
/// an interrupted disconnect before the next account opens its history.
fn settle_pending(
  root: &Path,
  connected: impl Fn() -> Result<Option<String>, String>,
) -> Result<(), String> {
  let entries = match fs::read_dir(root) {
    Ok(entries) => entries,
    Err(error) if not_found(&error) => return Ok(()),
    Err(_) => return Err(LOCKED.to_owned()),
  };
  let mut result = Ok(());
  for child in entries {
    let attempt = || -> Result<(), String> {
      let child = child.map_err(cleanup_unavailable)?;
      let name = child.file_name();
      if let Some(owner) = name.to_str().and_then(|n| n.strip_suffix(".disconnect"))
        && is_namespace(owner)
        && child.file_type().map_err(cleanup_unavailable)?.is_file()
      {
        settle(&root.join(owner), connected()?.as_deref() != Some(owner))?;
      }
      Ok(())
    };
    result = result.and(attempt());
  }
  result
}

// If the account directory itself cannot take its usual erase marker,
// record the same intent beside it. Only a canonical account digest is
// accepted when reading these markers after a restart.
fn pending_erase(directory: &Path) -> Result<bool, String> {
  for path in [
    directory.with_extension(ERASE_MARKER),
    directory.join(ERASE_MARKER),
  ] {
    if path.try_exists().map_err(cleanup_unavailable)? {
      return Ok(true);
    }
  }
  Ok(false)
}

fn remember_pending(
  pending: &mut HashSet<String>,
  children: impl IntoIterator<Item = std::io::Result<fs::DirEntry>>,
) -> Result<(), String> {
  let mut result = Ok(());
  for item in children {
    let checked = item.and_then(|child| {
      let name = child.file_name();
      let Some(name) = name.to_str() else {
        return Ok(());
      };
      if let Some(namespace) = name.strip_suffix(".erase")
        && is_namespace(namespace)
        && child.file_type()?.is_file()
      {
        pending.insert(namespace.to_owned());
      } else if is_namespace(name)
        && child.file_type()?.is_dir()
        && child.path().join(ERASE_MARKER).try_exists()?
      {
        pending.insert(name.to_owned());
      }
      Ok(())
    });
    if checked.is_err() {
      result = Err(LOCKED.to_owned());
    }
  }
  result
}

/// Deletes one account's history: the marker first, then the transcripts,
/// the index and the settings, the key, and the marker last, so an erasure
/// cut short is finished before the history opens again.
fn erase_directory(
  directory: &Path,
  delete_key: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
  if !directory.try_exists().map_err(cleanup_unavailable)? {
    delete_unused_key(delete_key);
    remove_file(&directory.with_extension(RESERVED))?;
    return remove_file(&directory.with_extension(ERASE_MARKER));
  }
  local_store::create_private_dir(directory).map_err(cleanup_unavailable)?;
  let marker = directory.join(ERASE_MARKER);
  if !pending_erase(directory)? {
    local_store::write_private_atomic(&marker, b"")?;
  }
  finish_erasure(directory, delete_key)
}

fn finish_erasure(
  directory: &Path,
  delete_key: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
  remove_dir(&directory.join(ENTRIES_DIRECTORY))?;
  remove_file(&directory.join(INDEX_FILE))?;
  remove_file(&directory.join(SETTINGS_FILE))?;
  delete_unused_key(delete_key);
  remove_file(&directory.with_extension(RESERVED))?;
  remove_file(&directory.join(ERASE_MARKER))?;
  remove_dir(directory)?;
  remove_file(&directory.with_extension(ERASE_MARKER))
}

/// Deletes the key of a history whose data is gone. Without data a key left
/// behind is harmless; a later open finds and reuses it.
fn delete_unused_key(delete_key: impl FnOnce() -> Result<(), String>) {
  if let Err(error) = delete_key() {
    tracing::warn!(error = %error, "transcript history key was not removed");
  }
}

fn delete_key(namespace: &str) -> Result<(), String> {
  crate::keychain::delete_local_data_key(LocalDataKey::TranscribeHistory(namespace))
}

/// How a history reaches its keychain key; tests stand in for the keychain.
trait HistoryKeys {
  fn resolve(&self, namespace: &str, data_exists: bool) -> StoreKey;
  fn delete(&self, namespace: &str) -> Result<(), String>;
}

struct Keychain;

impl HistoryKeys for Keychain {
  fn resolve(&self, namespace: &str, data_exists: bool) -> StoreKey {
    local_store::resolve_key(LocalDataKey::TranscribeHistory(namespace), data_exists)
  }

  fn delete(&self, namespace: &str) -> Result<(), String> {
    delete_key(namespace)
  }
}

/// Where the histories live: encrypted files under `root`, or memory alone.
#[derive(Clone, Copy)]
enum Storage<'a> {
  Memory,
  Disk {
    root: &'a Path,
    keys: &'a dyn HistoryKeys,
  },
}

impl<'a> Storage<'a> {
  fn of(root: Option<&'a Path>) -> Self {
    root.map_or(Self::Memory, |root| Self::Disk {
      root,
      keys: &Keychain,
    })
  }
}

/// The directory histories live under, or none for a run that keeps nothing
/// on disk.
fn storage_root() -> Option<PathBuf> {
  (!memory_only()).then(history_root).flatten()
}

#[derive(Default)]
struct Stores {
  preparing: HashSet<String>,
  /// Each account's history in memory: a run that keeps nothing on disk, or
  /// a keychain that could not hold the key yet.
  memory: HashMap<String, MemoryVault>,
  /// The feature-gate generation each disconnected account was erased at. A
  /// request bound to the account at that generation or before was queued
  /// for the account that left, and never writes its history back.
  disconnected: HashMap<String, u64>,
  /// Disconnected accounts whose history could not be erased yet.
  unerased: HashSet<String>,
}

#[derive(Default)]
pub struct TranscribeHistoryState {
  stores: Mutex<Stores>,
  /// The account the open window was created for. Every history request
  /// from it must still be for that account, so a transcript read or
  /// written for one account never reaches another's history.
  window_account: Mutex<Option<(u64, String)>>,
}

/// Whether a window created for `window` may reach the history of the
/// account bound now.
fn same_account(
  window: Option<&(u64, String)>,
  current: &(u64, String),
) -> Result<(), String> {
  match window {
    Some(window) if window == current => Ok(()),
    _ => Err(ACCOUNT_CHANGED.to_string()),
  }
}

/// Moves a history kept in memory to disk once the keychain holds its key:
/// the retention choice first, so keeping less is never lost, then the
/// transcripts it still keeps, then their index.
fn move_to_disk(
  from: &mut MemoryVault,
  to: &mut dyn Vault,
  now: i64,
) -> Result<(), String> {
  let (settings, index) = {
    let history = History::open(&mut *from, now)?;
    (history.settings, history.index)
  };
  if from.settings.is_some() {
    to.save_settings(&settings)?;
  }
  for summary in &index.entries {
    if let Some(entry) = from.entries.get(&summary.id) {
      to.save_entry(entry)?;
    }
  }
  if !index.entries.is_empty() {
    to.save_index(&index)?;
  }
  Ok(())
}

/// Opens the history of `namespace` and runs `apply` on it; the caller holds
/// the store's lock.
fn open_locked<T>(
  stores: &mut Stores,
  storage: Storage<'_>,
  namespace: &str,
  now: i64,
  apply: impl FnOnce(&mut History<'_>) -> Result<T, String>,
) -> Result<T, String> {
  if stores.preparing.contains(namespace) {
    return Err(LOCKED.to_owned());
  }
  let Storage::Disk { root, keys } = storage else {
    let vault = stores.memory.entry(namespace.to_string()).or_default();
    return apply(&mut History::open(vault, now)?);
  };
  let directory = root.join(namespace);
  if directory
    .with_extension(DISCONNECT)
    .try_exists()
    .map_err(cleanup_unavailable)?
  {
    return Err(LOCKED.to_owned());
  }
  if pending_erase(&directory)? {
    erase_directory(&directory, || keys.delete(namespace))?;
  }
  match keys.resolve(namespace, has_data(&directory)) {
    StoreKey::Key(key) => {
      if reserve_space(&directory, |slot| {
        local_store::create_private_dir(root).map_err(cleanup_unavailable)?;
        reserve_slot(slot)
      })
      .is_err()
      {
        tracing::warn!("transcript cleanup reservation unavailable");
      }
      let mut vault = DiskVault {
        directory,
        namespace: namespace.to_string(),
        key,
      };
      // The keychain answered again: what this run kept in memory meanwhile
      // moves to disk before the memory copy goes.
      if let Some(kept) = stores.memory.get_mut(namespace) {
        move_to_disk(kept, &mut vault, now)?;
        stores.memory.remove(namespace);
      }
      apply(&mut History::open(&mut vault, now)?)
    }
    StoreKey::MemoryOnly => {
      let vault = stores.memory.entry(namespace.to_string()).or_default();
      apply(&mut History::open(vault, now)?)
    }
    StoreKey::DeletionOnly => Err(LOCKED.to_string()),
  }
}

fn erase_locked(
  stores: &mut Stores,
  storage: Storage<'_>,
  namespace: &str,
) -> Result<(), String> {
  stores.memory.remove(namespace);
  match storage {
    Storage::Disk { root, keys } => {
      if stores.unerased.contains(namespace) {
        settle(&root.join(namespace), true)?;
      }
      erase_directory(&root.join(namespace), || keys.delete(namespace))
    }
    Storage::Memory => Ok(()),
  }
}

impl TranscribeHistoryState {
  fn lock(&self) -> std::sync::MutexGuard<'_, Stores> {
    self.stores.lock().unwrap_or_else(PoisonError::into_inner)
  }

  /// Runs `apply` on the history of the account bound at the feature-gate
  /// `generation`, holding the store's lock throughout. A request bound
  /// before that account was disconnected is refused.
  #[allow(
    clippy::significant_drop_tightening,
    reason = "the lock serializes every read and write of the store"
  )]
  fn with_history<T>(
    &self,
    storage: Storage<'_>,
    namespace: &str,
    generation: u64,
    now: i64,
    apply: impl FnOnce(&mut History<'_>) -> Result<T, String>,
  ) -> Result<T, String> {
    let mut stores = self.lock();
    if stores
      .disconnected
      .get(namespace)
      .is_some_and(|&erased| generation <= erased)
    {
      return Err(NO_ACCOUNT.to_string());
    }
    // Linked again: its history is in use, no longer one left behind.
    if stores.unerased.contains(namespace) {
      erase_locked(&mut stores, storage, namespace)?;
      stores.unerased.remove(namespace);
    }
    open_locked(&mut stores, storage, namespace, now, apply)
  }

  fn erase(&self, storage: Storage<'_>, namespace: &str) -> Result<(), String> {
    erase_locked(&mut self.lock(), storage, namespace)
  }

  /// Erases the history of an account being disconnected. Requests bound to
  /// it at `generation` or before are refused from now on, so one queued
  /// behind this erasure never writes the history back.
  #[allow(
    clippy::significant_drop_tightening,
    reason = "the lock serializes every read and write of the store"
  )]
  fn erase_disconnected(
    &self,
    storage: Storage<'_>,
    namespace: &str,
    generation: u64,
  ) -> Result<(), String> {
    let mut stores = self.lock();
    let erased = stores
      .disconnected
      .entry(namespace.to_string())
      .or_insert(generation);
    *erased = (*erased).max(generation);
    stores.unerased.insert(namespace.to_string());
    if let Err(error) = erase_locked(&mut stores, storage, namespace) {
      if let Storage::Disk { root, .. } = storage {
        let directory = root.join(namespace);
        if !pending_erase(&directory).unwrap_or(false) {
          local_store::write_private_atomic(
            &directory.with_extension(ERASE_MARKER),
            b"",
          )?;
        }
      }
      return Err(error);
    }
    stores.unerased.remove(namespace);
    Ok(())
  }

  /// Erases what disconnected accounts left behind, past one that stays.
  #[allow(
    clippy::significant_drop_tightening,
    reason = "the lock serializes every read and write of the store"
  )]
  fn erase_left(&self, storage: Storage<'_>) -> Result<(), String> {
    let mut stores = self.lock();
    let mut erased = match storage {
      Storage::Memory => Ok(()),
      Storage::Disk { root, .. } => match fs::read_dir(root) {
        Ok(children) => remember_pending(&mut stores.unerased, children),
        Err(error) if not_found(&error) => Ok(()),
        Err(_) => Err(LOCKED.to_owned()),
      },
    };
    let left: Vec<String> = stores.unerased.iter().cloned().collect();
    for namespace in left {
      match erase_locked(&mut stores, storage, &namespace) {
        Ok(()) => {
          stores.unerased.remove(&namespace);
        }
        Err(error) => erased = Err(error),
      }
    }
    erased
  }

  /// Runs retention on one history that exists; never creates one.
  #[allow(
    clippy::significant_drop_tightening,
    reason = "the lock serializes every read and write of the store"
  )]
  fn sweep_one(
    &self,
    storage: Storage<'_>,
    namespace: &str,
    now: i64,
  ) -> Result<(), String> {
    let mut stores = self.lock();
    let on_disk = match storage {
      Storage::Disk { root, .. } => root.join(namespace).exists(),
      Storage::Memory => false,
    };
    if !on_disk && !stores.memory.contains_key(namespace) {
      return Ok(());
    }
    open_locked(&mut stores, storage, namespace, now, |_history| Ok(()))
  }

  /// Deletes expired transcripts of every account on this computer, and
  /// finishes erasures cut short.
  fn sweep(&self, storage: Storage<'_>, now: i64) {
    if self.erase_left(storage).is_err() {
      tracing::warn!("transcript history cleanup still pending");
    }
    let namespaces: Vec<String> = self.lock().memory.keys().cloned().collect();
    let on_disk: Vec<String> = match storage {
      Storage::Disk { root, .. } => fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|item| item.file_name().to_str().map(str::to_string))
        .filter(|name| is_namespace(name))
        .collect(),
      Storage::Memory => Vec::new(),
    };
    let all: HashSet<String> = namespaces.into_iter().chain(on_disk).collect();
    for namespace in all {
      if self.sweep_one(storage, &namespace, now).is_err() {
        tracing::warn!("transcript history retention could not run for an account");
      }
    }
  }
}

/// The account the window transcribes for: the feature-gate generation it
/// is bound at, and its local data namespace.
fn binding(app: &AppHandle) -> Result<(u64, String), String> {
  app
    .try_state::<FeatureGates>()
    .and_then(|gates| gates.account_binding(DesktopFeature::Dictation))
    .ok_or_else(|| NO_ACCOUNT.to_string())
}

/// The window belongs to a verified account generation. A fresh press
/// can use a new credential for that owner. Each upload separately pins
/// the link revision it began with, including during a reconnect.
pub(crate) fn filing_binding(app: &AppHandle) -> Result<(u64, String), String> {
  let current = binding(app)?;
  same_account(
    app
      .state::<TranscribeHistoryState>()
      .window_account
      .lock()
      .unwrap_or_else(PoisonError::into_inner)
      .as_ref(),
    &current,
  )?;
  Ok(current)
}

/// Runs `apply` on the current account's history away from the main thread.
async fn run<T: Send + 'static>(
  app: AppHandle,
  apply: impl FnOnce(&mut History<'_>, i64) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
  let (generation, namespace) = filing_binding(&app)?;
  tauri::async_runtime::spawn_blocking(move || {
    let now = now_ms();
    let root = storage_root();
    app.state::<TranscribeHistoryState>().with_history(
      Storage::of(root.as_deref()),
      &namespace,
      generation,
      now,
      |history| apply(history, now),
    )
  })
  .await
  .map_err(|_error| format!("{LABEL} is unavailable"))?
}

fn sweep_now(app: &AppHandle) {
  let app = app.clone();
  tauri::async_runtime::spawn_blocking(move || {
    if let Some(state) = app.try_state::<TranscribeHistoryState>() {
      let root = storage_root();
      state.sweep(Storage::of(root.as_deref()), now_ms());
    }
  });
}

/// Deletes expired transcripts now and every hour after.
pub(crate) fn start_retention_sweep(app: AppHandle) {
  tauri::async_runtime::spawn(async move {
    let mut interval = tokio::time::interval(SWEEP_INTERVAL);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
      interval.tick().await;
      {
        let _lease = crate::account::lock_requests().await;
        if resume_disconnect().is_err() {
          tracing::warn!("transcript cleanup is pending");
        }
      }
      sweep_now(&app);
    }
  });
}

/// The window opened: expired transcripts go before it lists any.
pub(crate) fn window_opened(app: &AppHandle) {
  sweep_now(app);
}

/// The window was created: its history is the account bound now.
pub(crate) fn window_created(app: &AppHandle) {
  if let Some(state) = app.try_state::<TranscribeHistoryState>() {
    *state
      .window_account
      .lock()
      .unwrap_or_else(PoisonError::into_inner) = binding(app).ok();
  }
}

/// The window closed: a request it left on its way reaches no history.
pub(crate) fn window_closed(app: &AppHandle) {
  if let Some(state) = app.try_state::<TranscribeHistoryState>() {
    *state
      .window_account
      .lock()
      .unwrap_or_else(PoisonError::into_inner) = None;
  }
}

/// The history of a disconnected account is still on this computer.
#[derive(Debug)]
pub(crate) struct NotErased;

/// Deletes the history of an account being disconnected.
pub(crate) async fn erase_account(
  app: &AppHandle,
  namespace: String,
) -> Result<(), NotErased> {
  // Read while the account is still bound: every request bound to it so far
  // is refused once its history is erased. Unreadable gates refuse all.
  let generation = app
    .try_state::<FeatureGates>()
    .and_then(|gates| gates.generation())
    .unwrap_or(u64::MAX);
  erase_with(app, move |state, storage| {
    let erased = state.erase_disconnected(storage, &namespace, generation);
    if memory_only() {
      settle(&history_root().ok_or(LOCKED)?.join(namespace), true)?;
    }
    erased
  })
  .await
}

// Called only for an explicit pending Disconnect. The owner record can
// outlive the device proof when a later Keychain operation failed.
fn linked_history_owner(
  owner: Option<String>,
  has_proof: impl FnOnce() -> Result<bool, String>,
) -> Result<Option<String>, String> {
  if owner.is_some() && has_proof()? {
    Ok(owner)
  } else {
    Ok(None)
  }
}

pub(crate) fn resume_disconnect() -> Result<(), String> {
  settle_pending(&history_root().ok_or(LOCKED)?, || {
    linked_history_owner(
      crate::account::stored_account_namespace_for_cleanup()?,
      crate::keychain::account_device_key_present,
    )
  })
}

/// Tries again to delete the histories disconnected accounts left behind.
pub(crate) async fn erase_left(app: &AppHandle) -> Result<(), NotErased> {
  let resumed = resume_disconnect().map_err(|_error| NotErased);
  resumed.and(erase_with(app, |state, storage| state.erase_left(storage)).await)
}

async fn erase_with(
  app: &AppHandle,
  erase: impl FnOnce(&TranscribeHistoryState, Storage<'_>) -> Result<(), String>
  + Send
  + 'static,
) -> Result<(), NotErased> {
  let app = app.clone();
  let erased = tauri::async_runtime::spawn_blocking(move || {
    let root = storage_root();
    app
      .try_state::<TranscribeHistoryState>()
      .map_or(Ok(()), |state| erase(&state, Storage::of(root.as_deref())))
  })
  .await;
  if matches!(erased, Ok(Ok(()))) {
    return Ok(());
  }
  tracing::warn!("transcript history of a disconnected account was not erased yet");
  Err(NotErased)
}

fn require(app: &AppHandle, window: &Window) -> Result<(), String> {
  crate::transcribe_recording::require_window(window)?;
  crate::transcribe_recording::require_available(app)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReadOnlyTranscript {
  pub id: String,
  pub created_at: i64,
  pub file_name: String,
  pub format: String,
  pub duration_ms: Option<u64>,
  pub model: String,
  pub outcome: Outcome,
  pub saved_to_matter: Option<SavedToMatter>,
  pub paragraphs: Vec<Paragraph>,
  pub cleaned_markdown: Option<String>,
  pub edited_markdown: Option<String>,
  pub expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TranscriptSearchHit {
  pub id: String,
  pub created_at: i64,
  pub file_name: String,
  pub duration_ms: Option<u64>,
  pub cleaned: bool,
  pub snippet: String,
}

fn open_read_only_disk_vault(namespace: &str) -> Result<Option<DiskVault>, String> {
  let Some(root) = storage_root() else {
    return Ok(None);
  };
  let directory = root.join(namespace);
  if directory
    .with_extension(DISCONNECT)
    .try_exists()
    .map_err(cleanup_unavailable)?
  {
    return Err(LOCKED.to_owned());
  }
  if !directory.exists() || pending_erase(&directory)? {
    return Ok(None);
  }
  match crate::keychain::get_local_data_key(LocalDataKey::TranscribeHistory(namespace))?
  {
    crate::keychain::LocalDataKeyLookup::Found(key) => Ok(Some(DiskVault {
      directory,
      namespace: namespace.to_string(),
      key,
    })),
    crate::keychain::LocalDataKeyLookup::Missing => Ok(None),
  }
}

// A switch reads only the existing settings and index for the outgoing
// link. Do not repair files, create a key, or require an open Transcribe window.
fn switch_days(vault: &dyn Vault, now: i64) -> Option<u16> {
  let days = read_only_settings(vault).ok()?.retention_days;
  let summaries = read_only_summaries(vault, days, now).ok()?;
  (!summaries.is_empty()).then_some(days)
}

pub(crate) async fn switch_retention(app: &AppHandle, namespace: &str) -> Option<u16> {
  let app = app.clone();
  let namespace = namespace.to_owned();
  tauri::async_runtime::spawn_blocking(move || {
    let state = app.try_state::<TranscribeHistoryState>()?;
    let stores = state.lock();
    // A memory-only history cannot promise a number of days across restarts.
    if stores.memory.contains_key(&namespace) {
      return None;
    }
    drop(stores);
    let vault = open_read_only_disk_vault(&namespace).ok()??;
    switch_days(&vault, now_ms())
  })
  .await
  .ok()
  .flatten()
}

fn read_only_settings(vault: &dyn Vault) -> Result<Settings, String> {
  match vault.load_settings() {
    Ok(settings) => Ok(settings.unwrap_or_default()),
    Err(EncryptedReadError::Unavailable(error)) => Err(error),
    Err(EncryptedReadError::Unreadable(_) | EncryptedReadError::Incompatible(_)) => {
      Err("Transcribe retention settings are unreadable".to_string())
    }
  }
}

fn read_only_summaries(
  vault: &dyn Vault,
  retention_days: u16,
  now_ms: i64,
) -> Result<Vec<Summary>, String> {
  if retention_days == 0 {
    return Ok(Vec::new());
  }
  let mut summaries = match vault.load_index() {
    Ok(Some(index)) => index.entries,
    Ok(None) => Vec::new(),
    Err(EncryptedReadError::Unavailable(error)) => return Err(error),
    Err(EncryptedReadError::Unreadable(_) | EncryptedReadError::Incompatible(_)) => {
      Vec::new()
    }
  };
  summaries.retain(|summary| expires_at(summary.created_at, retention_days) > now_ms);
  newest_first(&mut summaries);
  Ok(summaries)
}

fn to_read_only_transcript(entry: Entry, retention_days: u16) -> ReadOnlyTranscript {
  let expiry = expires_at(entry.created_at, retention_days);
  let (cleaned_markdown, edited_markdown) = match entry.transcript.cleaned {
    Some(cleaned) => (Some(cleaned.markdown), cleaned.edited),
    None => (None, None),
  };
  ReadOnlyTranscript {
    id: entry.id,
    created_at: entry.created_at,
    file_name: entry.transcript.file_name,
    format: entry.transcript.format,
    duration_ms: entry.transcript.duration_ms,
    model: entry.transcript.model,
    outcome: entry.transcript.outcome,
    saved_to_matter: entry.transcript.saved_to_matter,
    paragraphs: entry.transcript.paragraphs,
    cleaned_markdown,
    edited_markdown,
    expires_at: expiry,
  }
}

/// Lists non-expired kept transcripts for `namespace` without modifying disk
/// state or minting a Keychain key.
pub(crate) fn read_only_list(
  namespace: &str,
  now_ms: i64,
) -> Result<Vec<ListItem>, String> {
  let Some(vault) = open_read_only_disk_vault(namespace)? else {
    return Ok(Vec::new());
  };
  read_only_list_from_vault(&vault, now_ms)
}

fn read_only_list_from_vault(
  vault: &DiskVault,
  now_ms: i64,
) -> Result<Vec<ListItem>, String> {
  let settings = read_only_settings(vault)?;
  let summaries = read_only_summaries(vault, settings.retention_days, now_ms)?;
  Ok(
    summaries
      .into_iter()
      .map(|summary| ListItem {
        id: summary.id,
        created_at: summary.created_at,
        file_name: summary.file_name,
        duration_ms: summary.duration_ms,
        cleaned: summary.cleaned,
        saved_to_matter: summary
          .saved_matter_name
          .map(|matter_name| SavedMatterName { matter_name }),
        expires_at: expires_at(summary.created_at, settings.retention_days),
      })
      .collect(),
  )
}

/// Reads one non-expired transcript by id without modifying disk state.
pub(crate) fn read_only_get(
  namespace: &str,
  id: &str,
  now_ms: i64,
) -> Result<Option<ReadOnlyTranscript>, String> {
  let Some(vault) = open_read_only_disk_vault(namespace)? else {
    return Ok(None);
  };
  read_only_get_from_vault(&vault, id, now_ms)
}

fn read_only_get_from_vault(
  vault: &DiskVault,
  id: &str,
  now_ms: i64,
) -> Result<Option<ReadOnlyTranscript>, String> {
  if id.is_empty()
    || id.len() > MAX_ID_CHARS
    || !id
      .bytes()
      .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
  {
    return Ok(None);
  }
  let settings = read_only_settings(vault)?;
  if settings.retention_days == 0 {
    return Ok(None);
  }
  let entry = match vault.load_entry(id) {
    Ok(Some(entry)) => entry,
    Ok(None) => return Ok(None),
    Err(EncryptedReadError::Unavailable(error)) => return Err(error),
    Err(EncryptedReadError::Unreadable(_) | EncryptedReadError::Incompatible(_)) => {
      return Ok(None);
    }
  };
  if expires_at(entry.created_at, settings.retention_days) <= now_ms {
    return Ok(None);
  }
  Ok(Some(to_read_only_transcript(
    entry,
    settings.retention_days,
  )))
}

/// Lowercases `text` one character at a time, as search compares it, with
/// the index of the original character each lowered byte came from. Final
/// sigma lowers like any sigma so the comparison never depends on context.
fn lowered_with_origins(text: &str) -> (String, Vec<usize>) {
  let mut lowered = String::with_capacity(text.len());
  let mut origins = Vec::with_capacity(text.len());
  for (index, character) in text.chars().enumerate() {
    for lower in character.to_lowercase() {
      let lower = if lower == 'ς' { 'σ' } else { lower };
      let before = lowered.len();
      lowered.push(lower);
      origins.resize(origins.len() + (lowered.len() - before), index);
    }
  }
  (lowered, origins)
}

fn find_snippet(haystack: &str, needle_lower: &str) -> Option<String> {
  let (needle, _) = lowered_with_origins(needle_lower);
  if needle.is_empty() {
    return None;
  }
  let (lower, origins) = lowered_with_origins(haystack);
  let match_byte = lower.find(&needle)?;
  // Both ends in the original text's characters: a character whose
  // lowercase is longer (`İ` -> `i\u{307}`) never shifts the excerpt.
  let chars: Vec<char> = haystack.chars().collect();
  let first = origins[match_byte];
  let last = origins[match_byte + needle.len() - 1];
  let start = first.saturating_sub(60);
  let end = last.saturating_add(1).saturating_add(100).min(chars.len());
  let mut excerpt: String = chars[start..end].iter().collect();
  if start > 0 {
    excerpt.insert_str(0, "...");
  }
  if end < chars.len() {
    excerpt.push_str("...");
  }
  Some(excerpt)
}

/// Searches non-expired transcripts for `query` (case-insensitive substring
/// across file name, edited text, cleaned markdown, and raw paragraphs).
pub(crate) fn read_only_search(
  namespace: &str,
  query: &str,
  limit: usize,
  now_ms: i64,
) -> Result<Vec<TranscriptSearchHit>, String> {
  let Some(vault) = open_read_only_disk_vault(namespace)? else {
    return Ok(Vec::new());
  };
  read_only_search_from_vault(&vault, query, limit, now_ms)
}

fn read_only_search_from_vault(
  vault: &DiskVault,
  query: &str,
  limit: usize,
  now_ms: i64,
) -> Result<Vec<TranscriptSearchHit>, String> {
  let needle = query.trim().to_lowercase();
  if needle.is_empty() || limit == 0 {
    return Ok(Vec::new());
  }
  let settings = read_only_settings(vault)?;
  let summaries = read_only_summaries(vault, settings.retention_days, now_ms)?;
  let mut hits = Vec::new();
  for summary in summaries {
    if hits.len() >= limit {
      break;
    }
    let Ok(Some(entry)) = vault.load_entry(&summary.id) else {
      continue;
    };
    let mut snippet = find_snippet(&entry.transcript.file_name, &needle);
    if snippet.is_none()
      && let Some(cleaned) = &entry.transcript.cleaned
    {
      if let Some(edited) = &cleaned.edited {
        snippet = find_snippet(edited, &needle);
      }
      if snippet.is_none() {
        snippet = find_snippet(&cleaned.markdown, &needle);
      }
    }
    if snippet.is_none() {
      for paragraph in &entry.transcript.paragraphs {
        if let Some(found) = find_snippet(&paragraph.text, &needle) {
          snippet = Some(found);
          break;
        }
      }
    }
    if let Some(snippet) = snippet {
      hits.push(TranscriptSearchHit {
        id: summary.id,
        created_at: summary.created_at,
        file_name: summary.file_name,
        duration_ms: summary.duration_ms,
        cleaned: summary.cleaned,
        snippet,
      });
    }
  }
  Ok(hits)
}

/// The kept transcripts, newest first, without their text.
#[tauri::command]
pub async fn transcribe_history_list(
  app: AppHandle,
  window: Window,
) -> Result<Vec<ListItem>, String> {
  require(&app, &window)?;
  run(app, |history, _now| Ok(history.list())).await
}

#[tauri::command]
pub async fn transcribe_history_get(
  app: AppHandle,
  window: Window,
  id: String,
) -> Result<EntryView, String> {
  require(&app, &window)?;
  run(app, move |history, _now| history.get(&id)).await
}

/// What a write of a transcript came to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum PutAnswer {
  Kept {
    kept: Kept,
  },
  /// The account keeps no history.
  Off,
  /// The transcript an update names is no longer kept (deleted or
  /// expired): the window keeps the change for the speaker to copy.
  Gone,
}

fn put_answer(answer: Result<Option<Kept>, String>) -> Result<PutAnswer, String> {
  match answer {
    Ok(Some(kept)) => Ok(PutAnswer::Kept { kept }),
    Ok(None) => Ok(PutAnswer::Off),
    Err(error) if error == NOT_FOUND => Ok(PutAnswer::Gone),
    Err(error) => Err(error),
  }
}

/// Keeps a transcript, or updates the one the request names.
#[tauri::command]
pub async fn transcribe_history_put(
  app: AppHandle,
  window: Window,
  entry: PutRequest,
) -> Result<PutAnswer, String> {
  require(&app, &window)?;
  put_answer(run(app, move |history, now| history.put(entry, now)).await)
}

#[tauri::command]
pub async fn transcribe_history_delete(
  app: AppHandle,
  window: Window,
  id: String,
) -> Result<(), String> {
  require(&app, &window)?;
  run(app, move |history, _now| history.delete(&id)).await
}

#[tauri::command]
pub async fn transcribe_history_get_retention(
  app: AppHandle,
  window: Window,
) -> Result<Retention, String> {
  require(&app, &window)?;
  run(app, |history, _now| Ok(history.retention())).await
}

/// Sets how long the account keeps transcripts; 0 deletes them all and
/// keeps none.
#[tauri::command]
pub async fn transcribe_history_set_retention(
  app: AppHandle,
  window: Window,
  days: u16,
) -> Result<Retention, String> {
  require(&app, &window)?;
  if days == 0 {
    // Choosing to keep nothing also clears a history whose key is lost.
    let (_generation, namespace) = binding(&app)?;
    let erasing = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
      let root = storage_root();
      erasing
        .state::<TranscribeHistoryState>()
        .erase(Storage::of(root.as_deref()), &namespace)
    })
    .await
    .map_err(|_error| format!("{LABEL} is unavailable"))??;
  }
  run(app, move |history, now| history.set_retention(days, now)).await
}

#[cfg(test)]
mod tests {
  use super::*;

  const NOW: i64 = 1_800_000_000_000;

  fn transcript(name: &str, text: &str) -> Transcript {
    Transcript {
      file_name: name.to_string(),
      format: "mp3".to_string(),
      duration_ms: Some(61_000),
      model: "thisComputer".to_string(),
      matter: None,
      paragraphs: vec![Paragraph {
        start_ms: 0,
        text: text.to_string(),
      }],
      cleaned: None,
      saved_to_matter: None,
      outcome: Outcome::Done,
      failure: None,
    }
  }

  fn new(transcript: Transcript) -> PutRequest {
    PutRequest {
      id: uuid::Uuid::new_v4().to_string(),
      revision: None,
      transcript,
    }
  }

  fn temp_directory() -> PathBuf {
    std::env::temp_dir().join(format!(
      "stella-transcribe-history-{}",
      uuid::Uuid::new_v4()
    ))
  }

  fn disk(directory: &Path, namespace: &str) -> DiskVault {
    DiskVault {
      directory: directory.to_path_buf(),
      namespace: namespace.to_string(),
      key: [7; 32],
    }
  }

  fn put(vault: &mut dyn Vault, transcript: Transcript, now: i64) -> Kept {
    History::open(vault, now)
      .unwrap()
      .put(new(transcript), now)
      .unwrap()
      .unwrap()
  }

  fn ids(vault: &mut dyn Vault, now: i64) -> Vec<String> {
    History::open(vault, now)
      .unwrap()
      .list()
      .into_iter()
      .map(|item| item.id)
      .collect()
  }

  #[test]
  fn switch_notice_uses_only_unexpired_transcripts_and_their_real_retention() {
    for days in [7, 30, 90] {
      let mut vault = MemoryVault::default();
      assert_eq!(switch_days(&vault, NOW), None);
      History::open(&mut vault, NOW)
        .unwrap()
        .set_retention(days, NOW)
        .unwrap();
      put(&mut vault, transcript("memo.mp3", "Dobrý den."), NOW);
      assert_eq!(switch_days(&vault, NOW), Some(days));
      assert_eq!(switch_days(&vault, NOW + i64::from(days) * DAY_MS), None);
      History::open(&mut vault, NOW)
        .unwrap()
        .set_retention(0, NOW)
        .unwrap();
      assert_eq!(switch_days(&vault, NOW), None);
    }
  }

  #[test]
  fn a_transcript_is_kept_updated_in_place_and_read_back() {
    let directory = temp_directory();
    let mut vault = disk(&directory, "a");
    let first = put(&mut vault, transcript("memo.mp3", "Dobrý den."), NOW);
    assert_eq!(first.expires_at, NOW + 30 * DAY_MS);

    let mut cleaned = transcript("memo.mp3", "Dobrý den.");
    cleaned.cleaned = Some(Cleaned {
      markdown: "# Memo\n\nDobrý den.".to_string(),
      instructions: vec!["headings".to_string()],
      edited: None,
      parts: Vec::new(),
    });
    cleaned.saved_to_matter = Some(SavedToMatter {
      matter_id: "m-1".to_string(),
      matter_name: "Pronajímatel v. Nájemce".to_string(),
      folder_name: "Recordings".to_string(),
    });
    let mut history = History::open(&mut vault, NOW + 5).unwrap();
    let updated = history
      .put(
        PutRequest {
          id: first.id.clone(),
          revision: Some(first.revision),
          transcript: cleaned.clone(),
        },
        NOW + 5,
      )
      .unwrap()
      .unwrap();
    // Updating keeps the id and the retention counted from the start, and
    // moves the revision on.
    assert_eq!(updated.id, first.id);
    assert_eq!(updated.expires_at, first.expires_at);
    assert_eq!(updated.revision, first.revision + 1);
    let list = history.list();
    assert_eq!(list.len(), 1);
    assert!(list[0].cleaned);
    assert_eq!(
      list[0].saved_to_matter,
      Some(SavedMatterName {
        matter_name: "Pronajímatel v. Nájemce".to_string()
      })
    );

    let view = History::open(&mut vault, NOW + 10)
      .unwrap()
      .get(&first.id)
      .unwrap();
    assert_eq!(view.entry.transcript, cleaned);
    assert_eq!(view.entry.created_at, NOW);
    assert_eq!(view.expires_at, NOW + 30 * DAY_MS);
    // Nothing is stored readable.
    for path in [
      directory.join(INDEX_FILE),
      vault.entry(&first.id).path().to_path_buf(),
    ] {
      let bytes = fs::read(path).unwrap();
      assert!(!String::from_utf8_lossy(&bytes).contains("Dobr"));
      assert!(!String::from_utf8_lossy(&bytes).contains("memo"));
    }
    fs::remove_dir_all(directory).unwrap();
  }

  fn update(id: &str, revision: Option<u64>, transcript: Transcript) -> PutRequest {
    PutRequest {
      id: id.to_string(),
      revision,
      transcript,
    }
  }

  fn edited(ai: &str, edited: Option<&str>) -> Transcript {
    let mut kept = transcript("memo.m4a", "Dobrý den, píšu ohledně smlouvy.");
    kept.cleaned = Some(Cleaned {
      markdown: ai.to_string(),
      instructions: vec!["File it in the matter.".to_string()],
      edited: edited.map(str::to_string),
      parts: vec![CleanedPart {
        markdown: ai.to_string(),
        cleaned: true,
      }],
    });
    kept
  }

  #[test]
  fn the_speakers_edits_are_kept_beside_the_ai_text_and_read_back_encrypted() {
    let directory = temp_directory();
    let mut vault = disk(&directory, "a");
    let first = put(&mut vault, edited("# Memo", None), NOW);
    let with_edits = edited("# Memo", Some("# Memo\n\nSplatnost do 30 dnů."));
    let kept = History::open(&mut vault, NOW + 1)
      .unwrap()
      .put(
        update(&first.id, Some(first.revision), with_edits.clone()),
        NOW + 1,
      )
      .unwrap()
      .unwrap();
    let view = History::open(&mut vault, NOW + 2)
      .unwrap()
      .get(&first.id)
      .unwrap();
    assert_eq!(view.entry.transcript, with_edits);
    assert_eq!(view.entry.revision, kept.revision);
    // The edits count toward the space the history takes.
    assert!(
      Summary::of(&view.entry).bytes
        > Summary::of(&Entry {
          transcript: edited("# Memo", None),
          ..view.entry.clone()
        })
        .bytes
    );
    let bytes = fs::read(vault.entry(&first.id).path()).unwrap();
    assert!(!String::from_utf8_lossy(&bytes).contains("Splatnost"));
    fs::remove_dir_all(directory).unwrap();
  }

  #[test]
  fn an_update_made_on_an_older_revision_is_refused_and_never_overwrites() {
    let mut vault = MemoryVault::default();
    let first = put(&mut vault, edited("# Memo", None), NOW);
    let mut history = History::open(&mut vault, NOW + 1).unwrap();
    let newer = history
      .put(
        update(&first.id, Some(first.revision), edited("# Memo", Some("B"))),
        NOW + 1,
      )
      .unwrap()
      .unwrap();
    // The same request again, an older one arriving late, and one naming
    // no revision are all refused.
    for stale in [Some(first.revision), None, Some(newer.revision + 1)] {
      assert_eq!(
        history.put(
          update(&first.id, stale, edited("# Memo", Some("A"))),
          NOW + 2
        ),
        Err(CHANGED.to_string()),
        "{stale:?}"
      );
    }
    let view = history.get(&first.id).unwrap();
    assert_eq!(view.entry.transcript, edited("# Memo", Some("B")));
    assert_eq!(view.entry.revision, newer.revision);
  }

  #[test]
  fn the_window_reaches_only_the_history_of_the_account_it_was_opened_for() {
    let a = (3, "a".repeat(64));
    let b = (4, "b".repeat(64));
    assert_eq!(same_account(Some(&a), &a), Ok(()));
    // Another account linked, the same account linked again (a new
    // generation), or a window already closed: all refused.
    assert_eq!(same_account(Some(&a), &b), Err(ACCOUNT_CHANGED.to_string()));
    assert_eq!(
      same_account(Some(&a), &(4, a.1.clone())),
      Err(ACCOUNT_CHANGED.to_string())
    );
    assert_eq!(same_account(None, &a), Err(ACCOUNT_CHANGED.to_string()));
  }

  #[test]
  fn a_request_that_already_landed_is_answered_again_and_written_once() {
    let mut vault = MemoryVault::default();
    let mut history = History::open(&mut vault, NOW).unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    let create = update(&id, None, edited("# Memo", None));
    let first = history.put(create.clone(), NOW).unwrap().unwrap();
    assert_eq!(history.put(create, NOW + 1), Ok(Some(first.clone())));
    let change = update(&id, Some(first.revision), edited("# Memo", Some("B")));
    let newer = history.put(change.clone(), NOW + 2).unwrap().unwrap();
    assert_eq!(newer.revision, first.revision + 1);
    assert_eq!(history.put(change, NOW + 3), Ok(Some(newer.clone())));
    assert_eq!(history.list().len(), 1);
    assert_eq!(history.get(&id).unwrap().entry.revision, newer.revision);
    // A new transcript under an id already kept with other text is refused.
    assert_eq!(
      history.put(update(&id, None, edited("# Other", None)), NOW + 4),
      Err(CHANGED.to_string())
    );
  }

  #[test]
  fn edits_too_large_to_keep_are_refused_whole() {
    let mut vault = MemoryVault::default();
    let first = put(&mut vault, edited("# Memo", None), NOW);
    let huge = "x".repeat(MAX_TEXT_BYTES + 1);
    let mut history = History::open(&mut vault, NOW + 1).unwrap();
    assert!(
      history
        .put(
          update(
            &first.id,
            Some(first.revision),
            edited("# Memo", Some(&huge))
          ),
          NOW + 1,
        )
        .is_err()
    );
    assert_eq!(
      history.get(&first.id).unwrap().entry.transcript,
      edited("# Memo", None)
    );
  }

  #[test]
  fn the_list_is_newest_first_and_carries_no_text() {
    let mut vault = MemoryVault::default();
    let a = put(&mut vault, transcript("a.wav", "first"), NOW);
    let c = put(&mut vault, transcript("c.wav", "third"), NOW + 2);
    let b = put(&mut vault, transcript("b.wav", "second"), NOW + 1);
    assert_eq!(ids(&mut vault, NOW + 3), vec![c.id, b.id, a.id]);
    let list =
      serde_json::to_string(&History::open(&mut vault, NOW + 3).unwrap().list())
        .unwrap();
    assert!(!list.contains("first") && !list.contains("second"));
    assert!(list.contains("\"createdAt\"") && list.contains("\"expiresAt\""));
  }

  #[test]
  fn an_update_of_a_transcript_no_longer_kept_is_refused_and_never_recreates_it() {
    let mut vault = MemoryVault::default();
    let mut history = History::open(&mut vault, NOW).unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    let gone = history.put(update(&id, Some(0), transcript("a.wav", "x")), NOW);
    assert_eq!(gone, Err(NOT_FOUND.to_string()));
    // The window hears it apart from a history that is off.
    assert_eq!(put_answer(gone), Ok(PutAnswer::Gone));
    assert_eq!(put_answer(Ok(None)), Ok(PutAnswer::Off));
    assert_eq!(
      serde_json::to_value(PutAnswer::Gone).unwrap(),
      serde_json::json!({ "status": "gone" })
    );
    assert!(history.list().is_empty());
    // An id that is no UUID never reaches a file name.
    assert!(
      history
        .put(
          update("../../etc/passwd", None, transcript("a.wav", "x")),
          NOW
        )
        .is_err()
    );
    assert_eq!(history.get("../../etc/passwd").unwrap_err(), NOT_FOUND);
    assert!(history.delete("../../etc/passwd").is_ok());
  }

  #[test]
  fn retention_deletes_expired_transcripts_by_the_clock() {
    let directory = temp_directory();
    let mut vault = disk(&directory, "a");
    let old = put(&mut vault, transcript("old.wav", "old"), NOW);
    let recent = put(&mut vault, transcript("new.wav", "new"), NOW + 20 * DAY_MS);
    assert_eq!(ids(&mut vault, NOW + 30 * DAY_MS - 1).len(), 2);
    assert_eq!(ids(&mut vault, NOW + 30 * DAY_MS), vec![recent.id.clone()]);
    // The expired transcript's file is gone too.
    assert!(!vault.entry(&old.id).path().exists());

    let mut history = History::open(&mut vault, NOW + 30 * DAY_MS).unwrap();
    assert_eq!(
      history.set_retention(7, NOW + 30 * DAY_MS),
      Ok(Retention { days: 7 })
    );
    assert!(history.list().is_empty());
    assert_eq!(
      History::open(&mut vault, NOW).unwrap().retention(),
      Retention { days: 7 }
    );
    assert!(
      History::open(&mut vault, NOW)
        .unwrap()
        .set_retention(14, NOW)
        .is_err()
    );
    fs::remove_dir_all(directory).unwrap();
  }

  #[test]
  fn dont_keep_deletes_everything_and_keeps_nothing() {
    let mut vault = MemoryVault::default();
    put(&mut vault, transcript("a.wav", "a"), NOW);
    let mut history = History::open(&mut vault, NOW).unwrap();
    assert_eq!(history.set_retention(0, NOW), Ok(Retention { days: 0 }));
    assert!(history.list().is_empty());
    assert_eq!(history.put(new(transcript("b.wav", "b")), NOW), Ok(None));
    assert!(vault.entries.is_empty());
    let mut history = History::open(&mut vault, NOW).unwrap();
    assert_eq!(history.retention(), Retention { days: 0 });
    assert!(history.list().is_empty());
    // Choosing to keep again keeps new transcripts.
    history.set_retention(90, NOW).unwrap();
    assert_eq!(
      put(&mut vault, transcript("c.wav", "c"), NOW).expires_at,
      NOW + 90 * DAY_MS
    );
  }

  #[test]
  fn the_oldest_go_beyond_the_count_and_size_limits() {
    let mut vault = MemoryVault::default();
    let limits = Limits {
      entries: 3,
      total_bytes: MAX_TOTAL_BYTES,
    };
    let mut history = History::open_within(&mut vault, NOW, limits).unwrap();
    let mut kept = Vec::new();
    for offset in 0..4 {
      kept.push(
        history
          .put(new(transcript("a.wav", "x")), NOW + offset)
          .unwrap()
          .unwrap()
          .id,
      );
    }
    let listed: Vec<_> = history.list().into_iter().map(|item| item.id).collect();
    assert_eq!(
      listed,
      vec![kept[3].clone(), kept[2].clone(), kept[1].clone()]
    );
    assert_eq!(vault.entries.len(), 3);
    assert!(!vault.entries.contains_key(&kept[0]));

    // Two transcripts of 100 bytes of text fit in 2 × 1124 bytes; a third
    // pushes the oldest out.
    let mut vault = MemoryVault::default();
    let limits = Limits {
      entries: MAX_ENTRIES,
      total_bytes: 2 * (100 + ENTRY_OVERHEAD_BYTES),
    };
    let text = "x".repeat(100);
    let mut history = History::open_within(&mut vault, NOW, limits).unwrap();
    let mut kept = Vec::new();
    for offset in 0..3 {
      kept.push(
        history
          .put(new(transcript("a.wav", &text)), NOW + offset)
          .unwrap()
          .unwrap()
          .id,
      );
    }
    let listed: Vec<_> = history.list().into_iter().map(|item| item.id).collect();
    assert_eq!(listed, vec![kept[2].clone(), kept[1].clone()]);
    // One larger than the whole limit is not kept at all.
    let huge = "x".repeat(3_000);
    assert_eq!(
      history.put(new(transcript("a.wav", &huge)), NOW + 3),
      Ok(None)
    );
    assert_eq!(history.list().len(), 2);
  }

  #[test]
  fn too_much_text_is_refused_whole() {
    let mut vault = MemoryVault::default();
    let mut history = History::open(&mut vault, NOW).unwrap();
    let too_big = "x".repeat(MAX_TEXT_BYTES + 1);
    assert!(
      history
        .put(new(transcript("a.wav", &too_big)), NOW)
        .is_err()
    );
    let mut cleaned = transcript("a.wav", "ok");
    cleaned.cleaned = Some(Cleaned {
      markdown: too_big,
      instructions: Vec::new(),
      edited: None,
      parts: Vec::new(),
    });
    assert!(history.put(new(cleaned), NOW).is_err());
    let mut failed = transcript("a.wav", "ok");
    failed.outcome = Outcome::Failed;
    assert!(history.put(new(failed.clone()), NOW).is_err());
    failed.failure = Some(Failure::Cloud);
    assert!(history.put(new(failed), NOW).unwrap().is_some());
    let mut bad_matter = transcript("a.wav", "ok");
    bad_matter.matter = Some(MatterRef {
      id: "../x".to_string(),
      name: "M".to_string(),
    });
    assert!(history.put(new(bad_matter), NOW).is_err());
    assert_eq!(history.list().len(), 1);
  }

  #[test]
  fn switching_accounts_preserves_history_only_for_its_returning_owner() {
    let directory = temp_directory();
    let a = "a".repeat(64);
    let b = "b".repeat(64);
    let mut first = disk(&directory.join(&a), &a);
    let kept = put(
      &mut first,
      transcript("meeting.wav", "original wording"),
      NOW,
    );
    drop(first);
    settle_pending(&directory, || Ok(Some(b.clone()))).unwrap();
    let other = disk(&directory.join(&b), &b);
    assert!(read_only_list_from_vault(&other, NOW).unwrap().is_empty());
    assert!(
      read_only_search_from_vault(&other, "original", 10, NOW)
        .unwrap()
        .is_empty()
    );
    assert!(
      read_only_get_from_vault(&other, &kept.id, NOW)
        .unwrap()
        .is_none()
    );
    // The filing gate also refuses the original window after the switch.
    assert!(same_account(Some(&(1, a.clone())), &(2, b)).is_err());

    let returned = disk(&directory.join(&a), &a);
    assert_eq!(
      read_only_list_from_vault(&returned, NOW).unwrap()[0].id,
      kept.id
    );
    assert_eq!(
      read_only_search_from_vault(&returned, "original", 10, NOW)
        .unwrap()
        .len(),
      1
    );
    assert!(
      read_only_get_from_vault(&returned, &kept.id, NOW)
        .unwrap()
        .is_some()
    );
    fs::remove_dir_all(directory).unwrap();
  }

  #[test]
  fn accounts_never_see_each_others_history() {
    let directory = temp_directory();
    let mut a = disk(&directory.join("a"), "a");
    let mut b = disk(&directory.join("b"), "b");
    let kept = put(&mut a, transcript("a.wav", "secret"), NOW);
    assert!(ids(&mut b, NOW).is_empty());
    assert!(History::open(&mut b, NOW).unwrap().get(&kept.id).is_err());
    // A file moved into another account's history does not decrypt there,
    // even under the same key.
    let target = b.entry(&kept.id).path().to_path_buf();
    local_store::create_private_dir(target.parent().unwrap()).unwrap();
    local_store::write_test_fixture(
      &target,
      fs::read(a.entry(&kept.id).path()).unwrap(),
    )
    .unwrap();
    assert!(ids(&mut b, NOW).is_empty());
    assert!(!target.exists());
    assert_eq!(ids(&mut a, NOW), vec![kept.id]);
    fs::remove_dir_all(directory).unwrap();
  }

  #[test]
  fn a_damaged_index_is_rebuilt_and_a_damaged_transcript_deleted() {
    let directory = temp_directory();
    let mut vault = disk(&directory, "a");
    let a = put(&mut vault, transcript("a.wav", "a"), NOW);
    let b = put(&mut vault, transcript("b.wav", "b"), NOW + 1);
    History::open(&mut vault, NOW)
      .unwrap()
      .set_retention(90, NOW)
      .unwrap();
    local_store::write_test_fixture(directory.join(INDEX_FILE), b"{not an envelope")
      .unwrap();
    assert_eq!(ids(&mut vault, NOW + 2), vec![b.id.clone(), a.id.clone()]);

    local_store::write_test_fixture(vault.entry(&a.id).path(), b"damaged").unwrap();
    let mut history = History::open(&mut vault, NOW + 2).unwrap();
    // The index still names it until it is read.
    assert_eq!(history.get(&a.id), Err(NOT_FOUND.to_string()));
    assert_eq!(history.list().len(), 1);
    assert!(!vault.entry(&a.id).path().exists());

    // A transcript written before its index was cut short is listed again;
    // a damaged one found that way is deleted.
    let orphan = Entry {
      id: uuid::Uuid::new_v4().to_string(),
      created_at: NOW + 3,
      revision: 0,
      transcript: transcript("orphan.wav", "o"),
    };
    vault.save_entry(&orphan).unwrap();
    let damaged = uuid::Uuid::new_v4().to_string();
    local_store::write_test_fixture(vault.entry(&damaged).path(), b"damaged").unwrap();
    assert_eq!(ids(&mut vault, NOW + 4), vec![orphan.id, b.id]);
    assert!(!vault.entry(&damaged).path().exists());

    // A damaged settings file falls back to the default.
    local_store::write_test_fixture(directory.join(SETTINGS_FILE), b"damaged").unwrap();
    assert_eq!(
      History::open(&mut vault, NOW).unwrap().retention(),
      Retention {
        days: DEFAULT_RETENTION_DAYS
      }
    );
    fs::remove_dir_all(directory).unwrap();
  }

  #[test]
  fn a_wrong_key_reads_nothing() {
    let directory = temp_directory();
    let mut vault = disk(&directory, "a");
    put(&mut vault, transcript("a.wav", "a"), NOW);
    let mut wrong = DiskVault {
      key: [8; 32],
      ..disk(&directory, "a")
    };
    // The index cannot be read; its transcripts cannot either and go.
    assert!(ids(&mut wrong, NOW).is_empty());
    fs::remove_dir_all(directory).unwrap();
  }

  #[test]
  fn erasing_an_account_finishes_even_after_an_interruption() {
    let root = temp_directory();
    let directory = root.join("a");
    let mut vault = disk(&directory, "a");
    put(&mut vault, transcript("a.wav", "a"), NOW);
    // Interrupted: the marker is written, nothing else happened.
    local_store::write_test_fixture(directory.join(ERASE_MARKER), b"").unwrap();
    let mut keys = 0;
    finish_erasure(&directory, || {
      keys += 1;
      Ok(())
    })
    .unwrap();
    assert_eq!(keys, 1);
    assert!(!directory.exists());

    let mut vault = disk(&directory, "a");
    put(&mut vault, transcript("a.wav", "a"), NOW);
    // A key that cannot be removed does not keep the transcripts.
    erase_directory(&directory, || Err("keychain unavailable".to_string())).unwrap();
    assert!(!directory.exists());
    assert!(erase_directory(&directory, || Ok(())).is_ok());
    fs::remove_dir(root).unwrap();
  }

  /// A keychain that holds the test key once `available`, and none before.
  #[derive(Default)]
  struct TestKeys {
    available: std::cell::Cell<bool>,
  }

  impl HistoryKeys for TestKeys {
    fn resolve(&self, _namespace: &str, data_exists: bool) -> StoreKey {
      if self.available.get() {
        StoreKey::Key([7; 32])
      } else if data_exists {
        StoreKey::DeletionOnly
      } else {
        StoreKey::MemoryOnly
      }
    }

    fn delete(&self, _namespace: &str) -> Result<(), String> {
      Ok(())
    }
  }

  /// A vault whose listing fails, or that stops writing the index once a
  /// transcript is written: a process cut short at that point.
  struct Faulty<'v> {
    inner: &'v mut dyn Vault,
    listing_fails: bool,
    stops_after_entry: bool,
    entry_written: bool,
  }

  impl Vault for Faulty<'_> {
    fn load_settings(&self) -> Result<Option<Settings>, EncryptedReadError> {
      self.inner.load_settings()
    }

    fn save_settings(&mut self, settings: &Settings) -> Result<(), String> {
      self.inner.save_settings(settings)
    }

    fn load_index(&self) -> Result<Option<Index>, EncryptedReadError> {
      self.inner.load_index()
    }

    fn save_index(&mut self, index: &Index) -> Result<(), String> {
      if self.stops_after_entry && self.entry_written {
        return Err("stopped".to_string());
      }
      self.inner.save_index(index)
    }

    fn load_entry(&self, id: &str) -> Result<Option<Entry>, EncryptedReadError> {
      self.inner.load_entry(id)
    }

    fn save_entry(&mut self, entry: &Entry) -> Result<(), String> {
      self.entry_written = true;
      self.inner.save_entry(entry)
    }

    fn remove_entry(&mut self, id: &str) -> Result<(), String> {
      self.inner.remove_entry(id)
    }

    fn entry_ids(&self) -> Result<Vec<String>, String> {
      if self.listing_fails {
        return Err("listing failed".to_string());
      }
      self.inner.entry_ids()
    }
  }

  #[test]
  fn a_request_queued_before_disconnect_never_writes_the_history_back() {
    let root = temp_directory();
    let keys = TestKeys::default();
    keys.available.set(true);
    let storage = Storage::Disk {
      root: &root,
      keys: &keys,
    };
    let state = TranscribeHistoryState::default();
    let namespace = "a".repeat(64);
    let bound_at = 4;
    state
      .with_history(storage, &namespace, bound_at, NOW, |history| {
        history.put(new(transcript("a.wav", "a")), NOW)
      })
      .unwrap()
      .unwrap();
    // Disconnect erases the history while a put bound to the account still
    // waits for the store's lock; that put then runs.
    state
      .erase_disconnected(storage, &namespace, bound_at)
      .unwrap();
    let stale = state.with_history(storage, &namespace, bound_at, NOW, |history| {
      history.put(new(transcript("b.wav", "b")), NOW)
    });
    assert_eq!(stale, Err(NO_ACCOUNT.to_string()));
    assert!(!root.join(&namespace).exists());
    // The retention sweep never brings an erased history back either.
    state.sweep(storage, NOW);
    assert!(!root.join(&namespace).exists());

    // Linked again, the account is bound at a later generation.
    state
      .with_history(storage, &namespace, bound_at + 1, NOW, |history| {
        history.put(new(transcript("c.wav", "c")), NOW)
      })
      .unwrap()
      .unwrap();
    assert!(root.join(&namespace).exists());
    fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn a_first_write_waits_for_disconnect_without_needing_a_disk_slot() {
    let root = temp_directory();
    let state = TranscribeHistoryState::default();
    let owner = "a".repeat(64);
    let guard = prepare_at(&state, &owner, &root, true).unwrap();
    let write = || state.with_history(Storage::Memory, &owner, 1, NOW, |_| Ok(()));
    assert_eq!(write(), Err(LOCKED.to_owned()));
    assert!(!root.join(&owner).with_extension(RESERVED).exists());
    drop(guard);
    write().unwrap();
  }

  #[test]
  fn interrupted_disconnect_retries_only_the_named_learned_file_without_transcripts() {
    let data = temp_directory();
    local_store::create_private_dir(&data).unwrap();
    let root = data.join(DIRECTORY);
    let owner = "a".repeat(64);
    let learned = crate::dictation_learned::disconnect_file(&data, &owner);
    let other = crate::dictation_learned::disconnect_file(&data, &"b".repeat(64));
    local_store::write_test_fixture(&other, b"other").unwrap();
    local_store::create_private_dir(&learned).unwrap();
    let state = TranscribeHistoryState::default();
    drop(prepare_at(&state, &owner, &root, false).unwrap());
    assert!(settle_pending(&root, || Ok(None)).is_err());
    assert!(root.join(&owner).with_extension(DISCONNECT).exists());
    fs::remove_dir(&learned).unwrap();
    local_store::write_test_fixture(&learned, b"retry").unwrap();
    settle_pending(&root, || Ok(None)).unwrap();
    assert!(!learned.exists());
    assert_eq!(fs::read(other).unwrap(), b"other");
    fs::remove_dir_all(data).unwrap();
  }

  #[test]
  fn interrupted_disconnect_checks_proof_before_releasing_pending_deletion() {
    let root = temp_directory();
    local_store::create_private_dir(&root).unwrap();
    let owner = "a".repeat(64);
    let directory = root.join(&owner);
    prepare(&directory, reserve_slot).unwrap();
    let resume = |proof: Result<bool, String>| {
      settle_pending(&root, || {
        linked_history_owner(Some(owner.clone()), || proof.clone())
      })
    };
    assert!(resume(Err("locked".to_owned())).is_err());
    assert!(directory.with_extension(DISCONNECT).exists());
    resume(Ok(true)).unwrap();
    assert!(!pending_erase(&directory).unwrap());
    prepare(&directory, reserve_slot).unwrap();
    resume(Ok(false)).unwrap();
    assert!(pending_erase(&directory).unwrap());
    fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn disconnect_can_use_reserved_space_and_can_be_retried_after_a_full_disk() {
    let root = temp_directory();
    local_store::create_private_dir(&root).unwrap();
    let owner = "a".repeat(64);
    let directory = root.join(&owner);
    let full =
      |_: &Path| Err(cleanup_unavailable(std::io::ErrorKind::StorageFull.into()));
    assert_eq!(
      prepare(&directory, full).unwrap_err(),
      "disconnect_storage_full"
    );
    assert_eq!(
      cleanup_unavailable(std::io::ErrorKind::PermissionDenied.into()),
      LOCKED
    );
    assert!(!pending_erase(&directory).unwrap());
    assert!(!directory.with_extension(DISCONNECT).exists());
    prepare(&directory, reserve_slot).unwrap();
    // Revocation did not complete. On restart the account is still linked.
    settle_pending(&root, || Ok(Some(owner.clone()))).unwrap();
    assert!(!pending_erase(&directory).unwrap());
    prepare(&directory, full).unwrap();
    // Revocation completed before the exit. A different account is linked.
    settle_pending(&root, || Ok(Some("b".repeat(64)))).unwrap();
    assert!(pending_erase(&directory).unwrap());
    fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn a_failed_directory_read_still_collects_other_pending_accounts() {
    let root = temp_directory();
    let owner = "a".repeat(64);
    let next = "b".repeat(64);
    local_store::create_private_dir(&root.join(&next)).unwrap();
    local_store::write_test_fixture(root.join(format!("{owner}.erase")), b"").unwrap();
    local_store::write_test_fixture(root.join(&next).join(ERASE_MARKER), b"").unwrap();
    local_store::write_test_fixture(root.join("unrelated.erase"), b"").unwrap();
    let blocked = Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
    let entries = std::iter::once(blocked).chain(fs::read_dir(&root).unwrap());
    let mut pending = HashSet::new();
    assert!(remember_pending(&mut pending, entries).is_err());
    assert_eq!(pending, HashSet::from([owner, next]));
    fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn startup_retries_an_erasure_even_if_the_account_directory_was_unavailable() {
    let root = temp_directory();
    let keys = TestKeys::default();
    let storage = Storage::Disk {
      root: &root,
      keys: &keys,
    };
    let owner = "a".repeat(64);
    let other = "b".repeat(64);
    let directory = root.join(&owner);
    local_store::create_private_dir(&root).unwrap();
    // Model an inaccessible account directory. The history's own marker
    // cannot be created there before the application exits.
    local_store::write_test_fixture(&directory, b"busy").unwrap();
    let state = TranscribeHistoryState::default();
    assert!(state.erase_disconnected(storage, &owner, 1).is_err());
    drop(state);
    fs::remove_file(&directory).unwrap();
    let mut previous = disk(&directory, &owner);
    put(&mut previous, transcript("a.wav", "a"), NOW);
    let mut active = disk(&root.join(&other), &other);
    let kept = put(&mut active, transcript("b.wav", "b"), NOW);
    let restarted = TranscribeHistoryState::default();
    restarted.sweep(storage, NOW);
    assert!(!directory.try_exists().unwrap());
    assert!(!directory.with_extension(ERASE_MARKER).try_exists().unwrap());
    let reopened = disk(&root.join(&other), &other);
    assert_eq!(
      reopened.load_entry(&kept.id).unwrap().unwrap().transcript,
      transcript("b.wav", "b")
    );
    fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn a_history_left_behind_is_erased_on_the_next_try() {
    let root = temp_directory();
    let keys = TestKeys::default();
    let storage = Storage::Disk {
      root: &root,
      keys: &keys,
    };
    let state = TranscribeHistoryState::default();
    let namespace = "a".repeat(64);
    let directory = root.join(&namespace);
    // A file in the directory's place refuses the erasure's marker.
    local_store::create_private_dir(&root).unwrap();
    local_store::write_test_fixture(&directory, b"").unwrap();
    assert!(state.erase_disconnected(storage, &namespace, 1).is_err());
    assert!(state.erase_left(storage).is_err());

    fs::remove_file(&directory).unwrap();
    local_store::create_private_dir(&directory).unwrap();
    assert_eq!(state.erase_left(storage), Ok(()));
    assert!(!directory.exists());

    // Nothing is left to erase: a history made since stays.
    local_store::create_private_dir(&directory).unwrap();
    assert_eq!(state.erase_left(storage), Ok(()));
    assert!(directory.exists());
    fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn a_listing_that_fails_partway_never_rewrites_the_index() {
    let directory = temp_directory();
    let mut vault = disk(&directory, "a");
    put(&mut vault, transcript("a.wav", "a"), NOW);
    put(&mut vault, transcript("b.wav", "b"), NOW + 1);
    let index = fs::read(directory.join(INDEX_FILE)).unwrap();

    let files = vec![
      Ok(directory.join("x.json")),
      Err(std::io::Error::other("device gone")),
    ];
    assert!(stored_entry_ids(files.into_iter()).is_err());

    let mut faulty = Faulty {
      inner: &mut vault,
      listing_fails: true,
      stops_after_entry: false,
      entry_written: false,
    };
    assert!(History::open(&mut faulty, NOW + 2).is_err());
    assert_eq!(fs::read(directory.join(INDEX_FILE)).unwrap(), index);
    assert_eq!(ids(&mut vault, NOW + 2).len(), 2);
    fs::remove_dir_all(directory).unwrap();
  }

  #[test]
  fn a_key_the_keychain_gives_later_keeps_what_memory_held() {
    let root = temp_directory();
    let keys = TestKeys::default();
    let storage = Storage::Disk {
      root: &root,
      keys: &keys,
    };
    let state = TranscribeHistoryState::default();
    let namespace = "b".repeat(64);
    let kept = state
      .with_history(storage, &namespace, 1, NOW, |history| {
        history.set_retention(7, NOW)?;
        history.put(new(transcript("a.wav", "a")), NOW)
      })
      .unwrap()
      .unwrap();
    assert!(!root.join(&namespace).exists());

    keys.available.set(true);
    let view = state
      .with_history(storage, &namespace, 1, NOW + 1, |history| {
        history.get(&kept.id)
      })
      .unwrap();
    assert_eq!(view.expires_at, NOW + 7 * DAY_MS);
    let mut on_disk = disk(&root.join(&namespace), &namespace);
    assert_eq!(ids(&mut on_disk, NOW + 2), vec![kept.id]);
    assert_eq!(
      History::open(&mut on_disk, NOW + 2).unwrap().retention(),
      Retention { days: 7 }
    );

    // A choice to keep nothing survives the move; no transcript does.
    let namespace = "c".repeat(64);
    keys.available.set(false);
    state
      .with_history(storage, &namespace, 1, NOW, |history| {
        history.put(new(transcript("a.wav", "a")), NOW)?;
        history.set_retention(0, NOW)
      })
      .unwrap();
    keys.available.set(true);
    assert_eq!(
      state
        .with_history(storage, &namespace, 1, NOW, |history| Ok(
          history.retention()
        ))
        .unwrap(),
      Retention { days: 0 }
    );
    let mut on_disk = disk(&root.join(&namespace), &namespace);
    assert!(ids(&mut on_disk, NOW).is_empty());
    assert_eq!(
      on_disk.load_settings().unwrap(),
      Some(Settings { retention_days: 0 })
    );
    fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn an_update_cut_short_before_the_index_is_repaired_from_the_transcript() {
    let directory = temp_directory();
    let mut vault = disk(&directory, "a");
    let first = put(&mut vault, transcript("memo.mp3", "Dobrý den."), NOW);
    let mut cleaned = transcript("memo.mp3", "Dobrý den.");
    cleaned.cleaned = Some(Cleaned {
      markdown: "# Memo\n\nDobrý den.".to_string(),
      instructions: Vec::new(),
      edited: None,
      parts: Vec::new(),
    });
    // The process stops after the transcript is written, before the index
    // catches up.
    let mut faulty = Faulty {
      inner: &mut vault,
      listing_fails: false,
      stops_after_entry: true,
      entry_written: false,
    };
    let request = PutRequest {
      id: first.id.clone(),
      revision: Some(first.revision),
      transcript: cleaned.clone(),
    };
    let update = History::open(&mut faulty, NOW + 1)
      .unwrap()
      .put(request.clone(), NOW + 1);
    assert!(update.is_err());
    assert_eq!(
      History::open(&mut vault, NOW + 2)
        .unwrap()
        .get(&first.id)
        .unwrap()
        .entry
        .transcript,
      cleaned
    );

    let history = History::open(&mut vault, NOW + 2).unwrap();
    let list = history.list();
    assert_eq!(list.len(), 1);
    assert!(list[0].cleaned);
    assert!(history.index.updating.is_empty());
    let bytes = history.index.entries[0].bytes;
    drop(history);
    assert_eq!(
      bytes,
      Summary::of(&vault.load_entry(&first.id).unwrap().unwrap()).bytes
    );
    // The window, never told the update landed, sends it again: it is
    // answered with the revision it reached, not refused.
    let again = History::open(&mut vault, NOW + 3)
      .unwrap()
      .put(request, NOW + 3)
      .unwrap()
      .unwrap();
    assert_eq!(again.revision, first.revision + 1);
    fs::remove_dir_all(directory).unwrap();
  }

  #[test]
  fn the_window_sends_camel_case_and_ids_stay_out_of_paths() {
    let request: PutRequest = serde_json::from_value(serde_json::json!({
      "id": "0198d1a4-5b2e-7c3f-8a1d-6e5f4a3b2c1d",
      "fileName": "memo.m4a",
      "format": "m4a",
      "durationMs": 1000,
      "model": "thisComputer",
      "matter": { "id": "m_1", "name": "Matter" },
      "paragraphs": [{ "startMs": 0, "text": "Hi" }],
      "cleaned": { "markdown": "Hi", "instructions": [], "edited": "Hello" },
      "savedToMatter": null,
      "outcome": "failed",
      "failure": "tooLong"
    }))
    .unwrap();
    assert_eq!(request.id, "0198d1a4-5b2e-7c3f-8a1d-6e5f4a3b2c1d");
    assert_eq!(request.revision, None);
    assert_eq!(
      request
        .transcript
        .cleaned
        .and_then(|cleaned| cleaned.edited),
      Some("Hello".to_string())
    );
    assert_eq!(request.transcript.failure, Some(Failure::TooLong));
    assert!(parse_id("../x").is_err());
    assert!(is_namespace(&"a".repeat(64)));
    assert!(!is_namespace("../a"));
  }
  #[test]
  fn a_snippet_shows_the_match_where_lowercase_grows_the_text() {
    // `İ` lowercases to two characters: 200 of them would push a match found
    // in the lowered text 200 characters past the original's.
    let text = format!("{}lease renewal{}", "İ".repeat(200), "x".repeat(300));
    let snippet = find_snippet(&text, "lease renewal").expect("match");
    assert!(snippet.contains("lease renewal"), "{snippet}");
    assert!(snippet.starts_with("..."));
    // A word-final capital sigma still matches a query typed with `σ` or `ς`.
    assert!(find_snippet("ΟΔΟΣ", "οδοσ").is_some());
    assert!(find_snippet("οδος", "ΟΔΟΣ".to_lowercase().as_str()).is_some());
    assert!(find_snippet("anything", "").is_none());
  }
}
