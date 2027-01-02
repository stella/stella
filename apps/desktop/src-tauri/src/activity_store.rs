//! Encrypted activity storage: one file per local day plus the settings and
//! the member's matter learning.
//!
//! Each day is its own envelope, bound to its date through the associated
//! data, so a flush rewrites one small file and retention deletes whole
//! files. Layout under the store root:
//!
//! - `settings.json.enc`
//! - `matter-learning.json.enc`: rules and weights learned from the
//!   member's own confirmations; deleted with the history it came from
//! - `outages.json.enc`: the stretches the member wanted recorded and
//!   Activity could not record; written while Activity cannot record, and
//!   kept and deleted with the days they fall on
//! - `days/YYYY-MM-DD.json.enc`
//! - `days/YYYY-MM-DD.compat.json.enc`: sidecar written while the primary
//!   day file belongs to a newer release; merged back once readable again

use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use std::{
  collections::{BTreeMap, BTreeSet},
  fs,
  path::{Path, PathBuf},
  sync::{Mutex, PoisonError},
};

use crate::activity::{
  ActivityDeletionError, ActivityDeletionOutcome, ActivityDeletionRecovery,
  ActivityDraftedEntry, ActivityGap, ActivityManualAssignment,
  ActivityOtherHistoryRecovery, ActivityPendingBatch, ActivitySegment,
  ActivitySettings, NewerFormatDay, format_date, parse_date,
};
use crate::activity_capture::CaptureOutage;
use crate::activity_matter_learning::StoredMatterLearning;
use crate::detail_scrub::SCRUB_VERSION;
use crate::keychain::{self, LocalDataKey, LocalDataKeyLookup};
use crate::local_store::{EncryptedJsonFile, EncryptedReadError, create_private_dir};

const LABEL: &str = "activity";
const SETTINGS_FILE_NAME: &str = "settings.json.enc";
const MATTER_LEARNING_FILE_NAME: &str = "matter-learning.json.enc";
const OUTAGES_FILE_NAME: &str = "outages.json.enc";
const DAYS_DIR_NAME: &str = "days";
const DAY_FILE_SUFFIX: &str = ".json.enc";
const DAY_COMPAT_FILE_SUFFIX: &str = ".compat.json.enc";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DayEntryKind {
  Primary(NaiveDate),
  Compat(NaiveDate),
  Other,
}

fn parse_day_entry_name(name: &std::ffi::OsStr) -> DayEntryKind {
  let Some(name) = name.to_str() else {
    return DayEntryKind::Other;
  };
  if let Some(stem) = name.strip_suffix(DAY_COMPAT_FILE_SUFFIX)
    && let Ok(parsed) = parse_date(stem)
    && format_date(parsed) == stem
  {
    return DayEntryKind::Compat(parsed);
  }
  if let Some(stem) = name.strip_suffix(DAY_FILE_SUFFIX)
    && let Ok(parsed) = parse_date(stem)
    && format_date(parsed) == stem
  {
    return DayEntryKind::Primary(parsed);
  }
  DayEntryKind::Other
}

/// Subtracts sorted, merged `covered` half-open intervals `[start, end)` from
/// `[start, end)`, returning the uncovered pieces in chronological order.
fn subtract_intervals(
  mut start: DateTime<Utc>,
  end: DateTime<Utc>,
  covered: &[(DateTime<Utc>, DateTime<Utc>)],
) -> Vec<(DateTime<Utc>, DateTime<Utc>)> {
  if end <= start {
    return Vec::new();
  }
  let mut remaining = Vec::new();
  for &(cov_start, cov_end) in covered {
    if cov_end <= start {
      continue;
    }
    if cov_start >= end {
      break;
    }
    if cov_start > start {
      remaining.push((start, cov_start));
    }
    start = start.max(cov_end);
    if start >= end {
      break;
    }
  }
  if start < end {
    remaining.push((start, end));
  }
  remaining
}

/// Computes the sorted, non-overlapping union of `intervals`.
fn union_intervals(
  mut intervals: Vec<(DateTime<Utc>, DateTime<Utc>)>,
) -> Vec<(DateTime<Utc>, DateTime<Utc>)> {
  intervals.retain(|(start, end)| end > start);
  intervals.sort_by_key(|(start, end)| (*start, *end));
  let mut merged: Vec<(DateTime<Utc>, DateTime<Utc>)> = Vec::new();
  for (start, end) in intervals {
    if let Some((_, last_end)) = merged.last_mut()
      && start <= *last_end
    {
      *last_end = (*last_end).max(end);
    } else {
      merged.push((start, end));
    }
  }
  merged
}

fn merge_by_interval<T: Clone>(
  primary: Vec<T>,
  sidecar: Vec<T>,
  extra_covered: &[(DateTime<Utc>, DateTime<Utc>)],
  bounds: impl Fn(&T) -> (DateTime<Utc>, DateTime<Utc>),
  piece: impl Fn(&T, DateTime<Utc>, DateTime<Utc>) -> Option<T>,
) -> Vec<T> {
  let covered = union_intervals(
    primary
      .iter()
      .map(&bounds)
      .chain(extra_covered.iter().copied())
      .collect(),
  );
  let mut sidecar_ordered = sidecar;
  sidecar_ordered.sort_by_key(&bounds);
  let mut combined = primary;
  let mut sidecar_through = DateTime::<Utc>::MIN_UTC;
  for item in sidecar_ordered {
    let (raw_start, end) = bounds(&item);
    let start = raw_start.max(sidecar_through);
    if end <= start {
      continue;
    }
    for (piece_start, piece_end) in subtract_intervals(start, end, &covered) {
      combined.extend(piece(&item, piece_start, piece_end));
    }
    sidecar_through = end;
  }
  combined.sort_by_key(&bounds);
  combined
}

/// Merges `sidecar` segments into `primary` by interval so every recorded
/// instant appears at most once and nothing is lost. `primary` wins on
/// overlapping intervals, making repeated merges after an interrupted write
/// idempotent.
pub(crate) fn merge_segments(
  primary: Vec<ActivitySegment>,
  sidecar: Vec<ActivitySegment>,
) -> Vec<ActivitySegment> {
  merge_by_interval(
    primary,
    sidecar,
    &[],
    |segment| (segment.start, segment.end),
    |segment, start, end| {
      Some(ActivitySegment {
        start,
        end,
        ..segment.clone()
      })
    },
  )
}

/// What is left of `gap` between `start` and `end`. A gap the merge did not
/// touch stays as its release kept it; a shortened one follows the usual
/// length limits.
fn gap_piece(
  gap: &ActivityGap,
  start: DateTime<Utc>,
  end: DateTime<Utc>,
) -> Option<ActivityGap> {
  let piece = ActivityGap { start, end, ..*gap };
  (piece == *gap || piece.kept()).then_some(piece)
}

/// Merges `sidecar` gaps into `primary` by interval. All merged segments are
/// subtracted from both, so no gap overlaps recorded time. `primary` is cut
/// before the sidecar gaps are laid beside it, so merging again after an
/// interrupted write gives the same gaps.
pub(crate) fn merge_gaps(
  primary: Vec<ActivityGap>,
  sidecar: Vec<ActivityGap>,
  merged_segments: &[ActivitySegment],
) -> Vec<ActivityGap> {
  let segment_intervals: Vec<_> = merged_segments
    .iter()
    .map(|segment| (segment.start, segment.end))
    .collect();
  let recorded = union_intervals(segment_intervals);
  let primary = primary
    .iter()
    .flat_map(|gap| {
      subtract_intervals(gap.start, gap.end, &recorded)
        .into_iter()
        .filter_map(|(start, end)| gap_piece(gap, start, end))
    })
    .collect();
  merge_by_interval(
    primary,
    sidecar,
    &recorded,
    |gap| (gap.start, gap.end),
    gap_piece,
  )
}

/// Outage lists are read, changed and written whole, one writer at a time.
static OUTAGE_WRITES: Mutex<()> = Mutex::new(());
/// Watchers can snapshot the deletion generation even while a writer is in
/// I/O. Deletions update it under OUTAGE_WRITES before releasing that lock.
static OUTAGE_DELETIONS: Mutex<BTreeMap<PathBuf, u64>> = Mutex::new(BTreeMap::new());

fn mark_outages_deleted(root: &Path) {
  let mut versions = OUTAGE_DELETIONS
    .lock()
    .unwrap_or_else(PoisonError::into_inner);
  let generation = versions.entry(root.to_path_buf()).or_default();
  *generation = generation.wrapping_add(1);
  drop(versions);
}

#[derive(Serialize, Deserialize)]
// Keep the original format until a refusal closes a batch. Older readers
// reject the new shape as incompatible rather than silently dropping it.
#[serde(untagged)]
enum StoredBatches {
  Open(ActivityPendingBatch),
  WithClosed {
    open: Option<ActivityPendingBatch>,
    closed: Vec<ActivityPendingBatch>,
  },
}

impl StoredBatches {
  fn split(self) -> (Option<ActivityPendingBatch>, Vec<ActivityPendingBatch>) {
    match self {
      Self::Open(batch) => (Some(batch), vec![]),
      Self::WithClosed { open, closed } => (open, closed),
    }
  }

  fn open(&self) -> Option<&ActivityPendingBatch> {
    match self {
      Self::Open(batch) => Some(batch),
      Self::WithClosed { open, .. } => open.as_ref(),
    }
  }
}

/// Every day as an app's deletion finds it.
pub struct AppDeletionDays {
  pub readable: Vec<AppDeletionDay>,
  /// Days the deletion cannot finish, by what they wait for.
  pub newer_format: BTreeMap<NaiveDate, NewerFormatDay>,
}

pub struct AppDeletionDay {
  pub date: NaiveDate,
  pub segments: Vec<ActivitySegment>,
  pub skipped: Vec<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActivityDayFile {
  segments: Vec<ActivitySegment>,
  #[serde(default)]
  drafted_entries: Vec<ActivityDraftedEntry>,
  #[serde(default)]
  manual_assignments: Vec<ActivityManualAssignment>,
  /// The review rows the member skipped, by their suggestion ids.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  skipped: Vec<String>,
  #[serde(default)]
  pending_batch: Option<StoredBatches>,
  /// Files written before gaps were kept have none.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  gaps: Vec<ActivityGap>,
  /// The scrub detectors the segments passed (`activity_scrub`); files
  /// written before scrubbing have 0.
  #[serde(default)]
  scrub_version: u32,
  #[serde(flatten)]
  extra: BTreeMap<String, serde_json::Value>,
}

impl ActivityDayFile {
  fn empty() -> Self {
    Self {
      segments: Vec::new(),
      drafted_entries: Vec::new(),
      manual_assignments: Vec::new(),
      skipped: Vec::new(),
      pending_batch: None,
      gaps: Vec::new(),
      scrub_version: SCRUB_VERSION,
      extra: BTreeMap::new(),
    }
  }

  fn is_empty(&self) -> bool {
    self.segments.is_empty()
      && self.drafted_entries.is_empty()
      && self.manual_assignments.is_empty()
      && self.skipped.is_empty()
      && self.pending_batch.is_none()
      && self.gaps.is_empty()
      && self.extra.is_empty()
  }

  /// Scrubs segments kept before the current detectors. Only segments hold
  /// titles and documents; assignments, drafted entries and the pending
  /// batch name stretches by time and stay exactly as they are.
  fn bring_current(&mut self) {
    if self.scrub_version < SCRUB_VERSION {
      self.segments =
        crate::activity_scrub::scrubbed_segments(std::mem::take(&mut self.segments));
      self.scrub_version = SCRUB_VERSION;
    }
  }
}

/// A day file holding the given records and a pending batch, as stored,
/// for the Activity data map (`activity_data_map.rs`).
#[cfg(test)]
pub(crate) fn day_file_data_map_samples(
  segments: Vec<ActivitySegment>,
  gaps: Vec<ActivityGap>,
  manual_assignments: Vec<ActivityManualAssignment>,
  drafted_entries: Vec<ActivityDraftedEntry>,
) -> Vec<serde_json::Value> {
  let mut day = ActivityDayFile {
    segments,
    drafted_entries,
    manual_assignments,
    skipped: vec!["matter-1".into()],
    pending_batch: Some(StoredBatches::Open(ActivityPendingBatch {
      idempotency_key: "batch".into(),
      entries: serde_json::Value::Array(Vec::new()),
      ranges: vec![vec![crate::activity::ActivityRange {
        start: "2026-01-01T00:00:00Z".into(),
        end: "2026-01-01T00:01:00Z".into(),
      }]],
    })),
    gaps,
    scrub_version: SCRUB_VERSION,
    extra: BTreeMap::new(),
  };
  let original = serde_json::to_value(&day).expect("a day file serializes");
  let batch = day.pending_batch.take().unwrap().split().0.unwrap();
  day.pending_batch = Some(StoredBatches::WithClosed {
    open: Some(batch.clone()),
    closed: vec![batch],
  });
  vec![original, serde_json::to_value(day).unwrap()]
}

enum PendingMutation<'a> {
  Preserve,
  Reserve(&'a ActivityPendingBatch),
  Cancel(&'a str),
  Close(&'a str),
  Dismiss(&'a str),
  Finish(&'a [ActivityDraftedEntry]),
}

#[derive(Clone)]
pub struct ActivityStore {
  key: [u8; 32],
  root: PathBuf,
}

enum InactiveAccountKey {
  Found(ActivityStore),
  Missing(PathBuf),
}

struct OtherAccountHistoryFiles {
  day_count: usize,
  paths: Vec<PathBuf>,
}

#[derive(Clone, Copy)]
enum ActivityRecoveryFile {
  Settings,
  MatterLearning,
  Outages,
  Day(NaiveDate),
  DayCompat(NaiveDate),
}

impl ActivityStore {
  pub fn new(key: [u8; 32], root: PathBuf) -> Self {
    Self { key, root }
  }

  pub fn root(&self) -> &Path {
    &self.root
  }

  /// Local dates can change between sessions; the recording boundary belongs
  /// to the account's entire retained history, not its current local day.
  /// A single day file written by a newer release stays day-scoped: its
  /// sidecar (if any) contributes to the recording boundary instead.
  pub fn recorded_until(
    &self,
    earliest: NaiveDate,
  ) -> Result<Option<DateTime<Utc>>, EncryptedReadError> {
    let mut latest = None;
    let mut failure = None;
    let record_failure = |failure: &mut Option<EncryptedReadError>,
                          error: EncryptedReadError| {
      let priority = |error: &EncryptedReadError| match error {
        EncryptedReadError::Incompatible(_) => 3,
        EncryptedReadError::Unavailable(_) => 2,
        EncryptedReadError::Unreadable(_) => 1,
      };
      if failure
        .as_ref()
        .is_none_or(|previous| priority(&error) > priority(previous))
      {
        *failure = Some(error);
      }
    };
    for date in self.day_dates().map_err(EncryptedReadError::Unavailable)? {
      let day = match self.load_day_file_for_read(date) {
        Ok(Some(day)) => day,
        Ok(None) => continue,
        Err(EncryptedReadError::Unreadable(_)) if date < earliest => continue,
        Err(error) => {
          record_failure(&mut failure, error);
          continue;
        }
      };
      // Kept gaps bound it too: nothing is recorded inside one.
      for end in day
        .segments
        .iter()
        .map(|segment| segment.end)
        .chain(day.gaps.iter().map(|gap| gap.end))
      {
        latest = Some(latest.map_or(end, |latest: DateTime<Utc>| latest.max(end)));
      }
    }
    match failure {
      Some(error) => Err(error),
      None => Ok(latest),
    }
  }

  /// Checks every file in the store root and `days/` (strict: used before
  /// whole-store deletion or missing-key recovery).
  pub(crate) fn check_root_envelope_compatibility(
    root: &Path,
  ) -> Result<(), EncryptedReadError> {
    Self::check_envelope_compatibility_scope(root, false)
  }

  /// Checks store-wide files (`settings`, `outages`, `matter-learning`, any
  /// unknown root files, and non-canonical or sidecar files in `days/`),
  /// leaving `Incompatible` primary day files (`days/YYYY-MM-DD.json.enc`)
  /// scoped to their own day.
  pub(crate) fn check_store_envelope_compatibility(
    root: &Path,
  ) -> Result<(), EncryptedReadError> {
    Self::check_envelope_compatibility_scope(root, true)
  }

  fn check_envelope_compatibility_scope(
    root: &Path,
    skip_incompatible_primary_days: bool,
  ) -> Result<(), EncryptedReadError> {
    let mut paths = Vec::new();
    match fs::read_dir(root) {
      Ok(entries) => {
        for entry in entries {
          let entry = entry.map_err(|error| {
            EncryptedReadError::Unavailable(format!(
              "activity files could not be listed: {error}"
            ))
          })?;
          if !entry
            .file_type()
            .map_err(|error| {
              EncryptedReadError::Unavailable(format!(
                "activity file type could not be read: {error}"
              ))
            })?
            .is_file()
          {
            continue;
          }
          if entry.file_name() != DAYS_DIR_NAME
            && entry
              .path()
              .extension()
              .is_none_or(|extension| extension != "tmp")
          {
            paths.push((entry.path(), false));
          }
        }
      }
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
      Err(error) => {
        return Err(EncryptedReadError::Unavailable(format!(
          "activity files could not be listed: {error}"
        )));
      }
    }
    paths.extend(
      Self::day_entries_root(root)
        .map_err(EncryptedReadError::Unavailable)?
        .into_iter()
        .filter(|(path, _)| path.extension().is_none_or(|extension| extension != "tmp"))
        .map(|(path, kind)| (path, matches!(kind, DayEntryKind::Primary(_)))),
    );
    let mut unavailable = None;
    for (path, is_primary_day) in paths {
      match crate::local_store::check_envelope_compatibility(&path, LABEL) {
        Ok(()) | Err(EncryptedReadError::Unreadable(_)) => {}
        Err(EncryptedReadError::Incompatible(_))
          if skip_incompatible_primary_days && is_primary_day => {}
        Err(error @ EncryptedReadError::Incompatible(_)) => return Err(error),
        Err(EncryptedReadError::Unavailable(message)) => unavailable = Some(message),
      }
    }
    match unavailable {
      Some(message) => Err(EncryptedReadError::Unavailable(message)),
      None => Ok(()),
    }
  }

  /// Whether anything encrypted under the store key exists. Leftover
  /// temporary files count: they were written under that key too.
  pub fn has_data(root: &Path) -> bool {
    fs::read_dir(root).is_ok_and(|mut entries| entries.next().is_some())
  }

  fn days_dir(&self) -> PathBuf {
    self.root.join(DAYS_DIR_NAME)
  }

  fn settings_file(&self) -> EncryptedJsonFile {
    EncryptedJsonFile::new(self.key, self.root.join(SETTINGS_FILE_NAME), LABEL)
      .with_associated_data("activity:settings")
  }

  fn matter_learning_file(&self) -> EncryptedJsonFile {
    EncryptedJsonFile::new(self.key, self.root.join(MATTER_LEARNING_FILE_NAME), LABEL)
      .with_associated_data("activity:matter-learning")
  }

  /// The learning, without anything learned from what is scrubbed now.
  pub fn load_matter_learning_checked(
    &self,
  ) -> Result<Option<StoredMatterLearning>, EncryptedReadError> {
    Ok(
      self
        .matter_learning_file()
        .load_checked::<StoredMatterLearning>()?
        .map(StoredMatterLearning::brought_current),
    )
  }

  pub fn save_matter_learning(
    &self,
    learning: &StoredMatterLearning,
  ) -> Result<(), String> {
    self.ensure_dirs()?;
    self.matter_learning_file().persist(learning)
  }

  fn outages_file(&self) -> EncryptedJsonFile {
    EncryptedJsonFile::new(self.key, self.root.join(OUTAGES_FILE_NAME), LABEL)
      .with_associated_data("activity:outages")
  }

  #[cfg(test)]
  pub(crate) fn outages_path(&self) -> PathBuf {
    self.outages_file().path().to_path_buf()
  }

  pub fn load_outages(&self) -> Result<Vec<CaptureOutage>, String> {
    Ok(self.outages_file().load()?.unwrap_or_default())
  }

  /// How many deletions have removed outage time from this store; read
  /// before an outage is first written and passed to [`Self::update_outages`].
  pub(crate) fn outage_deletions(&self) -> u64 {
    OUTAGE_DELETIONS
      .lock()
      .unwrap_or_else(PoisonError::into_inner)
      .get(&self.root)
      .copied()
      .unwrap_or_default()
  }

  /// Changes the outage list and writes it. Nothing is written, and the
  /// result is `false`, when a deletion removed outage time since
  /// `deletions` was read: what the caller holds may be in what it deleted.
  /// A list that cannot be read is never replaced.
  pub(crate) fn update_outages(
    &self,
    deletions: u64,
    change: impl FnOnce(&mut Vec<CaptureOutage>),
  ) -> Result<bool, String> {
    let writes = OUTAGE_WRITES.lock().unwrap_or_else(PoisonError::into_inner);
    if self.outage_deletions() != deletions {
      return Ok(false);
    }
    let mut outages = self.load_outages()?;
    change(&mut outages);
    self.ensure_dirs()?;
    self.outages_file().persist(&outages)?;
    drop(writes);
    Ok(true)
  }

  /// Removes the outage time inside `[start, end)`, splitting an outage that
  /// reaches past it.
  fn erase_outages(
    &self,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
  ) -> Result<(), EncryptedReadError> {
    let writes = OUTAGE_WRITES.lock().unwrap_or_else(PoisonError::into_inner);
    let Some(outages) = self.outages_file().load_checked::<Vec<CaptureOutage>>()?
    else {
      mark_outages_deleted(&self.root);
      return Ok(());
    };
    let kept = outages
      .iter()
      .flat_map(|outage| {
        let before = (outage.start < start).then_some(CaptureOutage {
          end: outage.end.min(start),
          ..*outage
        });
        let after =
          (outage.end > end || outage.start >= end).then_some(CaptureOutage {
            start: outage.start.max(end),
            ..*outage
          });
        before.into_iter().chain(after)
      })
      .collect::<Vec<_>>();
    // An open outage may hold time after everything written, inside `end`.
    let reaches_open = outages.iter().all(|outage| outage.end < end);
    if kept != outages {
      if kept.is_empty() {
        remove_file_if_present(self.outages_file().path())
          .map_err(EncryptedReadError::Unavailable)?;
      } else {
        self
          .outages_file()
          .persist(&kept)
          .map_err(EncryptedReadError::Unavailable)?;
      }
    }
    if kept != outages || reaches_open {
      mark_outages_deleted(&self.root);
    }
    drop(writes);
    Ok(())
  }

  fn day_file(&self, date: NaiveDate) -> EncryptedJsonFile {
    let date = format_date(date);
    EncryptedJsonFile::new(
      self.key,
      self.days_dir().join(format!("{date}{DAY_FILE_SUFFIX}")),
      LABEL,
    )
    .with_associated_data(format!("activity:day:{date}"))
  }

  fn day_compat_file(&self, date: NaiveDate) -> EncryptedJsonFile {
    let date = format_date(date);
    EncryptedJsonFile::new(
      self.key,
      self
        .days_dir()
        .join(format!("{date}{DAY_COMPAT_FILE_SUFFIX}")),
      LABEL,
    )
    .with_associated_data(format!("activity:day-compat:{date}"))
  }

  /// What a newer-format day waits for: an update while its primary file was
  /// written by a newer release (by envelope version or unknown payload
  /// shape), or a restart while its primary is readable and a sidecar waits
  /// for the startup merge. `None` is an ordinary day. A damaged
  /// (`Unreadable`) primary is never masked as newer-format.
  pub fn newer_format_day(
    &self,
    date: NaiveDate,
  ) -> Result<Option<NewerFormatDay>, EncryptedReadError> {
    match self.day_file(date).load_checked::<ActivityDayFile>() {
      Err(EncryptedReadError::Incompatible(_)) => Ok(Some(NewerFormatDay::Update)),
      Ok(_) => Ok(
        self
          .day_compat_file(date)
          .path()
          .exists()
          .then_some(NewerFormatDay::Restart),
      ),
      Err(error) => Err(error),
    }
  }

  pub fn is_newer_format_day(
    &self,
    date: NaiveDate,
  ) -> Result<bool, EncryptedReadError> {
    Ok(self.newer_format_day(date)?.is_some())
  }

  /// Merges the sidecar day file into the primary day file once the primary
  /// is readable again: writes the merged primary file first, then removes
  /// the sidecar. Returns `true` when a sidecar was merged and removed.
  pub(crate) fn merge_compat_day(
    &self,
    date: NaiveDate,
  ) -> Result<bool, EncryptedReadError> {
    self.merge_compat_day_with(date, |compat_path| {
      remove_file_if_present(compat_path).map_err(EncryptedReadError::Unavailable)
    })
  }

  fn merge_compat_day_with(
    &self,
    date: NaiveDate,
    remove_compat: impl FnOnce(&Path) -> Result<(), EncryptedReadError>,
  ) -> Result<bool, EncryptedReadError> {
    let compat_file = self.day_compat_file(date);
    let Some(mut compat) = compat_file.load_checked::<ActivityDayFile>()? else {
      return Ok(false);
    };
    let primary = self.day_file(date).load_checked::<ActivityDayFile>();
    // Nothing to add: the primary file is not written again. Beside one that
    // did not open, the sidecar stays: recording goes on in it.
    if compat.is_empty()
      && matches!(primary, Ok(_) | Err(EncryptedReadError::Incompatible(_)))
    {
      remove_compat(compat_file.path())?;
      return Ok(true);
    }
    let mut primary = match primary {
      Ok(Some(day)) => day,
      Ok(None) => ActivityDayFile::empty(),
      Err(EncryptedReadError::Incompatible(_)) => return Ok(false),
      Err(error) => return Err(error),
    };
    primary.bring_current();
    compat.bring_current();
    primary.segments = merge_segments(primary.segments, compat.segments);
    primary.gaps = merge_gaps(primary.gaps, compat.gaps, &primary.segments);
    if primary.is_empty() {
      remove_file_if_present(self.day_file(date).path())
        .map_err(EncryptedReadError::Unavailable)?;
    } else {
      self
        .ensure_dirs()
        .map_err(EncryptedReadError::Unavailable)?;
      self
        .day_file(date)
        .persist(&primary)
        .map_err(EncryptedReadError::Unavailable)?;
    }
    remove_compat(compat_file.path())?;
    Ok(true)
  }

  /// Merges every sidecar whose primary day file is now readable. Only called
  /// at startup (`install`); a failed merge is logged and deferred so the
  /// sidecar stays intact and recording continues.
  pub(crate) fn merge_readable_compat_days(&self) {
    let Ok(entries) = Self::day_entries_root(&self.root) else {
      tracing::warn!("activity sidecar listing deferred");
      return;
    };
    for (_, kind) in entries {
      let DayEntryKind::Compat(date) = kind else {
        continue;
      };
      if self.merge_compat_day(date).is_err() {
        tracing::warn!("activity sidecar merge deferred");
      }
    }
  }

  /// Reads the sidecar while one exists (never merging on read), or the
  /// primary day file otherwise.
  fn load_day_file_for_read(
    &self,
    date: NaiveDate,
  ) -> Result<Option<ActivityDayFile>, EncryptedReadError> {
    if self.day_compat_file(date).path().exists() {
      return self.day_compat_file(date).load_checked::<ActivityDayFile>();
    }
    match self.day_file(date).load_checked::<ActivityDayFile>() {
      Ok(day) => Ok(day),
      Err(EncryptedReadError::Incompatible(_)) => Ok(None),
      Err(error) => Err(error),
    }
  }

  fn ensure_dirs(&self) -> Result<(), String> {
    create_private_dir(&self.days_dir())
      .and_then(|()| create_private_dir(&self.root))
      .map_err(|error| format!("activity store directory failed: {error}"))
  }

  pub fn load_settings_checked(
    &self,
  ) -> Result<Option<ActivitySettings>, EncryptedReadError> {
    match fs::symlink_metadata(self.settings_file().path()) {
      Ok(metadata) if metadata.file_type().is_symlink() => {
        return Err(EncryptedReadError::Unavailable(
          "activity settings path is a symbolic link".into(),
        ));
      }
      Ok(_) => {}
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
      Err(error) => {
        return Err(EncryptedReadError::Unavailable(format!(
          "activity settings could not be inspected: {error}"
        )));
      }
    }
    self.settings_file().load_checked()
  }

  pub fn save_settings(&self, settings: &ActivitySettings) -> Result<(), String> {
    let saved = self
      .load_settings_checked()
      .map_err(|error| error.to_string())?;
    let mut settings = settings.clone();
    if let Some(saved) = saved {
      for (key, value) in saved.extra {
        settings.extra.entry(key).or_insert(value);
      }
    }
    self.ensure_dirs()?;
    self.settings_file().persist(&settings)
  }

  fn load_inactive_settings_checked(
    &self,
  ) -> Result<Option<ActivitySettings>, EncryptedReadError> {
    match fs::symlink_metadata(self.settings_file().path()) {
      Ok(metadata) if metadata.file_type().is_symlink() => Ok(None),
      Ok(_) => self.load_settings_checked(),
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
      Err(error) => Err(EncryptedReadError::Unavailable(format!(
        "activity settings could not be inspected: {error}"
      ))),
    }
  }

  pub fn load_day(&self, date: NaiveDate) -> Result<Vec<ActivitySegment>, String> {
    self
      .load_day_checked(date)
      .map_err(|error| error.to_string())
  }

  pub fn load_day_checked(
    &self,
    date: NaiveDate,
  ) -> Result<Vec<ActivitySegment>, EncryptedReadError> {
    Ok(
      self
        .load_day_file_for_read(date)?
        .map(|mut day| {
          day.bring_current();
          day.segments
        })
        .unwrap_or_default(),
    )
  }

  /// What an app's deletion needs of every day, read before it changes
  /// anything. Refuses while a readable day holds a pending batch or a day
  /// is damaged. A batch inside a newer release's file cannot be read and
  /// does not count: that file is never changed.
  pub fn load_days_for_app_deletion(
    &self,
  ) -> Result<AppDeletionDays, ActivityDeletionError> {
    let mut readable = Vec::new();
    let mut newer_format = BTreeMap::new();
    for date in self
      .day_dates()
      .map_err(ActivityDeletionError::Unavailable)?
    {
      // The primary is read even beside a sidecar: only it can hold a batch.
      match self.load_pending_checked(date) {
        Ok(Some(_)) => return Err(ActivityDeletionError::PendingBatch),
        Ok(None) | Err(EncryptedReadError::Incompatible(_)) => {}
        Err(error) => return Err(error.into()),
      }
      if let Some(waits_for) = self.newer_format_day(date)? {
        newer_format.insert(date, waits_for);
      }
      if let Some(mut day) = self.load_day_file_for_read(date)? {
        day.bring_current();
        readable.push(AppDeletionDay {
          date,
          segments: day.segments,
          skipped: day.skipped,
        });
      }
    }
    Ok(AppDeletionDays {
      readable,
      newer_format,
    })
  }

  /// An emptied sidecar goes, unless the main file has content it stood in
  /// for: a merge failed, and without the sidecar the next save would write
  /// what was read from it over that content. The next start merges it.
  fn mutate_compat_day(
    &self,
    date: NaiveDate,
    update: impl FnOnce(&mut ActivityDayFile),
  ) -> Result<(), String> {
    let mut day = self
      .day_compat_file(date)
      .load::<ActivityDayFile>()?
      .unwrap_or_else(ActivityDayFile::empty);
    day.bring_current();
    update(&mut day);
    if day.is_empty() {
      match self.day_file(date).load_checked::<ActivityDayFile>() {
        Ok(Some(main)) if !main.is_empty() => {}
        Ok(_) | Err(EncryptedReadError::Incompatible(_)) => {
          return remove_file_if_present(self.day_compat_file(date).path());
        }
        // Content that cannot be read now may be readable later.
        Err(EncryptedReadError::Unreadable(_) | EncryptedReadError::Unavailable(_)) => {
        }
      }
    }
    self.ensure_dirs()?;
    self.day_compat_file(date).persist(&day)
  }

  fn mutate_recording_day(
    &self,
    date: NaiveDate,
    update: impl FnOnce(&mut ActivityDayFile),
  ) -> Result<(), String> {
    if self.day_compat_file(date).path().exists() {
      return self.mutate_compat_day(date, update);
    }
    match self.day_file(date).load_checked::<ActivityDayFile>() {
      Err(EncryptedReadError::Incompatible(_)) => self.mutate_compat_day(date, update),
      Ok(_) => self.mutate_day(date, PendingMutation::Preserve, update),
      Err(error) => Err(error.to_string()),
    }
  }

  fn mutate_day(
    &self,
    date: NaiveDate,
    pending: PendingMutation<'_>,
    update: impl FnOnce(&mut ActivityDayFile),
  ) -> Result<(), String> {
    let mut day = self
      .day_file(date)
      .load::<ActivityDayFile>()?
      .unwrap_or_else(ActivityDayFile::empty);
    day.bring_current();
    let (saved_pending, mut closed) = day
      .pending_batch
      .take()
      .map(StoredBatches::split)
      .unwrap_or_default();
    update(&mut day);
    let open = match pending {
      PendingMutation::Preserve => saved_pending,
      PendingMutation::Reserve(pending) => {
        if closed
          .iter()
          .any(|batch| batch.idempotency_key == pending.idempotency_key)
          || saved_pending.as_ref().is_some_and(|saved| saved != pending)
        {
          return Err("another activity batch is pending".into());
        }
        Some(pending.clone())
      }
      PendingMutation::Close(key) => {
        let batch = saved_pending
          .filter(|batch| batch.idempotency_key == key)
          .ok_or("activity batch key does not match")?;
        closed.push(batch);
        None
      }
      PendingMutation::Dismiss(key) => {
        let batch = closed
          .iter_mut()
          .find(|batch| batch.idempotency_key == key)
          .ok_or("activity batch key does not match")?;
        batch.entries = serde_json::json!([]);
        saved_pending
      }
      PendingMutation::Cancel(key) => {
        if saved_pending
          .as_ref()
          .is_none_or(|saved| saved.idempotency_key != key)
        {
          return Err("activity batch key does not match".into());
        }
        None
      }
      PendingMutation::Finish(entries) => {
        let saved = saved_pending
          .as_ref()
          .ok_or("activity batch is not pending")?;
        let ranges: Vec<_> = saved.ranges.iter().flatten().collect();
        if !entries.starts_with(&day.drafted_entries) {
          return Err("activity batch receipts do not match".into());
        }
        let markers = &entries[day.drafted_entries.len()..];
        if markers.len() != ranges.len()
          || markers.iter().zip(ranges).any(|(marker, range)| {
            marker.start != range.start || marker.end != range.end
          })
        {
          return Err("activity batch receipts do not match".into());
        }
        day.drafted_entries = entries.to_vec();
        None
      }
    };
    day.pending_batch = if closed.is_empty() {
      open.map(StoredBatches::Open)
    } else {
      Some(StoredBatches::WithClosed { open, closed })
    };
    if day.is_empty() {
      return remove_file_if_present(self.day_file(date).path());
    }
    self.ensure_dirs()?;
    self.day_file(date).persist(&day)
  }

  /// Ordinary day rewrites preserve the exact pending batch. When the primary
  /// day file belongs to a newer release, recorded segments are written to
  /// the day's sidecar instead.
  pub fn save_day(
    &self,
    date: NaiveDate,
    segments: &[ActivitySegment],
  ) -> Result<(), String> {
    self.mutate_recording_day(date, |day| {
      day.segments = segments.to_vec();
    })
  }

  pub fn load_gaps(&self, date: NaiveDate) -> Result<Vec<ActivityGap>, String> {
    Ok(
      self
        .load_day_file_for_read(date)
        .map_err(|error| error.to_string())?
        .map(|day| day.gaps)
        .unwrap_or_default(),
    )
  }

  /// Gap rewrites preserve the exact pending batch. When the primary day file
  /// belongs to a newer release, recorded gaps are written to the day's
  /// sidecar instead.
  pub fn save_gaps(&self, date: NaiveDate, gaps: &[ActivityGap]) -> Result<(), String> {
    self.mutate_recording_day(date, |day| {
      day.gaps = gaps.to_vec();
    })
  }

  pub fn load_pending(
    &self,
    date: NaiveDate,
  ) -> Result<Option<ActivityPendingBatch>, String> {
    self
      .load_pending_checked(date)
      .map_err(|error| error.to_string())
  }

  pub fn load_pending_checked(
    &self,
    date: NaiveDate,
  ) -> Result<Option<ActivityPendingBatch>, EncryptedReadError> {
    Ok(
      self
        .day_file(date)
        .load_checked::<ActivityDayFile>()?
        .and_then(|day| day.pending_batch?.split().0),
    )
  }

  pub fn closed_batches(
    &self,
    date: NaiveDate,
  ) -> Result<Vec<ActivityPendingBatch>, String> {
    Ok(
      self
        .load_day_file_for_read(date)
        .map_err(|error| error.to_string())?
        .and_then(|day| day.pending_batch)
        .map(|batches| batches.split().1)
        .unwrap_or_default(),
    )
  }

  pub fn close_batch(&self, date: NaiveDate, key: &str) -> Result<(), String> {
    self.mutate_day(date, PendingMutation::Close(key), |_| {})
  }

  pub fn dismiss_batch(&self, date: NaiveDate, key: &str) -> Result<(), String> {
    self.mutate_day(date, PendingMutation::Dismiss(key), |_| {})
  }

  pub fn save_pending(
    &self,
    date: NaiveDate,
    pending: &ActivityPendingBatch,
  ) -> Result<(), String> {
    self.mutate_day(date, PendingMutation::Reserve(pending), |_| {})
  }

  pub fn cancel_pending(&self, date: NaiveDate, key: &str) -> Result<(), String> {
    self.mutate_day(date, PendingMutation::Cancel(key), |_| {})
  }

  pub fn finish_batch(
    &self,
    date: NaiveDate,
    entries: &[ActivityDraftedEntry],
  ) -> Result<(), String> {
    self.mutate_day(date, PendingMutation::Finish(entries), |_| {})
  }

  pub fn load_assignments(
    &self,
    date: NaiveDate,
  ) -> Result<Vec<ActivityManualAssignment>, String> {
    Ok(
      self
        .load_day_file_for_read(date)
        .map_err(|error| error.to_string())?
        .map(|day| day.manual_assignments)
        .unwrap_or_default(),
    )
  }

  pub fn save_assignments(
    &self,
    date: NaiveDate,
    assignments: &[ActivityManualAssignment],
  ) -> Result<(), String> {
    self.mutate_day(date, PendingMutation::Preserve, |day| {
      day.manual_assignments = assignments.to_vec();
    })
  }

  pub fn load_skipped(&self, date: NaiveDate) -> Result<Vec<String>, String> {
    Ok(
      self
        .load_day_file_for_read(date)
        .map_err(|error| error.to_string())?
        .map(|day| day.skipped)
        .unwrap_or_default(),
    )
  }

  pub fn save_skipped(
    &self,
    date: NaiveDate,
    skipped: &[String],
  ) -> Result<(), String> {
    self.mutate_day(date, PendingMutation::Preserve, |day| {
      day.skipped = skipped.to_vec();
    })
  }

  /// Keeps only `entries` of the day's receipts; a pending batch stays as it
  /// is.
  pub fn save_drafted(
    &self,
    date: NaiveDate,
    entries: &[ActivityDraftedEntry],
  ) -> Result<(), String> {
    self.mutate_day(date, PendingMutation::Preserve, |day| {
      day.drafted_entries = entries.to_vec();
    })
  }

  pub fn load_drafted(
    &self,
    date: NaiveDate,
  ) -> Result<Vec<ActivityDraftedEntry>, String> {
    Ok(
      self
        .load_day_file_for_read(date)
        .map_err(|error| error.to_string())?
        .map(|day| day.drafted_entries)
        .unwrap_or_default(),
    )
  }

  #[cfg(test)]
  pub fn record_drafted(
    &self,
    date: NaiveDate,
    marker: ActivityDraftedEntry,
  ) -> Result<(), String> {
    if self
      .load_drafted(date)?
      .iter()
      .any(|saved| saved.start == marker.start)
    {
      return Err("activity range already drafted".into());
    }
    self.mutate_day(date, PendingMutation::Preserve, |day| {
      day.drafted_entries.push(marker);
    })
  }

  /// Deletes the day and the outage time it spans. On a newer-format day,
  /// removes only the sidecar and outages while keeping the newer primary.
  /// When a damaged primary sits beside a sidecar, removes both.
  pub fn delete_day(
    &self,
    date: NaiveDate,
  ) -> Result<ActivityDeletionOutcome, ActivityDeletionError> {
    let (newer_primary, damaged_with_sidecar) = match self.load_pending_checked(date) {
      Ok(Some(_)) => return Err(ActivityDeletionError::PendingBatch),
      Ok(None) => (false, false),
      Err(EncryptedReadError::Incompatible(_)) => (true, false),
      Err(EncryptedReadError::Unreadable(_))
        if self.day_compat_file(date).path().exists() =>
      {
        (false, true)
      }
      Err(error) => return Err(ActivityDeletionError::from(error)),
    };
    let (start, end) = crate::activity::local_day_span(date);
    self
      .erase_outages(start, end)
      .map_err(ActivityDeletionError::from)?;
    // Remove sidecar before primary so a crash between the two never rebuilds
    // the deleted day on the next start.
    remove_file_if_present(self.day_compat_file(date).path())
      .map_err(ActivityDeletionError::Unavailable)?;
    if newer_primary && !damaged_with_sidecar {
      return Ok(ActivityDeletionOutcome::NewerDaysKept);
    }
    remove_file_if_present(self.day_file(date).path())
      .map_err(ActivityDeletionError::Unavailable)?;
    Ok(ActivityDeletionOutcome::Deleted)
  }

  pub fn pending_dates(
    &self,
    earliest: NaiveDate,
  ) -> Result<Vec<NaiveDate>, EncryptedReadError> {
    let mut pending = Vec::new();
    for date in self.day_dates().map_err(EncryptedReadError::Unavailable)? {
      match self.load_day_file_for_read(date) {
        Ok(Some(day))
          if day
            .pending_batch
            .as_ref()
            .and_then(StoredBatches::open)
            .is_some() =>
        {
          pending.push(date)
        }
        Ok(_) => {}
        Err(EncryptedReadError::Unreadable(_)) if date < earliest => {}
        Err(error) => return Err(error),
      }
    }
    Ok(pending)
  }

  /// Every file in the days directory with the date and role it belongs to;
  /// files with unrecognized names are `Other`; only temporary writes may be
  /// removed automatically.
  fn day_entries_root(root: &Path) -> Result<Vec<(PathBuf, DayEntryKind)>, String> {
    match fs::symlink_metadata(root.join(DAYS_DIR_NAME)) {
      Ok(metadata) if metadata.file_type().is_symlink() => return Ok(Vec::new()),
      Ok(_) => {}
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
        return Ok(Vec::new());
      }
      Err(error) => {
        return Err(format!("activity days could not be inspected: {error}"));
      }
    }
    let entries = match fs::read_dir(root.join(DAYS_DIR_NAME)) {
      Ok(entries) => entries,
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
        return Ok(Vec::new());
      }
      Err(error) => return Err(format!("activity days could not be listed: {error}")),
    };
    let mut days = Vec::new();
    for entry in entries {
      let entry =
        entry.map_err(|error| format!("activity days could not be listed: {error}"))?;
      if entry
        .file_type()
        .map_err(|error| format!("activity day type could not be read: {error}"))?
        .is_symlink()
      {
        continue;
      }
      let kind = parse_day_entry_name(&entry.file_name());
      days.push((entry.path(), kind));
    }
    Ok(days)
  }

  /// Rewrites every readable day and the learning kept below
  /// [`SCRUB_VERSION`], scrubbed; a file that cannot be read stays as it is
  /// until it can. Returns how many files were rewritten.
  pub fn scrub_history(&self) -> Result<usize, String> {
    let mut rewritten = 0;
    for date in self.day_dates()? {
      match self.day_file(date).load_checked::<ActivityDayFile>() {
        Ok(Some(day)) if day.scrub_version < SCRUB_VERSION => {
          self.mutate_day(date, PendingMutation::Preserve, |_| {})?;
          rewritten += 1;
        }
        Ok(_)
        | Err(
          EncryptedReadError::Unreadable(_) | EncryptedReadError::Incompatible(_),
        ) => {}
        Err(EncryptedReadError::Unavailable(message)) => return Err(message),
      }
      match self.day_compat_file(date).load_checked::<ActivityDayFile>() {
        Ok(Some(day)) if day.scrub_version < SCRUB_VERSION => {
          self.mutate_compat_day(date, |_| {})?;
          rewritten += 1;
        }
        Ok(_)
        | Err(
          EncryptedReadError::Unreadable(_) | EncryptedReadError::Incompatible(_),
        ) => {}
        Err(EncryptedReadError::Unavailable(message)) => return Err(message),
      }
    }
    match self
      .matter_learning_file()
      .load_checked::<StoredMatterLearning>()
    {
      Ok(Some(stored)) if stored.scrub_version < SCRUB_VERSION => {
        let mut stored = stored.brought_current();
        // Another window's next save rereads it first.
        stored.revision += 1;
        self.save_matter_learning(&stored)?;
        rewritten += 1;
      }
      Ok(_)
      | Err(EncryptedReadError::Unreadable(_) | EncryptedReadError::Incompatible(_)) => {
      }
      Err(EncryptedReadError::Unavailable(message)) => return Err(message),
    }
    Ok(rewritten)
  }

  /// Whether a merge can still take the day's sidecar in. A damaged one never
  /// opens, so nothing waits for it. One in a newer format waits for the
  /// update that can read it.
  fn sidecar_awaits_merge(&self, date: NaiveDate) -> Result<bool, EncryptedReadError> {
    match self.day_compat_file(date).load_checked::<ActivityDayFile>() {
      Ok(sidecar) => Ok(sidecar.is_some()),
      Err(EncryptedReadError::Incompatible(_)) => Ok(true),
      Err(EncryptedReadError::Unreadable(_)) => Ok(false),
      Err(error) => Err(error),
    }
  }

  /// Whether a batch in the primary file keeps an expired day. An open batch
  /// always does. A closed one does only while a sidecar waits for the merge,
  /// so both files stay or go together.
  fn batch_keeps_expired_day(
    &self,
    date: NaiveDate,
  ) -> Result<bool, EncryptedReadError> {
    let Some(batches) = self
      .day_file(date)
      .load_checked::<ActivityDayFile>()?
      .and_then(|day| day.pending_batch)
    else {
      return Ok(false);
    };
    let (open, closed) = batches.split();
    Ok(open.is_some() || (!closed.is_empty() && self.sidecar_awaits_merge(date)?))
  }

  /// Retention preserves unresolved batches and incompatible day files; only
  /// settled days expire. A sidecar that a merge can still take in stays as
  /// long as a readable primary file does, however often the merge fails:
  /// until it succeeds, nothing shows that the day holds what the sidecar
  /// recorded. Outage time before
  /// `earliest` expires with the days.
  pub fn delete_days_before(&self, earliest: NaiveDate) -> Result<usize, String> {
    match self.erase_outages(
      DateTime::<Utc>::MIN_UTC,
      crate::activity::local_day_span(earliest).0,
    ) {
      Ok(()) => {}
      Err(EncryptedReadError::Unreadable(_) | EncryptedReadError::Incompatible(_)) => {
        tracing::warn!("activity retention preserved an unreadable outage file");
      }
      Err(EncryptedReadError::Unavailable(message)) => return Err(message),
    }
    let mut deleted = 0;
    let mut unreadable_days = 0;
    for (path, kind) in Self::day_entries_root(&self.root)? {
      match kind {
        DayEntryKind::Primary(date) if date < earliest => {
          match self.batch_keeps_expired_day(date) {
            Ok(false) => {
              remove_file_if_present(self.day_file(date).path())?;
              deleted += 1;
            }
            Ok(true) => {}
            Err(
              EncryptedReadError::Unreadable(_) | EncryptedReadError::Incompatible(_),
            ) => unreadable_days += 1,
            Err(EncryptedReadError::Unavailable(message)) => return Err(message),
          }
        }
        DayEntryKind::Compat(date) if date < earliest => {
          let kept = self
            .batch_keeps_expired_day(date)
            .and_then(|kept| Ok((kept, kept && self.sidecar_awaits_merge(date)?)));
          match kept {
            // The whole day expires. The primary file goes first, so it never
            // stays behind without what the sidecar recorded.
            Ok((false, _)) => {
              remove_file_if_present(self.day_file(date).path())?;
              remove_file_if_present(self.day_compat_file(date).path())?;
              deleted += 1;
            }
            // A newer release's file expires its sidecar. So does a damaged
            // one: its bytes were read and will never open, so no merge can
            // come, and the sidecar would outlive the retention for good. A
            // damaged sidecar goes for the same reason, and the batch beside
            // it can be found again.
            Ok((true, false))
            | Err(
              EncryptedReadError::Unreadable(_) | EncryptedReadError::Incompatible(_),
            ) => {
              remove_file_if_present(self.day_compat_file(date).path())?;
              deleted += 1;
            }
            Ok((true, true)) => {}
            // A read that failed for now decides nothing.
            Err(EncryptedReadError::Unavailable(message)) => return Err(message),
          }
        }
        DayEntryKind::Other
          if path.extension().is_some_and(|extension| extension == "tmp") =>
        {
          remove_file_if_present(&path)?;
        }
        _ => {}
      }
    }
    if unreadable_days > 0 {
      tracing::warn!("activity retention preserved unreadable day files");
    }
    Ok(deleted)
  }

  pub fn day_dates(&self) -> Result<Vec<NaiveDate>, String> {
    let mut dates = BTreeSet::new();
    for (_, kind) in Self::day_entries_root(&self.root)? {
      match kind {
        DayEntryKind::Primary(date) | DayEntryKind::Compat(date) => {
          dates.insert(date);
        }
        DayEntryKind::Other => {}
      }
    }
    Ok(dates.into_iter().collect())
  }

  /// Aggregate only: no inactive account's dates, identity, settings, key or
  /// decrypted content are exposed. Reading this count never expires data.
  pub fn other_account_history_days(
    root: &Path,
    current_namespace: &str,
  ) -> Result<usize, String> {
    if !Self::is_account_namespace(current_namespace) {
      return Err("activity account namespace is invalid".to_string());
    }
    Ok(Self::other_account_history_files(root, current_namespace)?.day_count)
  }

  /// Preflight and recheck all inactive history before removing any files.
  pub fn delete_other_account_history(
    root: &Path,
    current_namespace: &str,
    recovery: ActivityOtherHistoryRecovery,
  ) -> Result<ActivityDeletionOutcome, ActivityDeletionError> {
    Self::delete_other_account_history_with_key_lookup(
      root,
      current_namespace,
      recovery,
      |namespace| {
        keychain::get_local_data_key(LocalDataKey::ActivityTimeline(namespace))
      },
    )
  }

  fn delete_other_account_history_with_key_lookup(
    root: &Path,
    current_namespace: &str,
    recovery: ActivityOtherHistoryRecovery,
    mut lookup: impl FnMut(&str) -> Result<LocalDataKeyLookup, String>,
  ) -> Result<ActivityDeletionOutcome, ActivityDeletionError> {
    if !Self::is_account_namespace(current_namespace) {
      return Err(ActivityDeletionError::Unavailable(
        "activity account namespace is invalid".into(),
      ));
    }
    match fs::symlink_metadata(root) {
      Ok(metadata) if metadata.file_type().is_symlink() => {
        return Ok(ActivityDeletionOutcome::Deleted);
      }
      Ok(_) => {}
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
        return Ok(ActivityDeletionOutcome::Deleted);
      }
      Err(error) => {
        return Err(ActivityDeletionError::Unavailable(format!(
          "activity history could not be inspected: {error}"
        )));
      }
    }
    let history = Self::other_account_history_files(root, current_namespace)
      .map_err(ActivityDeletionError::Unavailable)?;
    let mut stores = BTreeMap::new();
    let entries = match fs::read_dir(root) {
      Ok(entries) => Some(entries),
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
      Err(error) => {
        return Err(ActivityDeletionError::Unavailable(format!(
          "activity accounts could not be listed: {error}"
        )));
      }
    };
    if let Some(entries) = entries {
      for entry in entries {
        let entry = entry.map_err(|error| {
          ActivityDeletionError::Unavailable(format!(
            "activity account could not be listed: {error}"
          ))
        })?;
        let name = entry.file_name();
        let Some(namespace) = name.to_str() else {
          continue;
        };
        if namespace == current_namespace
          || !Self::is_account_namespace(namespace)
          || !entry
            .file_type()
            .map_err(|error| {
              ActivityDeletionError::Unavailable(format!(
                "activity account type could not be read: {error}"
              ))
            })?
            .is_dir()
        {
          continue;
        }
        let settings = entry.path().join(SETTINGS_FILE_NAME);
        let has_settings = match fs::symlink_metadata(&settings) {
          Ok(metadata) => !metadata.file_type().is_symlink(),
          Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
          Err(error) => {
            return Err(ActivityDeletionError::Unavailable(format!(
              "activity settings could not be inspected: {error}"
            )));
          }
        };
        if !has_settings {
          continue;
        }
        let account =
          match lookup(namespace).map_err(ActivityDeletionError::Unavailable)? {
            LocalDataKeyLookup::Found(key) => {
              InactiveAccountKey::Found(Self::new(key, entry.path()))
            }
            LocalDataKeyLookup::Missing => {
              Self::check_root_envelope_compatibility(&entry.path())
                .map_err(ActivityDeletionError::from)?;
              if recovery != ActivityOtherHistoryRecovery::DiscardUnrecoverable {
                return Err(ActivityDeletionError::KeyMissing);
              }
              InactiveAccountKey::Missing(entry.path())
            }
          };
        stores.insert(namespace.to_owned(), account);
      }
    }
    for path in &history.paths {
      if path.extension().is_some_and(|extension| extension == "tmp") {
        continue;
      }
      let account_root = Self::account_root_of(path).ok_or_else(|| {
        ActivityDeletionError::Unavailable("activity history path is invalid".into())
      })?;
      let namespace = account_root
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
          ActivityDeletionError::Unavailable(
            "activity account namespace is invalid".into(),
          )
        })?;
      if !stores.contains_key(namespace) {
        let account =
          match lookup(namespace).map_err(ActivityDeletionError::Unavailable)? {
            LocalDataKeyLookup::Found(key) => {
              InactiveAccountKey::Found(Self::new(key, account_root.to_path_buf()))
            }
            LocalDataKeyLookup::Missing => {
              Self::check_root_envelope_compatibility(account_root)
                .map_err(ActivityDeletionError::from)?;
              if recovery != ActivityOtherHistoryRecovery::DiscardUnrecoverable {
                return Err(ActivityDeletionError::KeyMissing);
              }
              InactiveAccountKey::Missing(account_root.to_path_buf())
            }
          };
        stores.insert(namespace.to_string(), account);
      }
    }
    let check_read =
      |result: Result<bool, EncryptedReadError>| -> Result<(), ActivityDeletionError> {
        match result {
          Ok(true) => Err(ActivityDeletionError::PendingBatch),
          Ok(false) => Ok(()),
          Err(EncryptedReadError::Unreadable(_))
            if recovery == ActivityOtherHistoryRecovery::DiscardUnrecoverable =>
          {
            Ok(())
          }
          Err(error) => Err(ActivityDeletionError::from(error)),
        }
      };
    // Two complete read passes ensure key recovery and newly readable pending
    // state are considered before the first removal.
    let mut preserved_newer = BTreeSet::new();
    for _ in 0..2 {
      preserved_newer.clear();
      for (namespace, account) in &stores {
        match (
          account,
          lookup(namespace).map_err(ActivityDeletionError::Unavailable)?,
        ) {
          (InactiveAccountKey::Found(store), LocalDataKeyLookup::Found(key))
            if key == store.key =>
          {
            Self::check_store_envelope_compatibility(store.root())
              .map_err(ActivityDeletionError::from)?;
            check_read(store.load_inactive_settings_checked().map(|_| false))?;
            for date in store
              .day_dates()
              .map_err(ActivityDeletionError::Unavailable)?
            {
              match store.load_pending_checked(date) {
                Err(EncryptedReadError::Incompatible(_)) => {
                  preserved_newer.insert(store.day_file(date).path().to_path_buf());
                }
                result => check_read(result.map(|pending| pending.is_some()))?,
              }
            }
          }
          (InactiveAccountKey::Missing(account_root), LocalDataKeyLookup::Missing) => {
            Self::check_root_envelope_compatibility(account_root)
              .map_err(ActivityDeletionError::from)?;
          }
          _ => {
            return Err(ActivityDeletionError::Unavailable(
              "activity history key changed; review the deletion again".into(),
            ));
          }
        }
      }
    }
    for (namespace, account) in &stores {
      match account {
        InactiveAccountKey::Missing(account_root) => {
          Self::remove_missing_key_with_lookup(
            account_root,
            ActivityDeletionRecovery::DiscardMissingKey,
            || lookup(namespace),
          )?
        }
        InactiveAccountKey::Found(store) => {
          match store.load_inactive_settings_checked() {
            Err(EncryptedReadError::Unreadable(_)) => {
              remove_file_if_present(&store.root.join(SETTINGS_FILE_NAME))
                .map_err(ActivityDeletionError::Unavailable)?;
            }
            Err(error) => return Err(ActivityDeletionError::from(error)),
            Ok(_) => {}
          }
        }
      }
    }
    let mut delete_paths = history.paths;
    // Remove sidecars before primary files so an interrupted deletion never
    // rebuilds a deleted day from a leftover sidecar on the next start.
    delete_paths.sort_by_key(|path| {
      !path.file_name().is_some_and(|name| {
        matches!(parse_day_entry_name(name), DayEntryKind::Compat(_))
      })
    });
    for path in delete_paths {
      if preserved_newer.contains(&path) {
        continue;
      }
      if path
        .file_name()
        .is_some_and(|name| name == OUTAGES_FILE_NAME)
      {
        Self::remove_outages_file(&path).map_err(ActivityDeletionError::Unavailable)?;
      } else {
        remove_file_if_present(&path).map_err(ActivityDeletionError::Unavailable)?;
      }
    }
    Ok(if preserved_newer.is_empty() {
      ActivityDeletionOutcome::Deleted
    } else {
      ActivityDeletionOutcome::NewerDaysKept
    })
  }

  /// The account root a history file belongs to: its own folder for the
  /// files at the root, the days folder's parent for a day.
  fn account_root_of(path: &Path) -> Option<&Path> {
    let parent = path.parent()?;
    if parent.file_name().is_some_and(|name| name == DAYS_DIR_NAME) {
      parent.parent()
    } else {
      Some(parent)
    }
  }

  /// Removes another account's outage file, so an outage still open for it
  /// is not written back.
  fn remove_outages_file(path: &Path) -> Result<(), String> {
    let writes = OUTAGE_WRITES.lock().unwrap_or_else(PoisonError::into_inner);
    remove_file_if_present(path)?;
    if let Some(root) = path.parent() {
      mark_outages_deleted(root);
    }
    drop(writes);
    Ok(())
  }

  pub(crate) fn is_account_namespace(namespace: &str) -> bool {
    namespace.len() == 64 && namespace.bytes().all(|byte| byte.is_ascii_hexdigit())
  }

  fn other_account_history_files(
    root: &Path,
    current_namespace: &str,
  ) -> Result<OtherAccountHistoryFiles, String> {
    let mut history = OtherAccountHistoryFiles {
      day_count: 0,
      paths: Vec::new(),
    };
    let root_type = match fs::symlink_metadata(root) {
      Ok(metadata) => metadata.file_type(),
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(history),
      Err(error) => {
        return Err(format!("activity root could not be inspected: {error}"));
      }
    };
    if !root_type.is_dir() {
      return Ok(history);
    }
    let entries = match fs::read_dir(root) {
      Ok(entries) => entries,
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(history),
      Err(error) => {
        return Err(format!("activity namespaces could not be listed: {error}"));
      }
    };
    for entry in entries {
      let entry = entry
        .map_err(|error| format!("activity namespace could not be listed: {error}"))?;
      let name = entry.file_name();
      let Some(namespace) = name.to_str() else {
        continue;
      };
      if namespace == current_namespace || !Self::is_account_namespace(namespace) {
        continue;
      }
      if !entry
        .file_type()
        .map_err(|error| format!("activity namespace type could not be read: {error}"))?
        .is_dir()
      {
        continue;
      }
      for name in [MATTER_LEARNING_FILE_NAME, OUTAGES_FILE_NAME] {
        let path = entry.path().join(name);
        match fs::symlink_metadata(&path) {
          Ok(metadata) if metadata.file_type().is_file() => history.paths.push(path),
          Ok(_) => {}
          Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
          Err(error) => {
            return Err(format!("activity history could not be inspected: {error}"));
          }
        }
      }
      let days = entry.path().join(DAYS_DIR_NAME);
      let days_type = match fs::symlink_metadata(&days) {
        Ok(metadata) => metadata.file_type(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
        Err(error) => {
          return Err(format!("activity days could not be inspected: {error}"));
        }
      };
      if !days_type.is_dir() {
        continue;
      }
      let entries = fs::read_dir(days)
        .map_err(|error| format!("activity days could not be listed: {error}"))?;
      let mut namespace_dates = BTreeSet::new();
      for entry in entries {
        let entry = entry
          .map_err(|error| format!("activity day could not be listed: {error}"))?;
        if !entry
          .file_type()
          .map_err(|error| format!("activity day type could not be read: {error}"))?
          .is_file()
        {
          continue;
        }
        if entry
          .path()
          .extension()
          .is_some_and(|extension| extension == "tmp")
        {
          history.paths.push(entry.path());
          continue;
        }
        match parse_day_entry_name(&entry.file_name()) {
          DayEntryKind::Primary(date) | DayEntryKind::Compat(date) => {
            namespace_dates.insert(date);
            history.paths.push(entry.path());
          }
          DayEntryKind::Other => {}
        }
      }
      history.day_count += namespace_dates.len();
    }
    Ok(history)
  }

  pub fn delete_all_days(
    &self,
  ) -> Result<ActivityDeletionOutcome, ActivityDeletionError> {
    Self::check_store_envelope_compatibility(&self.root)
      .map_err(ActivityDeletionError::from)?;
    let mut newer_days = BTreeSet::new();
    for date in self
      .day_dates()
      .map_err(ActivityDeletionError::Unavailable)?
    {
      match self.load_pending_checked(date) {
        Ok(Some(_)) => return Err(ActivityDeletionError::PendingBatch),
        Ok(None) => {}
        Err(EncryptedReadError::Incompatible(_)) => {
          newer_days.insert(date);
        }
        Err(error) => return Err(ActivityDeletionError::from(error)),
      }
    }
    self
      .erase_outages(DateTime::<Utc>::MIN_UTC, DateTime::<Utc>::MAX_UTC)
      .map_err(ActivityDeletionError::from)?;
    remove_file_if_present(self.matter_learning_file().path())
      .map_err(ActivityDeletionError::Unavailable)?;
    let mut entries =
      Self::day_entries_root(&self.root).map_err(ActivityDeletionError::Unavailable)?;
    // Remove sidecars before primary files so an interrupted deletion never
    // rebuilds a deleted day from a leftover sidecar on the next start.
    entries.sort_by_key(|(_, kind)| !matches!(kind, DayEntryKind::Compat(_)));
    if newer_days.is_empty() {
      for (path, kind) in &entries {
        if matches!(kind, DayEntryKind::Compat(_)) {
          remove_file_if_present(path).map_err(ActivityDeletionError::Unavailable)?;
        }
      }
      match fs::remove_dir_all(self.days_dir()) {
        Ok(()) => return Ok(ActivityDeletionOutcome::Deleted),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
          return Ok(ActivityDeletionOutcome::Deleted);
        }
        Err(error) => {
          return Err(ActivityDeletionError::Unavailable(format!(
            "activity days could not be deleted: {error}"
          )));
        }
      }
    }
    for (path, kind) in entries {
      match kind {
        DayEntryKind::Compat(_) => {
          remove_file_if_present(&path).map_err(ActivityDeletionError::Unavailable)?;
        }
        DayEntryKind::Primary(date) if !newer_days.contains(&date) => {
          remove_file_if_present(&path).map_err(ActivityDeletionError::Unavailable)?;
        }
        DayEntryKind::Other
          if path.extension().is_some_and(|extension| extension == "tmp") =>
        {
          remove_file_if_present(&path).map_err(ActivityDeletionError::Unavailable)?;
        }
        _ => {}
      }
    }
    Ok(ActivityDeletionOutcome::NewerDaysKept)
  }

  pub fn remove_missing_key(
    root: &Path,
    namespace: &str,
    recovery: ActivityDeletionRecovery,
  ) -> Result<(), ActivityDeletionError> {
    if !Self::is_account_namespace(namespace) {
      return Err(ActivityDeletionError::Unavailable(
        "activity account namespace is invalid".into(),
      ));
    }
    Self::remove_missing_key_with_lookup(root, recovery, || {
      keychain::get_local_data_key(LocalDataKey::ActivityTimeline(namespace))
    })
  }

  pub(crate) fn remove_unreadable_with_lookup(
    root: &Path,
    recovery: ActivityDeletionRecovery,
    mut lookup: impl FnMut() -> Result<LocalDataKeyLookup, String>,
  ) -> Result<ActivityStore, ActivityDeletionError> {
    if recovery != ActivityDeletionRecovery::DiscardUnreadable {
      return Err(ActivityDeletionError::Unreadable);
    }
    let read_store = |key| ActivityStore::new(key, root.to_path_buf());
    let key = match lookup().map_err(ActivityDeletionError::Unavailable)? {
      LocalDataKeyLookup::Found(key) => key,
      LocalDataKeyLookup::Missing => return Err(ActivityDeletionError::KeyMissing),
    };
    let store = read_store(key);
    let mut unreadable = Vec::new();
    match store.load_settings_checked() {
      Err(EncryptedReadError::Unreadable(_)) => {
        unreadable.push(ActivityRecoveryFile::Settings)
      }
      Err(EncryptedReadError::Incompatible(_)) => {}
      Err(error) => return Err(ActivityDeletionError::from(error)),
      Ok(_) => {}
    }
    match store.load_matter_learning_checked() {
      Err(EncryptedReadError::Unreadable(_)) => {
        unreadable.push(ActivityRecoveryFile::MatterLearning)
      }
      Err(EncryptedReadError::Incompatible(_)) => {}
      Err(error) => return Err(ActivityDeletionError::from(error)),
      Ok(_) => {}
    }
    match store.outages_file().load_checked::<Vec<CaptureOutage>>() {
      Err(EncryptedReadError::Unreadable(_)) => {
        unreadable.push(ActivityRecoveryFile::Outages)
      }
      Err(EncryptedReadError::Incompatible(_)) => {}
      Err(error) => return Err(ActivityDeletionError::from(error)),
      Ok(_) => {}
    }
    for date in store
      .day_dates()
      .map_err(ActivityDeletionError::Unavailable)?
    {
      match store.day_file(date).load_checked::<ActivityDayFile>() {
        Err(EncryptedReadError::Unreadable(_)) => {
          unreadable.push(ActivityRecoveryFile::Day(date))
        }
        Err(EncryptedReadError::Incompatible(_)) => {}
        Err(error) => return Err(ActivityDeletionError::from(error)),
        Ok(_) => {}
      }
      match store
        .day_compat_file(date)
        .load_checked::<ActivityDayFile>()
      {
        Err(EncryptedReadError::Unreadable(_)) => {
          unreadable.push(ActivityRecoveryFile::DayCompat(date))
        }
        Err(EncryptedReadError::Incompatible(_)) => {}
        Err(error) => return Err(ActivityDeletionError::from(error)),
        Ok(_) => {}
      }
    }
    // A key can be restored while the confirmation is open or during preflight.
    let key = match lookup().map_err(ActivityDeletionError::Unavailable)? {
      LocalDataKeyLookup::Found(key) => key,
      LocalDataKeyLookup::Missing => return Err(ActivityDeletionError::KeyMissing),
    };
    let store = read_store(key);
    for file in unreadable {
      let result = match file {
        ActivityRecoveryFile::Settings => store.load_settings_checked().map(|_| ()),
        ActivityRecoveryFile::MatterLearning => {
          store.load_matter_learning_checked().map(|_| ())
        }
        ActivityRecoveryFile::Outages => store
          .outages_file()
          .load_checked::<Vec<CaptureOutage>>()
          .map(|_| ()),
        ActivityRecoveryFile::Day(date) => store
          .day_file(date)
          .load_checked::<ActivityDayFile>()
          .map(|_| ()),
        ActivityRecoveryFile::DayCompat(date) => store
          .day_compat_file(date)
          .load_checked::<ActivityDayFile>()
          .map(|_| ()),
      };
      match result {
        Ok(()) => continue,
        Err(EncryptedReadError::Incompatible(_)) => continue,
        Err(EncryptedReadError::Unavailable(message)) => {
          return Err(ActivityDeletionError::Unavailable(message));
        }
        Err(EncryptedReadError::Unreadable(_)) => {}
      }
      let path = match file {
        ActivityRecoveryFile::Settings => store.settings_file().path().to_path_buf(),
        ActivityRecoveryFile::MatterLearning => {
          store.matter_learning_file().path().to_path_buf()
        }
        ActivityRecoveryFile::Outages => store.outages_file().path().to_path_buf(),
        ActivityRecoveryFile::Day(date) => store.day_file(date).path().to_path_buf(),
        ActivityRecoveryFile::DayCompat(date) => {
          store.day_compat_file(date).path().to_path_buf()
        }
      };
      remove_file_if_present(&path).map_err(ActivityDeletionError::Unavailable)?;
    }
    Ok(store)
  }

  fn remove_missing_key_with_lookup(
    root: &Path,
    recovery: ActivityDeletionRecovery,
    lookup: impl FnOnce() -> Result<LocalDataKeyLookup, String>,
  ) -> Result<(), ActivityDeletionError> {
    match lookup().map_err(ActivityDeletionError::Unavailable)? {
      LocalDataKeyLookup::Found(_) => {
        return Err(ActivityDeletionError::Unavailable(
          "activity history key is available; reconnect to recover pending drafts"
            .into(),
        ));
      }
      LocalDataKeyLookup::Missing => {
        Self::check_root_envelope_compatibility(root)
          .map_err(ActivityDeletionError::from)?;
        if recovery != ActivityDeletionRecovery::DiscardMissingKey {
          return Err(ActivityDeletionError::KeyMissing);
        }
      }
    }
    match fs::remove_dir_all(root) {
      Ok(()) => Ok(()),
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
      Err(error) => Err(ActivityDeletionError::Unavailable(format!(
        "activity history could not be deleted: {error}"
      ))),
    }
  }

  /// Test teardown only; product erasure checks pending state or a missing key.
  #[cfg(test)]
  pub fn remove(root: &Path) -> Result<(), String> {
    match fs::remove_dir_all(root) {
      Ok(()) => Ok(()),
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
      Err(error) => Err(format!("activity store could not be deleted: {error}")),
    }
  }
}

fn remove_file_if_present(path: &Path) -> Result<(), String> {
  match fs::remove_file(path) {
    Ok(()) => Ok(()),
    Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
    Err(error) => Err(format!("activity file could not be deleted: {error}")),
  }
}

#[cfg(test)]
#[allow(
  clippy::disallowed_methods,
  reason = "tests construct local file fixtures"
)]
mod tests {
  use super::*;
  use chrono::{TimeZone, Utc};

  fn store() -> (ActivityStore, PathBuf) {
    let root = std::env::temp_dir()
      .join(format!("stella-activity-store-{}", uuid::Uuid::new_v4()));
    (ActivityStore::new([9; 32], root.clone()), root)
  }

  fn date(day: u32) -> NaiveDate {
    NaiveDate::from_ymd_opt(2026, 3, day).unwrap()
  }

  fn segment(identifier: &str) -> ActivitySegment {
    ActivitySegment {
      app_identifier: identifier.to_string(),
      app_name: "Private App".to_string(),
      window_title: Some("Confidential draft".to_string()),
      document: Some("/private/draft.docx".to_string()),
      browser_host: None,
      matter_id: None,
      call: false,
      start: Utc.with_ymd_and_hms(2026, 3, 1, 9, 0, 0).unwrap(),
      end: Utc.with_ymd_and_hms(2026, 3, 1, 9, 30, 0).unwrap(),
    }
  }

  fn delete_inactive_history(
    root: &Path,
    current: &str,
  ) -> Result<ActivityDeletionOutcome, ActivityDeletionError> {
    ActivityStore::delete_other_account_history_with_key_lookup(
      root,
      current,
      ActivityOtherHistoryRecovery::Preserve,
      |_| Ok(LocalDataKeyLookup::Found([9; 32])),
    )
  }

  fn pending() -> ActivityPendingBatch {
    let recorded = segment("app");
    ActivityPendingBatch {
      idempotency_key: "review-key".into(),
      entries: serde_json::json!([{"matterId":"matter"}]),
      ranges: vec![vec![crate::activity::ActivityRange {
        start: recorded.start.to_rfc3339(),
        end: recorded.end.to_rfc3339(),
      }]],
    }
  }

  #[test]
  fn closed_batch_survives_restart_and_old_readers_leave_it_alone() {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct PreviousDay {
      pending_batch: Option<ActivityPendingBatch>,
    }
    let (store, root) = store();
    let day = date(1);
    let mut batch = pending();
    batch.entries =
      serde_json::json!([{"matterId":"private-matter","narrative":"private-title"}]);
    let key = &batch.idempotency_key;
    store.save_pending(day, &batch).unwrap();
    let file = store.day_file(day);
    assert_eq!(
      file.load::<PreviousDay>().unwrap().unwrap().pending_batch,
      Some(batch.clone())
    );
    assert!(store.close_batch(day, "other").is_err());
    store.close_batch(day, key).unwrap();
    let reopened = ActivityStore::new(store.key, root.clone());
    assert_eq!(reopened.load_pending(day).unwrap(), None);
    assert_eq!(reopened.closed_batches(day).unwrap(), vec![batch.clone()]);
    assert!(reopened.pending_dates(NaiveDate::MIN).unwrap().is_empty());
    let bytes = fs::read(file.path()).unwrap();
    assert!(matches!(
      file.load_checked::<PreviousDay>(),
      Err(EncryptedReadError::Incompatible(_))
    ));
    assert_eq!(fs::read(file.path()).unwrap(), bytes);
    assert!(reopened.save_pending(day, &batch).is_err());
    let mut next = pending();
    next.idempotency_key = "new-key".into();
    reopened.save_pending(day, &next).unwrap();
    reopened.dismiss_batch(day, key).unwrap();
    assert_eq!(reopened.load_pending(day).unwrap(), Some(next.clone()));
    reopened.cancel_pending(day, &next.idempotency_key).unwrap();
    let raw = file.load::<serde_json::Value>().unwrap().unwrap();
    assert_eq!(
      raw["pendingBatch"]["closed"],
      serde_json::json!([{"idempotencyKey":key,"entries":[],"ranges":batch.ranges}])
    );
    assert!(!raw.to_string().contains("private-"));
    assert!(matches!(
      file.load_checked::<PreviousDay>(),
      Err(EncryptedReadError::Incompatible(_))
    ));
    reopened.delete_day(day).unwrap();
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn matter_learning_round_trips_and_goes_with_all_history() {
    let (store, root) = store();
    let learning = StoredMatterLearning::fixture();
    store.save_matter_learning(&learning).unwrap();
    assert_eq!(
      store.load_matter_learning_checked().unwrap(),
      Some(learning)
    );
    store.delete_all_days().unwrap();
    assert_eq!(store.load_matter_learning_checked().unwrap(), None);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn days_kept_before_scrubbing_read_scrubbed_and_the_sweep_rewrites_them() {
    let (store, root) = store();
    let first = ActivitySegment {
      window_title: Some("Platba kartou 4000 0000 0000 0002 – Outlook".into()),
      document: Some("/Spisy/2024-017/Výpis 4000000000000002.pdf".into()),
      ..segment("com.microsoft.Outlook")
    };
    let second = ActivitySegment {
      window_title: Some("Platba kartou 5500 0000 0000 0004 – Outlook".into()),
      document: Some("/Spisy/2024-017/Výpis 5500000000000004.pdf".into()),
      start: first.end,
      end: first.end + chrono::Duration::minutes(10),
      ..first.clone()
    };
    let saved = serde_json::json!({
      "segments": [first, second],
      "draftedEntries": [{
        "start": first.start.to_rfc3339(),
        "end": first.end.to_rfc3339(),
        "entryId": "entry",
      }],
      "manualAssignments": [{
        "start": second.start.to_rfc3339(),
        "end": second.end.to_rfc3339(),
        "matterId": "matter",
      }],
      "pendingBatch": pending(),
      "gaps": [],
      "optionalDay": {"mode": "future"},
    });
    store.day_file(date(1)).persist(&saved).unwrap();
    let raw = |store: &ActivityStore| {
      store
        .day_file(date(1))
        .load::<serde_json::Value>()
        .unwrap()
        .unwrap()
    };
    // A read scrubs, and the two stretches that now read alike are one.
    let expected = vec![ActivitySegment {
      window_title: Some("Platba kartou [redacted] – Outlook".into()),
      document: Some("/Spisy/2024-017/Výpis [redacted].pdf".into()),
      end: second.end,
      ..first.clone()
    }];
    assert_eq!(store.load_day(date(1)).unwrap(), expected);
    assert_eq!(raw(&store)["segments"], saved["segments"]);
    // The sweep rewrites the file once; nothing else in it changes.
    assert_eq!(store.scrub_history().unwrap(), 1);
    let rewritten = raw(&store);
    assert_eq!(rewritten["scrubVersion"], SCRUB_VERSION);
    assert_eq!(
      rewritten["segments"],
      serde_json::to_value(&expected).unwrap()
    );
    for kept in [
      "draftedEntries",
      "manualAssignments",
      "pendingBatch",
      "optionalDay",
    ] {
      assert_eq!(rewritten[kept], saved[kept], "{kept}");
    }
    assert_eq!(store.scrub_history().unwrap(), 0);
    assert_eq!(store.load_day(date(1)).unwrap(), expected);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn learning_kept_before_scrubbing_forgets_scrubbed_words_and_keeps_rules() {
    let (store, root) = store();
    let rule = serde_json::json!({
      "id": "rule",
      "field": "title",
      "op": "contains",
      "value": "Platba CZ65 0800 0000 1920 0014 5399",
      "matterId": "matter",
    });
    let association = |token: &str| {
      serde_json::json!({
        "token": token, "matterId": "matter", "weight": 2.0, "atMs": 1.0,
      })
    };
    let tally = |field: &str, value: &str| {
      serde_json::json!({
        "field": field, "op": "contains", "value": value,
        "matterId": "matter", "count": 1, "status": "counting",
      })
    };
    store
      .matter_learning_file()
      .persist(&serde_json::json!({
        "revision": 3,
        "learning": {
          "rules": [rule],
          "learned": [
            association("pohledávky"),
            association("cz6508000000192000145399"),
            association("4000000000000002"),
            association("redacted"),
          ],
          "tallies": [
            tally("title", "Platba CZ6508000000192000145399"),
            tally("documentPath", "/Spisy/2024-017/"),
          ],
        },
      }))
      .unwrap();
    let read = store.load_matter_learning_checked().unwrap().unwrap();
    assert_eq!(read.revision, 3);
    assert_eq!(store.scrub_history().unwrap(), 1);
    let stored = store.load_matter_learning_checked().unwrap().unwrap();
    assert_eq!(stored.revision, 4);
    assert_eq!(stored.learning, read.learning);
    let learning = serde_json::to_value(&stored.learning).unwrap();
    assert_eq!(learning["rules"], serde_json::json!([rule]));
    assert_eq!(
      learning["learned"],
      serde_json::json!([association("pohledávky")])
    );
    assert_eq!(
      learning["tallies"],
      serde_json::json!([tally("documentPath", "/Spisy/2024-017/")])
    );
    assert_eq!(stored.learning.rules_to_review(), ["rule"]);
    assert_eq!(store.scrub_history().unwrap(), 0);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn a_day_written_before_gaps_reads_with_none() {
    let day: ActivityDayFile =
      serde_json::from_value(serde_json::json!({"segments": []})).unwrap();
    assert!(day.gaps.is_empty());
  }

  #[test]
  fn the_recording_boundary_includes_kept_gaps() {
    let (store, root) = store();
    let recorded = segment("word");
    let gap = crate::activity::ActivityGap {
      start: recorded.end,
      end: recorded.end + chrono::Duration::minutes(20),
      ended_by: crate::activity::GapEnd::Stop,
      display: crate::activity::GapDisplay::StayedOn,
    };
    store.save_day(date(1), &[recorded]).unwrap();
    store.save_gaps(date(1), &[gap]).unwrap();
    assert_eq!(store.recorded_until(date(1)).unwrap(), Some(gap.end));
    ActivityStore::remove(&root).unwrap();
  }

  fn outage(start: DateTime<Utc>, minutes: i64) -> CaptureOutage {
    CaptureOutage {
      start,
      end: start + chrono::Duration::minutes(minutes),
      reason: crate::activity_capture::StopReason::ReconnectNeeded,
    }
  }

  fn write_outages(store: &ActivityStore, outages: &[CaptureOutage]) {
    assert!(
      store
        .update_outages(store.outage_deletions(), |list| {
          list.extend_from_slice(outages);
        })
        .unwrap()
    );
  }

  #[test]
  fn outages_go_with_their_day_with_retention_and_with_all_history() {
    let (store, root) = store();
    let (day_start, day_end) = crate::activity::local_day_span(date(1));
    let (later_start, _) = crate::activity::local_day_span(date(5));
    let inside = outage(day_start + chrono::Duration::hours(9), 30);
    let across_midnight = outage(day_end - chrono::Duration::minutes(30), 60);
    let later = outage(later_start + chrono::Duration::hours(9), 10);
    write_outages(&store, &[inside, across_midnight, later]);
    let opened = store.outage_deletions();

    store.delete_day(date(1)).unwrap();
    assert_eq!(
      store.load_outages().unwrap(),
      [
        CaptureOutage {
          start: day_end,
          ..across_midnight
        },
        later
      ]
    );
    // What a writer opened before the deletion is not written back.
    assert!(
      !store
        .update_outages(opened, |list| list.push(inside))
        .unwrap()
    );
    assert_eq!(store.load_outages().unwrap().len(), 2);

    // Retention takes outage time before the earliest kept day.
    store.delete_days_before(date(3)).unwrap();
    assert_eq!(store.load_outages().unwrap(), [later]);

    store.delete_all_days().unwrap();
    assert!(store.load_outages().unwrap().is_empty());
    assert!(!store.outages_path().exists());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn unreadable_recovery_discards_an_unreadable_outage_file() {
    let (store, root) = store();
    store.save_day(date(1), &[segment("app")]).unwrap();
    write_outages(&store, &[outage(segment("app").start, 5)]);
    fs::write(store.outages_path(), b"unreadable outages").unwrap();
    assert_eq!(
      store.delete_day(date(1)),
      Err(ActivityDeletionError::Unreadable)
    );
    ActivityStore::remove_unreadable_with_lookup(
      &root,
      ActivityDeletionRecovery::DiscardUnreadable,
      || Ok(LocalDataKeyLookup::Found([9; 32])),
    )
    .unwrap();
    assert!(!store.outages_path().exists());
    assert_eq!(store.load_day(date(1)).unwrap().len(), 1);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn other_account_erasure_takes_its_learning_and_outages_and_only_its_own() {
    let (_, root) = store();
    let current = "a".repeat(64);
    let inactive = "b".repeat(64);
    let kept = ActivityStore::new([9; 32], root.join(&current));
    kept.save_settings(&ActivitySettings::default()).unwrap();
    kept.save_day(date(1), &[segment("app")]).unwrap();
    write_outages(&kept, &[outage(segment("app").start, 5)]);
    let other = ActivityStore::new([9; 32], root.join(&inactive));
    other.save_settings(&ActivitySettings::default()).unwrap();
    other.save_day(date(1), &[segment("app")]).unwrap();
    other
      .save_matter_learning(&StoredMatterLearning::fixture())
      .unwrap();
    write_outages(&other, &[outage(segment("app").start, 5)]);
    let opened = other.outage_deletions();

    ActivityStore::delete_other_account_history_with_key_lookup(
      &root,
      &current,
      ActivityOtherHistoryRecovery::Preserve,
      |namespace| {
        // Only an account's own folder is ever looked up, never the folder
        // that holds them all.
        assert!(
          ActivityStore::is_account_namespace(namespace),
          "{namespace}"
        );
        Ok(LocalDataKeyLookup::Found([9; 32]))
      },
    )
    .unwrap();
    assert!(!other.outages_path().exists());
    assert_eq!(other.load_matter_learning_checked().unwrap(), None);
    assert!(other.load_day(date(1)).unwrap().is_empty());
    assert!(
      !other
        .update_outages(opened, |list| list.push(outage(segment("app").start, 5)))
        .unwrap()
    );
    assert_eq!(kept.load_day(date(1)).unwrap().len(), 1);
    assert_eq!(kept.load_outages().unwrap().len(), 1);
    assert!(kept.load_settings_checked().unwrap().is_some());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn segment_and_gap_rewrites_keep_each_other() {
    let (store, root) = store();
    let recorded = segment("word");
    let gap = crate::activity::ActivityGap {
      start: recorded.end,
      end: recorded.end + chrono::Duration::minutes(20),
      ended_by: crate::activity::GapEnd::Input,
      display: crate::activity::GapDisplay::Locked,
    };
    store
      .save_day(date(1), std::slice::from_ref(&recorded))
      .unwrap();
    store.save_gaps(date(1), &[gap]).unwrap();
    store
      .save_day(date(1), std::slice::from_ref(&recorded))
      .unwrap();
    assert_eq!(store.load_gaps(date(1)).unwrap(), [gap]);
    store.save_gaps(date(1), &[]).unwrap();
    assert_eq!(store.load_day(date(1)).unwrap(), [recorded]);
    assert!(store.load_gaps(date(1)).unwrap().is_empty());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn empty_segment_rewrites_preserve_exact_pending_recovery() {
    let (store, root) = store();
    let pending = pending();
    store.save_pending(date(1), &pending).unwrap();
    store.save_day(date(1), &[]).unwrap();
    assert_eq!(store.load_pending(date(1)).unwrap(), Some(pending));
    assert!(store.load_day(date(1)).unwrap().is_empty());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn assignment_rewrites_preserve_exact_pending_recovery() {
    let (store, root) = store();
    let pending = pending();
    store.save_pending(date(1), &pending).unwrap();
    store.save_assignments(date(1), &[]).unwrap();
    assert_eq!(store.load_pending(date(1)).unwrap(), Some(pending));
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn pending_day_deletion_is_refused_without_changing_ciphertext() {
    let (store, root) = store();
    store.save_pending(date(1), &pending()).unwrap();
    let before = fs::read(store.day_file(date(1)).path()).unwrap();
    assert_eq!(
      store.delete_day(date(1)),
      Err(ActivityDeletionError::PendingBatch)
    );
    assert_eq!(fs::read(store.day_file(date(1)).path()).unwrap(), before);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn all_day_deletion_preflights_pending_before_erasing_any_day() {
    let (store, root) = store();
    store.save_day(date(1), &[segment("app")]).unwrap();
    store.save_pending(date(2), &pending()).unwrap();
    assert_eq!(
      store.delete_all_days(),
      Err(ActivityDeletionError::PendingBatch)
    );
    assert_eq!(store.load_day(date(1)).unwrap().len(), 1);
    assert!(store.load_pending(date(2)).unwrap().is_some());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn retention_preserves_pending_days_and_expires_settled_days() {
    let (store, root) = store();
    let pending = pending();
    store.save_pending(date(1), &pending).unwrap();
    store.save_day(date(2), &[segment("app")]).unwrap();
    assert_eq!(store.delete_days_before(date(3)).unwrap(), 1);
    assert_eq!(store.load_pending(date(1)).unwrap(), Some(pending));
    assert!(store.load_day(date(2)).unwrap().is_empty());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn only_matching_cancellation_or_receipts_can_clear_pending_recovery() {
    let (store, root) = store();
    let pending = pending();
    store.save_pending(date(1), &pending).unwrap();
    let mut changed = pending.clone();
    changed.idempotency_key = "different-key".into();
    assert_eq!(
      store.save_pending(date(1), &changed).unwrap_err(),
      "another activity batch is pending"
    );
    assert_eq!(
      store.cancel_pending(date(1), "different-key").unwrap_err(),
      "activity batch key does not match"
    );
    assert_eq!(
      store.finish_batch(date(1), &[]).unwrap_err(),
      "activity batch receipts do not match"
    );
    assert_eq!(store.load_pending(date(1)).unwrap(), Some(pending.clone()));
    store
      .cancel_pending(date(1), &pending.idempotency_key)
      .unwrap();
    assert!(store.load_pending(date(1)).unwrap().is_none());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn inactive_history_preflight_preserves_every_file_when_recovery_is_pending() {
    let (_, root) = store();
    let current = "a".repeat(64);
    let inactive = "b".repeat(64);
    let account = ActivityStore::new([9; 32], root.join(&inactive));
    account.save_day(date(1), &[segment("app")]).unwrap();
    account.save_pending(date(2), &pending()).unwrap();
    let result = ActivityStore::delete_other_account_history_with_key_lookup(
      &root,
      &current,
      ActivityOtherHistoryRecovery::Preserve,
      |_| Ok(LocalDataKeyLookup::Found([9; 32])),
    );
    assert_eq!(result, Err(ActivityDeletionError::PendingBatch));
    assert_eq!(
      ActivityStore::delete_other_account_history_with_key_lookup(
        &root,
        &current,
        ActivityOtherHistoryRecovery::DiscardUnrecoverable,
        |_| Ok(LocalDataKeyLookup::Found([9; 32])),
      ),
      Err(ActivityDeletionError::PendingBatch),
    );
    assert_eq!(account.load_day(date(1)).unwrap().len(), 1);
    assert!(account.load_pending(date(2)).unwrap().is_some());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn inactive_history_preserves_ciphertext_when_its_key_is_unavailable() {
    let (_, root) = store();
    let current = "a".repeat(64);
    let account = ActivityStore::new([9; 32], root.join("b".repeat(64)));
    account.save_pending(date(1), &pending()).unwrap();
    assert_eq!(
      ActivityStore::delete_other_account_history_with_key_lookup(
        &root,
        &current,
        ActivityOtherHistoryRecovery::Preserve,
        |_| Ok(LocalDataKeyLookup::Missing)
      ),
      Err(ActivityDeletionError::KeyMissing)
    );
    assert!(matches!(
      ActivityStore::delete_other_account_history_with_key_lookup(
        &root,
        &current,
        ActivityOtherHistoryRecovery::DiscardUnrecoverable,
        |_| Err("keychain unavailable".into())
      ),
      Err(ActivityDeletionError::Unavailable(_))
    ));
    assert!(account.load_pending(date(1)).unwrap().is_some());
    assert!(matches!(
      ActivityStore::delete_other_account_history_with_key_lookup(
        &root,
        &current,
        ActivityOtherHistoryRecovery::Preserve,
        |_| Ok(LocalDataKeyLookup::Found([8; 32]))
      ),
      Err(ActivityDeletionError::Unreadable)
    ));
    assert!(account.load_pending(date(1)).unwrap().is_some());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn confirmed_missing_key_erasure_removes_unrecoverable_history() {
    let (store, root) = store();
    store.save_pending(date(1), &pending()).unwrap();
    assert_eq!(
      ActivityStore::remove_missing_key_with_lookup(
        &root,
        ActivityDeletionRecovery::Preserve,
        || Ok(LocalDataKeyLookup::Missing),
      ),
      Err(ActivityDeletionError::KeyMissing),
    );
    assert!(store.load_pending(date(1)).unwrap().is_some());
    assert_eq!(
      ActivityStore::remove_missing_key_with_lookup(
        &root,
        ActivityDeletionRecovery::DiscardUnreadable,
        || Ok(LocalDataKeyLookup::Missing)
      ),
      Err(ActivityDeletionError::KeyMissing),
    );
    assert!(store.load_pending(date(1)).unwrap().is_some());
    ActivityStore::remove_missing_key_with_lookup(
      &root,
      ActivityDeletionRecovery::DiscardMissingKey,
      || Ok(LocalDataKeyLookup::Missing),
    )
    .unwrap();
    assert!(!root.exists());
  }

  #[test]
  fn confirmed_erasure_still_refuses_transient_or_recovered_keys() {
    let (store, root) = store();
    store.save_pending(date(1), &pending()).unwrap();
    for lookup in [
      Err("keychain unavailable".into()),
      Ok(LocalDataKeyLookup::Found([9; 32])),
    ] {
      assert!(matches!(
        ActivityStore::remove_missing_key_with_lookup(
          &root,
          ActivityDeletionRecovery::DiscardMissingKey,
          || lookup,
        ),
        Err(ActivityDeletionError::Unavailable(_)),
      ));
      assert!(store.load_pending(date(1)).unwrap().is_some());
    }
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn confirmed_inactive_erasure_removes_only_definitely_missing_key_history() {
    let (_, root) = store();
    let current = "a".repeat(64);
    let inactive_root = root.join("b".repeat(64));
    let account = ActivityStore::new([9; 32], inactive_root.clone());
    account.save_settings(&ActivitySettings::default()).unwrap();
    account.save_pending(date(1), &pending()).unwrap();
    ActivityStore::delete_other_account_history_with_key_lookup(
      &root,
      &current,
      ActivityOtherHistoryRecovery::DiscardUnrecoverable,
      |_| Ok(LocalDataKeyLookup::Missing),
    )
    .unwrap();
    assert!(account.load_pending(date(1)).unwrap().is_none());
    assert!(!inactive_root.exists());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn envelope_version_999_survives_confirmed_missing_key_erasure() {
    let (store, root) = store();
    store.save_pending(date(1), &pending()).unwrap();
    let path = store.day_file(date(1)).path().to_path_buf();
    let original = br#"{"version":999,"futureCiphertext":{"data":"saved"}}"#;
    fs::write(&path, original).unwrap();
    assert!(matches!(
      ActivityStore::remove_missing_key_with_lookup(
        &root,
        ActivityDeletionRecovery::DiscardMissingKey,
        || Ok(LocalDataKeyLookup::Missing)
      ),
      Err(ActivityDeletionError::Incompatible)
    ));
    assert_eq!(fs::read(&path).unwrap(), original);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn noncanonical_version_999_survives_retention_and_keyed_all_days_erasure() {
    let (store, root) = store();
    store.save_day(date(1), &[segment("app")]).unwrap();
    let path = root.join(DAYS_DIR_NAME).join("future-history.encrypted");
    let original = br#"{"version":999,"futureCiphertext":{"data":"saved"}}"#;
    fs::write(&path, original).unwrap();
    assert_eq!(store.delete_days_before(date(2)).unwrap(), 1);
    assert_eq!(fs::read(&path).unwrap(), original);
    assert!(matches!(
      store.delete_all_days(),
      Err(ActivityDeletionError::Incompatible)
    ));
    assert_eq!(fs::read(&path).unwrap(), original);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn future_root_envelope_survives_confirmed_missing_key_erasure() {
    let (store, root) = store();
    store.save_pending(date(1), &pending()).unwrap();
    let path = root.join("future-store.encrypted");
    let original = br#"{"version":999,"futureCiphertext":{"data":"saved"}}"#;
    fs::write(&path, original).unwrap();
    assert!(matches!(
      ActivityStore::remove_missing_key_with_lookup(
        &root,
        ActivityDeletionRecovery::DiscardMissingKey,
        || Ok(LocalDataKeyLookup::Missing)
      ),
      Err(ActivityDeletionError::Incompatible)
    ));
    assert_eq!(fs::read(&path).unwrap(), original);
    assert!(store.day_file(date(1)).path().exists());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn missing_and_noninteger_root_versions_refuse_missing_key_erasure() {
    for envelope in [
      serde_json::json!({"futureCiphertext":"saved"}),
      serde_json::json!({"version":"1"}),
      serde_json::json!({"version":1.5}),
      serde_json::json!({"version":null}),
    ] {
      let (store, root) = store();
      store.save_pending(date(1), &pending()).unwrap();
      let path = root.join("future-store.encrypted");
      let original = serde_json::to_vec(&envelope).unwrap();
      fs::write(&path, &original).unwrap();
      assert!(matches!(
        ActivityStore::remove_missing_key_with_lookup(
          &root,
          ActivityDeletionRecovery::DiscardMissingKey,
          || Ok(LocalDataKeyLookup::Missing)
        ),
        Err(ActivityDeletionError::Incompatible)
      ));
      assert_eq!(fs::read(&path).unwrap(), original);
      assert!(store.day_file(date(1)).path().exists());
      ActivityStore::remove(&root).unwrap();
    }
  }

  #[test]
  fn root_header_scan_ignores_unrelated_directories() {
    let (store, root) = store();
    store.save_pending(date(1), &pending()).unwrap();
    fs::create_dir(root.join("unrelated")).unwrap();
    assert_eq!(
      ActivityStore::check_root_envelope_compatibility(&root),
      Ok(())
    );
    assert_eq!(store.load_pending(date(1)).unwrap(), Some(pending()));
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  #[cfg(unix)]
  fn missing_key_erasure_preserves_linked_file_and_day_directory_targets() {
    use std::os::unix::fs::symlink;
    let (_, root) = store();
    let (outside_store, outside) = store();
    outside_store.save_pending(date(1), &pending()).unwrap();
    let outside_file = outside.join("future-store.encrypted");
    let original = br#"{"version":999,"futureCiphertext":{"data":"saved"}}"#;
    fs::write(&outside_file, original).unwrap();
    let day_path = outside_store.day_file(date(1)).path().to_path_buf();
    let saved_day = fs::read(&day_path).unwrap();
    fs::create_dir(&root).unwrap();
    symlink(&outside_file, root.join("linked.encrypted")).unwrap();
    symlink(outside.join(DAYS_DIR_NAME), root.join(DAYS_DIR_NAME)).unwrap();
    ActivityStore::remove_missing_key_with_lookup(
      &root,
      ActivityDeletionRecovery::DiscardMissingKey,
      || Ok(LocalDataKeyLookup::Missing),
    )
    .unwrap();
    assert!(!root.exists());
    assert_eq!(fs::read(&outside_file).unwrap(), original);
    assert_eq!(fs::read(&day_path).unwrap(), saved_day);
    ActivityStore::remove(&outside).unwrap();
  }

  #[test]
  fn incompatible_missing_key_history_blocks_every_inactive_root_erasure() {
    let (_, root) = store();
    let current = "a".repeat(64);
    let settled = ActivityStore::new([9; 32], root.join("b".repeat(64)));
    settled.save_day(date(1), &[segment("app")]).unwrap();
    let future = ActivityStore::new([9; 32], root.join("c".repeat(64)));
    future.save_pending(date(1), &pending()).unwrap();
    let path = future.day_file(date(1)).path().to_path_buf();
    let original = br#"{"version":999,"futureCiphertext":{"data":"saved"}}"#;
    fs::write(&path, original).unwrap();
    assert!(matches!(
      ActivityStore::delete_other_account_history_with_key_lookup(
        &root,
        &current,
        ActivityOtherHistoryRecovery::DiscardUnrecoverable,
        |_| Ok(LocalDataKeyLookup::Missing)
      ),
      Err(ActivityDeletionError::Incompatible)
    ));
    assert!(settled.day_file(date(1)).path().exists());
    assert_eq!(fs::read(&path).unwrap(), original);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn recording_boundary_skips_incompatible_day_and_still_reports_corrupt_day() {
    for incompatible_date in [date(1), date(2)] {
      let (store, root) = store();
      for day in [date(1), date(2)] {
        store.save_day(day, &[segment("app")]).unwrap();
        let content = if day == incompatible_date {
          br#"{"version":999}"#.as_slice()
        } else {
          b"invalid envelope".as_slice()
        };
        fs::write(store.day_file(day).path(), content).unwrap();
      }
      assert!(matches!(
        store.recorded_until(date(1)),
        Err(EncryptedReadError::Unreadable(_))
      ));
      ActivityStore::remove(&root).unwrap();
    }
  }

  #[test]
  fn confirmed_inactive_cleanup_handles_missing_and_unreadable_history_together() {
    let (_, root) = store();
    let current = "a".repeat(64);
    let missing = "b".repeat(64);
    let unreadable = "c".repeat(64);
    let current_store = ActivityStore::new([9; 32], root.join(&current));
    current_store.save_pending(date(1), &pending()).unwrap();
    let missing_store = ActivityStore::new([9; 32], root.join(&missing));
    missing_store
      .save_settings(&ActivitySettings::default())
      .unwrap();
    missing_store.save_pending(date(1), &pending()).unwrap();
    let unreadable_store = ActivityStore::new([8; 32], root.join(&unreadable));
    unreadable_store
      .save_settings(&ActivitySettings::default())
      .unwrap();
    unreadable_store.save_pending(date(1), &pending()).unwrap();
    ActivityStore::delete_other_account_history_with_key_lookup(
      &root,
      &current,
      ActivityOtherHistoryRecovery::DiscardUnrecoverable,
      |namespace| {
        Ok(if namespace == missing {
          LocalDataKeyLookup::Missing
        } else {
          LocalDataKeyLookup::Found([9; 32])
        })
      },
    )
    .unwrap();
    assert!(!missing_store.root.exists());
    assert!(unreadable_store.day_dates().unwrap().is_empty());
    assert!(!unreadable_store.root.join(SETTINGS_FILE_NAME).exists());
    assert!(current_store.load_pending(date(1)).unwrap().is_some());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn inactive_cleanup_rechecks_keys_before_removing_any_file() {
    let (_, root) = store();
    let current = "a".repeat(64);
    let account = ActivityStore::new([9; 32], root.join("b".repeat(64)));
    account.save_day(date(1), &[segment("app")]).unwrap();
    let mut reads = 0;
    let result = ActivityStore::delete_other_account_history_with_key_lookup(
      &root,
      &current,
      ActivityOtherHistoryRecovery::DiscardUnrecoverable,
      |_| {
        reads += 1;
        Ok(LocalDataKeyLookup::Found(if reads < 3 {
          [9; 32]
        } else {
          [8; 32]
        }))
      },
    );
    assert!(matches!(result, Err(ActivityDeletionError::Unavailable(_))));
    assert_eq!(account.load_day(date(1)).unwrap().len(), 1);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn inactive_cleanup_preserves_all_roots_when_settings_require_a_newer_app() {
    let (_, root) = store();
    let current = "a".repeat(64);
    let missing = "b".repeat(64);
    let incompatible = "c".repeat(64);
    let missing_store = ActivityStore::new([9; 32], root.join(&missing));
    missing_store.save_day(date(1), &[segment("app")]).unwrap();
    let future_store = ActivityStore::new([9; 32], root.join(&incompatible));
    let mut settings = serde_json::to_value(ActivitySettings::default()).unwrap();
    settings["recordingStatus"] = serde_json::json!("futureMode");
    future_store.settings_file().persist(&settings).unwrap();
    let original = fs::read(future_store.settings_file().path()).unwrap();
    assert!(matches!(
      ActivityStore::delete_other_account_history_with_key_lookup(
        &root,
        &current,
        ActivityOtherHistoryRecovery::DiscardUnrecoverable,
        |namespace| Ok(if namespace == missing {
          LocalDataKeyLookup::Missing
        } else {
          LocalDataKeyLookup::Found([9; 32])
        })
      ),
      Err(ActivityDeletionError::Incompatible)
    ));
    assert!(missing_store.day_file(date(1)).path().exists());
    assert_eq!(
      fs::read(future_store.settings_file().path()).unwrap(),
      original
    );
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn confirmed_unreadable_recovery_preserves_every_readable_pending_and_history_file() {
    let (store, root) = store();
    store.save_settings(&ActivitySettings::default()).unwrap();
    fs::write(store.settings_file().path(), b"unreadable settings").unwrap();
    store.save_day(date(1), &[segment("app")]).unwrap();
    let pending = pending();
    store.save_pending(date(2), &pending).unwrap();
    store.save_day(date(3), &[segment("app")]).unwrap();
    fs::write(store.day_file(date(3)).path(), b"unreadable day").unwrap();
    ActivityStore::remove_unreadable_with_lookup(
      &root,
      ActivityDeletionRecovery::DiscardUnreadable,
      || Ok(LocalDataKeyLookup::Found([9; 32])),
    )
    .unwrap();
    assert!(store.load_settings_checked().unwrap().is_none());
    assert_eq!(store.load_day(date(1)).unwrap().len(), 1);
    assert_eq!(store.load_pending(date(2)).unwrap(), Some(pending));
    assert!(store.load_day(date(3)).unwrap().is_empty());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn unreadable_recovery_rechecks_restored_keys_and_preserves_now_readable_pending() {
    let (store, root) = store();
    store.save_settings(&ActivitySettings::default()).unwrap();
    let pending = pending();
    store.save_pending(date(1), &pending).unwrap();
    let before = fs::read(store.day_file(date(1)).path()).unwrap();
    let mut keys = [[8; 32], [9; 32]].into_iter();
    ActivityStore::remove_unreadable_with_lookup(
      &root,
      ActivityDeletionRecovery::DiscardUnreadable,
      || Ok(LocalDataKeyLookup::Found(keys.next().unwrap())),
    )
    .unwrap();
    assert_eq!(fs::read(store.day_file(date(1)).path()).unwrap(), before);
    assert_eq!(store.load_pending(date(1)).unwrap(), Some(pending));
    assert!(store.load_settings_checked().unwrap().is_some());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn unreadable_recovery_refuses_transient_key_or_file_reads() {
    let (store, root) = store();
    let pending = pending();
    store.save_pending(date(1), &pending).unwrap();
    assert!(matches!(
      ActivityStore::remove_unreadable_with_lookup(
        &root,
        ActivityDeletionRecovery::DiscardUnreadable,
        || Err("keychain unavailable".into())
      ),
      Err(ActivityDeletionError::Unavailable(_))
    ));
    fs::create_dir(store.settings_file().path()).unwrap();
    assert!(matches!(
      ActivityStore::remove_unreadable_with_lookup(
        &root,
        ActivityDeletionRecovery::DiscardUnreadable,
        || Ok(LocalDataKeyLookup::Found([9; 32]))
      ),
      Err(ActivityDeletionError::Unavailable(_))
    ));
    assert_eq!(store.load_pending(date(1)).unwrap(), Some(pending));
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn expired_unreadable_files_are_skipped_by_both_startup_scans() {
    let (store, root) = store();
    store.save_day(date(1), &[segment("app")]).unwrap();
    fs::write(store.day_file(date(1)).path(), b"unreadable ciphertext").unwrap();
    let pending = pending();
    store.save_pending(date(3), &pending).unwrap();
    assert_eq!(store.recorded_until(date(2)).unwrap(), None);
    assert_eq!(store.pending_dates(date(2)).unwrap(), vec![date(3)]);
    assert!(matches!(
      store.recorded_until(date(1)),
      Err(EncryptedReadError::Unreadable(_))
    ));
    assert!(matches!(
      store.pending_dates(date(1)),
      Err(EncryptedReadError::Unreadable(_))
    ));
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn incompatible_settings_survive_writes_and_independent_unreadable_recovery() {
    let (store, root) = store();
    let mut settings = serde_json::to_value(ActivitySettings::default()).unwrap();
    settings["recordingStatus"] = serde_json::json!("futureMode");
    store.settings_file().persist(&settings).unwrap();
    let original = fs::read(store.settings_file().path()).unwrap();
    assert!(matches!(
      store.load_settings_checked(),
      Err(EncryptedReadError::Incompatible(_))
    ));
    assert!(store.save_settings(&ActivitySettings::default()).is_err());
    store.save_pending(date(1), &pending()).unwrap();
    store.save_day(date(2), &[segment("app")]).unwrap();
    fs::write(store.day_file(date(2)).path(), b"invalid envelope").unwrap();
    ActivityStore::remove_unreadable_with_lookup(
      &root,
      ActivityDeletionRecovery::DiscardUnreadable,
      || Ok(LocalDataKeyLookup::Found([9; 32])),
    )
    .unwrap();
    assert_eq!(fs::read(store.settings_file().path()).unwrap(), original);
    assert_eq!(store.load_pending(date(1)).unwrap(), Some(pending()));
    assert!(!store.day_file(date(2)).path().exists());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn optional_settings_fields_survive_known_setting_changes() {
    let (store, root) = store();
    let extra = serde_json::json!({"mode": "future", "options": [1, 2]});
    let mut saved = serde_json::to_value(ActivitySettings::default()).unwrap();
    saved["optionalSettings"] = extra.clone();
    store.settings_file().persist(&saved).unwrap();
    store
      .save_settings(&ActivitySettings {
        recording_status: crate::activity::ActivityRecordingStatus::Paused,
        ..ActivitySettings::default()
      })
      .unwrap();
    let rewritten = store
      .settings_file()
      .load::<serde_json::Value>()
      .unwrap()
      .unwrap();
    assert_eq!(rewritten["optionalSettings"], extra);
    assert_eq!(rewritten["recordingStatus"], "paused");
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn optional_day_fields_survive_rewrites_and_empty_known_content() {
    let (store, root) = store();
    let pending = pending();
    let extra = serde_json::json!({"items": [{"mode": "future"}]});
    let saved = serde_json::json!({
      "segments": [segment("app")],
      "draftedEntries": [],
      "manualAssignments": [],
      "pendingBatch": pending,
      "optionalDay": extra,
    });
    store.day_file(date(1)).persist(&saved).unwrap();
    store.save_day(date(1), &[]).unwrap();
    assert_eq!(store.load_pending(date(1)).unwrap(), Some(pending.clone()));
    store
      .cancel_pending(date(1), &pending.idempotency_key)
      .unwrap();
    let rewritten = store
      .day_file(date(1))
      .load::<serde_json::Value>()
      .unwrap()
      .unwrap();
    assert_eq!(rewritten["optionalDay"], saved["optionalDay"]);
    assert_eq!(rewritten["segments"], serde_json::json!([]));
    assert_eq!(rewritten["pendingBatch"], serde_json::Value::Null);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn newer_day_envelope_survives_deletion_and_unreadable_recovery() {
    let (store, root) = store();
    store.save_day(date(1), &[segment("app")]).unwrap();
    let path = store.day_file(date(1)).path().to_path_buf();
    let mut envelope: serde_json::Value =
      serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    envelope["version"] = serde_json::json!(999);
    let original = serde_json::to_vec(&envelope).unwrap();
    fs::write(&path, &original).unwrap();
    assert_eq!(
      store.delete_day(date(1)),
      Ok(ActivityDeletionOutcome::NewerDaysKept)
    );
    store.save_day(date(2), &[segment("app")]).unwrap();
    fs::write(store.day_file(date(2)).path(), b"invalid envelope").unwrap();
    ActivityStore::remove_unreadable_with_lookup(
      &root,
      ActivityDeletionRecovery::DiscardUnreadable,
      || Ok(LocalDataKeyLookup::Found([9; 32])),
    )
    .unwrap();
    assert_eq!(fs::read(&path).unwrap(), original);
    assert!(!store.day_file(date(2)).path().exists());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn retention_skips_unreadable_expired_days_and_continues_sweeping() {
    let (store, root) = store();
    store.save_day(date(1), &[segment("app")]).unwrap();
    fs::write(store.day_file(date(1)).path(), b"unreadable ciphertext").unwrap();
    store.save_day(date(2), &[segment("app")]).unwrap();
    let pending = pending();
    store.save_pending(date(3), &pending).unwrap();
    assert_eq!(store.delete_days_before(date(4)).unwrap(), 1);
    assert!(store.day_file(date(1)).path().exists());
    assert!(store.load_day(date(1)).is_err());
    assert!(store.load_day(date(2)).unwrap().is_empty());
    assert_eq!(store.load_pending(date(3)).unwrap(), Some(pending));
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn review_state_survives_flush_and_receipts_atomically_clear_pending() {
    let (store, root) = store();
    let day = date(1);
    let range = crate::activity::ActivityRange {
      start: "2026-03-01T09:00:00Z".into(),
      end: "2026-03-01T09:30:00Z".into(),
    };
    let pending = ActivityPendingBatch {
      idempotency_key: "private-retry-key".into(),
      entries: serde_json::json!([{"matterId":"matter"}]),
      ranges: vec![vec![range.clone()]],
    };
    let assignment = ActivityManualAssignment {
      start: range.start.clone(),
      end: range.end.clone(),
      matter_id: "matter".into(),
      matter: Some(crate::activity::ActivityAssignedMatter {
        id: "matter".into(),
        name: "Private matter".into(),
        reference: None,
        color: None,
        client_name: None,
      }),
    };
    store
      .save_assignments(day, std::slice::from_ref(&assignment))
      .unwrap();
    store.save_pending(day, &pending).unwrap();
    store.save_day(day, &[segment("word")]).unwrap();
    assert_eq!(store.load_pending(day).unwrap(), Some(pending));
    assert_eq!(
      store.load_assignments(day).unwrap(),
      vec![assignment.clone()]
    );
    let ciphertext = fs::read(store.day_file(day).path()).unwrap();
    assert!(
      !ciphertext
        .windows(b"Private matter".len())
        .any(|window| window == b"Private matter")
    );
    let marker = ActivityDraftedEntry {
      start: range.start,
      end: range.end,
      entry_id: "entry".into(),
    };
    store
      .finish_batch(day, std::slice::from_ref(&marker))
      .unwrap();
    assert!(store.load_pending(day).unwrap().is_none());
    assert_eq!(store.load_drafted(day).unwrap(), vec![marker]);
    assert_eq!(store.load_assignments(day).unwrap(), vec![assignment]);
    assert_eq!(store.load_day(day).unwrap(), vec![segment("word")]);
    fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn skipped_rows_and_kept_receipts_survive_flushes_and_keep_a_pending_batch() {
    let (store, root) = store();
    let day = date(1);
    let range = crate::activity::ActivityRange {
      start: "2026-03-01T09:00:00Z".into(),
      end: "2026-03-01T09:30:00Z".into(),
    };
    let pending = ActivityPendingBatch {
      idempotency_key: "retry-key".into(),
      entries: serde_json::json!([{"matterId":"matter"}]),
      ranges: vec![vec![range.clone()]],
    };
    let kept = ActivityDraftedEntry {
      start: "2026-03-01T08:00:00Z".into(),
      end: "2026-03-01T08:30:00Z".into(),
      entry_id: "kept".into(),
    };
    let gone = ActivityDraftedEntry {
      start: "2026-03-01T10:00:00Z".into(),
      end: "2026-03-01T10:30:00Z".into(),
      entry_id: "gone".into(),
    };
    store.save_day(day, &[segment("word")]).unwrap();
    store.record_drafted(day, kept.clone()).unwrap();
    store.record_drafted(day, gone).unwrap();
    store.save_pending(day, &pending).unwrap();
    store.save_skipped(day, &["matter".to_string()]).unwrap();
    store
      .save_drafted(day, std::slice::from_ref(&kept))
      .unwrap();
    store
      .save_day(day, &[segment("word"), segment("mail")])
      .unwrap();
    assert_eq!(store.load_skipped(day).unwrap(), vec!["matter".to_string()]);
    assert_eq!(store.load_drafted(day).unwrap(), vec![kept]);
    assert_eq!(store.load_pending(day).unwrap(), Some(pending));
    store.save_skipped(day, &[]).unwrap();
    assert!(store.load_skipped(day).unwrap().is_empty());
    fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn draft_markers_survive_segment_flushes_and_stay_in_their_day_and_account() {
    let (store_a, root_a) = store();
    let (store_b, root_b) = store();
    let day = date(7);
    store_a.save_day(day, &[segment("app")]).unwrap();
    store_a
      .record_drafted(
        day,
        ActivityDraftedEntry {
          start: "2026-10-07T08:00:00Z".into(),
          end: "2026-10-07T08:12:00Z".into(),
          entry_id: "entry_a".into(),
        },
      )
      .unwrap();
    store_a.save_day(day, &[segment("app_updated")]).unwrap();
    assert_eq!(store_a.load_drafted(day).unwrap()[0].entry_id, "entry_a");
    assert!(store_a.load_drafted(date(8)).unwrap().is_empty());
    assert!(store_b.load_drafted(day).unwrap().is_empty());
    let restored = ActivityStore::new(store_a.key, root_a.clone());
    assert_eq!(restored.load_drafted(day).unwrap()[0].entry_id, "entry_a");
    store_a.delete_day(day).unwrap();
    assert!(store_a.load_drafted(day).unwrap().is_empty());
    fs::remove_dir_all(root_a).unwrap();
    assert!(!root_b.exists());
  }

  #[test]
  fn days_round_trip_encrypted_and_bound_to_their_date() {
    let (store, root) = store();
    store
      .save_day(date(1), &[segment("com.example.private")])
      .unwrap();

    let path = store.day_file(date(1)).path().to_path_buf();
    let raw = fs::read_to_string(&path).unwrap();
    assert!(!raw.contains("com.example.private"));
    assert!(!raw.contains("Private App"));
    assert!(!raw.contains("Confidential draft"));
    assert!(!raw.contains("/private/draft.docx"));
    assert_eq!(
      store.load_day(date(1)).unwrap(),
      [segment("com.example.private")]
    );

    // A day file moved to another date does not read as that date.
    fs::rename(&path, store.day_file(date(2)).path()).unwrap();
    assert!(store.load_day(date(2)).is_err());
    assert!(store.load_day(date(1)).unwrap().is_empty());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn encrypted_files_without_detail_fields_keep_default_off_consent_and_load_days() {
    let (store, root) = store();
    store.ensure_dirs().unwrap();
    store
      .settings_file()
      .persist(&serde_json::json!({
        "recordingStatus": "recording",
        "retention": "month",
        "excludedApps": [],
      }))
      .unwrap();
    let original = segment("word");
    store
      .day_file(date(1))
      .persist(&serde_json::json!({ "segments": [{
        "appIdentifier": original.app_identifier,
        "appName": original.app_name,
        "start": original.start,
        "end": original.end,
      }]}))
      .unwrap();
    let settings = store.load_settings_checked().unwrap().unwrap();
    assert!(!settings.capture_details);
    assert!(settings.app_name_only_apps.is_empty());
    assert!(settings.browser_title_apps.is_empty());
    let recorded = store.load_day(date(1)).unwrap();
    assert_eq!(recorded.len(), 1);
    assert!(recorded[0].window_title.is_none());
    assert!(recorded[0].document.is_none());
    assert_eq!(recorded[0].start, original.start);
    assert_eq!(recorded[0].end, original.end);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn retention_deletes_only_older_days_and_stray_temporaries() {
    let (store, root) = store();
    for day in [1, 2, 3] {
      store.save_day(date(day), &[segment("app")]).unwrap();
    }
    let temporary = store.days_dir().join("2026-03-03.json.123.abc.tmp");
    fs::write(&temporary, b"partial").unwrap();

    assert_eq!(store.delete_days_before(date(2)).unwrap(), 1);
    assert!(store.load_day(date(1)).unwrap().is_empty());
    assert_eq!(store.load_day(date(2)).unwrap().len(), 1);
    assert!(!temporary.exists());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn invalid_current_namespaces_cannot_count_or_delete_any_account_history() {
    let (_, root) = store();
    let current = "a".repeat(64);
    let inactive = "b".repeat(64);
    for namespace in [&current, &inactive] {
      let days = root.join(namespace).join(DAYS_DIR_NAME);
      fs::create_dir_all(&days).unwrap();
      fs::write(days.join("2020-01-01.json.enc"), b"preserved ciphertext").unwrap();
      fs::write(
        days.join("interrupted.tmp"),
        b"preserved partial ciphertext",
      )
      .unwrap();
    }
    for invalid in [
      String::new(),
      "not-a-hash".to_string(),
      "a".repeat(63),
      "a".repeat(65),
      "g".repeat(64),
      format!("../{}", "a".repeat(61)),
    ] {
      assert_eq!(
        ActivityStore::other_account_history_days(&root, &invalid).unwrap_err(),
        "activity account namespace is invalid"
      );
      assert_eq!(
        ActivityStore::delete_other_account_history(
          &root,
          &invalid,
          ActivityOtherHistoryRecovery::Preserve
        )
        .unwrap_err(),
        ActivityDeletionError::Unavailable(
          "activity account namespace is invalid".into()
        )
      );
      for namespace in [&current, &inactive] {
        let days = root.join(namespace).join(DAYS_DIR_NAME);
        assert_eq!(
          fs::read(days.join("2020-01-01.json.enc")).unwrap(),
          b"preserved ciphertext"
        );
        assert_eq!(
          fs::read(days.join("interrupted.tmp")).unwrap(),
          b"preserved partial ciphertext"
        );
      }
    }
    assert_eq!(
      ActivityStore::other_account_history_days(&root, &current).unwrap(),
      1
    );
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn inactive_history_refuses_unavailable_metadata_before_any_erasure() {
    let (_, root) = store();
    let current = "a".repeat(64);
    let account = ActivityStore::new([9; 32], root.join("b".repeat(64)));
    account.save_day(date(1), &[segment("app")]).unwrap();
    fs::create_dir(account.settings_file().path()).unwrap();
    let day_path = account.day_file(date(1)).path().to_path_buf();
    let original = fs::read(&day_path).unwrap();
    let temporary = account.days_dir().join("interrupted.tmp");
    fs::write(&temporary, b"partial").unwrap();
    assert!(matches!(
      delete_inactive_history(&root, &current),
      Err(ActivityDeletionError::Unavailable(_))
    ));
    assert_eq!(fs::read(&day_path).unwrap(), original);
    assert!(account.settings_file().path().is_dir());
    assert_eq!(fs::read(&temporary).unwrap(), b"partial");
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  #[cfg(unix)]
  fn inactive_history_operations_ignore_symlinks_at_every_directory_level() {
    use std::os::unix::fs::symlink;
    let (_, root) = store();
    let (_, outside) = store();
    let outside_days = outside.join(DAYS_DIR_NAME);
    fs::create_dir_all(&outside_days).unwrap();
    let outside_file = outside_days.join("2020-01-01.json.enc");
    fs::write(&outside_file, b"preserved").unwrap();
    fs::create_dir_all(&root).unwrap();
    symlink(&outside, root.join("a".repeat(64))).unwrap();
    let days_link_namespace = root.join("b".repeat(64));
    fs::create_dir(&days_link_namespace).unwrap();
    symlink(&outside_days, days_link_namespace.join(DAYS_DIR_NAME)).unwrap();
    let days = root.join("c".repeat(64)).join(DAYS_DIR_NAME);
    fs::create_dir_all(&days).unwrap();
    let linked_file = days.join("2020-01-01.json.enc");
    symlink(&outside_file, &linked_file).unwrap();
    let linked_temp = days.join("interrupted.tmp");
    symlink(&outside_file, &linked_temp).unwrap();
    ActivityStore::new([9; 32], root.join("c".repeat(64)))
      .save_day(date(3), &[segment("app")])
      .unwrap();
    let current = "f".repeat(64);
    assert_eq!(
      ActivityStore::other_account_history_days(&root, &current).unwrap(),
      1
    );
    delete_inactive_history(&root, &current).unwrap();
    assert_eq!(
      ActivityStore::other_account_history_days(&root, &current).unwrap(),
      0
    );
    assert_eq!(fs::read(&outside_file).unwrap(), b"preserved");
    assert!(
      fs::symlink_metadata(&linked_file)
        .unwrap()
        .file_type()
        .is_symlink()
    );
    assert!(
      fs::symlink_metadata(&linked_temp)
        .unwrap()
        .file_type()
        .is_symlink()
    );
    let root_link = root.with_extension("link");
    symlink(&root, &root_link).unwrap();
    assert_eq!(
      ActivityStore::other_account_history_days(&root_link, &current).unwrap(),
      0
    );
    delete_inactive_history(&root_link, &current).unwrap();
    fs::remove_file(root_link).unwrap();
    ActivityStore::remove(&root).unwrap();
    ActivityStore::remove(&outside).unwrap();
  }

  #[test]
  fn saving_an_empty_day_removes_it() {
    let (store, root) = store();
    store.save_day(date(1), &[segment("app")]).unwrap();
    store.save_day(date(1), &[]).unwrap();
    assert!(!store.day_file(date(1)).path().exists());
    assert!(ActivityStore::has_data(&root));
    store.delete_all_days().unwrap();
    ActivityStore::remove(&root).unwrap();
    assert!(!ActivityStore::has_data(&root));
  }

  #[test]
  fn newer_day_records_into_sidecar_with_own_aad_and_never_touches_primary() {
    let (store, root) = store();
    let day = date(1);
    store.save_day(day, &[segment("morning")]).unwrap();
    let primary_path = store.day_file(day).path().to_path_buf();
    let primary_bytes = br#"{"version":999,"futureCiphertext":"kept"}"#.to_vec();
    fs::write(&primary_path, &primary_bytes).unwrap();

    assert!(store.is_newer_format_day(day).unwrap());
    assert_eq!(
      ActivityStore::check_store_envelope_compatibility(&root),
      Ok(())
    );
    assert!(matches!(
      ActivityStore::check_root_envelope_compatibility(&root),
      Err(EncryptedReadError::Incompatible(_))
    ));
    assert!(store.load_day(day).unwrap().is_empty());

    let recorded = segment("afternoon");
    let gap = ActivityGap {
      start: recorded.end,
      end: recorded.end + chrono::Duration::minutes(15),
      ended_by: crate::activity::GapEnd::Input,
      display: crate::activity::GapDisplay::Locked,
    };
    store
      .save_day(day, std::slice::from_ref(&recorded))
      .unwrap();
    store.save_gaps(day, &[gap]).unwrap();

    // Primary file was never modified; sidecar holds the new activity.
    assert_eq!(fs::read(&primary_path).unwrap(), primary_bytes);
    let compat_path = store.day_compat_file(day).path().to_path_buf();
    assert!(compat_path.exists());
    assert_eq!(store.day_dates().unwrap(), vec![day]);
    assert_eq!(store.load_day(day).unwrap(), vec![recorded.clone()]);
    assert_eq!(store.load_gaps(day).unwrap(), vec![gap]);
    assert_eq!(store.recorded_until(day).unwrap(), Some(gap.end));
    assert!(store.pending_dates(day).unwrap().is_empty());
    assert_eq!(store.scrub_history().unwrap(), 0);

    // Sidecar is bound to its own AAD: moving it to the primary name or
    // another date fails decryption.
    let compat_bytes = fs::read(&compat_path).unwrap();
    let other_day = date(2);
    fs::write(store.day_file(other_day).path(), &compat_bytes).unwrap();
    assert!(store.load_day_checked(other_day).is_err());
    fs::write(store.day_compat_file(other_day).path(), &compat_bytes).unwrap();
    assert!(
      store
        .day_compat_file(other_day)
        .load_checked::<ActivityDayFile>()
        .is_err()
    );
    assert_eq!(fs::read(&primary_path).unwrap(), primary_bytes);

    // Review-state writes refuse to touch the incompatible primary day.
    assert!(store.save_pending(day, &pending()).is_err());
    assert!(store.save_skipped(day, &["row".into()]).is_err());
    assert!(store.save_assignments(day, &[]).is_err());
    assert!(store.save_drafted(day, &[]).is_err());
    assert_eq!(fs::read(&primary_path).unwrap(), primary_bytes);

    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn retention_expires_sidecar_while_preserving_incompatible_primary() {
    let (store, root) = store();
    let day = date(1);
    store.save_day(day, &[segment("morning")]).unwrap();
    let primary_path = store.day_file(day).path().to_path_buf();
    let primary_bytes = br#"{"version":999,"futureCiphertext":"kept"}"#.to_vec();
    fs::write(&primary_path, &primary_bytes).unwrap();

    store.save_day(day, &[segment("sidecar")]).unwrap();
    let compat_path = store.day_compat_file(day).path().to_path_buf();
    assert!(compat_path.exists());

    assert_eq!(store.delete_days_before(date(2)).unwrap(), 1);
    assert!(!compat_path.exists());
    assert_eq!(fs::read(&primary_path).unwrap(), primary_bytes);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn retention_keeps_a_sidecar_while_its_readable_day_holds_a_batch() {
    for closed in [false, true] {
      let (store, root) = store();
      let day = date(1);
      let batch = pending();
      store.save_day(day, &[segment("main")]).unwrap();
      store.save_pending(day, &batch).unwrap();
      if closed {
        store.close_batch(day, &batch.idempotency_key).unwrap();
      }
      let main_path = store.day_file(day).path().to_path_buf();
      let main_bytes = fs::read(&main_path).unwrap();
      let later = ActivitySegment {
        start: segment("side").end,
        end: segment("side").end + chrono::Duration::minutes(10),
        ..segment("side")
      };
      let sidecar = store.day_compat_file(day);
      sidecar
        .persist(&serde_json::json!({ "segments": [later] }))
        .unwrap();
      let side_bytes = fs::read(sidecar.path()).unwrap();

      // The merge at start failed: both files wait for the next one.
      assert_eq!(store.delete_days_before(date(2)).unwrap(), 0);
      assert_eq!(fs::read(&main_path).unwrap(), main_bytes);
      assert_eq!(fs::read(sidecar.path()).unwrap(), side_bytes);

      // Merged, the day follows the rule for a day without a sidecar.
      assert!(store.merge_compat_day(day).unwrap());
      assert_eq!(store.load_day(day).unwrap(), [segment("main"), later]);
      assert_eq!(
        store.delete_days_before(date(2)).unwrap(),
        usize::from(closed)
      );
      assert_eq!(main_path.exists(), !closed);
      ActivityStore::remove(&root).unwrap();
    }
  }

  #[cfg(unix)]
  #[test]
  fn a_sidecar_outlives_failed_merges_until_its_day_takes_it_in() {
    use std::os::unix::fs::PermissionsExt;

    for closed in [false, true] {
      let (store, root) = store();
      let day = date(1);
      let batch = pending();
      store.save_day(day, &[segment("main")]).unwrap();
      store.save_pending(day, &batch).unwrap();
      if closed {
        store.close_batch(day, &batch.idempotency_key).unwrap();
      }
      let later = ActivitySegment {
        start: segment("side").end,
        end: segment("side").end + chrono::Duration::minutes(10),
        ..segment("side")
      };
      let sidecar = store.day_compat_file(day);
      sidecar
        .persist(&serde_json::json!({ "segments": [later] }))
        .unwrap();
      let allow = |mode| {
        fs::set_permissions(sidecar.path(), fs::Permissions::from_mode(mode)).unwrap();
      };

      // Every start tries the merge and fails; retention runs each time, for
      // a day further past its limit.
      allow(0o000);
      for earliest in [2, 3, 9, 30] {
        let started = ActivityStore::new(store.key, root.clone());
        assert!(started.merge_compat_day(day).is_err());
        started.merge_readable_compat_days();
        // A read that failed for now decides nothing.
        assert!(started.delete_days_before(date(earliest)).is_err());
        assert!(sidecar.path().exists(), "earliest {earliest}");
      }

      // The first start that can merge brings the time into the day.
      allow(0o600);
      store.merge_readable_compat_days();
      assert!(!sidecar.path().exists());
      assert_eq!(store.load_day(day).unwrap(), [segment("main"), later]);

      // From then on the day expires as any other: at once, or with its batch.
      if !closed {
        assert_eq!(store.delete_days_before(date(30)).unwrap(), 0);
        store.cancel_pending(day, &batch.idempotency_key).unwrap();
      }
      assert_eq!(store.delete_days_before(date(30)).unwrap(), 1);
      assert!(store.day_dates().unwrap().is_empty());
      ActivityStore::remove(&root).unwrap();
    }
  }

  #[test]
  fn retention_expires_a_sidecar_only_after_its_day_was_read() {
    let (store, root) = store();
    let day = date(1);
    let main_path = store.day_file(day).path().to_path_buf();
    let sidecar = store.day_compat_file(day);
    let write_sidecar = || {
      sidecar
        .persist(&serde_json::json!({ "segments": [segment("side")] }))
        .unwrap();
    };

    // A read that fails for now decides nothing (a folder in the file's place
    // fails every read and is not damage).
    fs::create_dir_all(&main_path).unwrap();
    write_sidecar();
    assert!(matches!(
      store.load_pending_checked(day),
      Err(EncryptedReadError::Unavailable(_))
    ));
    assert!(store.delete_days_before(date(2)).is_err());
    assert!(sidecar.path().exists());
    fs::remove_dir(&main_path).unwrap();

    // No day file, a settled one, or a damaged one: nothing waits for it.
    assert_eq!(store.delete_days_before(date(2)).unwrap(), 1);
    assert!(!sidecar.path().exists());
    store.save_day(day, &[segment("main")]).unwrap();
    write_sidecar();
    assert_eq!(store.delete_days_before(date(2)).unwrap(), 2);
    assert!(!main_path.exists() && !sidecar.path().exists());
    fs::write(&main_path, b"damaged").unwrap();
    write_sidecar();
    assert_eq!(store.delete_days_before(date(2)).unwrap(), 1);
    assert!(main_path.exists() && !sidecar.path().exists());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn merge_segments_and_gaps_are_idempotent_by_interval() {
    let seg = |app: &str, start_min: i64, end_min: i64| ActivitySegment {
      app_identifier: app.into(),
      app_name: app.into(),
      window_title: None,
      document: None,
      browser_host: None,
      matter_id: None,
      call: false,
      start: Utc.with_ymd_and_hms(2026, 3, 1, 9, 0, 0).unwrap()
        + chrono::Duration::minutes(start_min),
      end: Utc.with_ymd_and_hms(2026, 3, 1, 9, 0, 0).unwrap()
        + chrono::Duration::minutes(end_min),
    };
    let gap = |start_min: i64, end_min: i64| ActivityGap {
      start: Utc.with_ymd_and_hms(2026, 3, 1, 9, 0, 0).unwrap()
        + chrono::Duration::minutes(start_min),
      end: Utc.with_ymd_and_hms(2026, 3, 1, 9, 0, 0).unwrap()
        + chrono::Duration::minutes(end_min),
      ended_by: crate::activity::GapEnd::Input,
      display: crate::activity::GapDisplay::Locked,
    };

    let primary_segments = vec![seg("word", 0, 30), seg("mail", 60, 90)];
    let sidecar_segments = vec![
      seg("word", 20, 45),
      seg("notes", 50, 100),
      seg("browser", 120, 150),
    ];
    let merged_segments =
      merge_segments(primary_segments.clone(), sidecar_segments.clone());
    assert_eq!(
      merged_segments,
      vec![
        seg("word", 0, 30),
        seg("word", 30, 45),
        seg("notes", 50, 60),
        seg("mail", 60, 90),
        seg("notes", 90, 100),
        seg("browser", 120, 150),
      ]
    );
    // Re-merging the same sidecar produces the exact same result.
    assert_eq!(
      merge_segments(merged_segments.clone(), sidecar_segments),
      merged_segments
    );

    let primary_gaps = vec![gap(30, 40)];
    // Merged segment 30..45 takes primary gap 30..40 whole and leaves 45..50 of
    // sidecar gap 35..50; sidecar gap 100..120 has no overlap.
    let sidecar_gaps = vec![gap(35, 50), gap(100, 120)];
    let merged_gaps = merge_gaps(primary_gaps, sidecar_gaps.clone(), &merged_segments);
    assert_eq!(merged_gaps, vec![gap(45, 50), gap(100, 120)]);
    assert_eq!(
      merge_gaps(merged_gaps.clone(), sidecar_gaps, &merged_segments),
      merged_gaps
    );
  }

  #[test]
  fn merged_gaps_never_overlap_recorded_time_and_short_remainders_go() {
    let at = |minute: i64| {
      Utc.with_ymd_and_hms(2026, 3, 1, 9, 0, 0).unwrap()
        + chrono::Duration::minutes(minute)
    };
    let recorded = |start: i64, end: i64| ActivitySegment {
      start: at(start),
      end: at(end),
      ..segment("word")
    };
    let gap = |start: i64, end: i64| ActivityGap {
      start: at(start),
      end: at(end),
      ended_by: crate::activity::GapEnd::Input,
      display: crate::activity::GapDisplay::Locked,
    };
    for (name, primary, sidecar, segments, expected) in [
      (
        "recorded time inside a main-file gap",
        vec![gap(0, 20)],
        vec![],
        vec![recorded(5, 10)],
        vec![gap(0, 5), gap(10, 20)],
      ),
      (
        "a main-file gap cut below the minimum",
        vec![gap(0, 10)],
        vec![],
        vec![recorded(1, 10)],
        vec![],
      ),
      (
        "a side-file gap cut below the minimum",
        vec![],
        vec![gap(0, 10)],
        vec![recorded(1, 10)],
        vec![],
      ),
      (
        "a side-file gap cut below the minimum by a main-file gap",
        vec![gap(3, 20)],
        vec![gap(0, 10)],
        vec![],
        vec![gap(3, 20)],
      ),
      (
        "gaps outside the usual range that nothing touches",
        vec![gap(0, 2), gap(100, 400)],
        vec![gap(10, 12)],
        vec![recorded(2, 10), recorded(12, 100)],
        vec![gap(0, 2), gap(10, 12), gap(100, 400)],
      ),
      (
        "a side-file gap over a main-file remainder that goes",
        vec![gap(6, 20)],
        vec![gap(3, 10)],
        vec![recorded(10, 20)],
        vec![gap(3, 10)],
      ),
    ] {
      let merged = merge_gaps(primary, sidecar.clone(), &segments);
      assert_eq!(merged, expected, "{name}");
      assert_eq!(
        merge_gaps(merged, sidecar, &segments),
        expected,
        "{name}, merged twice"
      );
    }
  }

  #[test]
  fn merge_compat_day_writes_primary_first_and_recovers_from_stop_between_writes() {
    let (store, root) = store();
    let day = date(1);
    let morning = segment("word");
    let afternoon = ActivitySegment {
      app_identifier: "mail".into(),
      app_name: "Mail".into(),
      start: morning.end + chrono::Duration::minutes(30),
      end: morning.end + chrono::Duration::minutes(60),
      ..morning.clone()
    };
    let morning_gap = ActivityGap {
      start: morning.end,
      end: morning.end + chrono::Duration::minutes(10),
      ended_by: crate::activity::GapEnd::Input,
      display: crate::activity::GapDisplay::StayedOn,
    };
    let afternoon_gap = ActivityGap {
      start: afternoon.end,
      end: afternoon.end + chrono::Duration::minutes(15),
      ended_by: crate::activity::GapEnd::Stop,
      display: crate::activity::GapDisplay::Locked,
    };

    // Start with an incompatible primary file and record into the sidecar.
    let primary_path = store.day_file(day).path().to_path_buf();
    store.ensure_dirs().unwrap();
    fs::write(&primary_path, br#"{"version":999}"#).unwrap();
    store
      .save_day(day, std::slice::from_ref(&afternoon))
      .unwrap();
    store.save_gaps(day, &[afternoon_gap]).unwrap();
    let compat_path = store.day_compat_file(day).path().to_path_buf();
    assert!(compat_path.exists());

    // Now the primary becomes readable again (e.g. after updating or repair),
    // with morning activity, a gap, and an extra field from the newer release.
    let repaired = serde_json::json!({
      "segments": [morning],
      "gaps": [morning_gap],
      "draftedEntries": [{
        "start": morning.start.to_rfc3339(),
        "end": morning.end.to_rfc3339(),
        "entryId": "entry-1",
      }],
      "optionalFutureField": {"kept": true},
    });
    store.day_file(day).persist(&repaired).unwrap();

    // Simulate stopping between writing the merged primary and removing compat.
    let interrupted = store.merge_compat_day_with(day, |_| {
      Err(EncryptedReadError::Unavailable("simulated crash".into()))
    });
    assert!(matches!(
      interrupted,
      Err(EncryptedReadError::Unavailable(_))
    ));
    assert!(compat_path.exists());
    // Primary already holds the merged result after the first write.
    let after_first_write = store
      .day_file(day)
      .load::<ActivityDayFile>()
      .unwrap()
      .unwrap();
    assert_eq!(
      after_first_write.segments,
      vec![morning.clone(), afternoon.clone()]
    );
    assert_eq!(after_first_write.gaps, vec![morning_gap, afternoon_gap]);

    // After restart, merging again is idempotent and removes the sidecar.
    assert!(store.merge_compat_day(day).unwrap());
    assert!(!compat_path.exists());
    assert!(!store.merge_compat_day(day).unwrap());
    assert_eq!(store.load_day(day).unwrap(), vec![morning, afternoon]);
    assert_eq!(
      store.load_gaps(day).unwrap(),
      vec![morning_gap, afternoon_gap]
    );
    assert_eq!(store.load_drafted(day).unwrap().len(), 1);
    let raw = store
      .day_file(day)
      .load::<serde_json::Value>()
      .unwrap()
      .unwrap();
    assert_eq!(
      raw["optionalFutureField"],
      serde_json::json!({"kept": true})
    );

    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn an_emptied_sidecar_stays_only_beside_a_readable_day_with_content() {
    let gap = ActivityGap {
      start: segment("gap").start,
      end: segment("gap").end,
      ended_by: crate::activity::GapEnd::Input,
      display: crate::activity::GapDisplay::Locked,
    };
    let (store, root) = store();
    let day = date(1);
    let main_path = store.day_file(day).path().to_path_buf();
    let sidecar = store.day_compat_file(day);
    let sidecar_with_gap = || {
      sidecar
        .persist(&serde_json::json!({ "segments": [], "gaps": [gap] }))
        .unwrap();
    };
    store.save_day(day, &[segment("main")]).unwrap();
    let main_bytes = fs::read(&main_path).unwrap();

    // Emptied by either save, it keeps the day waiting for the merge.
    sidecar_with_gap();
    store.save_gaps(day, &[]).unwrap();
    assert!(sidecar.path().exists());
    sidecar
      .persist(&serde_json::json!({ "segments": [segment("side")] }))
      .unwrap();
    store.save_day(day, &[]).unwrap();
    assert!(store.is_newer_format_day(day).unwrap());
    assert_eq!(fs::read(&main_path).unwrap(), main_bytes);

    // The merge only removes the empty sidecar: the day is not written again.
    assert!(store.merge_compat_day(day).unwrap());
    assert!(!sidecar.path().exists());
    assert_eq!(fs::read(&main_path).unwrap(), main_bytes);
    assert_eq!(store.load_day(day).unwrap(), [segment("main")]);

    // Deleting the day or everything takes both files.
    for delete_all in [false, true] {
      store.save_day(day, &[segment("main")]).unwrap();
      sidecar_with_gap();
      store.save_gaps(day, &[]).unwrap();
      assert!(sidecar.path().exists());
      let outcome = if delete_all {
        store.delete_all_days()
      } else {
        store.delete_day(day)
      };
      assert_eq!(outcome, Ok(ActivityDeletionOutcome::Deleted));
      assert!(!main_path.exists() && !sidecar.path().exists());
    }

    // The merge removes it only once the main file was read: beside a newer
    // release's file, but not beside one that is damaged or fails for now.
    fs::create_dir_all(store.days_dir()).unwrap();
    let empty_sidecar = || {
      sidecar
        .persist(&serde_json::json!({ "segments": [] }))
        .unwrap();
    };
    empty_sidecar();
    fs::write(&main_path, br#"{"version":999}"#).unwrap();
    assert!(store.merge_compat_day(day).unwrap());
    assert!(!sidecar.path().exists());
    empty_sidecar();
    fs::write(&main_path, b"damaged").unwrap();
    assert!(matches!(
      store.merge_compat_day(day),
      Err(EncryptedReadError::Unreadable(_))
    ));
    fs::remove_file(&main_path).unwrap();
    fs::create_dir(&main_path).unwrap();
    assert!(matches!(
      store.merge_compat_day(day),
      Err(EncryptedReadError::Unavailable(_))
    ));
    assert!(sidecar.path().exists());
    fs::remove_dir(&main_path).unwrap();
    assert!(store.merge_compat_day(day).unwrap());
    assert!(!sidecar.path().exists() && !main_path.exists());

    // Beside no main file, or one from a newer release, it goes.
    sidecar_with_gap();
    store.save_gaps(day, &[]).unwrap();
    assert!(!sidecar.path().exists());
    fs::write(&main_path, br#"{"version":999}"#).unwrap();
    sidecar_with_gap();
    store.save_gaps(day, &[]).unwrap();
    assert!(!sidecar.path().exists());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn delete_all_preserves_v1_newer_payload_with_open_batch_and_deletes_readable_days() {
    let (store, root) = store();
    let newer_day = date(1);
    let normal_day = date(2);
    // v1 envelope with a newer incompatible payload shape holding an open batch.
    store
      .day_file(newer_day)
      .persist(&serde_json::json!({
        "segments": [],
        "pendingBatch": { "version": 2, "open": pending(), "unknownRequired": true },
      }))
      .unwrap();
    let newer_path = store.day_file(newer_day).path().to_path_buf();
    let newer_bytes = fs::read(&newer_path).unwrap();
    store.save_day(newer_day, &[segment("sidecar")]).unwrap();
    store.save_day(normal_day, &[segment("normal")]).unwrap();

    assert!(store.is_newer_format_day(newer_day).unwrap());
    assert_eq!(
      store.delete_all_days(),
      Ok(ActivityDeletionOutcome::NewerDaysKept)
    );
    assert_eq!(fs::read(&newer_path).unwrap(), newer_bytes);
    assert!(!store.day_compat_file(newer_day).path().exists());
    assert!(!store.day_file(normal_day).path().exists());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn other_account_deletion_keeps_v1_and_v999_newer_days_and_returns_newer_days_kept() {
    let (_, root) = store();
    let current = "a".repeat(64);
    let inactive = "b".repeat(64);
    let other = ActivityStore::new([9; 32], root.join(&inactive));
    let v999_day = date(1);
    let v1_newer_day = date(2);
    let normal_day = date(3);

    other.save_day(normal_day, &[segment("normal")]).unwrap();
    other
      .day_file(v1_newer_day)
      .persist(&serde_json::json!({
        "segments": "future-shape",
        "pendingBatch": { "version": 2, "open": pending() },
      }))
      .unwrap();
    let v1_path = other.day_file(v1_newer_day).path().to_path_buf();
    let v1_bytes = fs::read(&v1_path).unwrap();

    let v999_path = other.day_file(v999_day).path().to_path_buf();
    let v999_bytes = br#"{"version":999,"future":"edits"}"#.to_vec();
    fs::write(&v999_path, &v999_bytes).unwrap();
    other.save_day(v999_day, &[segment("sidecar")]).unwrap();
    assert!(other.day_compat_file(v999_day).path().exists());

    assert_eq!(
      delete_inactive_history(&root, &current),
      Ok(ActivityDeletionOutcome::NewerDaysKept)
    );
    assert_eq!(fs::read(&v999_path).unwrap(), v999_bytes);
    assert_eq!(fs::read(&v1_path).unwrap(), v1_bytes);
    assert!(!other.day_compat_file(v999_day).path().exists());
    assert!(!other.day_file(normal_day).path().exists());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn store_envelope_check_keeps_settings_outages_and_matter_learning_strict() {
    for file_name in [
      SETTINGS_FILE_NAME,
      OUTAGES_FILE_NAME,
      MATTER_LEARNING_FILE_NAME,
    ] {
      let (store, root) = store();
      store.ensure_dirs().unwrap();
      fs::write(root.join(file_name), br#"{"version":999}"#).unwrap();
      assert!(
        matches!(
          ActivityStore::check_store_envelope_compatibility(&root),
          Err(EncryptedReadError::Incompatible(_))
        ),
        "{file_name} must remain strict"
      );
      ActivityStore::remove(&root).unwrap();
    }
  }
}
