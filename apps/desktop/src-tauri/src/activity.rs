//! A private day timeline of which app was in the foreground.
//!
//! Every five seconds, and shortly after the system says another app came to
//! the front (`activity_schedule`), while the user has opted in and the
//! feature is enabled, the sampler reads the foreground app identifier/name
//! and idle time. Window titles and documents require a separate, default-off opt-in,
//! and managed policy can keep them off whatever the user chose.
//! Consecutive samples of one app merge into a segment; five idle minutes end
//! it, and idle time is never recorded. Excluded apps are recorded as nothing.
//! While a known call app holds the microphone (`activity_calls`), the time
//! is the call's instead: whatever is in front, and however long the user
//! only listens. A call segment ends at its last sample.
//! Segments are written to encrypted per-day files at most once a minute and
//! whenever recording stops. Nothing here reaches the network: the timeline
//! is read only by the activity window, through `ActivityCaller`; settings
//! and the names of one day's apps also reach the Settings window, through
//! `ActivitySettingsCaller`; setup reads only its own choices, through
//! `ActivitySetupCaller`.

use crate::logging::best_effort;
use chrono::{DateTime, Days, FixedOffset, Local, NaiveDate, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use std::{
  collections::{BTreeMap, BTreeSet},
  path::PathBuf,
  sync::{Arc, Mutex, OnceLock, PoisonError},
  time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::{
  activity_calls::{Call, CallDetector},
  activity_capture::{CaptureRecords, StopReason},
  activity_details::{CapturedWindowPrivacy, WindowDetails},
  activity_pause::{AccountPause, Pause, PauseDuration},
  activity_sampler_health::{self, Phase, SamplerHealth},
  activity_schedule::{SampleSchedule, SampleTrigger},
  activity_scoped_exclusions::{self, ScopedExclusion},
  activity_store::{ActivityStore, AppDeletionDays},
  feature_gate::{DesktopFeature, FeatureAccess, FeatureGates, OffReason},
  foreground_app::{self, AppExclusion, FrontWindow},
  keychain::{self, LocalDataKey, LocalDataKeyLookup},
  local_store::{self, StoreKey},
  local_window::{
    ActivityAccountFeature, ActivityCaller, ActivitySettingsCaller,
    ActivitySetupCaller, LocalCaller,
  },
  logging::with_cause_logged,
};

pub(crate) const CHANGED_EVENT: &str = "activity-timeline-changed";
const SAMPLE_INTERVAL: Duration = Duration::from_secs(5);
/// A sample later than this after the previous one means the machine slept
/// or the sampler stalled; the open segment ends at the last sample.
pub(crate) const MAX_SAMPLE_GAP: Duration = Duration::from_secs(15);
pub(crate) const IDLE_THRESHOLD: Duration = Duration::from_secs(5 * 60);
const INPUT_TIMESTAMP_TOLERANCE: chrono::Duration = chrono::Duration::milliseconds(10);
// Allow clock-read jitter, but end the mapping before a wall correction can
// introduce synthetic activity into the current segment.
const WALL_CLOCK_TOLERANCE: Duration = Duration::from_millis(100);
const FLUSH_INTERVAL: Duration = Duration::from_secs(60);
const TRAY_REFRESH_INTERVAL: Duration = Duration::from_secs(30);
const RETENTION_SWEEP_INTERVAL: Duration = Duration::from_secs(60 * 60);
const MAX_EXCLUSIONS: usize = 128;
pub(crate) const MAX_DETAIL_BYTES: usize = 512;
const DEBUG_PERSISTENCE_ENV: &str = "STELLA_ENABLE_DEBUG_ACTIVITY_PERSISTENCE";
const STORE_DIR_NAME: &str = "activity-timeline";
const DATE_FORMAT: &str = "%Y-%m-%d";

macro_rules! define_activity_retention {
  ($($(#[$attr:meta])* $variant:ident => $days:literal),+ $(,)?) => {
    /// How long recorded days stay before the hourly sweep deletes them.
    #[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub enum ActivityRetention {
      $($(#[$attr])* $variant),+
    }

    impl ActivityRetention {
      #[cfg(test)]
      const ALL: &'static [Self] = &[$(Self::$variant),+];

      pub(crate) fn days(self) -> u64 {
        match self {
          $(Self::$variant => $days),+
        }
      }
    }
  };
}

define_activity_retention! {
  Week => 7,
  #[default]
  Month => 30,
  Quarter => 90,
}

/// Recording starts `Off` and only the user turns it on, from the activity
/// window's welcome.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ActivityRecordingStatus {
  #[default]
  Off,
  Recording,
  Paused,
}

/// Where the day review reads calendar events from, `Off` until the user
/// turns it on. Events are shown beside the timeline, never recorded.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ActivityCalendarSource {
  #[default]
  Off,
  /// The member's Microsoft 365 calendar, through the stella server's
  /// connection.
  Microsoft365,
}

/// New settings record nothing (recording `Off`) and, once started, app
/// names only: every field's default.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySettings {
  pub recording_status: ActivityRecordingStatus,
  pub retention: ActivityRetention,
  #[serde(default)]
  pub excluded_apps: Vec<AppExclusion>,
  /// The user's own choice to record window titles and documents, off until
  /// they choose it. A saved choice is kept as saved; settings saved before
  /// details existed carry no consent, so a missing field reads as off. Read
  /// it through [`ActivitySettings::records_details`], which applies managed
  /// policy.
  #[serde(default)]
  pub capture_details: bool,
  #[serde(default)]
  pub app_name_only_apps: Vec<AppExclusion>,
  #[serde(default)]
  pub browser_title_apps: Vec<AppExclusion>,
  #[serde(default)]
  pub scoped_exclusions: Vec<ScopedExclusion>,
  /// Calls are detected unless the user turned it off.
  #[serde(default)]
  pub ignore_calls: bool,
  #[serde(default)]
  pub calendar_source: ActivityCalendarSource,
  #[serde(flatten)]
  pub extra: BTreeMap<String, serde_json::Value>,
}

impl ActivitySettings {
  /// Whether new activity records window titles and documents: the user's
  /// choice, which managed policy can only turn off.
  pub fn records_details(&self) -> bool {
    self.records_details_under(crate::managed_policy::current())
  }

  fn records_details_under(
    &self,
    policy: &crate::managed_policy::ManagedPolicy,
  ) -> bool {
    self.capture_details && !policy.activity_details_disabled
  }

  /// Whether a browser's tab and window titles are recorded, with details
  /// on: the user's choice for that browser, which managed policy can only
  /// turn off.
  pub fn records_browser_titles(&self, identifier: &str) -> bool {
    self.records_browser_titles_under(crate::managed_policy::current(), identifier)
  }

  fn records_browser_titles_under(
    &self,
    policy: &crate::managed_policy::ManagedPolicy,
    identifier: &str,
  ) -> bool {
    !policy.activity_browser_titles_disabled
      && is_excluded(&self.browser_title_apps, identifier)
  }

  /// The browsers whose titles are recorded: the ones the user chose, none
  /// while managed policy turns browser titles off.
  fn effective_browser_title_apps(&self) -> Vec<AppExclusion> {
    if crate::managed_policy::current().activity_browser_titles_disabled {
      return Vec::new();
    }
    self.browser_title_apps.clone()
  }
}

/// Whether managed policy keeps every browser to its app name.
fn browser_titles_managed() -> bool {
  crate::managed_policy::current().activity_browser_titles_disabled
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySegment {
  pub app_identifier: String,
  pub app_name: String,
  #[serde(default)]
  pub window_title: Option<String>,
  #[serde(default)]
  pub document: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub browser_host: Option<String>,
  #[serde(default)]
  pub matter_id: Option<String>,
  /// Time on a call in this app, whatever was in front.
  #[serde(default, skip_serializing_if = "std::ops::Not::not")]
  pub call: bool,
  pub start: DateTime<Utc>,
  pub end: DateTime<Utc>,
}

impl ActivitySegment {
  /// Whether `next` is the same stretch going on: the same app, details,
  /// matter and call, starting where this one ends.
  pub(crate) fn continues_into(&self, next: &Self) -> bool {
    self.app_identifier == next.app_identifier
      && self.window_title == next.window_title
      && self.document == next.document
      && self.browser_host == next.browser_host
      && self.matter_id == next.matter_id
      && self.call == next.call
      && self.end == next.start
  }
}

macro_rules! define_gap_kinds {
  (
    $(#[$display_meta:meta])* $display:ident { $($(#[$dv_meta:meta])* $dv:ident),+ $(,)? }
    $(#[$end_meta:meta])* $end:ident { $($(#[$ev_meta:meta])* $ev:ident),+ $(,)? }
  ) => {
    $(#[$display_meta])*
    #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub enum $display { $($(#[$dv_meta])* $dv),+ }

    impl $display {
      #[cfg(test)]
      const ALL: &'static [Self] = &[$(Self::$dv),+];
    }

    $(#[$end_meta])*
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub enum $end { $($(#[$ev_meta])* $ev),+ }

    impl $end {
      #[cfg(test)]
      const ALL: &'static [Self] = &[$(Self::$ev),+];
    }
  };
}

define_gap_kinds! {
  /// What the screen did while no input came. A later variant wins: one
  /// lock or sleep anywhere in the stretch names all of it.
  GapDisplay {
    StayedOn,
    Locked,
    /// The display or the whole computer slept.
    Slept,
  }
  /// What ended a stretch with no input.
  GapEnd {
    /// Input came again, or a call started.
    Input,
    /// Recording stopped, paused, or the clock was set back: the stretch
    /// ends at the last sample that saw it.
    Stop,
    /// The local day ended; the rest belongs to the next day.
    DayEnd,
  }
}

/// A stretch with no input between recorded activity, kept so the member
/// can say in review what it was. It holds times and the screen's state
/// only; it is never counted as recorded time. Kept when it lasted at least
/// [`MIN_GAP`] and at most [`MAX_GAP`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityGap {
  pub start: DateTime<Utc>,
  pub end: DateTime<Utc>,
  pub ended_by: GapEnd,
  pub display: GapDisplay,
}

/// A shorter stretch is a pause the idle threshold already ignores.
const MIN_GAP: chrono::Duration = chrono::Duration::minutes(5);
/// A longer stretch is time away, not a pause in work worth asking about.
const MAX_GAP: chrono::Duration = chrono::Duration::hours(4);

impl ActivityGap {
  /// Whether normal recording keeps a gap this long.
  pub(crate) fn kept(&self) -> bool {
    let length = self.end - self.start;
    (MIN_GAP..=MAX_GAP).contains(&length)
  }
}

/// The screen now, as a gap's display names it.
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn screen_display() -> GapDisplay {
  match stella_desktop_macos::screen_state() {
    stella_desktop_macos::ScreenState::On => GapDisplay::StayedOn,
    stella_desktop_macos::ScreenState::Locked => GapDisplay::Locked,
    stella_desktop_macos::ScreenState::DisplayAsleep => GapDisplay::Slept,
  }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn screen_display() -> GapDisplay {
  GapDisplay::StayedOn
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ActivityPersistenceStatus {
  Initializing,
  Encrypted,
  MemoryOnly,
  DeletionOnly,
}

enum ActivityPersistence {
  Initializing,
  /// The Keychain did not answer for the store's key; opened again until it
  /// does.
  KeychainNotAnswering,
  Encrypted(ActivityStore),
  MemoryOnly,
  DeletionOnly(PathBuf),
  /// The Keychain answered with an error for the key of a store that has
  /// data.
  KeyUnreadable(PathBuf),
  KeyMissing(PathBuf),
  Unreadable(PathBuf),
  Incompatible(PathBuf),
}

/// What one sample saw.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Observation {
  Active {
    identifier: String,
    name: String,
    window_title: Option<String>,
    document: Option<String>,
    browser_host: Option<String>,
    privacy: CapturedWindowPrivacy,
    /// The window details were read from, when known.
    window: Option<FrontWindow>,
    read: DetailsRead,
  },
  /// A known call app holds the microphone. The title is its own window's,
  /// when it was in front and details are on.
  Call {
    identifier: String,
    name: String,
    window_title: Option<String>,
    browser_host: Option<String>,
    in_background: bool,
    privacy: CapturedWindowPrivacy,
  },
  /// No input for at least the idle threshold, for `idle` in total, with
  /// what the screen did meanwhile.
  Idle { idle: Duration, display: GapDisplay },
  /// No attributable app, or one the user excluded.
  Unattributed,
  /// A shell window holds the foreground for a moment
  /// (`foreground_app::Front::Passing`): whatever is open goes on, and the
  /// next sample decides whether it did.
  Passing,
}

/// Whether a sample's window details are what the window said.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DetailsRead {
  /// The window answered, or details are not recorded for the app.
  Answered,
  /// The window did not answer in time (an app busy saving, say) or the
  /// read failed: nothing is known about its title or document. Its
  /// `window`, when known, stayed in front throughout the attempt.
  Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityHistoryDisposition {
  Keep,
  Delete,
}

macro_rules! define_activity_details_access {
  ($($(#[$meta:meta])* $variant:ident),+ $(,)?) => {
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub enum ActivityDetailsAccess { $($(#[$meta])* $variant),+ }

    impl ActivityDetailsAccess {
      #[cfg(test)]
      const ALL: &'static [Self] = &[$(Self::$variant),+];
    }
  };
}

// The contract carries every state; each target constructs only the states
// its platform can reach.
define_activity_details_access! {
  Disabled,
  Ready,
  #[cfg_attr(
    not(target_os = "macos"),
    allow(dead_code, reason = "only the macOS accessibility permission gates details")
  )]
  AccessibilityRequired,
  #[cfg_attr(
    any(target_os = "macos", target_os = "windows"),
    allow(dead_code, reason = "only platforms without window details report it")
  )]
  Unavailable,
  /// Managed policy keeps details off, whatever the user chose.
  Managed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ActivityAppDetailCapture {
  AppNameOnly,
  IncludeDetails,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DayPartition {
  date: NaiveDate,
  next_start: DateTime<Utc>,
  offset: FixedOffset,
}

struct OpenSegment {
  segment: ActivitySegment,
  last_seen: DateTime<Utc>,
  last_input: DateTime<Utc>,
  /// A full sample interval confirmed no input; sub-sample pauses cannot be
  /// reconstructed from the OS's latest-input timestamp.
  idle_since: Option<DateTime<Utc>>,
  partition: DayPartition,
  privacy: CapturedWindowPrivacy,
  /// The window its details were last read from, when known.
  window: Option<FrontWindow>,
}

/// A stretch with no input, while it lasts.
struct OpenGap {
  start: DateTime<Utc>,
  last_seen: DateTime<Utc>,
  display: GapDisplay,
  partition: DayPartition,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActivityDraftedEntry {
  pub start: String,
  pub end: String,
  pub entry_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActivityAssignedMatter {
  pub id: String,
  pub name: String,
  pub reference: Option<String>,
  pub color: Option<String>,
  pub client_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActivityManualAssignment {
  pub start: String,
  pub end: String,
  pub matter_id: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub matter: Option<ActivityAssignedMatter>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActivityRange {
  pub start: String,
  pub end: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActivityPendingBatch {
  pub idempotency_key: String,
  pub entries: serde_json::Value,
  pub ranges: Vec<Vec<ActivityRange>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ActivityDeletionOutcome {
  /// Everything requested was deleted.
  Deleted,
  /// Everything readable by this release was deleted; one or more days
  /// written by a newer release stayed untouched.
  NewerDaysKept,
  /// Everything was deleted except on days whose files this release can read
  /// but merges only when it starts.
  UnmergedDaysKept,
}

/// What brings back the part of a newer-format day that is not shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NewerFormatDay {
  /// The primary file needs a newer release.
  Update,
  /// This release reads the primary file and merges it when it starts.
  Restart,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", content = "message", rename_all = "camelCase")]
pub enum ActivityDeletionError {
  PendingBatch,
  KeyMissing,
  Unreadable,
  Incompatible,
  Unavailable(String),
}

impl From<String> for ActivityDeletionError {
  fn from(message: String) -> Self {
    Self::Unavailable(message)
  }
}

impl From<crate::local_store::EncryptedReadError> for ActivityDeletionError {
  fn from(error: crate::local_store::EncryptedReadError) -> Self {
    match error {
      crate::local_store::EncryptedReadError::Unavailable(message) => {
        Self::Unavailable(message)
      }
      crate::local_store::EncryptedReadError::Unreadable(_) => Self::Unreadable,
      crate::local_store::EncryptedReadError::Incompatible(_) => Self::Incompatible,
    }
  }
}

macro_rules! activity_deletion_statuses {
  ($($variant:ident),+ $(,)?) => {
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
    #[serde(rename_all = "camelCase")]
    enum ActivityDeletionStatus {
      $($variant),+
    }

    impl ActivityDeletionStatus {
      #[cfg(test)]
      const ALL: &'static [Self] = &[$(Self::$variant),+];
    }
  };
}

activity_deletion_statuses!(
  Available,
  Pending,
  KeyMissing,
  Unreadable,
  Incompatible,
  Unavailable
);

impl std::fmt::Display for ActivityDeletionError {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    match self {
      Self::PendingBatch => formatter.write_str("activity batch is pending"),
      Self::KeyMissing => formatter.write_str("activity history key is missing"),
      Self::Unreadable => formatter.write_str("activity recovery files are unreadable"),
      Self::Incompatible => {
        formatter.write_str("activity history requires an updated app")
      }
      Self::Unavailable(message) => formatter.write_str(message),
    }
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ActivityDeletionRecovery {
  Preserve,
  DiscardMissingKey,
  DiscardUnreadable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ActivityOtherHistoryRecovery {
  Preserve,
  DiscardUnrecoverable,
}

const MAX_BATCH_ENTRIES: usize = 100;
const MAX_BATCH_RANGES: usize = 10000;
/// The names the review may give the piece of work `segment` belongs to
/// (`workSession` in day-review-logic.ts): any of them, since only one is
/// chosen there.
fn work_session_keys(segment: &ActivitySegment) -> [Option<String>; 5] {
  let app = &segment.app_identifier;
  [
    Some(format!("call:{app}")),
    segment
      .document
      .as_ref()
      .map(|path| format!("document:{path}")),
    segment
      .window_title
      .as_ref()
      .map(|title| format!("window:{app}:{title}")),
    segment
      .browser_host
      .as_ref()
      .map(|host| format!("site:{host}")),
    Some(format!("app:{app}")),
  ]
}

/// Whether a skipped row still names work the day records: a row of work no
/// matter claimed (`unmatched:<key>@<start>`) only while one of `segments`
/// is that work. A matter's row names no recorded detail and stays.
fn skipped_row_still_recorded(id: &str, segments: &[ActivitySegment]) -> bool {
  let Some(row) = id.strip_prefix("unmatched:") else {
    return true;
  };
  let key = row.rsplit_once('@').map_or(row, |(key, _)| key);
  segments.iter().any(|segment| {
    work_session_keys(segment)
      .iter()
      .flatten()
      .any(|candidate| candidate == key)
  })
}

/// A day's skipped review rows, each a matter id or a piece of work's name
/// and start.
const MAX_SKIPPED_ROWS: usize = 1000;
const MAX_SKIPPED_ID_BYTES: usize = 2048;
const MAX_BATCH_KEY_BYTES: usize = 128;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum BatchReceipt {
  Saved,
  PendingWrite,
  ConflictingReplay,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum BatchReservationError {
  NotWritable(String),
  PendingStateUnavailable(String),
  PendingConflict,
  InvalidEntries,
  InvalidKey,
  InvalidRangeCount,
  InvalidRange,
  OverlappingRanges,
  PersistenceFailed(String),
}

impl std::fmt::Display for BatchReservationError {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    let message = match self {
      Self::NotWritable(message)
      | Self::PendingStateUnavailable(message)
      | Self::PersistenceFailed(message) => message,
      Self::PendingConflict => "another activity batch is pending",
      Self::InvalidEntries => "invalid activity batch entries",
      Self::InvalidKey => "invalid activity batch key",
      Self::InvalidRangeCount => "invalid activity batch range count",
      Self::InvalidRange => "invalid activity range",
      Self::OverlappingRanges => "overlapping activity ranges",
    };
    formatter.write_str(message)
  }
}

/// The day a view asks for, with what the window needs to render it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityDaySnapshot {
  date: String,
  today: String,
  earliest_date: String,
  latest_date: String,
  deletion_status: ActivityDeletionStatus,
  persistence: ActivityPersistenceStatus,
  recording_status: ActivityRecordingStatus,
  #[serde(skip_serializing_if = "Option::is_none")]
  pause: Option<Pause>,
  retention: ActivityRetention,
  excluded_apps: Vec<AppExclusion>,
  other_account_history_days: usize,
  capture_details: bool,
  detect_calls: bool,
  app_name_only_apps: Vec<AppExclusion>,
  details_access: ActivityDetailsAccess,
  browser_title_apps: Vec<AppExclusion>,
  /// Managed policy keeps every browser to its app name, whatever the user
  /// chose; `browser_title_apps` is then empty.
  browser_titles_managed: bool,
  browser_apps: Vec<AppExclusion>,
  calendar_source: ActivityCalendarSource,
  segments: Vec<ActivitySegment>,
  source_app_visuals: Vec<crate::foreground_app_visual::ClipboardSourceAppVisual>,
  /// A day whose file exists but cannot be read.
  unreadable: bool,
  /// Set while recording continues in a sidecar file and the day's primary
  /// file stays untouched.
  newer_format_day: Option<NewerFormatDay>,
  drafted_entries: Vec<ActivityDraftedEntry>,
  manual_assignments: Vec<ActivityManualAssignment>,
  /// The review rows the member skipped.
  skipped: Vec<String>,
  pending_batch: Option<ActivityPendingBatch>,
  closed_batches: Vec<ActivityPendingBatch>,
  /// Stretches of the day with no input between recorded activity.
  gaps: Vec<ActivityGap>,
  /// Stretches of the day the member wanted recorded and Activity could not
  /// record.
  outages: ActivityDayOutages,
  /// Why Activity cannot record now; the history is then read-only.
  stopped_reason: Option<crate::activity_capture::StopReason>,
}

/// A day's outages, or that their file could not be read.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum ActivityDayOutages {
  Read {
    outages: Vec<crate::activity_capture::CaptureOutage>,
  },
  Unreadable,
}

/// The instants a local day spans, `[start, end)`.
pub(crate) fn local_day_span(date: NaiveDate) -> (DateTime<Utc>, DateTime<Utc>) {
  let start = day_start(&Local, date);
  let end = date
    .checked_add_days(Days::new(1))
    .map_or(start + chrono::Duration::days(1), |next| {
      day_start(&Local, next)
    });
  (start, end)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreviewApp {
  app_identifier: String,
}

static PREVIEW_APPS: std::sync::LazyLock<Vec<PreviewApp>> =
  std::sync::LazyLock::new(|| {
    serde_json::from_str(include_str!("../../src/activity/preview-apps.json"))
      .expect("The shared activity preview app catalogue must be valid")
  });

impl ActivityDaySnapshot {
  /// Adds why Activity cannot record now, while it cannot.
  pub(crate) fn add_capture(
    &mut self,
    app: &AppHandle,
    binding: Option<&(u64, String)>,
  ) {
    self.stopped_reason =
      binding.and_then(|binding| stop_reason_for_binding(app, binding));
  }
  pub(crate) fn resolve_app_visuals(&mut self) {
    self.source_app_visuals = crate::foreground_app_visual::cached_app_visuals(
      self
        .segments
        .iter()
        .map(|segment| segment.app_identifier.as_str())
        .chain(self.excluded_apps.iter().map(|app| app.identifier.as_str()))
        .chain(
          self
            .app_name_only_apps
            .iter()
            .map(|app| app.identifier.as_str()),
        )
        .chain(self.browser_apps.iter().map(|app| app.identifier.as_str()))
        .chain(PREVIEW_APPS.iter().map(|app| app.app_identifier.as_str())),
    );
  }
}

/// What setup reads: whether recording has started and the choices it
/// offers. It carries no day, app, segment, window title or document.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySetupSnapshot {
  recording_status: ActivityRecordingStatus,
  capture_details: bool,
  detect_calls: bool,
  details_access: ActivityDetailsAccess,
  browser_titles_managed: bool,
}

/// What the activity settings show: their values, deletion state, and the
/// names of the apps recorded on one day. It carries no segments, recorded
/// times, window titles, or document paths.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySettingsSnapshot {
  date: String,
  today: String,
  earliest_date: String,
  latest_date: String,
  deletion_status: ActivityDeletionStatus,
  persistence: ActivityPersistenceStatus,
  recording_status: ActivityRecordingStatus,
  #[serde(skip_serializing_if = "Option::is_none")]
  pause: Option<Pause>,
  stopped_reason: Option<crate::activity_capture::StopReason>,
  retention: ActivityRetention,
  excluded_apps: Vec<AppExclusion>,
  other_account_history_days: usize,
  capture_details: bool,
  detect_calls: bool,
  app_name_only_apps: Vec<AppExclusion>,
  scoped_exclusions: Vec<ScopedExclusion>,
  details_access: ActivityDetailsAccess,
  browser_title_apps: Vec<AppExclusion>,
  /// Managed policy keeps every browser to its app name, whatever the user
  /// chose; `browser_title_apps` is then empty.
  browser_titles_managed: bool,
  browser_apps: Vec<AppExclusion>,
  calendar_source: ActivityCalendarSource,
  /// The apps recorded on `date`, longest first.
  apps: Vec<AppExclusion>,
  source_app_visuals: Vec<crate::foreground_app_visual::ClipboardSourceAppVisual>,
}

impl ActivitySettingsSnapshot {
  pub(crate) fn add_capture(
    &mut self,
    app: &AppHandle,
    binding: Option<&(u64, String)>,
  ) {
    self.stopped_reason =
      binding.and_then(|binding| stop_reason_for_binding(app, binding));
  }

  pub(crate) fn resolve_app_visuals(&mut self) {
    self.source_app_visuals = crate::foreground_app_visual::cached_app_visuals(
      [
        &self.apps,
        &self.excluded_apps,
        &self.app_name_only_apps,
        &self.browser_apps,
      ]
      .into_iter()
      .flatten()
      .chain(self.scoped_exclusions.iter().map(|rule| &rule.app))
      .map(|app| app.identifier.as_str()),
    );
  }
}

/// The tray receives only status, a day total and an approved short label.
/// Raw segments, window captions and document paths never cross this boundary.
pub struct TrayActivitySnapshot {
  pub status: ActivityRecordingStatus,
  pub(crate) pause: Option<Pause>,
  pub(crate) timed_pause_available: bool,
  pub total_ms: u64,
  pub now: Option<String>,
}

/// The tray's Activity entry.
pub enum TrayActivity {
  /// The feature is on; the day's projection once the store is loaded.
  Live(Option<TrayActivitySnapshot>),
  /// It cannot record for a member who turned it on.
  Stopped(crate::activity_capture::ActivityStopped, StoppedHistory),
}

/// Whether a stopped Activity's history can be opened, read-only.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoppedHistory {
  Readable,
  /// No account is linked to read it for.
  Unavailable,
}

impl TrayActivity {
  /// The entry without the day's projection.
  pub fn without_projection(self) -> Self {
    match self {
      Self::Live(_) => Self::Live(None),
      Self::Stopped(stopped, history) => Self::Stopped(stopped, history),
    }
  }
}

struct DetailCaptureApp<'a> {
  identifier: &'a str,
  name: &'a str,
}

/// Whether an app's window titles and documents are recorded, and shown
/// from history: never for a password manager, whose titles name vault
/// entries.
fn details_enabled(settings: &ActivitySettings, app: DetailCaptureApp<'_>) -> bool {
  details_enabled_under(settings, crate::managed_policy::current(), app)
}

fn details_enabled_under(
  settings: &ActivitySettings,
  policy: &crate::managed_policy::ManagedPolicy,
  app: DetailCaptureApp<'_>,
) -> bool {
  use crate::activity_details::WindowOwner;
  settings.records_details_under(policy)
    && !is_excluded(&settings.app_name_only_apps, app.identifier)
    && match WindowOwner::of(app.identifier, app.name) {
      WindowOwner::Browser => {
        settings.records_browser_titles_under(policy, app.identifier)
      }
      WindowOwner::PasswordManager => false,
      WindowOwner::Word | WindowOwner::Other => true,
    }
}

static MONOTONIC_EPOCH: OnceLock<Instant> = OnceLock::new();

pub(crate) fn monotonic_now() -> Duration {
  MONOTONIC_EPOCH.get_or_init(Instant::now).elapsed()
}

pub(crate) struct SampleInput {
  generation: Option<u64>,
  pub(crate) now: DateTime<Utc>,
  pub(crate) monotonic: Duration,
  pub(crate) idle: Result<Duration, crate::idle_time::IdleUnknown>,
}

struct ObservationCommit {
  generation: u64,
  enabled: bool,
  now: DateTime<Utc>,
  monotonic: Duration,
  idle: Option<Duration>,
  observation: Observation,
  partition: DayPartition,
}

pub struct ActivityManager {
  sampler_health: Arc<SamplerHealth>,
  initialization: Arc<Mutex<()>>,
  settings: ActivitySettings,
  persistence: ActivityPersistence,
  open: Option<OpenSegment>,
  open_gap: Option<OpenGap>,
  /// Days written in this process, loaded from disk before the first write
  /// so a flush never drops what an earlier run stored.
  days: BTreeMap<NaiveDate, Vec<ActivitySegment>>,
  dirty: BTreeSet<NaiveDate>,
  /// Gaps of the days a gap closed on in this process, loaded like `days`.
  gaps: BTreeMap<NaiveDate, Vec<ActivityGap>>,
  dirty_gaps: BTreeSet<NaiveDate>,
  drafted_entries: BTreeMap<NaiveDate, Vec<ActivityDraftedEntry>>,
  manual_assignments: BTreeMap<NaiveDate, Vec<ActivityManualAssignment>>,
  skipped: BTreeMap<NaiveDate, Vec<String>>,
  pending_batches: BTreeMap<NaiveDate, ActivityPendingBatch>,
  closed_batches: BTreeMap<NaiveDate, Vec<ActivityPendingBatch>>,
  cached_pending_dates: Result<BTreeSet<NaiveDate>, String>,
  last_flush: Option<Duration>,
  last_sample: Option<(DateTime<Utc>, Duration)>,
  wall_floor: Option<DateTime<Utc>>,
  observation_generation: u64,
  namespace: Option<String>,
  account_generation: Option<u64>,
  pause: Option<AccountPause>,
  /// Keep failed cancellations attached to their account until its file can
  /// be updated, even if another account is installed in the meantime.
  deferred_pause_cancellations: BTreeMap<String, StopReason>,
}

pub type ActivityAppState = Arc<Mutex<ActivityManager>>;

pub fn is_supported() -> bool {
  cfg!(any(target_os = "macos", target_os = "windows"))
}

/// The feature exists only on a supported platform and while the server
/// decision for the linked account is `enabled`.
pub fn is_enabled<R: Runtime>(app: &AppHandle<R>) -> bool {
  is_supported()
    && app
      .try_state::<FeatureGates>()
      .is_some_and(|gates| gates.is_enabled(DesktopFeature::ActivityTimeline))
}

/// The account Activity may record for: the server enabled it, or it
/// records on the account's confirmed grant while the server has not been
/// reached. Server actions never follow this; they check [`is_enabled`].
pub fn capture_binding<R: Runtime>(app: &AppHandle<R>) -> Option<(u64, String)> {
  if !is_supported() {
    return None;
  }
  crate::activity_capture::capture_binding(app)
}

/// The account whose recorded history the member may read: wherever
/// Activity may record, and read-only while it is stopped for a member who
/// turned it on.
pub fn history_binding<R: Runtime>(app: &AppHandle<R>) -> Option<(u64, String)> {
  if !is_supported() {
    return None;
  }
  capture_binding(app).or_else(|| crate::activity_capture::stopped_binding(app))
}

/// Announces a change of what Activity may do; a window whose history is no
/// longer readable closes.
pub(crate) fn capture_changed(app: &AppHandle) {
  if history_binding(app).is_none() {
    crate::activity_window::close(app);
  }
  emit_changed(app);
}

fn store_root() -> Option<PathBuf> {
  crate::app_data::root_dir().map(|dir| dir.join(STORE_DIR_NAME))
}

/// The store of `namespace` under its existing key, for what Activity keeps
/// while it cannot record; `None` without a key, which is never created here.
pub(crate) fn keyed_store(namespace: &str) -> Option<ActivityStore> {
  keyed_store_checked(namespace).ok().flatten()
}

/// Like [`keyed_store`], but surfaces Keychain read failures and timeouts as
/// `Err` instead of collapsing them with an uninitialized store.
pub(crate) fn keyed_store_checked(
  namespace: &str,
) -> Result<Option<ActivityStore>, String> {
  if local_store::debug_build_is_memory_only(DEBUG_PERSISTENCE_ENV) {
    return Ok(None);
  }
  let Some(root) = store_root() else {
    return Err("Activity storage directory is unavailable".to_string());
  };
  let root = root.join(namespace);
  match read_store_key(namespace) {
    Ok(LocalDataKeyLookup::Found(key)) => Ok(Some(ActivityStore::new(key, root))),
    Ok(LocalDataKeyLookup::Missing) => Ok(None),
    Err(StoreKeyError::Unreadable(reason)) => {
      Err(format!("Activity encryption key is unreadable: {reason}"))
    }
    Err(StoreKeyError::NotAnswering) => {
      Err("Activity encryption key lookup timed out".to_string())
    }
  }
}

/// How long Activity waits for the Keychain to answer for a store key.
const STORE_KEY_READ_TIMEOUT: Duration = Duration::from_secs(10);

/// Store key reads that stopped waiting for the Keychain and have not
/// answered since. While one is out, no new read starts.
static ABANDONED_KEY_READS: std::sync::atomic::AtomicUsize =
  std::sync::atomic::AtomicUsize::new(0);

/// Why an Activity store key could not be read.
#[derive(Debug, Clone, PartialEq, Eq)]
enum StoreKeyError {
  /// The Keychain answered with an error.
  Unreadable(String),
  /// The Keychain did not answer within [`STORE_KEY_READ_TIMEOUT`], or an
  /// earlier read still has not answered.
  NotAnswering,
}

/// Reads `namespace`'s store key, giving up after [`STORE_KEY_READ_TIMEOUT`].
fn read_store_key(namespace: &str) -> Result<LocalDataKeyLookup, StoreKeyError> {
  let namespace = namespace.to_string();
  bounded_keychain(&ABANDONED_KEY_READS, STORE_KEY_READ_TIMEOUT, move || {
    keychain::get_local_data_key(LocalDataKey::ActivityTimeline(&namespace))
  })
  .unwrap_or(Err(StoreKeyError::NotAnswering))
}

/// Where one bounded Keychain call stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KeychainCall {
  Waiting,
  /// The caller stopped waiting; the call is counted as abandoned.
  Abandoned,
  Answered,
}

/// Runs a Keychain call on its own thread and waits at most `timeout` for
/// it; `None` when it did not answer in time. A call that does not answer is
/// left to finish on its own and counted in `abandoned` until it does; while
/// any is counted, a new call returns `None` at once, so a Keychain that
/// hangs holds one thread, not one per try.
fn bounded_keychain<T: Send + 'static>(
  abandoned: &'static std::sync::atomic::AtomicUsize,
  timeout: Duration,
  call: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Option<Result<T, StoreKeyError>> {
  use std::sync::atomic::Ordering;

  if abandoned.load(Ordering::Acquire) > 0 {
    return None;
  }
  let phase = Arc::new(Mutex::new(KeychainCall::Waiting));
  let (sender, receiver) = std::sync::mpsc::sync_channel(1);
  let spawned = std::thread::Builder::new()
    .name("stella-activity-key".to_string())
    .spawn({
      let phase = Arc::clone(&phase);
      move || {
        let result = call();
        keychain_answered(&phase, abandoned);
        if sender.send(result).is_err() {
          tracing::debug!("activity key read answered after its caller gave up");
        }
      }
    });
  if spawned.is_err() {
    return Some(Err(StoreKeyError::Unreadable(
      "activity key reader could not start".to_string(),
    )));
  }
  let ended =
    || StoreKeyError::Unreadable("activity key reader ended without an answer".into());
  match receiver.recv_timeout(timeout) {
    Ok(result) => Some(result.map_err(StoreKeyError::Unreadable)),
    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
      if keychain_given_up(&phase, abandoned) {
        return None;
      }
      // It answered as the wait ended; its result is on the way.
      Some(receiver.recv().map_or_else(
        |_| Err(ended()),
        |result| result.map_err(StoreKeyError::Unreadable),
      ))
    }
    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => Some(Err(ended())),
  }
}

/// The reader answered: a call its caller gave up on stops counting.
fn keychain_answered(
  phase: &Mutex<KeychainCall>,
  abandoned: &std::sync::atomic::AtomicUsize,
) {
  let mut phase = phase.lock().unwrap_or_else(PoisonError::into_inner);
  if *phase == KeychainCall::Abandoned {
    abandoned.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
  }
  *phase = KeychainCall::Answered;
}

/// The caller stops waiting, and the call counts as abandoned until it
/// answers; `false` when it answered meanwhile.
fn keychain_given_up(
  phase: &Mutex<KeychainCall>,
  abandoned: &std::sync::atomic::AtomicUsize,
) -> bool {
  let mut phase = phase.lock().unwrap_or_else(PoisonError::into_inner);
  if *phase == KeychainCall::Answered {
    return false;
  }
  *phase = KeychainCall::Abandoned;
  // Counted under the lock, so the reader cannot uncount it first.
  abandoned.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
  drop(phase);
  true
}

pub fn parse_date(raw: &str) -> Result<NaiveDate, String> {
  NaiveDate::parse_from_str(raw, DATE_FORMAT)
    .map_err(with_cause_logged("activity date is invalid"))
}

pub fn format_date(date: NaiveDate) -> String {
  date.format(DATE_FORMAT).to_string()
}

type ActivityInterval = (DateTime<Utc>, DateTime<Utc>);

fn validate_draftable_range<T: TimeZone>(
  zone: &T,
  date: NaiveDate,
  start: &str,
  end: &str,
) -> Result<ActivityInterval, String> {
  let start = DateTime::parse_from_rfc3339(start)
    .map_err(with_cause_logged("invalid activity range"))?
    .with_timezone(&Utc);
  let end = DateTime::parse_from_rfc3339(end)
    .map_err(with_cause_logged("invalid activity range"))?
    .with_timezone(&Utc);
  if start >= end
    || start.with_timezone(zone).date_naive() != date
    || (end - chrono::Duration::nanoseconds(1))
      .with_timezone(zone)
      .date_naive()
      != date
  {
    return Err("invalid activity range".to_string());
  }
  Ok((start, end))
}

fn local_date(instant: DateTime<Utc>) -> NaiveDate {
  instant.with_timezone(&Local).date_naive()
}

/// The first valid local instant, including midnight gaps, folds and skipped
/// whole dates. Never interpret a missing local midnight as UTC.
/// The partition policy assumes a single initial gap followed by a continuous
/// valid remainder (or a fully skipped date), as in supported Local zone data.
/// Injected zones must preserve that rule; arbitrary sub-minute alternating
/// transitions require a different resolver. The last-second probe covers
/// exceptionally short days.
fn day_start<T: TimeZone>(zone: &T, mut date: NaiveDate) -> DateTime<Utc> {
  loop {
    let midnight = date.and_hms_opt(0, 0, 0).expect("valid midnight");
    // Resolve the initial midnight gap by minutes, then refine its last
    // minute by seconds. Include the day's last second so a very short
    // initial day is preserved; a skipped date costs 1,441 coarse lookups.
    for minute in 0..=1440 {
      let last_second = (minute * 60).min(86399);
      let naive = midnight + chrono::Duration::seconds(last_second);
      let Some(candidate) = zone.from_local_datetime(&naive).earliest() else {
        continue;
      };
      if minute == 0 {
        return candidate.with_timezone(&Utc);
      }
      let first_second = (minute - 1).max(0) * 60;
      for second in first_second..=last_second {
        let naive = midnight + chrono::Duration::seconds(second);
        if let Some(instant) = zone.from_local_datetime(&naive).earliest() {
          return instant.with_timezone(&Utc);
        }
      }
    }
    date = date.succ_opt().expect("local day is representable");
  }
}

#[cfg(test)]
fn local_midnight(date: NaiveDate) -> DateTime<Utc> {
  day_start(&Local, date)
}

fn partition_in<T: TimeZone>(zone: &T, now: DateTime<Utc>) -> DayPartition {
  use chrono::Offset;
  let local = now.with_timezone(zone);
  let date = local.date_naive();
  DayPartition {
    date,
    next_start: day_start(zone, date.succ_opt().expect("local day is representable")),
    offset: local.offset().fix(),
  }
}

/// Injectable zone resolver used for day-boundary regression coverage.
#[cfg(test)]
fn split_by_day_in<T: TimeZone>(
  zone: &T,
  segment: ActivitySegment,
) -> Vec<(NaiveDate, ActivitySegment)> {
  let mut pieces = Vec::new();
  let mut start = segment.start;
  while start < segment.end {
    let partition = partition_in(zone, start);
    let end = segment.end.min(partition.next_start);
    pieces.push((
      partition.date,
      ActivitySegment {
        app_identifier: segment.app_identifier.clone(),
        app_name: segment.app_name.clone(),
        window_title: segment.window_title.clone(),
        document: segment.document.clone(),
        browser_host: segment.browser_host.clone(),
        matter_id: segment.matter_id.clone(),
        call: segment.call,
        start,
        end,
      },
    ));
    start = end;
  }
  pieces
}

#[cfg(test)]
fn split_by_local_day(segment: ActivitySegment) -> Vec<(NaiveDate, ActivitySegment)> {
  split_by_day_in(&Local, segment)
}

fn is_excluded(exclusions: &[AppExclusion], identifier: &str) -> bool {
  exclusions
    .iter()
    .any(|exclusion| exclusion.matches_identifier(identifier))
}

fn push_merged(segments: &mut Vec<ActivitySegment>, mut segment: ActivitySegment) {
  // A corrected clock must not double-count an already persisted interval.
  if let Some(last) = segments.last() {
    segment.start = segment.start.max(last.end);
  }
  if segment.end <= segment.start {
    return;
  }
  if let Some(last) = segments.last_mut()
    && last.continues_into(&segment)
  {
    last.end = segment.end;
    return;
  }
  segments.push(segment);
}

/// Scrubs what the store kept before the current detectors. History that
/// cannot be read now is scrubbed when it is read, or by a later sweep.
fn scrub_history(store: &ActivityStore) {
  if store.scrub_history().is_err() {
    tracing::warn!("activity history could not be scrubbed");
  }
}

struct UnreadableRecoveryOptions {
  recovery: ActivityDeletionRecovery,
  now: DateTime<Utc>,
}

impl ActivityManager {
  pub fn new() -> Self {
    Self {
      sampler_health: Arc::default(),
      initialization: Arc::new(Mutex::new(())),
      settings: ActivitySettings::default(),
      persistence: ActivityPersistence::Initializing,
      open: None,
      open_gap: None,
      days: BTreeMap::new(),
      dirty: BTreeSet::new(),
      gaps: BTreeMap::new(),
      dirty_gaps: BTreeSet::new(),
      drafted_entries: BTreeMap::new(),
      manual_assignments: BTreeMap::new(),
      skipped: BTreeMap::new(),
      pending_batches: BTreeMap::new(),
      closed_batches: BTreeMap::new(),
      cached_pending_dates: Ok(BTreeSet::new()),
      last_flush: None,
      last_sample: None,
      wall_floor: None,
      observation_generation: 0,
      namespace: None,
      account_generation: None,
      pause: None,
      deferred_pause_cancellations: BTreeMap::new(),
    }
  }

  pub(crate) fn sampler_health(&self) -> Arc<SamplerHealth> {
    Arc::clone(&self.sampler_health)
  }

  fn publish_recording_intent(&self) {
    let store = match &self.persistence {
      ActivityPersistence::Encrypted(store) => Some(store),
      _ => None,
    };
    self.sampler_health.set_recording(
      self
        .account_generation
        .as_ref()
        .zip(self.namespace.as_ref()),
      store,
      self.is_recording(),
    );
  }

  fn is_initialized(&self) -> bool {
    !matches!(
      self.persistence,
      ActivityPersistence::Initializing | ActivityPersistence::KeychainNotAnswering
    )
  }

  fn persistence_status(&self) -> ActivityPersistenceStatus {
    match self.persistence {
      ActivityPersistence::Initializing | ActivityPersistence::KeychainNotAnswering => {
        ActivityPersistenceStatus::Initializing
      }
      ActivityPersistence::Encrypted(_) => ActivityPersistenceStatus::Encrypted,
      ActivityPersistence::MemoryOnly => ActivityPersistenceStatus::MemoryOnly,
      ActivityPersistence::DeletionOnly(_)
      | ActivityPersistence::KeyUnreadable(_)
      | ActivityPersistence::KeyMissing(_)
      | ActivityPersistence::Unreadable(_)
      | ActivityPersistence::Incompatible(_) => ActivityPersistenceStatus::DeletionOnly,
    }
  }

  fn install(
    &mut self,
    persistence: ActivityPersistence,
    settings: ActivitySettings,
    now: DateTime<Utc>,
  ) {
    let earliest = local_date(now)
      .checked_sub_days(Days::new(settings.retention.days() - 1))
      .unwrap_or(local_date(now));
    let (persistence, settings, wall_floor) = match persistence {
      ActivityPersistence::Encrypted(store) => {
        match ActivityStore::check_store_envelope_compatibility(store.root())
          .and_then(|()| {
            // Merge before retention so an expired sidecar whose primary is
            // kept for an open batch is merged first; failures are logged and
            // deferred without stopping recording.
            store.merge_readable_compat_days();
            store
              .delete_days_before(earliest)
              .map_err(crate::local_store::EncryptedReadError::Unavailable)
          })
          .and_then(|_| store.recorded_until(earliest))
        {
          Ok(floor) => {
            scrub_history(&store);
            (ActivityPersistence::Encrypted(store), settings, floor)
          }
          Err(error) => {
            tracing::warn!("activity recording boundary could not be loaded");
            (
              match error {
                crate::local_store::EncryptedReadError::Unavailable(_) => {
                  ActivityPersistence::DeletionOnly(store.root().to_path_buf())
                }
                crate::local_store::EncryptedReadError::Unreadable(_) => {
                  ActivityPersistence::Unreadable(store.root().to_path_buf())
                }
                crate::local_store::EncryptedReadError::Incompatible(_) => {
                  ActivityPersistence::Incompatible(store.root().to_path_buf())
                }
              },
              ActivitySettings::default(),
              None,
            )
          }
        }
      }
      persistence => (persistence, settings, None),
    };
    self.cached_pending_dates = match &persistence {
      ActivityPersistence::Encrypted(store) => store
        .pending_dates(earliest)
        .map(|dates| dates.into_iter().collect())
        .map_err(|error| error.to_string()),
      ActivityPersistence::MemoryOnly => Ok(BTreeSet::new()),
      ActivityPersistence::Initializing
      | ActivityPersistence::KeychainNotAnswering
      | ActivityPersistence::DeletionOnly(_)
      | ActivityPersistence::KeyUnreadable(_)
      | ActivityPersistence::KeyMissing(_)
      | ActivityPersistence::Unreadable(_)
      | ActivityPersistence::Incompatible(_) => {
        Err("activity recovery state is unavailable".into())
      }
    };
    self.persistence = persistence;
    self.settings = settings;
    self.open = None;
    self.open_gap = None;
    self.days.clear();
    self.gaps.clear();
    self.dirty_gaps.clear();
    self.drafted_entries.clear();
    self.manual_assignments.clear();
    self.skipped.clear();
    self.closed_batches.clear();
    self.pending_batches.clear();
    self.dirty.clear();
    self.last_flush = None;
    self.last_sample = None;
    self.wall_floor = wall_floor;
    self.observation_generation = self.observation_generation.wrapping_add(1);
    self.publish_recording_intent();
  }

  fn install_account(
    &mut self,
    binding: (u64, String),
    persistence: ActivityPersistence,
    settings: ActivitySettings,
    now: DateTime<Utc>,
  ) {
    self.account_generation = Some(binding.0);
    self.namespace = Some(binding.1);
    self.install(persistence, settings, now);
  }

  fn unload_account(&mut self, now: DateTime<Utc>) -> Result<(), String> {
    self.sampler_health.set_recording(None, None, false);
    let result = self.stop(now);
    self.install(
      ActivityPersistence::Initializing,
      ActivitySettings::default(),
      now,
    );
    self.namespace = None;
    self.account_generation = None;
    result
  }

  pub(crate) fn require_caller<F: ActivityAccountFeature>(
    &self,
    caller: &LocalCaller<F>,
  ) -> Result<(), String> {
    if caller
      .account_binding()
      .is_some_and(|(generation, namespace)| {
        Some(*generation) == self.account_generation
          && self.namespace.as_ref() == Some(namespace)
      })
    {
      return Ok(());
    }
    Err("activity account is unavailable".into())
  }

  /// The encrypted store, when history persists there. Matter learning
  /// exists only in it: nothing is learned without it.
  pub(crate) fn encrypted_store(&self) -> Option<&ActivityStore> {
    match &self.persistence {
      ActivityPersistence::Encrypted(store) => Some(store),
      ActivityPersistence::Initializing
      | ActivityPersistence::KeychainNotAnswering
      | ActivityPersistence::MemoryOnly
      | ActivityPersistence::DeletionOnly(_)
      | ActivityPersistence::KeyUnreadable(_)
      | ActivityPersistence::KeyMissing(_)
      | ActivityPersistence::Unreadable(_)
      | ActivityPersistence::Incompatible(_) => None,
    }
  }

  fn require_writable(&self) -> Result<(), String> {
    match self.persistence {
      ActivityPersistence::Encrypted(_) | ActivityPersistence::MemoryOnly => Ok(()),
      ActivityPersistence::Initializing | ActivityPersistence::KeychainNotAnswering => {
        Err("activity timeline is still loading".to_string())
      }
      ActivityPersistence::DeletionOnly(_)
      | ActivityPersistence::KeyUnreadable(_)
      | ActivityPersistence::KeyMissing(_)
      | ActivityPersistence::Unreadable(_)
      | ActivityPersistence::Incompatible(_) => {
        Err("activity timeline recovery state is unavailable".to_string())
      }
    }
  }

  pub fn is_recording(&self) -> bool {
    self.settings.recording_status == ActivityRecordingStatus::Recording
      && self.require_writable().is_ok()
  }

  pub fn is_excluded(&self, identifier: &str) -> bool {
    is_excluded(&self.settings.excluded_apps, identifier)
  }

  fn persist_settings(&self) -> Result<(), String> {
    match &self.persistence {
      ActivityPersistence::Encrypted(store) => store.save_settings(&self.settings),
      _ => Ok(()),
    }
  }

  fn update_settings(
    &mut self,
    update: impl FnOnce(&mut ActivitySettings),
  ) -> Result<(), String> {
    self.require_writable()?;
    let previous = self.settings.clone();
    update(&mut self.settings);
    if let Err(error) = self.persist_settings() {
      self.settings = previous;
      return Err(error);
    }
    if self.settings.recording_status != previous.recording_status {
      self.publish_recording_intent();
    }
    self.observation_generation = self.observation_generation.wrapping_add(1);
    Ok(())
  }

  fn select_pause_account(
    &mut self,
    namespace: String,
    records: impl FnOnce() -> Option<CaptureRecords>,
  ) -> Result<(), String> {
    if self
      .pause
      .as_ref()
      .is_some_and(|pause| pause.namespace == namespace)
    {
      return Ok(());
    }
    let records =
      records().ok_or_else(|| "activity pause storage is unavailable".to_string())?;
    let mut next = AccountPause::load(records, namespace)?;
    if let Some(reason) = self.deferred_pause_cancellations.remove(&next.namespace)
      && matches!(next.state, Some(Pause::Timed { .. }))
    {
      next.keep_manual(reason);
    }
    if let Some(previous) = self.pause.replace(next)
      && let Some(reason) = previous.pending_cancellation
    {
      self
        .deferred_pause_cancellations
        .insert(previous.namespace, reason);
    }
    Ok(())
  }

  fn cancel_pause_on_unlink(
    &mut self,
    previous_namespace: Option<String>,
    records: impl FnOnce() -> Option<CaptureRecords>,
  ) {
    let namespace = previous_namespace
      .or_else(|| self.namespace.clone())
      .or_else(|| self.pause.as_ref().map(|pause| pause.namespace.clone()));
    let Some(namespace) = namespace else {
      return;
    };
    if self
      .select_pause_account(namespace.clone(), records)
      .is_err()
    {
      self
        .deferred_pause_cancellations
        .insert(namespace, StopReason::SignedOut);
      tracing::warn!("activity pause was unavailable on unlink");
    } else if let Some(pause) = self.pause.as_mut()
      && matches!(pause.state, Some(Pause::Timed { .. }))
    {
      pause.keep_manual(StopReason::SignedOut);
    }
  }

  fn recording_pause(&self) -> Option<Pause> {
    if self.recording_status() != ActivityRecordingStatus::Paused {
      return None;
    }
    self
      .pause
      .as_ref()
      .filter(|pause| self.namespace.as_ref() == Some(&pause.namespace))
      .and_then(|pause| pause.state)
  }

  pub(crate) fn set_recording_choice(
    &mut self,
    status: ActivityRecordingStatus,
    duration: Option<PauseDuration>,
    now: DateTime<Utc>,
  ) -> Result<(), String> {
    if status == ActivityRecordingStatus::Paused
      && self.recording_status() == ActivityRecordingStatus::Off
    {
      return Err("activity recording has not started".to_string());
    }
    let encrypted = self.encrypted_store().is_some();
    if duration.is_some() && (status != ActivityRecordingStatus::Paused || !encrypted) {
      return Err("activity timed pause is unavailable".to_string());
    }
    if encrypted && let Some(namespace) = self.namespace.clone() {
      self.select_pause_account(namespace, CaptureRecords::in_app_data)?;
    }
    let Some(duration) = duration else {
      if status == self.recording_status() && self.recording_pause().is_none() {
        return Ok(());
      }
      return self.set_recording_status(status, now);
    };
    self.set_recording_status(ActivityRecordingStatus::Paused, now)?;
    self
      .pause
      .as_mut()
      .ok_or_else(|| "activity pause storage is unavailable".to_string())?
      .set(Some(duration.ending_at(now)))
  }

  fn set_recording_status(
    &mut self,
    status: ActivityRecordingStatus,
    now: DateTime<Utc>,
  ) -> Result<(), String> {
    // Consume the old deadline before another choice can take effect.
    if let Some(pause) = self.pause.as_mut()
      && self.namespace.as_ref() == Some(&pause.namespace)
    {
      pause.set(None)?;
    }
    if status != ActivityRecordingStatus::Recording {
      self.stop(now)?;
    }
    self.update_settings(|settings| settings.recording_status = status)
  }

  /// Consume an expired pause before enabling capture. If either disk
  /// write fails, this deadline can never authorize a later retry.
  fn reconcile_pause(
    &mut self,
    now: DateTime<Utc>,
    access: Result<&(u64, String), StopReason>,
  ) -> bool {
    let Some(pause) = self.pause.as_mut() else {
      return false;
    };
    pause.retry();
    if !pause.state.is_some_and(|state| state.is_due(now)) {
      return false;
    }
    let allowed = access.and_then(|binding| {
      if self.require_account_binding(binding).is_err() {
        return Err(StopReason::SignedOut);
      }
      if let Some(store) = self.failed_store() {
        return Err(store.failure.stop_reason());
      }
      if self.encrypted_store().is_none() {
        return Err(StopReason::StoreUnreadable);
      }
      Ok(())
    });
    let pause = self
      .pause
      .as_mut()
      .expect("the account pause is still loaded");
    if let Err(reason) = allowed {
      pause.keep_manual(reason);
    } else if self.settings.recording_status != ActivityRecordingStatus::Paused {
      // Only a pause can be lifted by its deadline.
      if pause.set(None).is_err() {
        pause.keep_manual(StopReason::StoreUnreadable);
      }
    } else if self
      .set_recording_status(ActivityRecordingStatus::Recording, now)
      .is_err()
      && let Some(pause) = self.pause.as_mut()
    {
      pause.keep_manual(StopReason::StoreUnreadable);
    }
    true
  }

  pub fn capture_details(&self) -> bool {
    self.settings.records_details()
  }

  pub fn recording_status(&self) -> ActivityRecordingStatus {
    self.settings.recording_status
  }

  /// The loaded account and its member's recording choice. A store that
  /// could not be read holds default settings, not the member's choice.
  pub(crate) fn loaded_choice(&self) -> Option<crate::activity_capture::LoadedChoice> {
    let persisted = match self.persistence {
      ActivityPersistence::Encrypted(_) => true,
      ActivityPersistence::MemoryOnly => false,
      ActivityPersistence::Initializing
      | ActivityPersistence::KeychainNotAnswering
      | ActivityPersistence::DeletionOnly(_)
      | ActivityPersistence::KeyUnreadable(_)
      | ActivityPersistence::KeyMissing(_)
      | ActivityPersistence::Unreadable(_)
      | ActivityPersistence::Incompatible(_) => return None,
    };
    Some(crate::activity_capture::LoadedChoice {
      namespace: self.namespace.clone()?,
      intent: self.settings.recording_status,
      persisted,
    })
  }

  /// The loaded account's store, when it cannot be opened to record.
  pub(crate) fn failed_store(&self) -> Option<crate::activity_capture::FailedStore> {
    use crate::activity_capture::StoreFailure;
    let failure = match self.persistence {
      ActivityPersistence::Initializing
      | ActivityPersistence::Encrypted(_)
      | ActivityPersistence::MemoryOnly => return None,
      ActivityPersistence::KeychainNotAnswering => StoreFailure::KeychainNotAnswering,
      ActivityPersistence::KeyUnreadable(_) | ActivityPersistence::KeyMissing(_) => {
        StoreFailure::KeyUnavailable
      }
      ActivityPersistence::DeletionOnly(_)
      | ActivityPersistence::Unreadable(_)
      | ActivityPersistence::Incompatible(_) => StoreFailure::Unreadable,
    };
    Some(crate::activity_capture::FailedStore {
      namespace: self.namespace.clone()?,
      failure,
    })
  }

  pub fn calendar_source(&self) -> ActivityCalendarSource {
    self.settings.calendar_source
  }

  pub fn set_calendar_source(
    &mut self,
    source: ActivityCalendarSource,
  ) -> Result<(), String> {
    self.require_writable()?;
    if self.settings.calendar_source == source {
      return Ok(());
    }
    self.update_settings(|settings| settings.calendar_source = source)
  }

  pub fn set_detect_calls(
    &mut self,
    enabled: bool,
    now: DateTime<Utc>,
  ) -> Result<(), String> {
    self.require_writable()?;
    if self.settings.ignore_calls != enabled {
      return Ok(());
    }
    self.stop(now)?;
    self.update_settings(|settings| settings.ignore_calls = !enabled)
  }

  /// The caller prompts for permission only after a persisted false→true
  /// transition, outside this manager's lock.
  pub fn set_capture_details(
    &mut self,
    enabled: bool,
    now: DateTime<Utc>,
  ) -> Result<bool, String> {
    self.require_writable()?;
    if self.settings.capture_details == enabled {
      return Ok(false);
    }
    self.stop(now)?;
    self.update_settings(|settings| settings.capture_details = enabled)?;
    Ok(enabled)
  }

  pub fn set_app_detail_capture(
    &mut self,
    identifier: &str,
    name: &str,
    mode: ActivityAppDetailCapture,
    now: DateTime<Utc>,
  ) -> Result<(), String> {
    let preference = AppExclusion::new(identifier, name)
      .ok_or_else(|| "activity application is invalid".to_string())?;
    self.require_writable()?;
    let app_name_only =
      is_excluded(&self.settings.app_name_only_apps, &preference.identifier);
    if app_name_only == (mode == ActivityAppDetailCapture::AppNameOnly) {
      return Ok(());
    }
    if mode == ActivityAppDetailCapture::AppNameOnly
      && self.settings.app_name_only_apps.len() >= MAX_EXCLUSIONS
    {
      return Err("activity detail preference limit reached".to_string());
    }
    self.stop(now)?;
    self.update_settings(|settings| {
      match mode {
        ActivityAppDetailCapture::AppNameOnly => {
          settings.app_name_only_apps.push(preference)
        }
        ActivityAppDetailCapture::IncludeDetails => settings
          .app_name_only_apps
          .retain(|app| !app.matches_identifier(&preference.identifier)),
      }
      foreground_app::normalize_exclusions(
        &mut settings.app_name_only_apps,
        MAX_EXCLUSIONS,
      );
    })
  }

  pub(crate) fn set_scoped_exclusion(
    &mut self,
    rule: ScopedExclusion,
    enabled: bool,
    now: DateTime<Utc>,
  ) -> Result<(), String> {
    self.require_writable()?;
    let rules = &self.settings.scoped_exclusions;
    if enabled == rules.iter().any(|saved| saved.same_rule(&rule)) {
      return Ok(());
    }
    if enabled && rules.len() >= MAX_EXCLUSIONS {
      return Err("activity title rule limit reached".into());
    }
    self.stop(now)?;
    self.update_settings(|settings| {
      let rules = &mut settings.scoped_exclusions;
      if enabled {
        rules.push(rule);
      } else {
        rules.retain(|saved| !saved.same_rule(&rule));
      }
    })
  }

  pub fn set_browser_title_capture(
    &mut self,
    identifier: &str,
    name: &str,
    enabled: bool,
    now: DateTime<Utc>,
  ) -> Result<(), String> {
    self.set_browser_title_capture_under(
      crate::managed_policy::current(),
      identifier,
      name,
      enabled,
      now,
    )
  }

  /// Managed policy only turns browser titles off; turning a browser off
  /// stays possible under it, and the saved choices are kept for when it
  /// lifts.
  fn set_browser_title_capture_under(
    &mut self,
    policy: &crate::managed_policy::ManagedPolicy,
    identifier: &str,
    name: &str,
    enabled: bool,
    now: DateTime<Utc>,
  ) -> Result<(), String> {
    if enabled && policy.activity_browser_titles_disabled {
      return Err(
        "activity browser titles are turned off by managed policy".to_string(),
      );
    }
    let preference = AppExclusion::new(identifier, name)
      .ok_or_else(|| "activity application is invalid".to_string())?;
    self.require_writable()?;
    if !crate::activity_details::is_browser(&preference.identifier, &preference.name) {
      return Err("activity application is not a browser".to_string());
    }
    if is_excluded(&self.settings.browser_title_apps, &preference.identifier) == enabled
    {
      return Ok(());
    }
    if enabled && self.settings.browser_title_apps.len() >= MAX_EXCLUSIONS {
      return Err("activity browser preference limit reached".to_string());
    }
    self.stop(now)?;
    self.update_settings(|settings| {
      if enabled {
        settings.browser_title_apps.push(preference);
      } else {
        settings
          .browser_title_apps
          .retain(|app| !app.matches_identifier(&preference.identifier));
      }
      foreground_app::normalize_exclusions(
        &mut settings.browser_title_apps,
        MAX_EXCLUSIONS,
      );
    })
  }

  pub fn set_retention(
    &mut self,
    retention: ActivityRetention,
    now: DateTime<Utc>,
  ) -> Result<(), String> {
    self.update_settings(|settings| settings.retention = retention)?;
    self.prune_expired(now).map(|_| ())
  }

  pub fn exclude_app(
    &mut self,
    identifier: &str,
    name: &str,
    history: ActivityHistoryDisposition,
  ) -> Result<ActivityDeletionOutcome, ActivityDeletionError> {
    let exclusion = AppExclusion::new(identifier, name).ok_or_else(|| {
      ActivityDeletionError::Unavailable("activity application is invalid".to_string())
    })?;
    let already_excluded = self.is_excluded(&exclusion.identifier);
    if already_excluded && history == ActivityHistoryDisposition::Keep {
      return Ok(ActivityDeletionOutcome::Deleted);
    }
    self.require_deletable()?;
    if !already_excluded && self.settings.excluded_apps.len() >= MAX_EXCLUSIONS {
      return Err(ActivityDeletionError::Unavailable(
        "activity exclusion limit reached".to_string(),
      ));
    }
    // Every refusal comes before the first change to settings, memory or disk.
    let stored = match history {
      ActivityHistoryDisposition::Keep => None,
      ActivityHistoryDisposition::Delete => Some(self.days_for_app_deletion()?),
    };
    if !already_excluded {
      self
        .update_settings(|settings| {
          settings.excluded_apps.push(exclusion.clone());
          foreground_app::normalize_exclusions(
            &mut settings.excluded_apps,
            MAX_EXCLUSIONS,
          );
        })
        .map_err(ActivityDeletionError::Unavailable)?;
      if self
        .open
        .as_ref()
        .is_some_and(|open| exclusion.matches_identifier(&open.segment.app_identifier))
      {
        self.close_open_at_last_sample();
      }
    }
    match stored {
      None => Ok(ActivityDeletionOutcome::Deleted),
      Some(stored) => self.delete_app_history(&exclusion, stored),
    }
  }

  /// Why stored history cannot be changed now, in the terms a deletion
  /// answers with.
  fn require_deletable(&self) -> Result<(), ActivityDeletionError> {
    match self.persistence {
      ActivityPersistence::Encrypted(_) | ActivityPersistence::MemoryOnly => Ok(()),
      ActivityPersistence::Incompatible(_) => Err(ActivityDeletionError::Incompatible),
      ActivityPersistence::Unreadable(_) => Err(ActivityDeletionError::Unreadable),
      ActivityPersistence::KeyMissing(_) => Err(ActivityDeletionError::KeyMissing),
      ActivityPersistence::Initializing
      | ActivityPersistence::KeychainNotAnswering
      | ActivityPersistence::DeletionOnly(_)
      | ActivityPersistence::KeyUnreadable(_) => {
        Err(ActivityDeletionError::Unavailable(
          "activity recovery state is unavailable".to_string(),
        ))
      }
    }
  }

  /// Refuses while any day holds a pending batch or cannot be read.
  fn days_for_app_deletion(&self) -> Result<AppDeletionDays, ActivityDeletionError> {
    if let ActivityPersistence::Encrypted(store) = &self.persistence {
      return store.load_days_for_app_deletion();
    }
    if self.pending_batches.is_empty() {
      Ok(AppDeletionDays {
        readable: Vec::new(),
        newer_format: BTreeMap::new(),
      })
    } else {
      Err(ActivityDeletionError::PendingBatch)
    }
  }

  /// A failed write leaves the app excluded and its day dirty: the same
  /// deletion asked again finishes it.
  fn delete_app_history(
    &mut self,
    exclusion: &AppExclusion,
    stored: AppDeletionDays,
  ) -> Result<ActivityDeletionOutcome, ActivityDeletionError> {
    let mut stored_skipped = BTreeMap::new();
    for day in stored.readable {
      self.days.entry(day.date).or_insert(day.segments);
      stored_skipped.insert(day.date, day.skipped);
    }
    for (date, segments) in &mut self.days {
      let before = segments.len();
      segments.retain(|segment| !exclusion.matches_identifier(&segment.app_identifier));
      if segments.len() != before {
        self.dirty.insert(*date);
      }
    }
    self
      .flush(Utc::now())
      .map_err(ActivityDeletionError::Unavailable)?;
    // A skipped row of work no matter claimed is named by the document
    // path or window title it was recorded under: once that app's time is
    // gone, so is the name. Every day is checked, not only the days changed
    // now, so a deletion retried after a partial failure still forgets them.
    let skipped = match &self.persistence {
      ActivityPersistence::Encrypted(_) => stored_skipped,
      _ => self.skipped.clone(),
    };
    let open = self
      .open
      .as_ref()
      .map(|open| (open.partition.date, open.segment.clone()));
    for (date, ids) in skipped {
      if stored.newer_format.contains_key(&date) {
        continue;
      }
      let mut segments = self.days.get(&date).cloned().unwrap_or_default();
      // The stretch being recorded is not in its day yet.
      segments.extend(
        open
          .iter()
          .filter(|(open_date, _)| *open_date == date)
          .map(|(_, segment)| segment.clone()),
      );
      let kept: Vec<String> = ids
        .iter()
        .filter(|id| skipped_row_still_recorded(id, &segments))
        .cloned()
        .collect();
      if kept.len() == ids.len() {
        continue;
      }
      if let ActivityPersistence::Encrypted(store) = &self.persistence {
        store
          .save_skipped(date, &kept)
          .map_err(ActivityDeletionError::Unavailable)?;
      } else {
        self.skipped.insert(date, kept);
      }
    }
    Ok(if stored.newer_format.is_empty() {
      ActivityDeletionOutcome::Deleted
    } else if stored
      .newer_format
      .values()
      .any(|day| *day == NewerFormatDay::Update)
    {
      // An update restarts stella too, so it covers the other days as well.
      ActivityDeletionOutcome::NewerDaysKept
    } else {
      ActivityDeletionOutcome::UnmergedDaysKept
    })
  }

  pub fn remove_exclusion(&mut self, identifier: &str) -> Result<(), String> {
    let identifier = foreground_app::normalized_identifier(identifier)?;
    self.update_settings(|settings| {
      settings
        .excluded_apps
        .retain(|exclusion| !exclusion.matches_identifier(&identifier));
    })
  }

  /// Production supplies both clocks and idle evidence; tests can inject them.
  #[cfg(test)]
  pub fn observe(&mut self, now: DateTime<Utc>, observation: Observation) -> bool {
    let monotonic = self.last_sample.map_or(Duration::ZERO, |(wall, clock)| {
      clock + (now - wall).to_std().unwrap_or_default()
    });
    self.observe_at(
      now,
      monotonic,
      Duration::ZERO,
      observation,
      partition_in(&Local, now),
    )
  }

  fn accepts_observation(&self, generation: u64, enabled: bool) -> bool {
    enabled && self.is_recording() && generation == self.observation_generation
  }

  fn commit_observation(&mut self, sample: ObservationCommit) -> Option<bool> {
    if !self.accepts_observation(sample.generation, sample.enabled) {
      return None;
    }
    // A rejected idle reading counts as a sample for clock-gap detection.
    // Passing leaves last input, the open segment and any idle gap alone.
    Some(self.observe_at(
      sample.now,
      sample.monotonic,
      sample.idle.unwrap_or_default(),
      if sample.idle.is_some() {
        sample.observation
      } else {
        Observation::Passing
      },
      sample.partition,
    ))
  }

  fn observe_at(
    &mut self,
    now: DateTime<Utc>,
    monotonic: Duration,
    idle: Duration,
    observation: Observation,
    partition: DayPartition,
  ) -> bool {
    let mut closed = false;
    if let Some((wall, previous)) = self.last_sample {
      let elapsed = monotonic.saturating_sub(previous);
      let wall_elapsed = (now - wall).to_std();
      if elapsed > MAX_SAMPLE_GAP
        || wall_elapsed.is_err()
        || wall_elapsed.is_ok_and(|wall_elapsed| {
          wall_elapsed.abs_diff(elapsed) > WALL_CLOCK_TOLERANCE
        })
      {
        // Wall time passed without samples: the computer slept (the
        // monotonic clock stops during sleep on macOS), as presence also
        // concludes from such a jump. A clock set back ends the stretch.
        let slept = wall_elapsed
          .is_ok_and(|wall_elapsed| wall_elapsed + WALL_CLOCK_TOLERANCE >= elapsed);
        closed |= self.sample_gap(slept);
      }
    }
    self.last_sample = Some((now, monotonic));
    if self.wall_floor.is_some_and(|floor| now < floor) {
      return closed;
    }
    // The sample still counts as one (no sampling gap), but says nothing
    // about who is in front.
    if matches!(observation, Observation::Passing) {
      return closed;
    }
    // A call's time was the call's whatever input says: it ends at its last
    // sample, before idle evidence from this one can shorten it.
    let continues_call = match (&observation, self.open.as_ref()) {
      (Observation::Call { identifier, .. }, Some(open)) => {
        open.segment.call && open.segment.app_identifier == *identifier
      }
      _ => false,
    };
    // Keep the call's site across a day partition boundary while its app
    // stays in the background. The call arm applies this sample's gates.
    let background_call = if continues_call
      && matches!(
        observation,
        Observation::Call {
          in_background: true,
          ..
        }
      ) {
      self.open.as_ref().map(|open| {
        let host = open
          .segment
          .browser_host
          .as_ref()
          .filter(|host| crate::activity_calls::browser_call_service(host).is_some())
          .cloned();
        (host, open.privacy)
      })
    } else {
      None
    };
    if !continues_call && self.open.as_ref().is_some_and(|open| open.segment.call) {
      closed |= self.close_open_at_last_sample();
    }
    self.wall_floor = Some(now);
    let last_input = chrono::Duration::from_std(idle)
      .ok()
      .and_then(|idle| now.checked_sub_signed(idle))
      .unwrap_or(now);
    let resumed_input = self.open.as_ref().and_then(|open| {
      (open.idle_since.is_some()
        && last_input - open.last_input > INPUT_TIMESTAMP_TOLERANCE)
        .then_some(open.segment.end)
    });
    if let Some(confirmed_end) = resumed_input {
      // Renewed input cannot turn an already observed idle interval into
      // activity. Keep its confirmed prefix and begin at the new input.
      closed |= self.close_open(confirmed_end);
    }
    if let Some(open) = self.open.as_mut() {
      if last_input <= open.last_seen + INPUT_TIMESTAMP_TOLERANCE {
        open.idle_since.get_or_insert(open.last_input);
      }
      open.last_input = open.last_input.max(last_input);
    }
    let input_returned = !matches!(observation, Observation::Idle { .. });
    // Day boundaries are pinned when opening; a changed zone cannot move an
    // already flushed prefix into another file.
    // Foreground attribution starts at this observation; input may precede
    // it in another day or zone and cannot establish earlier app ownership.
    let mut segment_start = now;
    if let Some(open) = self.open.as_ref()
      && open.partition != partition
    {
      let boundary = open.partition.next_start;
      // Crossing the pinned calendar boundary preserves the whole interval;
      // an unrelated zone change ends the old partition at this sample.
      if now >= boundary {
        segment_start = boundary;
      }
      closed |= self.close_open(now.min(boundary));
    }
    if let Some(gap) = self.open_gap.take_if(|gap| gap.partition != partition) {
      let boundary = gap.partition.next_start;
      let display = gap.display;
      closed |= self.close_gap(gap, now.min(boundary), GapEnd::DayEnd);
      // The stretch goes on in the new day.
      if now >= boundary {
        self.open_gap = Some(OpenGap {
          start: boundary,
          last_seen: now,
          display,
          partition: partition.clone(),
        });
      }
    }
    if input_returned && let Some(gap) = self.open_gap.take() {
      closed |= self.close_gap(gap, last_input, GapEnd::Input);
    }
    match observation {
      Observation::Idle { idle, display } => {
        let idle_since = chrono::Duration::from_std(idle)
          .ok()
          .and_then(|idle| now.checked_sub_signed(idle))
          .unwrap_or(now);
        // An older timestamp cannot erase input already confirmed in
        // this segment. gap_start will also respect the recorded end.
        let idle_since = self.open.as_ref().map_or(idle_since, |open| {
          if idle_since <= open.segment.start && open.segment.end > open.segment.start {
            open.segment.end
          } else {
            idle_since
          }
        });
        closed |= self.close_open(idle_since);
        if let Some(gap) = self.open_gap.as_mut() {
          gap.last_seen = now;
          gap.display = gap.display.max(display);
        } else {
          let start = self.gap_start(idle_since, &partition);
          self.open_gap = Some(OpenGap {
            start,
            last_seen: now,
            display,
            partition,
          });
        }
      }
      Observation::Unattributed => closed |= self.close_open(now),
      Observation::Passing => {}
      Observation::Call {
        identifier,
        name,
        window_title,
        browser_host,
        privacy,
        ..
      } => {
        if self.is_excluded(&identifier) {
          return closed | self.close_open(now);
        }
        let include_details = details_enabled(
          &self.settings,
          DetailCaptureApp {
            identifier: &identifier,
            name: &name,
          },
        );
        let details = if include_details {
          crate::activity_details::sanitized_details(
            crate::activity_details::WindowOwner::of(&identifier, &name),
            window_title,
            None,
          )
        } else {
          WindowDetails::default()
        };
        let (background_host, background_privacy) = background_call.unwrap_or_default();
        let privacy = privacy.max(details.privacy).max(background_privacy);
        let ordinary = privacy == CapturedWindowPrivacy::Ordinary;
        let window_title = ordinary.then_some(details.window_title).flatten();
        let browser_host = if include_details
          && ordinary
          && crate::activity_details::is_browser(&identifier, &name)
        {
          browser_host.or(background_host)
        } else {
          None
        };
        if continues_call
          && let Some(open) = self.open.as_mut()
          && open.segment.browser_host == browser_host
          && open.privacy == privacy
        {
          open.segment.end = now;
          open.last_seen = now;
          if open.segment.window_title.is_none() {
            open.segment.window_title = window_title;
          }
          return closed;
        }
        closed |= self.close_open(now);
        self.open = Some(OpenSegment {
          segment: ActivitySegment {
            app_identifier: identifier,
            app_name: name,
            window_title,
            document: None,
            browser_host,
            matter_id: None,
            call: true,
            start: segment_start,
            end: now,
          },
          last_seen: now,
          last_input: now,
          idle_since: None,
          partition,
          privacy,
          window: None,
        });
      }
      Observation::Active {
        identifier,
        name,
        window_title,
        document,
        browser_host,
        privacy,
        window,
        read,
      } => {
        if self.is_excluded(&identifier) {
          return closed | self.close_open(now);
        }
        let include_details = details_enabled(
          &self.settings,
          DetailCaptureApp {
            identifier: &identifier,
            name: &name,
          },
        );
        let details = if include_details {
          crate::activity_details::sanitized_details(
            crate::activity_details::WindowOwner::of(&identifier, &name),
            window_title,
            document,
          )
        } else {
          WindowDetails::default()
        };
        let privacy = privacy.max(details.privacy);
        let browser_host = (include_details
          && privacy == CapturedWindowPrivacy::Ordinary
          && crate::activity_details::is_browser(&identifier, &name))
        .then_some(browser_host)
        .flatten();
        let (window_title, document) = if privacy == CapturedWindowPrivacy::Ordinary {
          (details.window_title, details.document)
        } else {
          (None, None)
        };
        // A window that did not answer keeps what it last said, but only
        // the same window of the same process: a title never moves to
        // another window, and an unknown window keeps nothing.
        let unanswered_same_window = |open: &OpenSegment| {
          read == DetailsRead::Failed && window.is_some() && open.window == window
        };
        if let Some(open) = self.open.as_mut()
          && open.segment.app_identifier == identifier
          && (unanswered_same_window(open)
            || (open.segment.window_title == window_title
              && open.segment.document == document
              && open.segment.browser_host == browser_host
              && open.privacy == privacy))
        {
          open.segment.end = now.min(open.last_input);
          open.last_seen = now;
          if window.is_some() {
            open.window = window;
          }
          return closed;
        }
        closed |= self.close_open(now);
        self.open = Some(OpenSegment {
          segment: ActivitySegment {
            app_identifier: identifier,
            app_name: name,
            window_title,
            document,
            browser_host,
            matter_id: None,
            call: false,
            start: segment_start,
            end: now.min(last_input),
          },
          last_seen: now,
          last_input,
          idle_since: (resumed_input.is_none() && last_input < segment_start)
            .then_some(last_input),
          partition,
          privacy,
          window,
        });
      }
    }
    closed
  }

  /// Samples stopped for a while. Recorded activity ends at its last
  /// sample. After a sleep the stretch without input goes on, starting
  /// where input last came when activity was open; a clock set back ends it
  /// at its last sample.
  fn sample_gap(&mut self, slept: bool) -> bool {
    let mut closed = false;
    if slept {
      match self.open_gap.as_mut() {
        Some(gap) => gap.display = GapDisplay::Slept,
        None => {
          if let Some((since, last_seen, partition)) = self.open.as_ref().map(|open| {
            (
              open.last_input.min(open.last_seen),
              open.last_seen,
              open.partition.clone(),
            )
          }) {
            self.open_gap = Some(OpenGap {
              start: self.gap_start(since, &partition),
              last_seen,
              display: GapDisplay::Slept,
              partition,
            });
          }
        }
      }
    } else if let Some(gap) = self.open_gap.take() {
      let last_seen = gap.last_seen;
      closed |= self.close_gap(gap, last_seen, GapEnd::Stop);
    }
    closed | self.close_open_at_last_sample()
  }

  /// Where a stretch without input seen at `idle_since` starts: never
  /// before its day or what the day already holds, recorded time (a call
  /// records time without input) or a kept gap, including what an earlier
  /// run stored.
  fn gap_start(
    &mut self,
    idle_since: DateTime<Utc>,
    partition: &DayPartition,
  ) -> DateTime<Utc> {
    let day_start = local_day_span(partition.date).0;
    let recorded_until = self
      .day_mut(partition.date)
      .and_then(|day| day.last())
      .map(|segment| segment.end);
    let gaps_until = self
      .gaps_mut(partition.date)
      .and_then(|gaps| gaps.last())
      .map(|gap| gap.end);
    [recorded_until, gaps_until]
      .into_iter()
      .flatten()
      .fold(idle_since.max(day_start), Ord::max)
  }

  /// Closes a stretch without input at `end`, keeping it when its length
  /// is in the kept range. Returns whether it was kept.
  fn close_gap(&mut self, gap: OpenGap, end: DateTime<Utc>, ended_by: GapEnd) -> bool {
    let closed = ActivityGap {
      start: gap.start,
      end: end.min(gap.partition.next_start).max(gap.start),
      ended_by,
      display: gap.display,
    };
    if !closed.kept() {
      return false;
    }
    let date = gap.partition.date;
    let Some(gaps) = self.gaps_mut(date) else {
      return false;
    };
    // A restart or a clock set back cannot overlap a kept gap.
    if gaps
      .iter()
      .any(|kept| kept.start < closed.end && closed.start < kept.end)
    {
      return false;
    }
    let position = gaps.partition_point(|kept| kept.start < closed.start);
    gaps.insert(position, closed);
    self.dirty_gaps.insert(date);
    true
  }

  /// The cached gaps of `date`, loading the file first. `None` when the
  /// file exists but cannot be read: writing would overwrite it.
  fn gaps_mut(&mut self, date: NaiveDate) -> Option<&mut Vec<ActivityGap>> {
    if !self.gaps.contains_key(&date) {
      let loaded = match &self.persistence {
        ActivityPersistence::Encrypted(store) => match store.load_gaps(date) {
          Ok(gaps) => gaps,
          Err(_) => {
            tracing::warn!("activity day is unreadable; a gap is not added to it");
            return None;
          }
        },
        _ => Vec::new(),
      };
      self.gaps.insert(date, loaded);
    }
    self.gaps.get_mut(&date)
  }

  /// The day's kept gaps; `Err` when its file cannot be read.
  fn day_gaps(&self, date: NaiveDate) -> Result<Vec<ActivityGap>, String> {
    if let Some(gaps) = self.gaps.get(&date) {
      return Ok(gaps.clone());
    }
    match &self.persistence {
      ActivityPersistence::Encrypted(store) => store.load_gaps(date),
      ActivityPersistence::DeletionOnly(_)
      | ActivityPersistence::KeyUnreadable(_)
      | ActivityPersistence::KeyMissing(_)
      | ActivityPersistence::Unreadable(_)
      | ActivityPersistence::Incompatible(_) => {
        Err("activity history is unreadable".into())
      }
      ActivityPersistence::Initializing
      | ActivityPersistence::KeychainNotAnswering
      | ActivityPersistence::MemoryOnly => Ok(Vec::new()),
    }
  }

  fn close_open_at_last_sample(&mut self) -> bool {
    match self.open.as_ref().map(|open| open.last_seen) {
      Some(last_seen) => self.close_open(last_seen),
      None => false,
    }
  }

  /// Closes the open segment at `end`, keeping it only when it lasted.
  /// Returns whether anything was recorded.
  fn close_open(&mut self, end: DateTime<Utc>) -> bool {
    let Some(open) = self.open.take() else {
      return false;
    };
    let mut segment = open.segment;
    segment.end = end
      .min(open.last_input)
      .min(open.partition.next_start)
      .max(segment.start);
    if segment.end <= segment.start {
      return false;
    }
    let date = open.partition.date;
    let Some(day) = self.day_mut(date) else {
      return false;
    };
    // A backwards clock correction or restart must never overlap persisted
    // activity. The overlapping prefix is discarded until UTC catches up.
    if let Some(last) = day.last() {
      segment.start = segment.start.max(last.end);
    }
    if segment.end <= segment.start {
      return false;
    }
    push_merged(day, segment);
    self.dirty.insert(date);
    true
  }

  /// The cached segments of `date`, loading the file first. `None` when the
  /// file exists but cannot be read: writing would overwrite it.
  fn day_mut(&mut self, date: NaiveDate) -> Option<&mut Vec<ActivitySegment>> {
    if !self.days.contains_key(&date) {
      let loaded = match &self.persistence {
        ActivityPersistence::Encrypted(store) => match store.load_day(date) {
          Ok(segments) => segments,
          Err(_) => {
            tracing::warn!(
              "activity day is unreadable; new activity is not added to it"
            );
            return None;
          }
        },
        _ => Vec::new(),
      };
      self.days.insert(date, loaded);
    }
    self.days.get_mut(&date)
  }

  /// The open segment's pieces, as they would be stored if it ended now.
  fn open_pieces(&self) -> Vec<(NaiveDate, ActivitySegment)> {
    self
      .open
      .as_ref()
      .filter(|open| open.segment.end > open.segment.start)
      .map(|open| {
        let mut segment = open.segment.clone();
        segment.end = segment
          .end
          .min(open.last_input)
          .min(open.partition.next_start);
        if let Some(last) = self
          .days
          .get(&open.partition.date)
          .and_then(|day| day.last())
        {
          segment.start = segment.start.max(last.end);
        }
        if segment.end <= segment.start {
          return Vec::new();
        }
        vec![(open.partition.date, segment)]
      })
      .unwrap_or_default()
  }

  /// Writes every changed day, including the open segment so far, so a
  /// crash loses at most one flush interval.
  ///
  /// The cache never holds the open segment; it is merged in at write time.
  /// A day the open segment reaches is cached before its first write, so the
  /// file it is loaded from cannot already hold that segment.
  pub fn flush(&mut self, now: DateTime<Utc>) -> Result<(), String> {
    let _ = now;
    self.last_flush = Some(monotonic_now());
    let open_pieces = self.open_pieces();
    for (date, _) in &open_pieces {
      let _ = self.day_mut(*date);
    }
    let open_pieces = self.open_pieces();
    let ActivityPersistence::Encrypted(store) = &self.persistence else {
      self.dirty.clear();
      self.dirty_gaps.clear();
      return Ok(());
    };
    let mut dates = self.dirty.clone();
    dates.extend(open_pieces.iter().map(|(date, _)| *date));
    let mut written = Vec::new();
    let mut failure = None;
    for date in dates {
      let Some(cached) = self.days.get(&date) else {
        continue;
      };
      let mut segments = cached.clone();
      for (_, piece) in open_pieces
        .iter()
        .filter(|(piece_date, _)| *piece_date == date)
      {
        push_merged(&mut segments, piece.clone());
      }
      match store.save_day(date, &segments) {
        Ok(()) => written.push(date),
        Err(error) => {
          failure.get_or_insert(error);
        }
      }
    }
    for date in written {
      self.dirty.remove(&date);
    }
    for date in self.dirty_gaps.clone() {
      let Some(gaps) = self.gaps.get(&date) else {
        continue;
      };
      match store.save_gaps(date, gaps) {
        Ok(()) => {
          self.dirty_gaps.remove(&date);
        }
        Err(error) => {
          failure.get_or_insert(error);
        }
      }
    }
    failure.map_or(Ok(()), Err)
  }

  pub fn flush_due(&self, now: Duration) -> bool {
    self
      .last_flush
      .is_none_or(|last_flush| now.saturating_sub(last_flush) >= FLUSH_INTERVAL)
  }

  /// Ends recording for now: closes the open segment and writes it.
  pub fn stop(&mut self, now: DateTime<Utc>) -> Result<(), String> {
    self.observation_generation = self.observation_generation.wrapping_add(1);
    self.close_open_at_last_sample();
    if let Some(gap) = self.open_gap.take() {
      let last_seen = gap.last_seen;
      self.close_gap(gap, last_seen, GapEnd::Stop);
    }
    self.flush(now)
  }

  fn earliest_date(&self, today: NaiveDate) -> NaiveDate {
    today
      .checked_sub_days(Days::new(self.settings.retention.days() - 1))
      .unwrap_or(today)
  }

  fn pending_dates(&self) -> Result<BTreeSet<NaiveDate>, String> {
    self.cached_pending_dates.clone()
  }

  /// Retention preserves pending days and their cached recovery state.
  pub fn prune_expired(&mut self, now: DateTime<Utc>) -> Result<bool, String> {
    match self.persistence {
      ActivityPersistence::Initializing
      | ActivityPersistence::KeychainNotAnswering
      | ActivityPersistence::DeletionOnly(_)
      | ActivityPersistence::KeyUnreadable(_)
      | ActivityPersistence::KeyMissing(_)
      | ActivityPersistence::Unreadable(_)
      | ActivityPersistence::Incompatible(_) => return Ok(false),
      ActivityPersistence::Encrypted(_) | ActivityPersistence::MemoryOnly => {}
    }
    let earliest = self.earliest_date(local_date(now));
    let deleted = match &self.persistence {
      ActivityPersistence::Encrypted(store) => {
        let deleted = store.delete_days_before(earliest)?;
        scrub_history(store);
        deleted
      }
      _ => 0,
    };
    let Ok(pending_dates) = self.pending_dates() else {
      return Ok(deleted > 0);
    };
    let before = self.days.len();
    self
      .days
      .retain(|date, _| *date >= earliest || pending_dates.contains(date));
    self
      .dirty
      .retain(|date| *date >= earliest || pending_dates.contains(date));
    self
      .gaps
      .retain(|date, _| *date >= earliest || pending_dates.contains(date));
    self
      .dirty_gaps
      .retain(|date| *date >= earliest || pending_dates.contains(date));
    self
      .drafted_entries
      .retain(|date, _| *date >= earliest || pending_dates.contains(date));
    self
      .manual_assignments
      .retain(|date, _| *date >= earliest || pending_dates.contains(date));
    self
      .skipped
      .retain(|date, _| *date >= earliest || pending_dates.contains(date));
    self
      .closed_batches
      .retain(|date, _| *date >= earliest || pending_dates.contains(date));
    self
      .pending_batches
      .retain(|date, _| *date >= earliest || pending_dates.contains(date));
    Ok(deleted > 0 || self.days.len() != before)
  }

  pub fn delete_day(
    &mut self,
    date: NaiveDate,
  ) -> Result<ActivityDeletionOutcome, ActivityDeletionError> {
    if matches!(self.persistence, ActivityPersistence::Incompatible(_)) {
      return Err(ActivityDeletionError::Incompatible);
    }
    self
      .require_writable()
      .map_err(ActivityDeletionError::Unavailable)?;
    let outcome = match &self.persistence {
      ActivityPersistence::Encrypted(store) => store.delete_day(date)?,
      ActivityPersistence::MemoryOnly => {
        if self.pending_batches.contains_key(&date) {
          return Err(ActivityDeletionError::PendingBatch);
        }
        ActivityDeletionOutcome::Deleted
      }
      ActivityPersistence::Initializing
      | ActivityPersistence::KeychainNotAnswering
      | ActivityPersistence::DeletionOnly(_)
      | ActivityPersistence::KeyUnreadable(_)
      | ActivityPersistence::KeyMissing(_)
      | ActivityPersistence::Unreadable(_) => {
        return Err(ActivityDeletionError::Unavailable(
          "activity recovery state is unavailable".into(),
        ));
      }
      ActivityPersistence::Incompatible(_) => {
        return Err(ActivityDeletionError::Incompatible);
      }
    };
    self.observation_generation = self.observation_generation.wrapping_add(1);
    if self
      .open
      .as_ref()
      .is_some_and(|open| open.partition.date == date)
      || self
        .open_pieces()
        .iter()
        .any(|(piece_date, _)| *piece_date == date)
    {
      self.open = None;
    }
    if self
      .open_gap
      .as_ref()
      .is_some_and(|gap| gap.partition.date == date)
    {
      self.open_gap = None;
    }
    self.days.remove(&date);
    self.gaps.remove(&date);
    self.dirty_gaps.remove(&date);
    self.drafted_entries.remove(&date);
    self.manual_assignments.remove(&date);
    self.skipped.remove(&date);
    self.closed_batches.remove(&date);
    self.dirty.remove(&date);
    Ok(outcome)
  }

  fn repair_unreadable(
    &mut self,
    UnreadableRecoveryOptions { recovery, now }: UnreadableRecoveryOptions,
    mut lookup: impl FnMut() -> Result<LocalDataKeyLookup, String>,
  ) -> Result<(), ActivityDeletionError> {
    if recovery != ActivityDeletionRecovery::DiscardUnreadable {
      return Err(ActivityDeletionError::Unreadable);
    }
    let root = match &self.persistence {
      ActivityPersistence::Encrypted(store) => store.root().to_path_buf(),
      ActivityPersistence::Unreadable(root) => root.clone(),
      ActivityPersistence::Incompatible(_) => {
        return Err(ActivityDeletionError::Incompatible);
      }
      ActivityPersistence::KeyMissing(_) => {
        return Err(ActivityDeletionError::KeyMissing);
      }
      ActivityPersistence::Initializing
      | ActivityPersistence::KeychainNotAnswering
      | ActivityPersistence::DeletionOnly(_)
      | ActivityPersistence::KeyUnreadable(_)
      | ActivityPersistence::MemoryOnly => {
        return Err(ActivityDeletionError::Unavailable(
          "activity unreadable-file recovery is unavailable".into(),
        ));
      }
    };
    let key = match lookup().map_err(ActivityDeletionError::Unavailable)? {
      LocalDataKeyLookup::Found(key) => key,
      LocalDataKeyLookup::Missing => return Err(ActivityDeletionError::KeyMissing),
    };
    let store = ActivityStore::new(key, root.clone());
    let open_pieces = self.open_pieces();
    let mut dates = self.dirty.clone();
    dates.extend(open_pieces.iter().map(|(date, _)| *date));
    dates.extend(self.days.keys().copied());
    let mut recovered_segments = BTreeMap::new();
    for date in dates {
      let mut known = self.days.get(&date).cloned().unwrap_or_default();
      for (_, piece) in open_pieces
        .iter()
        .filter(|(piece_date, _)| *piece_date == date)
      {
        push_merged(&mut known, piece.clone());
      }
      if !known.is_empty() {
        recovered_segments.insert(date, known);
      }
      let saved = match store.load_day_checked(date) {
        Ok(segments) => segments,
        Err(
          crate::local_store::EncryptedReadError::Unreadable(_)
          | crate::local_store::EncryptedReadError::Incompatible(_),
        ) => continue,
        Err(error) => return Err(ActivityDeletionError::from(error)),
      };
      if !self.dirty.contains(&date)
        && !open_pieces
          .iter()
          .any(|(piece_date, _)| *piece_date == date)
      {
        continue;
      }
      let mut segments = self.days.get(&date).cloned().unwrap_or(saved);
      for (_, piece) in open_pieces
        .iter()
        .filter(|(piece_date, _)| *piece_date == date)
      {
        push_merged(&mut segments, piece.clone());
      }
      store
        .save_day(date, &segments)
        .map_err(ActivityDeletionError::Unavailable)?;
      self.dirty.remove(&date);
    }
    let recovery_result =
      ActivityStore::remove_unreadable_with_lookup(&root, recovery, || {
        match lookup()? {
          LocalDataKeyLookup::Found(current) if current != key => {
            Err("activity history key changed during recovery preparation".into())
          }
          outcome => Ok(outcome),
        }
      });
    self.cached_pending_dates = store
      .pending_dates(NaiveDate::MIN)
      .map(|dates| dates.into_iter().collect())
      .map_err(|error| error.to_string());
    let store = recovery_result?;
    let mut incompatible_file = None;
    for (date, known) in recovered_segments {
      let mut segments = match store.load_day_checked(date) {
        Ok(segments) => segments,
        Err(error @ crate::local_store::EncryptedReadError::Incompatible(_)) => {
          incompatible_file = Some(error);
          continue;
        }
        Err(error) => return Err(ActivityDeletionError::from(error)),
      };
      for segment in known {
        push_merged(&mut segments, segment);
      }
      store
        .save_day(date, &segments)
        .map_err(ActivityDeletionError::Unavailable)?;
    }
    let settings = match store.load_settings_checked() {
      Ok(settings) => settings.unwrap_or_default(),
      Err(error @ crate::local_store::EncryptedReadError::Incompatible(_)) => {
        incompatible_file = Some(error);
        self.settings.clone()
      }
      Err(error) => return Err(ActivityDeletionError::from(error)),
    };
    if let Some(error) = incompatible_file {
      self.cached_pending_dates = Err(error.to_string());
      self.persistence = ActivityPersistence::Incompatible(store.root().to_path_buf());
      self.publish_recording_intent();
      self.observation_generation = self.observation_generation.wrapping_add(1);
      return Err(ActivityDeletionError::Incompatible);
    }
    self.install(ActivityPersistence::Encrypted(store), settings, now);
    Ok(())
  }

  /// Recovery must settle every pending batch before recorded days are erased.
  pub fn delete_all(
    &mut self,
    recovery: ActivityDeletionRecovery,
  ) -> Result<ActivityDeletionOutcome, ActivityDeletionError> {
    if matches!(self.persistence, ActivityPersistence::Incompatible(_)) {
      return Err(ActivityDeletionError::Incompatible);
    }
    if matches!(self.persistence, ActivityPersistence::Unreadable(_))
      || (matches!(self.persistence, ActivityPersistence::Encrypted(_))
        && recovery == ActivityDeletionRecovery::DiscardUnreadable)
    {
      let namespace = self.namespace.clone().ok_or_else(|| {
        ActivityDeletionError::Unavailable("activity account is unavailable".into())
      })?;
      self.repair_unreadable(
        UnreadableRecoveryOptions {
          recovery,
          now: Utc::now(),
        },
        || keychain::get_local_data_key(LocalDataKey::ActivityTimeline(&namespace)),
      )?;
      return Ok(ActivityDeletionOutcome::Deleted);
    }
    if let ActivityPersistence::KeyMissing(root) = &self.persistence {
      let namespace = self.namespace.as_deref().ok_or_else(|| {
        ActivityDeletionError::Unavailable("activity account is unavailable".into())
      })?;
      ActivityStore::remove_missing_key(root, namespace, recovery)?;
      let (persistence, settings) = open_persistence(namespace);
      self.install(persistence, settings, Utc::now());
      return Ok(ActivityDeletionOutcome::Deleted);
    }
    if recovery == ActivityDeletionRecovery::DiscardUnreadable {
      return Err(ActivityDeletionError::Unavailable(
        "activity unreadable-file recovery is unavailable".into(),
      ));
    }
    self
      .require_writable()
      .map_err(ActivityDeletionError::Unavailable)?;
    if !self
      .pending_dates()
      .map_err(ActivityDeletionError::Unavailable)?
      .is_empty()
    {
      return Err(ActivityDeletionError::PendingBatch);
    }
    let outcome = match &self.persistence {
      ActivityPersistence::Encrypted(store) => store.delete_all_days()?,
      _ => ActivityDeletionOutcome::Deleted,
    };
    self.observation_generation = self.observation_generation.wrapping_add(1);
    self.open = None;
    self.open_gap = None;
    self.days.clear();
    self.gaps.clear();
    self.dirty_gaps.clear();
    self.drafted_entries.clear();
    self.manual_assignments.clear();
    self.skipped.clear();
    self.closed_batches.clear();
    self.dirty.clear();
    Ok(outcome)
  }

  fn drafted_for_day(
    &self,
    date: NaiveDate,
  ) -> Result<Vec<ActivityDraftedEntry>, String> {
    if let ActivityPersistence::Encrypted(store) = &self.persistence {
      return store.load_drafted(date);
    }
    Ok(self.drafted_entries.get(&date).cloned().unwrap_or_default())
  }

  fn assignments_for_day(
    &self,
    date: NaiveDate,
  ) -> Result<Vec<ActivityManualAssignment>, String> {
    if let ActivityPersistence::Encrypted(store) = &self.persistence {
      return store.load_assignments(date);
    }
    Ok(
      self
        .manual_assignments
        .get(&date)
        .cloned()
        .unwrap_or_default(),
    )
  }

  pub(crate) fn pending_for_day(
    &self,
    date: NaiveDate,
  ) -> Result<Option<ActivityPendingBatch>, String> {
    if let ActivityPersistence::Encrypted(store) = &self.persistence {
      return store.load_pending(date);
    }
    Ok(self.pending_batches.get(&date).cloned())
  }

  fn closed_for_day(
    &self,
    date: NaiveDate,
  ) -> Result<Vec<ActivityPendingBatch>, String> {
    if let ActivityPersistence::Encrypted(store) = &self.persistence {
      return store.closed_batches(date);
    }
    Ok(self.closed_batches.get(&date).cloned().unwrap_or_default())
  }

  /// A final refusal cannot establish what was saved. Keep the evidence
  /// locally without granting it a receipt or permitting another retry.
  pub(crate) fn close_batch(
    &mut self,
    date: NaiveDate,
    key: &str,
  ) -> Result<(), String> {
    self.require_writable()?;
    if let ActivityPersistence::Encrypted(store) = &self.persistence {
      store.close_batch(date, key)?;
    } else {
      let pending = self
        .pending_batches
        .get(&date)
        .filter(|batch| batch.idempotency_key == key)
        .ok_or("activity batch key does not match")?;
      self
        .closed_batches
        .entry(date)
        .or_default()
        .push(pending.clone());
      self.pending_batches.remove(&date);
    }
    if let Ok(dates) = &mut self.cached_pending_dates {
      dates.remove(&date);
    }
    Ok(())
  }

  pub(crate) fn dismiss_batch(
    &mut self,
    date: NaiveDate,
    key: &str,
  ) -> Result<(), String> {
    self.require_writable()?;
    if let ActivityPersistence::Encrypted(store) = &self.persistence {
      return store.dismiss_batch(date, key);
    }
    let batch = self
      .closed_batches
      .get_mut(&date)
      .and_then(|batches| {
        batches
          .iter_mut()
          .find(|batch| batch.idempotency_key == key)
      })
      .ok_or("activity batch key does not match")?;
    batch.entries = serde_json::json!([]);
    Ok(())
  }

  pub(crate) fn reserve_batch(
    &mut self,
    date: NaiveDate,
    pending: ActivityPendingBatch,
  ) -> Result<(), BatchReservationError> {
    self.reserve_batch_in(&Local, date, pending)
  }

  fn newer_format_day(&self, date: NaiveDate) -> Option<NewerFormatDay> {
    match &self.persistence {
      ActivityPersistence::Encrypted(store) => {
        store.newer_format_day(date).unwrap_or(None)
      }
      _ => None,
    }
  }

  fn is_newer_format_day(&self, date: NaiveDate) -> bool {
    self.newer_format_day(date).is_some()
  }

  fn reserve_batch_in<T: TimeZone>(
    &mut self,
    zone: &T,
    date: NaiveDate,
    pending: ActivityPendingBatch,
  ) -> Result<(), BatchReservationError> {
    self
      .require_writable()
      .map_err(BatchReservationError::NotWritable)?;
    if self.is_newer_format_day(date) {
      return Err(BatchReservationError::NotWritable(
        "activity day was edited in a newer version".into(),
      ));
    }
    if let Some(saved) = self
      .pending_for_day(date)
      .map_err(BatchReservationError::PendingStateUnavailable)?
    {
      return if saved == pending {
        Ok(())
      } else {
        Err(BatchReservationError::PendingConflict)
      };
    }
    if self
      .closed_for_day(date)
      .map_err(BatchReservationError::PendingStateUnavailable)?
      .iter()
      .any(|batch| batch.idempotency_key == pending.idempotency_key)
    {
      return Err(BatchReservationError::PendingConflict);
    }
    let entries = pending
      .entries
      .as_array()
      .ok_or(BatchReservationError::InvalidEntries)?;
    if entries.is_empty()
      || entries.len() > MAX_BATCH_ENTRIES
      || entries.len() != pending.ranges.len()
    {
      return Err(BatchReservationError::InvalidEntries);
    }
    if pending.idempotency_key.is_empty()
      || pending.idempotency_key.len() > MAX_BATCH_KEY_BYTES
    {
      return Err(BatchReservationError::InvalidKey);
    }
    pending
      .ranges
      .iter()
      .try_fold(0usize, |count, ranges| {
        if ranges.is_empty() {
          return None;
        }
        count
          .checked_add(ranges.len())
          .filter(|count| *count <= MAX_BATCH_RANGES)
      })
      .ok_or(BatchReservationError::InvalidRangeCount)?;
    self
      .drafted_intervals(date)
      .map_err(BatchReservationError::PendingStateUnavailable)?;
    // Different entries may claim the same minutes. Within one entry each
    // piece of recorded evidence must still be represented only once.
    for ranges in &pending.ranges {
      let mut intervals = Vec::with_capacity(ranges.len());
      for range in ranges {
        intervals.push(
          validate_draftable_range(zone, date, &range.start, &range.end).map_err(
            crate::logging::replaced_logged(
              "activity range cannot be drafted",
              BatchReservationError::InvalidRange,
            ),
          )?,
        );
      }
      intervals.sort_by_key(|(start, _)| *start);
      if intervals.windows(2).any(|pair| pair[0].1 > pair[1].0) {
        return Err(BatchReservationError::OverlappingRanges);
      }
    }
    if let ActivityPersistence::Encrypted(store) = &self.persistence {
      store
        .save_pending(date, &pending)
        .map_err(BatchReservationError::PersistenceFailed)?;
    } else {
      self.pending_batches.insert(date, pending);
    }
    if let Ok(dates) = &mut self.cached_pending_dates {
      dates.insert(date);
    }
    Ok(())
  }

  pub(crate) fn cancel_pending_batch(
    &mut self,
    date: NaiveDate,
    idempotency_key: &str,
  ) -> Result<(), String> {
    self.require_writable()?;
    let pending = self
      .pending_for_day(date)?
      .ok_or("activity batch is not pending")?;
    if pending.idempotency_key != idempotency_key {
      return Err("activity batch key does not match".to_string());
    }
    if let ActivityPersistence::Encrypted(store) = &self.persistence {
      store.cancel_pending(date, idempotency_key)?;
    } else {
      self.pending_batches.remove(&date);
    }
    if let Ok(dates) = &mut self.cached_pending_dates {
      dates.remove(&date);
    }
    Ok(())
  }

  pub(crate) fn finish_batch(
    &mut self,
    date: NaiveDate,
    markers: Vec<ActivityDraftedEntry>,
  ) -> Result<BatchReceipt, String> {
    self.require_writable()?;
    let pending = self
      .pending_for_day(date)?
      .ok_or("activity batch is not pending")?;
    let expected: Vec<_> = pending
      .ranges
      .iter()
      .flatten()
      .map(|range| (&range.start, &range.end))
      .collect();
    let actual: Vec<_> = markers
      .iter()
      .map(|marker| (&marker.start, &marker.end))
      .collect();
    if expected != actual {
      return Err("activity batch receipts do not match".to_string());
    }
    // The stored day and exact ranges were validated at reservation. Rechecking
    // their local dates here would strand receipts after a timezone change.
    let mut entries = self.drafted_for_day(date)?;
    // After a lost acknowledgement the server may return a saved batch.
    // The server verifies billing fields on replay or status recovery.
    // Local ranges are never sent, so require them to match here too.
    let ids: BTreeSet<_> = markers.iter().map(|m| &m.entry_id).collect();
    let saved: Vec<_> = entries
      .iter()
      .filter(|m| ids.contains(&m.entry_id))
      .collect();
    if !saved.is_empty() {
      let exact = saved.into_iter().eq(markers.iter());
      self.cancel_pending_batch(date, &pending.idempotency_key)?;
      return Ok(if exact {
        BatchReceipt::Saved
      } else {
        BatchReceipt::ConflictingReplay
      });
    }
    entries.extend(markers);
    if let ActivityPersistence::Encrypted(store) = &self.persistence {
      if let Err(cause) = store.finish_batch(date, &entries) {
        crate::logging::log_cause(&cause, "activity receipts await persistence");
        return Ok(BatchReceipt::PendingWrite);
      }
    } else {
      self.drafted_entries.insert(date, entries);
      self.pending_batches.remove(&date);
    }
    if let Ok(dates) = &mut self.cached_pending_dates {
      dates.remove(&date);
    }
    Ok(BatchReceipt::Saved)
  }

  pub(crate) fn assign_ranges(
    &mut self,
    date: NaiveDate,
    ranges: Vec<ActivityManualAssignment>,
  ) -> Result<(), String> {
    self.require_writable()?;
    if self.is_newer_format_day(date) {
      return Err("activity day was edited in a newer version".into());
    }
    if self.pending_for_day(date)?.is_some() {
      return Err("activity batch is pending".to_string());
    }
    if ranges.is_empty() || ranges.len() > 1000 {
      return Err("invalid activity assignment count".to_string());
    }
    let mut assignments = self.assignments_for_day(date)?;
    if assignments.len() + ranges.len() > 1000 {
      return Err("too many activity assignments".to_string());
    }
    for assignment in &ranges {
      self.require_draftable_range(date, &assignment.start, &assignment.end)?;
      if let Some(matter) = &assignment.matter
        && (matter.id != assignment.matter_id
          || matter.name.is_empty()
          || [
            &matter.name,
            matter.reference.as_ref().unwrap_or(&matter.name),
            matter.client_name.as_ref().unwrap_or(&matter.name),
          ]
          .iter()
          .any(|value| {
            value.len() > MAX_DETAIL_BYTES || value.chars().any(char::is_control)
          })
          || matter.color.as_ref().is_some_and(|color| color.len() > 64))
      {
        return Err("invalid activity matter".to_string());
      }
      if assignment.matter_id.is_empty()
        || assignment.matter_id.len() > 128
        || assignment.matter_id.chars().any(char::is_control)
      {
        return Err("invalid activity matter".to_string());
      }
    }
    assignments.extend(ranges);
    if let ActivityPersistence::Encrypted(store) = &self.persistence {
      store.save_assignments(date, &assignments)?;
    } else {
      self.manual_assignments.insert(date, assignments);
    }
    Ok(())
  }

  /// The review rows the member skipped on `date`, kept with the day so a
  /// review opened again still has them.
  fn skipped_for_day(&self, date: NaiveDate) -> Result<Vec<String>, String> {
    if let ActivityPersistence::Encrypted(store) = &self.persistence {
      return store.load_skipped(date);
    }
    Ok(self.skipped.get(&date).cloned().unwrap_or_default())
  }

  /// Skips the review row `id` on `date`, or puts it back.
  pub(crate) fn set_skipped(
    &mut self,
    date: NaiveDate,
    id: String,
    skipped: bool,
  ) -> Result<(), String> {
    self.require_writable()?;
    if self.is_newer_format_day(date) {
      return Err("activity day was edited in a newer version".into());
    }
    if id.is_empty()
      || id.len() > MAX_SKIPPED_ID_BYTES
      || id.chars().any(char::is_control)
    {
      return Err("invalid activity skipped row".to_string());
    }
    let mut ids = self.skipped_for_day(date)?;
    let held = ids.binary_search(&id);
    match (held, skipped) {
      (Ok(_), true) | (Err(_), false) => return Ok(()),
      (Err(index), true) => {
        if ids.len() >= MAX_SKIPPED_ROWS {
          return Err("too many activity skipped rows".to_string());
        }
        ids.insert(index, id);
      }
      (Ok(index), false) => {
        ids.remove(index);
      }
    }
    if let ActivityPersistence::Encrypted(store) = &self.persistence {
      store.save_skipped(date, &ids)?;
    } else {
      self.skipped.insert(date, ids);
    }
    Ok(())
  }

  /// The ids of the entries this computer's receipts on `date` name.
  pub(crate) fn drafted_entry_ids(
    &self,
    date: NaiveDate,
  ) -> Result<BTreeSet<String>, String> {
    Ok(
      self
        .drafted_for_day(date)?
        .into_iter()
        .map(|entry| entry.entry_id)
        .collect(),
    )
  }

  /// Forgets the receipts of entries the server no longer has on `date`:
  /// deleted, or moved to another day, so their recorded time is reviewed
  /// again. Only receipts held before the server was read (`known`) are
  /// weighed, so an entry created meanwhile is never forgotten. Returns the
  /// forgotten entry ids.
  pub(crate) fn forget_missing_entries(
    &mut self,
    date: NaiveDate,
    known: &BTreeSet<String>,
    live: &BTreeSet<String>,
  ) -> Result<Vec<String>, String> {
    if known.is_subset(live) {
      return Ok(Vec::new());
    }
    let (kept, forgotten): (Vec<_>, Vec<_>) =
      self.drafted_for_day(date)?.into_iter().partition(|entry| {
        !known.contains(&entry.entry_id) || live.contains(&entry.entry_id)
      });
    if forgotten.is_empty() {
      return Ok(Vec::new());
    }
    self.require_writable()?;
    if let ActivityPersistence::Encrypted(store) = &self.persistence {
      store.save_drafted(date, &kept)?;
    } else {
      self.drafted_entries.insert(date, kept);
    }
    let ids: BTreeSet<String> =
      forgotten.into_iter().map(|entry| entry.entry_id).collect();
    Ok(ids.into_iter().collect())
  }

  fn drafted_intervals(
    &self,
    date: NaiveDate,
  ) -> Result<Vec<ActivityInterval>, String> {
    self
      .drafted_for_day(date)?
      .iter()
      .map(|marker| {
        let start = DateTime::parse_from_rfc3339(&marker.start)
          .map_err(with_cause_logged("invalid drafted activity range"))?
          .with_timezone(&Utc);
        let end = DateTime::parse_from_rfc3339(&marker.end)
          .map_err(with_cause_logged("invalid drafted activity range"))?
          .with_timezone(&Utc);
        Ok((start, end))
      })
      .collect()
  }

  pub(crate) fn require_draftable_range(
    &self,
    date: NaiveDate,
    start: &str,
    end: &str,
  ) -> Result<(), String> {
    self.require_writable()?;
    // Assignments change the underlying recording. Only new time entries
    // can overlap a receipt, never a reassignment of its evidence.
    let (start, end) = validate_draftable_range(&Local, date, start, end)?;
    if self
      .drafted_intervals(date)?
      .iter()
      .any(|(saved_start, saved_end)| start < *saved_end && end > *saved_start)
    {
      return Err("activity range already drafted".to_string());
    }
    Ok(())
  }

  #[cfg(test)]
  pub(crate) fn require_draftable(
    &self,
    date: NaiveDate,
    start: &str,
  ) -> Result<(), String> {
    self.require_writable()?;
    if self
      .drafted_for_day(date)?
      .iter()
      .any(|marker| marker.start == start)
    {
      return Err("activity range already drafted".to_string());
    }
    Ok(())
  }

  #[cfg(test)]
  pub(crate) fn record_drafted(
    &mut self,
    date: NaiveDate,
    marker: ActivityDraftedEntry,
  ) -> Result<(), String> {
    self.require_draftable(date, &marker.start)?;
    if let ActivityPersistence::Encrypted(store) = &self.persistence {
      store.record_drafted(date, marker)?;
    } else {
      self.drafted_entries.entry(date).or_default().push(marker);
    }
    Ok(())
  }

  fn other_account_store_root(&self) -> Result<PathBuf, String> {
    let root = match &self.persistence {
      ActivityPersistence::Encrypted(store) => store.root().parent().map(PathBuf::from),
      ActivityPersistence::DeletionOnly(root)
      | ActivityPersistence::KeyUnreadable(root)
      | ActivityPersistence::KeyMissing(root)
      | ActivityPersistence::Unreadable(root)
      | ActivityPersistence::Incompatible(root) => root.parent().map(PathBuf::from),
      ActivityPersistence::Initializing
      | ActivityPersistence::KeychainNotAnswering
      | ActivityPersistence::MemoryOnly => store_root(),
    };
    root.ok_or_else(|| "activity history is unavailable".to_string())
  }

  pub fn other_account_history_days(&self) -> Result<usize, String> {
    let namespace = self
      .namespace
      .as_deref()
      .ok_or_else(|| "activity account is unavailable".to_string())?;
    ActivityStore::other_account_history_days(
      &self.other_account_store_root()?,
      namespace,
    )
    .map_err(with_cause_logged("activity history could not be listed"))
  }

  pub fn delete_other_account_history(
    &self,
    recovery: ActivityOtherHistoryRecovery,
  ) -> Result<ActivityDeletionOutcome, ActivityDeletionError> {
    let namespace = self.namespace.as_deref().ok_or_else(|| {
      ActivityDeletionError::Unavailable("activity account is unavailable".into())
    })?;
    let root = self
      .other_account_store_root()
      .map_err(ActivityDeletionError::Unavailable)?;
    ActivityStore::delete_other_account_history(&root, namespace, recovery)
  }

  fn day_segments(&self, date: NaiveDate) -> (Vec<ActivitySegment>, bool) {
    let (mut segments, unreadable) = match self.days.get(&date) {
      Some(segments) => (segments.clone(), false),
      None => match &self.persistence {
        ActivityPersistence::Encrypted(store) => match store.load_day(date) {
          Ok(segments) => (segments, false),
          Err(_) => (Vec::new(), true),
        },
        ActivityPersistence::DeletionOnly(_)
        | ActivityPersistence::KeyUnreadable(_)
        | ActivityPersistence::KeyMissing(_)
        | ActivityPersistence::Unreadable(_)
        | ActivityPersistence::Incompatible(_) => (Vec::new(), true),
        ActivityPersistence::Initializing
        | ActivityPersistence::KeychainNotAnswering
        | ActivityPersistence::MemoryOnly => (Vec::new(), false),
      },
    };
    for (_, piece) in self
      .open_pieces()
      .into_iter()
      .filter(|(piece_date, _)| *piece_date == date)
    {
      push_merged(&mut segments, piece);
    }
    (segments, unreadable)
  }

  pub fn tray_snapshot(&self, now: DateTime<Utc>) -> Option<TrayActivitySnapshot> {
    let (mut segments, unreadable) = self.day_segments(local_date(now));
    if unreadable {
      return None;
    }
    // Count each recorded instant once, as in the day review.
    segments.sort_by_key(|segment| segment.start);
    let mut through = DateTime::<Utc>::MIN_UTC;
    let mut total_ms = 0;
    for segment in segments {
      let start = segment.start.max(through);
      if segment.end > start {
        total_ms += u64::try_from((segment.end - start).num_milliseconds())
          .expect("nonnegative activity duration fits");
        through = segment.end;
      }
    }
    let current = self.open.as_ref().filter(|open| {
      self.is_recording()
        && !is_excluded(
          &self.settings.app_name_only_apps,
          &open.segment.app_identifier,
        )
        && (!crate::activity_details::is_browser(
          &open.segment.app_identifier,
          &open.segment.app_name,
        ) || (self.settings.capture_details
          && self
            .settings
            .records_browser_titles(&open.segment.app_identifier)))
        && open.privacy == CapturedWindowPrivacy::Ordinary
    });
    let now = current.map(|open| {
      open
        .segment
        .document
        .as_deref()
        .and_then(|path| path.rsplit(['/', '\\']).next())
        // Terminals report their working directory as the document; a
        // folder name says less than the app.
        .filter(|name| std::path::Path::new(name).extension().is_some())
        .and_then(|name| foreground_app::bounded_metadata(name, MAX_DETAIL_BYTES))
        .unwrap_or_else(|| open.segment.app_name.clone())
    });
    Some(TrayActivitySnapshot {
      status: self.settings.recording_status,
      pause: self.recording_pause(),
      timed_pause_available: self.encrypted_store().is_some(),
      total_ms,
      now,
    })
  }

  pub(crate) fn require_account_binding(
    &self,
    binding: &(u64, String),
  ) -> Result<(), String> {
    if self.account_generation == Some(binding.0)
      && self.namespace.as_ref() == Some(&binding.1)
    {
      return Ok(());
    }
    Err("activity account is unavailable".to_string())
  }

  fn set_recording_from_tray(
    &mut self,
    status: ActivityRecordingStatus,
    duration: Option<PauseDuration>,
    now: DateTime<Utc>,
  ) -> Result<(), String> {
    if self.recording_status() == ActivityRecordingStatus::Off {
      return Err("activity recording has not started".to_string());
    }
    if status == ActivityRecordingStatus::Off {
      return Err("activity tray action is invalid".to_string());
    }
    self.set_recording_choice(status, duration, now)
  }

  fn day_segments_with_allowed_details(
    &self,
    date: NaiveDate,
  ) -> (Vec<ActivitySegment>, bool) {
    let (mut segments, unreadable) = self.day_segments(date);
    for segment in &mut segments {
      if !details_enabled(
        &self.settings,
        DetailCaptureApp {
          identifier: &segment.app_identifier,
          name: &segment.app_name,
        },
      ) {
        segment.document = None;
        segment.browser_host = None;
        segment.window_title = None;
      }
      // Titles kept before they were stored in the comparable form are
      // shown in it, so old and new history group, match and read alike;
      // the stored history stays as kept.
      if let Some(title) = segment.window_title.as_mut() {
        let owner = crate::activity_details::WindowOwner::of(
          &segment.app_identifier,
          &segment.app_name,
        );
        *title = crate::activity_titles::normalized_title(owner, title);
      }
    }
    (segments, unreadable)
  }

  pub(crate) fn scoped_exclusion_preview(
    &self,
    date: NaiveDate,
    rule: &ScopedExclusion,
  ) -> Result<usize, String> {
    let (segments, unreadable) = self.day_segments_with_allowed_details(date);
    if unreadable {
      return Err("activity preview day could not be read".into());
    }
    let rules = std::slice::from_ref(rule);
    Ok(
      segments
        .iter()
        .filter(|segment| {
          segment.window_title.as_deref().is_some_and(|title| {
            activity_scoped_exclusions::hides_details(
              rules,
              &segment.app_identifier,
              Some(title),
            )
          })
        })
        .count(),
    )
  }

  pub(crate) fn matter_rule_preview_day(
    &self,
    date: NaiveDate,
  ) -> Result<crate::activity_matter_rules::MatterRulePreviewDay, String> {
    let newer_format_day = self.is_newer_format_day(date);
    let (segments, unreadable) = self.day_segments_with_allowed_details(date);
    let (pending, pending_unreadable, _) = if newer_format_day {
      (None, false, None)
    } else {
      self.day_pending(date)
    };
    if unreadable || pending_unreadable {
      return Err("activity preview day could not be read".into());
    }
    let assignments = self.assignments_for_day(date)?;
    let receipts = self.drafted_for_day(date)?;
    let closed = self.closed_for_day(date)?;
    let ranges = assignments
      .iter()
      .map(|range| (&range.start, &range.end))
      .chain(receipts.iter().map(|range| (&range.start, &range.end)))
      .chain(
        pending
          .iter()
          .chain(&closed)
          .flat_map(|batch| batch.ranges.iter().flatten())
          .map(|range| (&range.start, &range.end)),
      );
    crate::activity_matter_rules::MatterRulePreviewDay::from_day(
      segments,
      ranges,
      self.capture_details(),
    )
  }

  pub fn day_snapshot(
    &self,
    date: NaiveDate,
    now: DateTime<Utc>,
    _caller: &ActivityCaller,
    other_account_history_days: usize,
    details_access: ActivityDetailsAccess,
  ) -> ActivityDaySnapshot {
    let today = local_date(now);
    let newer_format_day = self.newer_format_day(date);
    let (mut segments, unreadable) = self.day_segments_with_allowed_details(date);
    let browser_apps = self.browser_apps(&segments);
    for segment in segments.iter_mut().filter(|segment| segment.call) {
      if let Some(service) = segment
        .browser_host
        .as_deref()
        .and_then(crate::activity_calls::browser_call_service)
      {
        segment.app_name = service.to_owned();
      }
    }
    let (drafted_entries, draft_unreadable) = match self.drafted_for_day(date) {
      Ok(entries) => (entries, false),
      Err(_) => (Vec::new(), true),
    };
    let (closed_batches, closed_unreadable) = match self.closed_for_day(date) {
      Ok(batches) => (batches, false),
      Err(_) => (vec![], true),
    };
    let (pending_batch, pending_unreadable, current_day_failure) =
      if newer_format_day.is_some() {
        (None, false, None)
      } else {
        self.day_pending(date)
      };
    let (manual_assignments, assignments_unreadable) =
      match self.assignments_for_day(date) {
        Ok(entries) => (entries, false),
        Err(_) => (Vec::new(), true),
      };
    let (skipped, skipped_unreadable) = match self.skipped_for_day(date) {
      Ok(skipped) => (skipped, false),
      Err(_) => (Vec::new(), true),
    };
    let (gaps, gaps_unreadable) = match self.day_gaps(date) {
      Ok(gaps) => (gaps, false),
      Err(_) => (Vec::new(), true),
    };
    let outages = self.day_outages(date);
    let bounds = self.history_bounds(date, today);
    let deletion_status = current_day_failure.unwrap_or(bounds.deletion_status);
    ActivityDaySnapshot {
      date: format_date(date),
      today: format_date(today),
      earliest_date: format_date(bounds.earliest),
      latest_date: format_date(bounds.latest),
      deletion_status,
      persistence: self.persistence_status(),
      recording_status: self.settings.recording_status,
      pause: self.recording_pause(),
      retention: self.settings.retention,
      excluded_apps: self.settings.excluded_apps.clone(),
      other_account_history_days,
      capture_details: self.settings.records_details(),
      detect_calls: !self.settings.ignore_calls,
      app_name_only_apps: self.settings.app_name_only_apps.clone(),
      details_access,
      browser_title_apps: self.settings.effective_browser_title_apps(),
      browser_titles_managed: browser_titles_managed(),
      browser_apps,
      calendar_source: self.settings.calendar_source,
      source_app_visuals: Vec::new(),
      segments,
      unreadable: unreadable
        || draft_unreadable
        || assignments_unreadable
        || skipped_unreadable
        || pending_unreadable
        || closed_unreadable
        || gaps_unreadable,
      newer_format_day,
      gaps,
      manual_assignments,
      skipped,
      pending_batch,
      closed_batches,
      drafted_entries,
      outages,
      stopped_reason: None,
    }
  }

  /// The outages that overlap `date`, from the account's store.
  fn day_outages(&self, date: NaiveDate) -> ActivityDayOutages {
    match &self.persistence {
      ActivityPersistence::Encrypted(store) => match store.load_outages() {
        Ok(outages) => {
          let (start, end) = local_day_span(date);
          ActivityDayOutages::Read {
            outages: outages
              .into_iter()
              .filter(|outage| outage.start < end && outage.end > start)
              .collect(),
          }
        }
        Err(_) => {
          tracing::warn!("activity outages could not be read");
          ActivityDayOutages::Unreadable
        }
      },
      ActivityPersistence::Initializing
      | ActivityPersistence::KeychainNotAnswering
      | ActivityPersistence::MemoryOnly => ActivityDayOutages::Read {
        outages: Vec::new(),
      },
      ActivityPersistence::DeletionOnly(_)
      | ActivityPersistence::KeyUnreadable(_)
      | ActivityPersistence::KeyMissing(_)
      | ActivityPersistence::Unreadable(_)
      | ActivityPersistence::Incompatible(_) => ActivityDayOutages::Unreadable,
    }
  }

  /// Settings, deletion state and the names of the apps recorded on `date`,
  /// for the exclusion controls. No segment, time, title or document.
  pub fn settings_snapshot(
    &self,
    date: NaiveDate,
    now: DateTime<Utc>,
    _caller: &ActivitySettingsCaller,
    other_account_history_days: usize,
    details_access: ActivityDetailsAccess,
  ) -> ActivitySettingsSnapshot {
    let today = local_date(now);
    let newer_format_day = self.is_newer_format_day(date);
    let (segments, _unreadable) = self.day_segments(date);
    let (_pending_batch, _pending_unreadable, current_day_failure) = if newer_format_day
    {
      (None, false, None)
    } else {
      self.day_pending(date)
    };
    let bounds = self.history_bounds(date, today);
    ActivitySettingsSnapshot {
      date: format_date(date),
      today: format_date(today),
      earliest_date: format_date(bounds.earliest),
      latest_date: format_date(bounds.latest),
      deletion_status: current_day_failure.unwrap_or(bounds.deletion_status),
      persistence: self.persistence_status(),
      recording_status: self.recording_status(),
      pause: self.recording_pause(),
      stopped_reason: None,
      retention: self.settings.retention,
      excluded_apps: self.settings.excluded_apps.clone(),
      other_account_history_days,
      capture_details: self.settings.records_details(),
      detect_calls: !self.settings.ignore_calls,
      app_name_only_apps: self.settings.app_name_only_apps.clone(),
      scoped_exclusions: self.settings.scoped_exclusions.clone(),
      details_access,
      browser_title_apps: self.settings.effective_browser_title_apps(),
      browser_titles_managed: browser_titles_managed(),
      browser_apps: self.browser_apps(&segments),
      calendar_source: self.settings.calendar_source,
      apps: day_apps(&segments),
      source_app_visuals: Vec::new(),
    }
  }

  pub fn setup_snapshot(
    &self,
    _caller: &ActivitySetupCaller,
    details_access: ActivityDetailsAccess,
  ) -> ActivitySetupSnapshot {
    ActivitySetupSnapshot {
      recording_status: self.settings.recording_status,
      capture_details: self.settings.records_details(),
      detect_calls: !self.settings.ignore_calls,
      details_access,
      browser_titles_managed: browser_titles_managed(),
    }
  }

  /// The chosen browsers, the browsers among the apps with a saved choice,
  /// then the browsers among the day's apps, so every app the settings list
  /// shows is known to be a browser or not.
  fn browser_apps(&self, segments: &[ActivitySegment]) -> Vec<AppExclusion> {
    let mut browser_apps = self.settings.browser_title_apps.clone();
    browser_apps.extend(
      self
        .settings
        .app_name_only_apps
        .iter()
        .chain(&self.settings.excluded_apps)
        .chain(self.settings.scoped_exclusions.iter().map(|rule| &rule.app))
        .filter(|app| crate::activity_details::is_browser(&app.identifier, &app.name))
        .cloned(),
    );
    for segment in segments {
      if crate::activity_details::is_browser(&segment.app_identifier, &segment.app_name)
        && let Some(app) = AppExclusion::new(&segment.app_identifier, &segment.app_name)
      {
        browser_apps.push(app);
      }
    }
    foreground_app::normalize_exclusions(&mut browser_apps, MAX_EXCLUSIONS);
    browser_apps
  }

  /// The day's pending batch, whether it was unreadable, and the deletion
  /// status a failed read imposes on the whole view.
  fn day_pending(
    &self,
    date: NaiveDate,
  ) -> (
    Option<ActivityPendingBatch>,
    bool,
    Option<ActivityDeletionStatus>,
  ) {
    match &self.persistence {
      ActivityPersistence::Encrypted(store) => match store.load_pending_checked(date) {
        Ok(pending) => (pending, false, None),
        Err(crate::local_store::EncryptedReadError::Unreadable(_)) => {
          (None, true, Some(ActivityDeletionStatus::Unreadable))
        }
        Err(crate::local_store::EncryptedReadError::Unavailable(_)) => {
          (None, true, Some(ActivityDeletionStatus::Unavailable))
        }
        Err(crate::local_store::EncryptedReadError::Incompatible(_)) => {
          (None, true, Some(ActivityDeletionStatus::Incompatible))
        }
      },
      _ => match self.pending_for_day(date) {
        Ok(pending) => (pending, false, None),
        Err(_) => (None, true, Some(ActivityDeletionStatus::Unavailable)),
      },
    }
  }

  /// The days a view can reach and what deletion may do across them.
  fn history_bounds(&self, date: NaiveDate, today: NaiveDate) -> HistoryBounds {
    let retention_earliest = self.earliest_date(today);
    let (earliest, latest, deletion_status) = match self.pending_dates() {
      Ok(pending_dates) => (
        pending_dates
          .first()
          .copied()
          .map_or(retention_earliest, |pending_date| {
            pending_date.min(retention_earliest)
          }),
        pending_dates
          .last()
          .copied()
          .map_or(today, |pending_date| pending_date.max(today)),
        if matches!(self.persistence, ActivityPersistence::Incompatible(_)) {
          ActivityDeletionStatus::Incompatible
        } else if matches!(self.persistence, ActivityPersistence::Unreadable(_)) {
          ActivityDeletionStatus::Unreadable
        } else if matches!(self.persistence, ActivityPersistence::KeyMissing(_)) {
          ActivityDeletionStatus::KeyMissing
        } else if matches!(
          self.persistence,
          ActivityPersistence::Initializing
            | ActivityPersistence::KeychainNotAnswering
            | ActivityPersistence::DeletionOnly(_)
            | ActivityPersistence::KeyUnreadable(_)
        ) {
          ActivityDeletionStatus::Unavailable
        } else if pending_dates.is_empty() {
          ActivityDeletionStatus::Available
        } else {
          ActivityDeletionStatus::Pending
        },
      ),
      Err(_) => (
        retention_earliest.min(date),
        today,
        if matches!(self.persistence, ActivityPersistence::Incompatible(_)) {
          ActivityDeletionStatus::Incompatible
        } else if matches!(self.persistence, ActivityPersistence::Unreadable(_)) {
          ActivityDeletionStatus::Unreadable
        } else if matches!(self.persistence, ActivityPersistence::KeyMissing(_)) {
          ActivityDeletionStatus::KeyMissing
        } else {
          ActivityDeletionStatus::Unavailable
        },
      ),
    };
    HistoryBounds {
      earliest,
      latest,
      deletion_status,
    }
  }
}

struct HistoryBounds {
  earliest: NaiveDate,
  latest: NaiveDate,
  deletion_status: ActivityDeletionStatus,
}

/// The apps of a day's segments, longest first, without their times.
fn day_apps(segments: &[ActivitySegment]) -> Vec<AppExclusion> {
  let mut totals: BTreeMap<&str, (&str, chrono::Duration)> = BTreeMap::new();
  for segment in segments {
    let duration = segment.end - segment.start;
    totals
      .entry(&segment.app_identifier)
      .and_modify(|(_, total)| *total += duration)
      .or_insert((&segment.app_name, duration));
  }
  let mut totals = totals.into_iter().collect::<Vec<_>>();
  totals.sort_by(|(_, (left_name, left)), (_, (right_name, right))| {
    right.cmp(left).then_with(|| left_name.cmp(right_name))
  });
  totals
    .into_iter()
    .filter_map(|(identifier, (name, _))| AppExclusion::new(identifier, name))
    .collect()
}

/// Blocking keychain and file work; runs off the main thread.
fn open_persistence(namespace: &str) -> (ActivityPersistence, ActivitySettings) {
  if local_store::debug_build_is_memory_only(DEBUG_PERSISTENCE_ENV) {
    return (ActivityPersistence::MemoryOnly, ActivitySettings::default());
  }
  let Some(root) = store_root().map(|root| root.join(namespace)) else {
    tracing::warn!(
      "activity timeline is memory-only because no data directory is available"
    );
    return (ActivityPersistence::MemoryOnly, ActivitySettings::default());
  };
  let key = if ActivityStore::has_data(&root) {
    match read_store_key(namespace) {
      Ok(LocalDataKeyLookup::Found(key)) => key,
      Ok(LocalDataKeyLookup::Missing) => {
        let persistence = match ActivityStore::check_root_envelope_compatibility(&root)
        {
          Ok(()) => ActivityPersistence::KeyMissing(root),
          Err(crate::local_store::EncryptedReadError::Incompatible(_)) => {
            ActivityPersistence::Incompatible(root)
          }
          Err(_) => ActivityPersistence::DeletionOnly(root),
        };
        return (persistence, ActivitySettings::default());
      }
      Err(StoreKeyError::Unreadable(_)) => {
        tracing::warn!("activity history key is unavailable");
        return (
          ActivityPersistence::KeyUnreadable(root),
          ActivitySettings::default(),
        );
      }
      Err(StoreKeyError::NotAnswering) => {
        tracing::warn!("activity history key read did not answer");
        return (
          ActivityPersistence::KeychainNotAnswering,
          ActivitySettings::default(),
        );
      }
    }
  } else {
    let resolving = {
      let namespace = namespace.to_string();
      let data_exists = ActivityStore::has_data(&root);
      bounded_keychain(&ABANDONED_KEY_READS, STORE_KEY_READ_TIMEOUT, move || {
        Ok(local_store::resolve_key(
          LocalDataKey::ActivityTimeline(&namespace),
          data_exists,
        ))
      })
    };
    let resolved = match resolving {
      Some(Ok(resolved)) => resolved,
      Some(Err(StoreKeyError::Unreadable(_) | StoreKeyError::NotAnswering)) => {
        StoreKey::MemoryOnly
      }
      None => {
        tracing::warn!("activity history key read did not answer");
        return (
          ActivityPersistence::KeychainNotAnswering,
          ActivitySettings::default(),
        );
      }
    };
    match resolved {
      StoreKey::Key(key) => key,
      StoreKey::MemoryOnly => {
        return (ActivityPersistence::MemoryOnly, ActivitySettings::default());
      }
      StoreKey::DeletionOnly => {
        return (
          ActivityPersistence::DeletionOnly(root),
          ActivitySettings::default(),
        );
      }
    }
  };
  let store = ActivityStore::new(key, root.clone());
  if let Err(error) = ActivityStore::check_store_envelope_compatibility(&root) {
    let persistence = match error {
      crate::local_store::EncryptedReadError::Incompatible(_) => {
        ActivityPersistence::Incompatible(root)
      }
      crate::local_store::EncryptedReadError::Unavailable(_) => {
        ActivityPersistence::DeletionOnly(root)
      }
      crate::local_store::EncryptedReadError::Unreadable(_) => {
        ActivityPersistence::Unreadable(root)
      }
    };
    return (persistence, ActivitySettings::default());
  }
  match store.load_settings_checked() {
    Ok(settings) => {
      let mut settings = settings.unwrap_or_default();
      foreground_app::normalize_exclusions(&mut settings.excluded_apps, MAX_EXCLUSIONS);
      foreground_app::normalize_exclusions(
        &mut settings.app_name_only_apps,
        MAX_EXCLUSIONS,
      );
      foreground_app::normalize_exclusions(
        &mut settings.browser_title_apps,
        MAX_EXCLUSIONS,
      );
      (ActivityPersistence::Encrypted(store), settings)
    }
    Err(error) => {
      tracing::warn!("activity timeline settings could not be loaded");
      (
        match error {
          crate::local_store::EncryptedReadError::Unavailable(_) => {
            ActivityPersistence::DeletionOnly(root)
          }
          crate::local_store::EncryptedReadError::Unreadable(_) => {
            ActivityPersistence::Unreadable(root)
          }
          crate::local_store::EncryptedReadError::Incompatible(_) => {
            ActivityPersistence::Incompatible(root)
          }
        },
        ActivitySettings::default(),
      )
    }
  }
}

pub(crate) fn emit_changed(app: &AppHandle) {
  best_effort(
    app.emit(CHANGED_EVENT, ()),
    "activity change was not announced",
  );
  refresh_tray(app);
}

pub(crate) fn refresh_tray(app: &AppHandle) {
  let Some(state) = app.try_state::<crate::commands::AppState>() else {
    return;
  };
  let state = Arc::clone(&state);
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    let snapshot = state.lock().await.get_snapshot();
    crate::tray::refresh(&app, &snapshot);
  });
}

fn activity_stopped(
  app: &AppHandle,
) -> Option<crate::activity_capture::ActivityStopped> {
  activity_sampler_health::stopped(app).or_else(crate::activity_capture::stopped)
}

fn stop_reason_for_binding(
  app: &AppHandle,
  binding: &(u64, String),
) -> Option<StopReason> {
  if capture_binding(app).as_ref() == Some(binding)
    && let Some(stopped) = activity_sampler_health::stopped_for_binding(binding)
  {
    return Some(stopped.reason);
  }
  crate::activity_capture::stop_for_binding(binding)
}

/// The tray's Activity entry; `None` when there is nothing to show.
pub fn tray_activity(app: &AppHandle) -> Option<TrayActivity> {
  // Activity can be enabled for an account whose store cannot open.
  let Some(stopped) = activity_stopped(app) else {
    return capture_binding(app).map(|_| TrayActivity::Live(tray_snapshot(app)));
  };
  Some(TrayActivity::Stopped(
    stopped,
    if history_binding(app).is_some() {
      StoppedHistory::Readable
    } else {
      StoppedHistory::Unavailable
    },
  ))
}

fn tray_snapshot(app: &AppHandle) -> Option<TrayActivitySnapshot> {
  let binding = capture_binding(app)?;
  let state = app.try_state::<ActivityAppState>()?;
  let manager = state.try_lock().ok()?;
  manager.require_account_binding(&binding).ok()?;
  let snapshot = manager.tray_snapshot(Utc::now())?;
  drop(manager);
  if capture_binding(app).as_ref() != Some(&binding) {
    return None;
  }
  Some(snapshot)
}

pub(crate) fn set_recording_from_tray(
  app: &AppHandle,
  status: ActivityRecordingStatus,
  duration: Option<PauseDuration>,
) -> Result<(), String> {
  if status == ActivityRecordingStatus::Off {
    return Err("activity tray action is invalid".to_string());
  }
  let binding = capture_binding(app)
    .ok_or_else(|| "activity account is unavailable".to_string())?;
  let state = app
    .try_state::<ActivityAppState>()
    .ok_or_else(|| "activity timeline is unavailable".to_string())?;
  let mut manager = state
    .lock()
    .map_err(with_cause_logged("activity timeline is unavailable"))?;
  manager.require_account_binding(&binding)?;
  if capture_binding(app).as_ref() != Some(&binding) {
    return Err("activity account is unavailable".to_string());
  }
  manager.set_recording_from_tray(status, duration, Utc::now())?;
  let loaded = manager.loaded_choice();
  drop(manager);
  crate::activity_capture::record_loaded_choice(loaded);
  emit_changed(app);
  Ok(())
}

fn initialize_account_with(
  state: &ActivityAppState,
  binding: (u64, String),
  open: impl FnOnce(&str) -> (ActivityPersistence, ActivitySettings),
  is_current: impl Fn(&(u64, String)) -> bool,
) -> bool {
  let initialization = match state.lock() {
    Ok(manager) => Arc::clone(&manager.initialization),
    Err(_) => return false,
  };
  // Wait outside the manager lock. The first initializer owns key lookup,
  // creation and installation; a waiter reuses the installed namespace.
  let Ok(_flight) = initialization.lock() else {
    return false;
  };
  {
    let Ok(manager) = state.lock() else {
      return false;
    };
    if !is_current(&binding)
      || (manager.is_initialized() && manager.namespace.as_ref() == Some(&binding.1))
    {
      return false;
    }
  }
  let (persistence, settings) = open(&binding.1);
  let Ok(mut manager) = state.lock() else {
    return false;
  };
  if !is_current(&binding) {
    return false;
  }
  manager.install_account(binding, persistence, settings, Utc::now());
  true
}

/// Installs only the current account's namespace. A slow keychain lookup
/// cannot publish a store after its account generation has been superseded.
pub fn initialize(app: &AppHandle) {
  let Some(binding) = history_binding(app) else {
    return;
  };
  let Some(state) = app.try_state::<ActivityAppState>() else {
    return;
  };
  if state.lock().is_ok_and(|manager| {
    manager.is_initialized() && manager.namespace.as_ref() == Some(&binding.1)
  }) {
    return;
  }
  let state = Arc::clone(&state);
  let app = app.clone();
  let unopened = (Arc::clone(&state), app.clone(), binding.clone());
  let spawned = std::thread::Builder::new()
    .name("stella-activity-init".to_string())
    .spawn(move || {
      if initialize_account_with(&state, binding, open_persistence, |binding| {
        history_binding(&app).as_ref() == Some(binding)
      }) {
        reconcile_timed_pause(&app, &state);
        emit_changed(&app);
      }
    });
  if spawned.is_err() {
    tracing::error!("activity timeline could not initialize");
    // Installed as a store to open again, so the windows say so instead of
    // waiting for an account that never arrives.
    let (state, app, binding) = unopened;
    let Ok(mut manager) = state.lock() else {
      return;
    };
    let opened =
      manager.is_initialized() && manager.namespace.as_ref() == Some(&binding.1);
    if opened || history_binding(&app).as_ref() != Some(&binding) {
      return;
    }
    manager.install_account(
      binding,
      ActivityPersistence::KeychainNotAnswering,
      ActivitySettings::default(),
      Utc::now(),
    );
    drop(manager);
    emit_changed(&app);
  }
}

/// Unlink removes all readable state immediately; encrypted account stores
/// remain on disk until that account returns or the user explicitly deletes them.
pub fn unload_account(app: &AppHandle, previous_namespace: Option<String>) {
  if let Some(state) = app.try_state::<ActivityAppState>()
    && let Ok(mut manager) = state.lock()
  {
    manager.cancel_pause_on_unlink(previous_namespace, CaptureRecords::in_app_data);
    if manager.unload_account(Utc::now()).is_err() {
      tracing::warn!("activity timeline could not be written on unlink");
    }
  }
  crate::activity_window::close(app);
  emit_changed(app);
}

fn disable_feature(state: &ActivityAppState, now: DateTime<Utc>) -> Result<(), String> {
  state
    .lock()
    .map_err(with_cause_logged("activity timeline is unavailable"))?
    .stop(now)
}

/// Starts or stops the feature after the server decision changed. Turning
/// it off stops sampling; linked history still expires. The window stays
/// while the capture check keeps the history readable (`capture_changed`).
pub fn apply_feature_gate(app: &AppHandle, enabled: bool) {
  if enabled {
    initialize(app);
    return;
  }
  if let Some(state) = app.try_state::<ActivityAppState>() {
    reconcile_timed_pause(app, &state);
  }
  if let Some(state) = app.try_state::<ActivityAppState>()
    && disable_feature(&state, Utc::now()).is_err()
  {
    tracing::warn!("activity timeline could not be written when disabled");
  }
  emit_changed(app);
}

/// Writes pending activity before the process exits.
pub fn flush_on_exit(app: &AppHandle) {
  let Some(state) = app.try_state::<ActivityAppState>() else {
    return;
  };
  let nonblocking =
    activity_sampler_health::running().is_some_and(SamplerHealth::exit_may_be_blocked);
  let manager = if nonblocking {
    state.try_lock().ok()
  } else {
    state.lock().ok()
  };
  if let Some(mut manager) = manager
    && manager.stop(Utc::now()).is_err()
  {
    tracing::warn!("activity timeline could not be written on exit");
  }
}

/// The lock, screen saver or sign-in screen in front: waking the screen or
/// typing a password there is time away with the screen locked, never time
/// in an app.
fn lock_screen_observation(identifier: &str, idle: Duration) -> Option<Observation> {
  crate::activity_details::is_lock_screen(identifier).then_some(Observation::Idle {
    idle,
    display: GapDisplay::Locked,
  })
}

fn observe_now(
  app: &AppHandle,
  idle: Duration,
  settings: &ActivitySettings,
) -> Observation {
  if idle >= IDLE_THRESHOLD {
    return Observation::Idle {
      idle,
      display: screen_display(),
    };
  }
  let foreground = match foreground_app::front(app) {
    foreground_app::Front::App(foreground) => foreground,
    foreground_app::Front::Passing => return Observation::Passing,
    foreground_app::Front::Unknown => return Observation::Unattributed,
  };
  let identifier = foreground
    .identifier
    .clone()
    .unwrap_or_else(|| foreground.name.clone());
  if let Some(away) = lock_screen_observation(&identifier, idle) {
    return away;
  }
  if !is_excluded(&settings.excluded_apps, &identifier) {
    crate::foreground_app_visual::foreground_app_visual(&foreground);
  }
  let include_details = !is_excluded(&settings.excluded_apps, &identifier)
    && details_enabled(
      settings,
      DetailCaptureApp {
        identifier: &identifier,
        name: &foreground.name,
      },
    );
  let (details, window) = if include_details {
    let window = foreground_app::front_window(&foreground);
    let details = crate::activity_details::capture(
      &foreground,
      settings.records_browser_titles(&identifier),
      &identifier,
      &settings.scoped_exclusions,
    );
    // A read speaks for a window only if that window stayed in front
    // throughout it: another window of the same app may have come forward
    // between the lookup and the read. Its details then belong to no known
    // window, so a later failed read cannot carry them.
    let window = window
      .filter(|window| foreground_app::front_window(&foreground) == Some(*window));
    // The capture module verifies focused-window identity internally. Recheck
    // the owning app/process after the bounded OS call before attributing it.
    let current = match foreground_app::front(app) {
      foreground_app::Front::App(current) => current,
      foreground_app::Front::Passing => return Observation::Passing,
      foreground_app::Front::Unknown => return Observation::Unattributed,
    };
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    if current.process_id != foreground.process_id {
      return Observation::Unattributed;
    }
    if current.identifier != foreground.identifier || current.name != foreground.name {
      return Observation::Unattributed;
    }
    (details, window)
  } else {
    (Some(WindowDetails::default()), None)
  };
  let read = if details.is_some() {
    DetailsRead::Answered
  } else {
    DetailsRead::Failed
  };
  let details = details.unwrap_or_default();
  Observation::Active {
    identifier,
    name: foreground.name,
    window_title: details.window_title,
    document: details.document,
    browser_host: details.browser_host,
    privacy: details.privacy,
    window,
    read,
  }
}

/// What a sample attributes to a call. The call app's own window names the
/// call when it is in front.
fn call_observation(
  app: &AppHandle,
  call: Call,
  settings: &ActivitySettings,
) -> Observation {
  let (window_title, browser_host, privacy, in_background) =
    match observe_now(app, Duration::ZERO, settings) {
      Observation::Active {
        identifier,
        window_title,
        browser_host,
        privacy,
        ..
      } if identifier.eq_ignore_ascii_case(&call.identifier) => {
        (window_title, browser_host, privacy, false)
      }
      Observation::Active { .. } => (None, None, CapturedWindowPrivacy::Ordinary, true),
      _ => (None, None, CapturedWindowPrivacy::Ordinary, false),
    };
  Observation::Call {
    identifier: call.identifier,
    name: call.name,
    window_title,
    browser_host,
    in_background,
    privacy,
  }
}

/// Whether Activity may record into the manager's loaded account now.
fn capture_permitted(app: &AppHandle, manager: &ActivityManager) -> bool {
  capture_binding(app)
    .is_some_and(|binding| manager.require_account_binding(&binding).is_ok())
}

/// The detector counts polls to confirm a call. A switch sample reuses
/// what the last poll settled on.
fn call_for_trigger(
  calls: &mut CallDetector,
  trigger: SampleTrigger,
  poll: impl FnOnce(&mut CallDetector) -> Option<Call>,
) -> Option<Call> {
  match trigger {
    SampleTrigger::Poll => poll(calls),
    SampleTrigger::AppSwitch => calls.current(),
  }
}

fn reconcile_timed_pause(app: &AppHandle, state: &ActivityAppState) {
  let Some(gates) = app.try_state::<FeatureGates>() else {
    return;
  };
  let Ok(mut manager) = state.lock() else {
    return;
  };
  let now = Utc::now();
  let remembered = capture_binding(app);
  let changed =
    gates.with_access_at(DesktopFeature::ActivityTimeline, now, |access, binding| {
      if let Some((_, namespace)) = &binding
        && manager
          .select_pause_account(namespace.clone(), CaptureRecords::in_app_data)
          .is_err()
      {
        return false;
      }
      let eligibility = match access {
        FeatureAccess::Enabled => binding.as_ref(),
        FeatureAccess::Off(OffReason::Undecided) => {
          if binding.is_some() && binding == remembered {
            binding.as_ref()
          } else if let Some(reason) = binding
            .as_ref()
            .and_then(crate::activity_capture::stop_for_binding)
          {
            return manager.reconcile_pause(now, Err(reason));
          } else {
            // The initial access check is still in flight.
            return false;
          }
        }
        FeatureAccess::Off(reason) => {
          return manager
            .reconcile_pause(now, Err(StopReason::from_gate_refusal(reason)));
        }
      };
      if let Some(binding) = eligibility
        && manager.require_account_binding(binding).is_err()
      {
        // The authorized account's store is still opening.
        return false;
      }
      manager.reconcile_pause(now, eligibility.ok_or(StopReason::SignedOut))
    });
  let loaded = (changed == Some(true)).then(|| manager.loaded_choice());
  if let Some(loaded) = loaded {
    crate::activity_capture::record_loaded_choice(loaded);
    drop(manager);
    emit_changed(app);
  }
}

/// Takes one sample. Returns whether Activity records, so the caller knows
/// whether to listen for app switches.
fn sample(
  app: &AppHandle,
  state: &ActivityAppState,
  calls: &mut CallDetector,
  trigger: SampleTrigger,
  input: SampleInput,
  health: &SamplerHealth,
) -> bool {
  health.phase(Phase::ManagerLock);
  // A resumed pause advances the recording generation. Any input read
  // before that transition is dropped, and the next sample starts fresh.
  reconcile_timed_pause(app, state);
  let (mut generation, settings) = {
    let Ok(mut manager) = state.lock() else {
      return false;
    };
    if !capture_permitted(app, &manager) || !manager.is_recording() {
      if (manager.open.is_some() || manager.open_gap.is_some())
        && manager.stop(Utc::now()).is_err()
      {
        tracing::warn!("activity timeline could not be written");
      }
      calls.reset();
      return false;
    }
    let Some(generation) = input
      .generation
      .filter(|&generation| generation == manager.observation_generation)
    else {
      return true;
    };
    (generation, manager.settings.clone())
  };
  health.phase(Phase::Reading);
  // The foreground lookup hops to the main thread, so it runs without the
  // lock and commands never wait on it.
  let SampleInput {
    now,
    monotonic,
    idle,
    ..
  } = input;
  let call = if settings.ignore_calls {
    calls.reset();
    None
  } else {
    call_for_trigger(calls, trigger, CallDetector::sample)
      .filter(|call| !is_excluded(&settings.excluded_apps, &call.identifier))
  };
  // Time on a call is never idle.
  let (idle, observation) = match call {
    Some(call) => (Ok(Duration::ZERO), call_observation(app, call, &settings)),
    None => (
      idle,
      idle.map_or(Observation::Passing, |idle| {
        observe_now(app, idle, &settings)
      }),
    ),
  };
  let matter_id = match &observation {
    Observation::Active {
      document: Some(document),
      ..
    } => app
      .try_state::<crate::commands::AppState>()
      .and_then(|sessions| {
        sessions
          .try_lock()
          .ok()
          .and_then(|sessions| sessions.activity_matter_for_document(document))
      }),
    _ => None,
  };
  health.phase(Phase::ManagerLock);
  let Ok(mut manager) = state.lock() else {
    return true;
  };
  health.phase(Phase::Committing);
  let permitted = capture_permitted(app, &manager);
  if !manager.accepts_observation(generation, permitted) {
    return permitted && manager.is_recording();
  }
  // A read that returns after a stall cannot stand in for all the missed
  // samples. End the old segment at its last observation and sample again.
  let discard =
    health.stalled() || monotonic_now().saturating_sub(monotonic) > MAX_SAMPLE_GAP;
  if health.take_sample_boundary() || discard {
    manager.last_sample = None;
    if manager.stop(Utc::now()).is_err() {
      tracing::warn!("activity timeline could not be written");
    }
    if discard {
      return true;
    }
    generation = manager.observation_generation;
  }
  if idle == Err(crate::idle_time::IdleUnknown::Unavailable) {
    if manager.stop(now).is_err() {
      tracing::warn!("activity timeline could not be written");
    }
    drop(manager);
    emit_changed(app);
    return true;
  }
  health.observing(monotonic);
  let Some(closed) = manager.commit_observation(ObservationCommit {
    generation,
    enabled: permitted,
    now,
    monotonic,
    idle: idle.ok(),
    observation,
    partition: partition_in(&Local, now),
  }) else {
    return true;
  };
  if let Some(open) = manager.open.as_mut()
    && open.segment.document.is_some()
    && let Some(matter_id) = matter_id
  {
    open.segment.matter_id = Some(matter_id);
  }
  let flushed = manager.flush_due(monotonic);
  if flushed && manager.flush(now).is_err() {
    tracing::warn!("activity timeline could not be written");
  }
  drop(manager);
  if closed || flushed {
    emit_changed(app);
  }
  true
}

/// Wakes the sampler (through `switched`) whenever another app comes to the
/// front, until the returned watch is dropped. A full channel already holds
/// a wake, so a burst sends one.
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn watch_app_switches(
  switched: &std::sync::mpsc::SyncSender<()>,
) -> Option<stella_desktop_macos::AppSwitchWatch> {
  let switched = switched.clone();
  stella_desktop_macos::watch_app_switches(move || {
    use std::sync::mpsc::TrySendError;
    // Full: a wake is already queued. Disconnected: the sampler is gone.
    match switched.try_send(()) {
      Ok(()) | Err(TrySendError::Full(()) | TrySendError::Disconnected(())) => {}
    }
  })
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn watch_app_switches(_switched: &std::sync::mpsc::SyncSender<()>) -> Option<()> {
  None
}

/// Starts the sampler and the hourly retention sweep. Both are cheap while
/// the feature is off: the sampler only checks the gate.
pub(crate) fn start(
  app: AppHandle,
  state: ActivityAppState,
  health: Arc<SamplerHealth>,
) {
  if !is_supported() {
    return;
  }
  let worker_health = Arc::clone(&health);
  let watchdog_app = app.clone();
  let sweep_app = app.clone();
  let sweep_state = Arc::clone(&state);
  tauri::async_runtime::spawn(async move {
    let mut interval = tokio::time::interval(RETENTION_SWEEP_INTERVAL);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    interval.tick().await;
    loop {
      interval.tick().await;
      let changed = match sweep_state.lock() {
        Ok(mut manager) if manager.is_initialized() => {
          manager.prune_expired(Utc::now()).unwrap_or_else(|_| {
            tracing::warn!("expired activity days could not be removed");
            false
          })
        }
        _ => false,
      };
      if changed {
        emit_changed(&sweep_app);
      }
    }
  });
  let spawned = std::thread::Builder::new()
    .name("stella-activity-sampler".to_string())
    .spawn(move || {
      let mut last_tray_refresh = Instant::now();
      let mut calls = CallDetector::default();
      let mut idle = crate::idle_time::IdleTracker::default();
      let mut capture = crate::activity_capture::CaptureMonitor::new(
        crate::activity_capture::CaptureRecords::in_app_data(),
      );
      let (switched, switches) = std::sync::mpsc::sync_channel(1);
      let mut schedule = SampleSchedule::new(monotonic_now(), SAMPLE_INTERVAL);
      let mut switch_watch = None;
      loop {
        let wait = schedule.next_due().saturating_sub(monotonic_now());
        // The sampler holds a sender, so the channel never disconnects.
        if switches.recv_timeout(wait).is_ok() {
          schedule.app_switched(monotonic_now());
        }
        let Some(trigger) = schedule.take_due(monotonic_now()) else {
          continue;
        };
        // A command can change the recording generation during the capture
        // check. Bind the input and foreground lookup to the same generation.
        worker_health.phase(Phase::ManagerLock);
        let generation = state
          .lock()
          .ok()
          .map(|manager| manager.observation_generation);
        let now = Utc::now();
        let monotonic = monotonic_now();
        let input = SampleInput {
          generation,
          now,
          monotonic,
          idle: idle.read(monotonic),
        };
        // The check decides what this sample may do, so it runs first.
        worker_health.phase(Phase::CaptureCheck);
        capture.tick(&app, &state, &input);
        let recording =
          sample(&app, &state, &mut calls, trigger, input, &worker_health);
        worker_health.phase(Phase::Refreshing);
        // Listening for switches only while recording; dropping the watch
        // removes the observer or hook.
        if !recording {
          switch_watch = None;
        } else if switch_watch.is_none() {
          switch_watch = watch_app_switches(&switched);
        }
        if last_tray_refresh.elapsed() >= TRAY_REFRESH_INTERVAL {
          refresh_tray(&app);
          last_tray_refresh = Instant::now();
        }
        worker_health.completed(monotonic_now());
      }
    });
  if spawned.is_err() {
    tracing::error!("activity sampler could not start");
  }
  activity_sampler_health::start(watchdog_app, health);
}

#[cfg(test)]
mod call_replay;

#[cfg(test)]
#[allow(
  clippy::disallowed_methods,
  reason = "tests construct local file fixtures"
)]
mod tests {
  use super::*;

  pub(super) fn at(seconds: i64) -> DateTime<Utc> {
    // Local noon keeps every test segment inside one local day.
    local_midnight(NaiveDate::from_ymd_opt(2026, 3, 10).unwrap())
      + chrono::Duration::hours(12)
      + chrono::Duration::seconds(seconds)
  }

  pub(super) fn active(identifier: &str) -> Observation {
    Observation::Active {
      identifier: identifier.to_string(),
      name: identifier.to_uppercase(),
      window_title: None,
      document: None,
      browser_host: None,
      privacy: CapturedWindowPrivacy::Ordinary,
      window: None,
      read: DetailsRead::Answered,
    }
  }

  fn active_details(identifier: &str) -> Observation {
    Observation::Active {
      identifier: identifier.to_string(),
      name: identifier.to_uppercase(),
      window_title: Some("Draft title".to_string()),
      document: Some("/private/draft.docx".to_string()),
      browser_host: None,
      privacy: CapturedWindowPrivacy::Ordinary,
      window: None,
      read: DetailsRead::Answered,
    }
  }

  pub(super) fn recording_manager() -> ActivityManager {
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::MemoryOnly,
      ActivitySettings {
        recording_status: ActivityRecordingStatus::Recording,
        capture_details: true,
        ..ActivitySettings::default()
      },
      at(0),
    );
    manager
  }

  /// A seeded generator, so every run checks the same sequences.
  struct SplitMix(u64);

  impl SplitMix {
    fn next(&mut self) -> u64 {
      self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
      let mut z = self.0;
      z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
      z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
      z ^ (z >> 31)
    }

    fn below(&mut self, bound: u64) -> u64 {
      self.next() % bound
    }
  }

  #[derive(Debug, Clone, Copy, PartialEq, Eq)]
  enum ServerRead {
    Enabled,
    Denied,
    CredentialRefused,
    Unreached,
  }

  const CAPTURE_NAMESPACE: &str =
    "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
  /// Ten active minutes of five-second samples.
  const QUIET_LIMIT: u32 = 120;

  struct CaptureModel {
    records: PathBuf,
    expiry: DateTime<Utc>,
    wall: DateTime<Utc>,
    monotonic: Duration,
    gates: FeatureGates,
    monitor: crate::activity_capture::CaptureMonitor,
    manager: ActivityManager,
    loaded: Option<crate::activity_capture::LoadedChoice>,
    /// An explicit refusal came after the last answer that enabled Activity.
    refused: bool,
    /// Active samples since the last one that recorded.
    quiet: u32,
    /// How often each assertion had something to check, so a smaller
    /// generator cannot stop reaching them unnoticed.
    reached: Reached,
  }

  #[derive(Debug, Default, Clone, Copy)]
  struct Reached {
    /// Samples taken while a refusal stood.
    refused_samples: u32,
    /// Samples taken after a quiet stretch long enough to be shown.
    quiet_stops: u32,
  }

  impl CaptureModel {
    fn new(records: PathBuf) -> Self {
      Self {
        monitor: crate::activity_capture::CaptureMonitor::new(Some(
          crate::activity_capture::CaptureRecords::at(records.clone()),
        )),
        records,
        // Far past the virtual clock and the real one the gate also reads.
        expiry: Utc::now() + chrono::Duration::days(3650),
        wall: at(0),
        monotonic: Duration::from_secs(1_000),
        gates: FeatureGates::default(),
        manager: ActivityManager::new(),
        loaded: None,
        refused: false,
        quiet: 0,
        reached: Reached::default(),
      }
    }

    fn read(&mut self, read: ServerRead) {
      use crate::feature_gate::AccountDecision;
      let decision = match read {
        ServerRead::Enabled => AccountDecision::Answered {
          namespace: CAPTURE_NAMESPACE.into(),
          expires_at: self.expiry,
          enabled: std::collections::HashSet::from([DesktopFeature::ActivityTimeline]),
          ai_use: Default::default(),
        },
        ServerRead::Denied => AccountDecision::Answered {
          namespace: CAPTURE_NAMESPACE.into(),
          expires_at: self.expiry,
          enabled: std::collections::HashSet::new(),
          ai_use: Default::default(),
        },
        ServerRead::CredentialRefused => AccountDecision::ReconnectNeeded {
          namespace: Some(CAPTURE_NAMESPACE.into()),
        },
        ServerRead::Unreached => AccountDecision::Unconfirmed {
          namespace: CAPTURE_NAMESPACE.into(),
          expires_at: self.expiry,
        },
      };
      self
        .gates
        .install(self.gates.generation().unwrap(), decision)
        .unwrap();
      crate::activity_capture::record_decision(
        &self.gates,
        &crate::activity_capture::CaptureRecords::at(self.records.clone()),
        self.wall,
      )
      .unwrap();
      self.refused = match read {
        ServerRead::Enabled => false,
        ServerRead::Denied | ServerRead::CredentialRefused => true,
        ServerRead::Unreached => self.refused,
      };
    }

    /// A new process: nothing decided, no store open, and the first read
    /// right away.
    fn restart(&mut self, read: ServerRead) {
      self.gates = FeatureGates::default();
      self.monitor = crate::activity_capture::CaptureMonitor::new(Some(
        crate::activity_capture::CaptureRecords::at(self.records.clone()),
      ));
      self.manager = ActivityManager::new();
      self.loaded = None;
      self.read(read);
    }

    /// One sampler iteration: check, then sample, as `start` runs them.
    fn tick(&mut self, active: bool) {
      self.monotonic += SAMPLE_INTERVAL;
      self.wall += chrono::Duration::from_std(SAMPLE_INTERVAL).unwrap();
      self.monitor.check(&crate::activity_capture::CheckInput {
        now: self.wall,
        monotonic: self.monotonic,
        active,
        access: self
          .gates
          .access_at(DesktopFeature::ActivityTimeline, self.wall),
        binding: self.gates.local_binding(),
        credential_expiry: self.gates.credential_expiry(),
        loaded: self.loaded.clone(),
        store: self.manager.failed_store(),
      });
      let binding = crate::activity_capture::capture_binding_in(
        &self.gates,
        self.monitor.published(),
        self.wall,
      );
      if let Some(binding) = &binding
        && self.manager.require_account_binding(binding).is_err()
      {
        self.manager.install_account(
          binding.clone(),
          ActivityPersistence::MemoryOnly,
          ActivitySettings {
            recording_status: ActivityRecordingStatus::Recording,
            ..ActivitySettings::default()
          },
          self.wall,
        );
        self.loaded = Some(crate::activity_capture::LoadedChoice {
          namespace: CAPTURE_NAMESPACE.into(),
          intent: ActivityRecordingStatus::Recording,
          persisted: true,
        });
      }
      let permitted = binding
        .is_some_and(|binding| self.manager.require_account_binding(&binding).is_ok());
      assert!(!(self.refused && permitted), "recording after a refusal");
      if self.refused {
        self.reached.refused_samples += 1;
      }
      let idle = if active {
        Duration::ZERO
      } else {
        IDLE_THRESHOLD + SAMPLE_INTERVAL
      };
      let committed = self.manager.commit_observation(ObservationCommit {
        generation: self.manager.observation_generation,
        enabled: permitted,
        now: self.wall,
        monotonic: self.monotonic,
        idle: Some(idle),
        observation: if active {
          active_observation()
        } else {
          Observation::Idle {
            idle,
            display: GapDisplay::StayedOn,
          }
        },
        partition: partition_in(&Local, self.wall),
      });
      assert!(
        !(self.refused && committed.is_some()),
        "a sample was committed after a refusal"
      );
      if !active {
        return;
      }
      self.quiet = if committed.is_some() {
        0
      } else {
        self.quiet + 1
      };
      if self.quiet >= QUIET_LIMIT {
        self.reached.quiet_stops += 1;
        assert!(self.monitor.is_stopped(), "a quiet stop is not shown");
        assert!(
          self.monitor.outage_covers(CAPTURE_NAMESPACE, self.wall),
          "a quiet stop is not recorded as an outage"
        );
      }
    }
  }

  fn active_observation() -> Observation {
    active("app")
  }

  fn server_read(random: &mut SplitMix) -> ServerRead {
    match random.below(4) {
      0 => ServerRead::Enabled,
      1 => ServerRead::Denied,
      2 => ServerRead::CredentialRefused,
      _ => ServerRead::Unreached,
    }
  }

  /// Sequences checked, and steps in each. Every step that matters (a read,
  /// a restart, a sleep, a clock step) stays in each sequence; what was cut
  /// is repetition: the same sampled states over more seeds and longer runs
  /// of samples, which mostly rewrote the same outage file.
  const CAPTURE_SEQUENCES: u64 = 16;
  const CAPTURE_STEPS: usize = 200;
  /// The longest run of samples one step takes; past the confirmation wait
  /// and long enough to build a quiet stretch over a few steps.
  const CAPTURE_MAX_RUN: u64 = 30;

  #[test]
  fn recording_intent_ends_in_a_segment_or_a_typed_outage_and_never_after_a_refusal() {
    let mut reached = Reached::default();
    for seed in 0..CAPTURE_SEQUENCES {
      let records = std::env::temp_dir()
        .join(format!("stella-capture-property-{}", uuid::Uuid::new_v4()));
      let mut model = CaptureModel::new(records.clone());
      let mut random = SplitMix(seed);
      // The member turned recording on while Activity was enabled.
      model.read(ServerRead::Enabled);
      model.tick(true);
      for _ in 0..CAPTURE_STEPS {
        match random.below(20) {
          0 => model.read(server_read(&mut random)),
          1 => model.restart(server_read(&mut random)),
          2 => {
            // The computer sleeps: both clocks move on, nothing samples.
            let slept = Duration::from_secs(60 * (1 + random.below(120)));
            model.monotonic += slept;
            model.wall += chrono::Duration::from_std(slept).unwrap();
          }
          3 => {
            let hours = i64::try_from(random.below(5)).unwrap() - 2;
            model.wall += chrono::Duration::hours(hours);
          }
          _ => {
            let active = random.below(10) != 0;
            for _ in 0..(1 + random.below(CAPTURE_MAX_RUN)) {
              model.tick(active);
            }
          }
        }
      }
      // However the sequence ended, a long enough stretch settles it.
      for _ in 0..(QUIET_LIMIT + 1) {
        model.tick(true);
      }
      reached.refused_samples += model.reached.refused_samples;
      reached.quiet_stops += model.reached.quiet_stops;
      if records.exists() {
        std::fs::remove_dir_all(&records).unwrap();
      }
    }
    assert!(
      reached.refused_samples > 0,
      "no sample after a refusal: {reached:?}"
    );
    assert!(
      reached.quiet_stops > 0,
      "no quiet stop was checked: {reached:?}"
    );
  }

  fn segments(manager: &ActivityManager) -> Vec<(String, i64, i64)> {
    manager
      .days
      .values()
      .flatten()
      .map(|segment| {
        (
          segment.app_identifier.clone(),
          (segment.start - at(0)).num_seconds(),
          (segment.end - at(0)).num_seconds(),
        )
      })
      .collect()
  }

  fn review_batch() -> ActivityPendingBatch {
    ActivityPendingBatch {
      idempotency_key: "review-key".into(),
      entries: serde_json::json!([{"matterId": "matter"}]),
      ranges: vec![vec![ActivityRange {
        start: at(0).to_rfc3339(),
        end: at(60).to_rfc3339(),
      }]],
    }
  }

  #[test]
  fn new_settings_record_app_names_only() {
    assert!(!ActivitySettings::default().capture_details);
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::MemoryOnly,
      ActivitySettings {
        recording_status: ActivityRecordingStatus::Recording,
        ..ActivitySettings::default()
      },
      at(0),
    );
    manager.observe(at(0), active_details("word"));
    manager.observe(at(5), active_details("word"));
    manager.stop(at(5)).unwrap();
    let recorded: Vec<_> = manager.days.values().flatten().collect();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].window_title, None);
    assert_eq!(recorded[0].document, None);
  }

  // The default changed after users saved their choice; a saved choice is
  // read as saved, in either direction.
  #[test]
  fn a_saved_details_choice_is_kept() {
    let saved = |capture: Option<bool>| {
      let mut value = serde_json::to_value(ActivitySettings::default()).unwrap();
      let fields = value.as_object_mut().unwrap();
      match capture {
        Some(capture) => fields.insert("captureDetails".into(), capture.into()),
        None => fields.remove("captureDetails"),
      };
      serde_json::from_value::<ActivitySettings>(value)
        .unwrap()
        .capture_details
    };
    assert!(saved(Some(true)));
    assert!(!saved(Some(false)));
    assert!(!saved(None));
  }

  #[test]
  fn managed_policy_keeps_details_off_without_changing_the_choice() {
    let chosen = ActivitySettings {
      capture_details: true,
      ..ActivitySettings::default()
    };
    let open = crate::managed_policy::ManagedPolicy::default();
    let managed = crate::managed_policy::ManagedPolicy {
      activity_details_disabled: true,
      ..crate::managed_policy::ManagedPolicy::default()
    };
    assert!(chosen.records_details_under(&open));
    assert!(!chosen.records_details_under(&managed));
    assert!(!ActivitySettings::default().records_details_under(&open));
    assert!(!ActivitySettings::default().records_details_under(&managed));
    assert!(chosen.capture_details);
  }

  #[test]
  fn managed_policy_keeps_browser_titles_off_without_changing_the_choice() {
    let chosen = ActivitySettings {
      capture_details: true,
      browser_title_apps: vec![
        AppExclusion::new("com.google.chrome", "Chrome").unwrap(),
      ],
      ..ActivitySettings::default()
    };
    let open = crate::managed_policy::ManagedPolicy::default();
    let managed = crate::managed_policy::ManagedPolicy {
      activity_browser_titles_disabled: true,
      ..crate::managed_policy::ManagedPolicy::default()
    };
    let browser = || DetailCaptureApp {
      identifier: "com.google.chrome",
      name: "Chrome",
    };
    assert!(details_enabled_under(&chosen, &open, browser()));
    assert!(!details_enabled_under(&chosen, &managed, browser()));
    assert!(!chosen.records_browser_titles_under(&open, "com.apple.safari"));
    // Details for apps other than browsers are not the key's to change.
    assert!(chosen.records_details_under(&managed));
    assert_eq!(chosen.browser_title_apps.len(), 1);
  }

  #[test]
  fn managed_policy_refuses_turning_browser_titles_on_but_not_off() {
    let managed = crate::managed_policy::ManagedPolicy {
      activity_browser_titles_disabled: true,
      ..crate::managed_policy::ManagedPolicy::default()
    };
    let mut manager = recording_manager();
    manager
      .set_browser_title_capture_under(
        &crate::managed_policy::ManagedPolicy::default(),
        "com.google.chrome",
        "Chrome",
        true,
        at(0),
      )
      .unwrap();
    assert_eq!(
      manager
        .set_browser_title_capture_under(
          &managed,
          "com.apple.safari",
          "Safari",
          true,
          at(1)
        )
        .unwrap_err(),
      "activity browser titles are turned off by managed policy"
    );
    assert_eq!(manager.settings.browser_title_apps.len(), 1);
    manager
      .set_browser_title_capture_under(
        &managed,
        "com.google.chrome",
        "Chrome",
        false,
        at(2),
      )
      .unwrap();
    assert!(manager.settings.browser_title_apps.is_empty());
  }

  #[test]
  fn pending_date_index_tracks_only_successful_batch_transitions() {
    let mut manager = recording_manager();
    let date = local_date(at(0));
    let pending = review_batch();
    assert!(manager.pending_dates().unwrap().is_empty());
    manager.reserve_batch(date, pending.clone()).unwrap();
    assert_eq!(manager.pending_dates().unwrap(), BTreeSet::from([date]));
    assert!(manager.cancel_pending_batch(date, "different-key").is_err());
    assert!(manager.finish_batch(date, Vec::new()).is_err());
    assert_eq!(manager.pending_dates().unwrap(), BTreeSet::from([date]));
    manager
      .cancel_pending_batch(date, &pending.idempotency_key)
      .unwrap();
    assert!(manager.pending_dates().unwrap().is_empty());
    manager.reserve_batch(date, pending.clone()).unwrap();
    manager
      .finish_batch(
        date,
        vec![ActivityDraftedEntry {
          start: pending.ranges[0][0].start.clone(),
          end: pending.ranges[0][0].end.clone(),
          entry_id: "created-entry".into(),
        }],
      )
      .unwrap();
    assert!(manager.pending_dates().unwrap().is_empty());
  }

  #[test]
  fn installed_pending_date_index_does_not_reopen_day_files() {
    let root = std::env::temp_dir()
      .join(format!("stella-pending-index-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([9; 32], root.clone());
    let date = local_date(at(0));
    store.save_pending(date, &review_batch()).unwrap();
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(store),
      ActivitySettings::default(),
      at(0),
    );
    std::fs::write(
      root
        .join("days")
        .join(format!("{}.json.enc", format_date(date))),
      b"unreadable",
    )
    .unwrap();
    assert_eq!(manager.pending_dates().unwrap(), BTreeSet::from([date]));
    let snapshot = manager.day_snapshot(
      date,
      at(0),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(snapshot.deletion_status, ActivityDeletionStatus::Unreadable);
    assert!(snapshot.pending_batch.is_none());
    let path = root
      .join("days")
      .join(format!("{}.json.enc", format_date(date)));
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(path).unwrap();
    let snapshot = manager.day_snapshot(
      date,
      at(0),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(
      snapshot.deletion_status,
      ActivityDeletionStatus::Unavailable
    );
    assert_eq!(manager.pending_dates().unwrap(), BTreeSet::from([date]));
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn pending_navigation_includes_future_days_after_the_clock_moves_back() {
    let mut manager = recording_manager();
    let future = at(0) + chrono::Duration::days(2);
    let date = local_date(future);
    let mut pending = review_batch();
    pending.ranges = vec![vec![ActivityRange {
      start: future.to_rfc3339(),
      end: (future + chrono::Duration::seconds(60)).to_rfc3339(),
    }]];
    manager.reserve_batch(date, pending.clone()).unwrap();
    let snapshot = manager.day_snapshot(
      local_date(at(0)),
      at(0),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(snapshot.latest_date, format_date(date));
    manager
      .cancel_pending_batch(date, &pending.idempotency_key)
      .unwrap();
    let snapshot = manager.day_snapshot(
      local_date(at(0)),
      at(0),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(snapshot.latest_date, snapshot.today);
  }

  #[test]
  fn pending_submission_refuses_day_deletion_before_changing_recording_state() {
    let mut manager = recording_manager();
    let date = local_date(at(0));
    manager.observe(at(0), active("word"));
    manager.observe(at(5), active("word"));
    let pending = review_batch();
    manager.reserve_batch(date, pending.clone()).unwrap();
    let generation = manager.observation_generation;
    assert_eq!(
      manager.delete_day(date),
      Err(ActivityDeletionError::PendingBatch)
    );
    assert_eq!(manager.pending_for_day(date).unwrap(), Some(pending));
    assert_eq!(manager.observation_generation, generation);
    assert!(manager.open.is_some());
  }

  #[test]
  fn pending_submission_refuses_all_day_deletion_before_changing_cached_history() {
    let mut manager = recording_manager();
    let date = local_date(at(0));
    manager.days.insert(date, Vec::new());
    let pending = review_batch();
    manager.reserve_batch(date, pending.clone()).unwrap();
    let generation = manager.observation_generation;
    assert_eq!(
      manager.delete_all(ActivityDeletionRecovery::Preserve),
      Err(ActivityDeletionError::PendingBatch)
    );
    assert_eq!(
      manager.delete_all(ActivityDeletionRecovery::DiscardMissingKey),
      Err(ActivityDeletionError::PendingBatch)
    );
    assert_eq!(manager.pending_for_day(date).unwrap(), Some(pending));
    assert!(manager.days.contains_key(&date));
    assert_eq!(manager.observation_generation, generation);
  }

  #[test]
  fn retention_keeps_pending_memory_history_and_navigation_available() {
    let mut manager = recording_manager();
    let date = local_date(at(0));
    manager.days.insert(date, Vec::new());
    manager.dirty.insert(date);
    let pending = review_batch();
    manager.reserve_batch(date, pending.clone()).unwrap();
    assert!(
      !manager
        .prune_expired(at(0) + chrono::Duration::days(40))
        .unwrap()
    );
    assert_eq!(
      manager.pending_for_day(date).unwrap(),
      Some(pending.clone())
    );
    assert!(manager.days.contains_key(&date));
    assert!(manager.dirty.contains(&date));
    let snapshot = manager.day_snapshot(
      date,
      at(0) + chrono::Duration::days(40),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(snapshot.earliest_date, format_date(date));
    assert_eq!(snapshot.deletion_status, ActivityDeletionStatus::Pending);
    assert_eq!(snapshot.pending_batch, Some(pending));
    let now = at(0) + chrono::Duration::days(40);
    let current_snapshot = manager.day_snapshot(
      local_date(now),
      now,
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert!(current_snapshot.pending_batch.is_none());
    assert_eq!(
      current_snapshot.deletion_status,
      ActivityDeletionStatus::Pending
    );
    assert_eq!(current_snapshot.earliest_date, format_date(date));
  }

  #[test]
  fn deletion_errors_and_statuses_have_the_native_response_shape() {
    assert_eq!(
      serde_json::to_value(ActivityDeletionError::Incompatible).unwrap(),
      serde_json::json!({ "type": "incompatible" }),
    );
    assert_eq!(
      serde_json::to_value(ActivityDeletionError::Unreadable).unwrap(),
      serde_json::json!({ "type": "unreadable" }),
    );
    assert_eq!(
      serde_json::to_value(ActivityDeletionError::KeyMissing).unwrap(),
      serde_json::json!({ "type": "keyMissing" }),
    );
    assert_eq!(
      serde_json::to_value(ActivityDeletionError::PendingBatch).unwrap(),
      serde_json::json!({ "type": "pendingBatch" }),
    );
    assert_eq!(
      serde_json::to_value(ActivityDeletionError::from("unreadable state".to_string()))
        .unwrap(),
      serde_json::json!({ "type": "unavailable", "message": "unreadable state" }),
    );
    for (status, expected) in [
      (ActivityDeletionStatus::Available, "available"),
      (ActivityDeletionStatus::Pending, "pending"),
      (ActivityDeletionStatus::KeyMissing, "keyMissing"),
      (ActivityDeletionStatus::Unreadable, "unreadable"),
      (ActivityDeletionStatus::Incompatible, "incompatible"),
      (ActivityDeletionStatus::Unavailable, "unavailable"),
    ] {
      assert_eq!(serde_json::to_value(status).unwrap(), expected);
    }
  }

  #[test]
  fn app_history_erasure_preserves_empty_pending_recovery_in_encrypted_storage() {
    let root = std::env::temp_dir()
      .join(format!("stella-review-history-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([9; 32], root.clone());
    let mut manager = recording_manager();
    manager.persistence = ActivityPersistence::Encrypted(store.clone());
    manager.observe(at(0), active("word"));
    manager.observe(at(5), active("word"));
    manager.stop(at(5)).unwrap();
    let date = local_date(at(0));
    let pending = review_batch();
    manager.reserve_batch(date, pending.clone()).unwrap();
    assert_eq!(
      manager.exclude_app("word", "Word", ActivityHistoryDisposition::Delete),
      Err(ActivityDeletionError::PendingBatch)
    );
    assert!(!manager.is_excluded("word"));
    assert_eq!(store.load_day(date).unwrap().len(), 1);
    assert_eq!(store.load_pending(date).unwrap(), Some(pending.clone()));
    assert!(
      !manager
        .prune_expired(at(0) + chrono::Duration::days(40))
        .unwrap()
    );
    assert_eq!(store.load_pending(date).unwrap(), Some(pending));
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn missing_and_transient_key_states_offer_distinct_deletion_statuses() {
    let root =
      std::env::temp_dir().join(format!("stella-review-key-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([9; 32], root.clone());
    let date = local_date(at(0));
    let pending = review_batch();
    store.save_pending(date, &pending).unwrap();
    for (persistence, expected) in [
      (
        ActivityPersistence::KeyMissing(root.clone()),
        ActivityDeletionStatus::KeyMissing,
      ),
      (
        ActivityPersistence::DeletionOnly(root.clone()),
        ActivityDeletionStatus::Unavailable,
      ),
    ] {
      let mut manager = ActivityManager::new();
      manager.install(persistence, ActivitySettings::default(), at(0));
      let snapshot = manager.day_snapshot(
        date,
        at(0),
        &ActivityCaller::for_account_test(1, "fixture"),
        0,
        ActivityDetailsAccess::Ready,
      );
      assert_eq!(snapshot.deletion_status, expected);
      assert!(
        !manager
          .prune_expired(at(0) + chrono::Duration::days(40))
          .unwrap()
      );
      assert_eq!(store.load_pending(date).unwrap(), Some(pending.clone()));
    }
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn settings_snapshot_names_the_days_apps_without_their_activity() {
    let mut manager = recording_manager();
    assert!(manager.capture_details());
    manager.observe(at(0), active_details("mail"));
    manager.observe(at(5), active_details("mail"));
    manager.observe(at(10), active_details("word"));
    manager.observe(at(25), active_details("word"));
    let mail = AppExclusion::new("mail", "MAIL").unwrap();
    manager
      .set_scoped_exclusion(
        ScopedExclusion::new(&mail, "Osobní").unwrap(),
        true,
        at(25),
      )
      .unwrap();
    let snapshot = manager.settings_snapshot(
      local_date(at(0)),
      at(25),
      &ActivitySettingsCaller::for_account_test(1, "fixture"),
      2,
      ActivityDetailsAccess::Ready,
    );
    let value = serde_json::to_value(&snapshot).unwrap();
    assert_eq!(
      value["apps"],
      serde_json::json!([
        { "identifier": "word", "name": "WORD" },
        { "identifier": "mail", "name": "MAIL" },
      ])
    );
    assert_eq!(
      value["scopedExclusions"],
      serde_json::json!([{ "app": { "identifier": "mail", "name": "MAIL" }, "keyword": "Osobní" }]),
    );
    assert_eq!(value["otherAccountHistoryDays"], 2);
    assert_eq!(value["deletionStatus"], "available");
    assert_eq!(value["recordingStatus"], "recording");
    assert_eq!(value["stoppedReason"], serde_json::Value::Null);
    let mut keys = value
      .as_object()
      .unwrap()
      .keys()
      .map(String::as_str)
      .collect::<Vec<_>>();
    keys.sort_unstable();
    assert_eq!(
      keys,
      [
        "appNameOnlyApps",
        "apps",
        "browserApps",
        "browserTitleApps",
        "browserTitlesManaged",
        "calendarSource",
        "captureDetails",
        "date",
        "deletionStatus",
        "detailsAccess",
        "detectCalls",
        "earliestDate",
        "excludedApps",
        "latestDate",
        "otherAccountHistoryDays",
        "persistence",
        "recordingStatus",
        "retention",
        "scopedExclusions",
        "sourceAppVisuals",
        "stoppedReason",
        "today",
      ]
    );
    let serialized = value.to_string();
    for recorded in ["Draft title", "draft.docx", "start", "segments"] {
      assert!(!serialized.contains(recorded), "{recorded}");
    }
  }

  #[test]
  fn reservation_requires_writable_activity_without_creating_pending_state() {
    let mut manager = ActivityManager::new();
    let date = local_date(at(0));
    assert!(matches!(
      manager.reserve_batch(date, review_batch()),
      Err(BatchReservationError::NotWritable(_))
    ));
    assert!(manager.pending_for_day(date).unwrap().is_none());
  }

  #[test]
  fn reservation_rejects_invalid_entries_without_creating_pending_state() {
    let mut manager = recording_manager();
    let date = local_date(at(0));
    let mut pending = review_batch();
    pending.entries =
      serde_json::json!(vec![serde_json::json!({}); MAX_BATCH_ENTRIES + 1]);
    pending.ranges = vec![pending.ranges[0].clone(); MAX_BATCH_ENTRIES + 1];
    assert_eq!(
      manager.reserve_batch(date, pending),
      Err(BatchReservationError::InvalidEntries)
    );
    assert!(manager.pending_for_day(date).unwrap().is_none());
  }

  #[test]
  fn reservation_rejects_invalid_keys_without_creating_pending_state() {
    let mut manager = recording_manager();
    let date = local_date(at(0));
    let mut pending = review_batch();
    pending.idempotency_key.clear();
    assert_eq!(
      manager.reserve_batch(date, pending),
      Err(BatchReservationError::InvalidKey)
    );
    assert!(manager.pending_for_day(date).unwrap().is_none());
  }

  #[test]
  fn excessive_range_count_keeps_review_unreserved_and_editable() {
    let mut manager = recording_manager();
    let date = local_date(at(0));
    let mut pending = review_batch();
    pending.ranges = vec![
      (0..=MAX_BATCH_RANGES)
        .map(|second| ActivityRange {
          start: at(second as i64).to_rfc3339(),
          end: at(second as i64 + 1).to_rfc3339(),
        })
        .collect(),
    ];
    assert_eq!(pending.ranges[0].len(), MAX_BATCH_RANGES + 1);
    assert_eq!(
      manager.reserve_batch(date, pending),
      Err(BatchReservationError::InvalidRangeCount)
    );
    assert!(manager.pending_for_day(date).unwrap().is_none());
    manager
      .assign_ranges(
        date,
        vec![ActivityManualAssignment {
          start: at(0).to_rfc3339(),
          end: at(60).to_rfc3339(),
          matter_id: "matter".into(),
          matter: None,
        }],
      )
      .unwrap();
    manager.reserve_batch(date, review_batch()).unwrap();
  }

  #[test]
  fn reservation_rejects_invalid_ranges_without_creating_pending_state() {
    let mut manager = recording_manager();
    let date = local_date(at(0));
    let mut pending = review_batch();
    pending.ranges[0][0].end = pending.ranges[0][0].start.clone();
    assert_eq!(
      manager.reserve_batch(date, pending),
      Err(BatchReservationError::InvalidRange)
    );
    assert!(manager.pending_for_day(date).unwrap().is_none());
  }

  #[test]
  fn reservation_rejects_overlapping_ranges_inside_one_entry() {
    let mut manager = recording_manager();
    let date = local_date(at(0));
    let mut pending = review_batch();
    pending.ranges[0].push(ActivityRange {
      start: at(30).to_rfc3339(),
      end: at(90).to_rfc3339(),
    });
    assert_eq!(
      manager.reserve_batch(date, pending),
      Err(BatchReservationError::OverlappingRanges)
    );
    assert!(manager.pending_for_day(date).unwrap().is_none());
  }

  #[test]
  fn receipts_of_entries_the_day_no_longer_holds_are_forgotten() {
    let mut manager = recording_manager();
    let date = local_date(at(0));
    let receipt = |id: &str, minute: i64| ActivityDraftedEntry {
      start: at(minute).to_rfc3339(),
      end: at(minute + 10).to_rfc3339(),
      entry_id: id.into(),
    };
    manager
      .drafted_entries
      .insert(date, vec![receipt("kept", 0), receipt("deleted", 20)]);
    let known = manager.drafted_entry_ids(date).unwrap();
    // Created while the server was read: not weighed yet.
    manager
      .drafted_entries
      .get_mut(&date)
      .unwrap()
      .push(receipt("new", 40));
    let live = BTreeSet::from(["kept".to_string()]);
    assert_eq!(
      manager.forget_missing_entries(date, &known, &live).unwrap(),
      vec!["deleted".to_string()]
    );
    assert_eq!(
      manager.drafted_for_day(date).unwrap(),
      vec![receipt("kept", 0), receipt("new", 40)]
    );
    assert!(
      manager
        .forget_missing_entries(date, &known, &live)
        .unwrap()
        .is_empty()
    );
  }

  #[test]
  fn skipped_rows_are_kept_sorted_once_and_bounded() {
    let mut manager = recording_manager();
    let date = local_date(at(0));
    for id in ["b", "a", "b"] {
      manager.set_skipped(date, id.into(), true).unwrap();
    }
    assert_eq!(
      manager.skipped_for_day(date).unwrap(),
      vec!["a".to_string(), "b".to_string()]
    );
    manager.set_skipped(date, "b".into(), false).unwrap();
    manager.set_skipped(date, "c".into(), false).unwrap();
    assert_eq!(
      manager.skipped_for_day(date).unwrap(),
      vec!["a".to_string()]
    );
    assert!(manager.set_skipped(date, String::new(), true).is_err());
    for index in 1..MAX_SKIPPED_ROWS {
      manager
        .set_skipped(date, format!("row-{index}"), true)
        .unwrap();
    }
    assert!(manager.set_skipped(date, "one more".into(), true).is_err());
    assert_eq!(
      manager.skipped_for_day(date).unwrap().len(),
      MAX_SKIPPED_ROWS
    );
  }

  #[test]
  fn unreadable_saved_ranges_preserve_pending_state_uncertainty() {
    let mut manager = recording_manager();
    let date = local_date(at(0));
    manager.drafted_entries.insert(
      date,
      vec![ActivityDraftedEntry {
        start: "invalid".into(),
        end: at(60).to_rfc3339(),
        entry_id: "entry".into(),
      }],
    );
    assert!(matches!(
      manager.reserve_batch(date, review_batch()),
      Err(BatchReservationError::PendingStateUnavailable(_))
    ));
    assert!(manager.pending_for_day(date).unwrap().is_none());
  }

  #[test]
  fn cancelled_batch_recovery_releases_the_day_for_editing_and_a_new_key() {
    let mut manager = recording_manager();
    let date = local_date(at(0));
    let range = ActivityRange {
      start: at(0).to_rfc3339(),
      end: at(60).to_rfc3339(),
    };
    let pending = ActivityPendingBatch {
      idempotency_key: "uncertain-key".into(),
      entries: serde_json::json!([{"matterId": "matter"}]),
      ranges: vec![vec![range.clone()]],
    };
    manager.reserve_batch(date, pending.clone()).unwrap();
    let assignment = ActivityManualAssignment {
      start: range.start.clone(),
      end: range.end.clone(),
      matter_id: "matter".into(),
      matter: None,
    };
    assert!(
      manager
        .assign_ranges(date, vec![assignment.clone()])
        .is_err()
    );
    assert!(manager.cancel_pending_batch(date, "different-key").is_err());
    assert_eq!(
      manager.pending_for_day(date).unwrap(),
      Some(pending.clone())
    );
    // Only the transport's authoritative cancelled outcome reaches this transition.
    manager
      .cancel_pending_batch(date, &pending.idempotency_key)
      .unwrap();
    assert!(manager.pending_for_day(date).unwrap().is_none());
    assert!(manager.drafted_for_day(date).unwrap().is_empty());
    manager.assign_ranges(date, vec![assignment]).unwrap();
    let replacement = ActivityPendingBatch {
      idempotency_key: "new-key".into(),
      entries: pending.entries,
      ranges: pending.ranges,
    };
    manager.reserve_batch(date, replacement.clone()).unwrap();
    assert_eq!(manager.pending_for_day(date).unwrap(), Some(replacement));
  }

  #[test]
  fn final_refusal_frees_only_the_open_slot_and_never_issues_receipts() {
    let mut manager = recording_manager();
    let date = local_date(at(0));
    let pending = review_batch();
    let mut next = pending.clone();
    next.idempotency_key = "next-key".into();
    // Independently chosen work can cover the same minutes.
    next.entries = serde_json::json!([{"matterId":"second-matter"}]);
    manager.reserve_batch(date, pending.clone()).unwrap();
    assert_eq!(
      manager.reserve_batch(date, next.clone()),
      Err(BatchReservationError::PendingConflict)
    );
    manager.close_batch(date, &pending.idempotency_key).unwrap();
    assert!(manager.pending_dates().unwrap().is_empty());
    assert_eq!(manager.closed_for_day(date).unwrap(), vec![pending.clone()]);
    assert!(manager.drafted_for_day(date).unwrap().is_empty());
    assert_eq!(
      manager.reserve_batch(date, pending.clone()),
      Err(BatchReservationError::PendingConflict)
    );
    manager.reserve_batch(date, next.clone()).unwrap();
    manager
      .dismiss_batch(date, &pending.idempotency_key)
      .unwrap();
    assert_eq!(manager.pending_for_day(date).unwrap(), Some(next));
    let closed = manager.closed_for_day(date).unwrap();
    assert_eq!(closed[0].entries, serde_json::json!([]));
    assert_eq!(closed[0].ranges, pending.ranges);
  }

  #[test]
  fn pending_review_has_one_payload_until_exact_receipts_complete_it() {
    let mut manager = recording_manager();
    let date = local_date(at(0));
    let range = ActivityRange {
      start: at(0).to_rfc3339(),
      end: at(60).to_rfc3339(),
    };
    let pending = ActivityPendingBatch {
      idempotency_key: "retry-key".into(),
      entries: serde_json::json!([{"matterId":"matter"}]),
      ranges: vec![vec![range.clone()]],
    };
    manager.reserve_batch(date, pending.clone()).unwrap();
    manager.reserve_batch(date, pending.clone()).unwrap();
    let mut changed = pending.clone();
    changed.idempotency_key = "other-key".into();
    assert_eq!(
      manager.reserve_batch(date, changed),
      Err(BatchReservationError::PendingConflict)
    );
    assert!(
      manager
        .assign_ranges(
          date,
          vec![ActivityManualAssignment {
            start: range.start.clone(),
            end: range.end.clone(),
            matter_id: "matter".into(),
            matter: None
          }]
        )
        .is_err()
    );
    assert!(
      manager
        .finish_batch(
          date,
          vec![ActivityDraftedEntry {
            start: range.start.clone(),
            end: at(30).to_rfc3339(),
            entry_id: "entry".into()
          }],
        )
        .is_err()
    );
    assert_eq!(manager.pending_for_day(date).unwrap(), Some(pending));
    manager
      .finish_batch(
        date,
        vec![ActivityDraftedEntry {
          start: range.start.clone(),
          end: range.end.clone(),
          entry_id: "entry".into(),
        }],
      )
      .unwrap();
    assert!(manager.pending_for_day(date).unwrap().is_none());
    for second in 0..60 {
      assert!(
        manager
          .require_draftable_range(
            date,
            &at(second).to_rfc3339(),
            &at(second + 1).to_rfc3339()
          )
          .is_err()
      );
    }
    assert!(
      manager
        .require_draftable_range(date, &at(60).to_rfc3339(), &at(90).to_rfc3339())
        .is_ok()
    );
  }

  #[test]
  fn overlapping_entries_survive_replay_and_reopening_the_encrypted_day() {
    let root =
      std::env::temp_dir().join(format!("stella-overlap-{}", uuid::Uuid::new_v4()));
    let start = Utc.with_ymd_and_hms(2026, 1, 2, 9, 0, 0).unwrap();
    let date = start.date_naive();
    let open = || {
      let mut manager = ActivityManager::new();
      manager.install(
        ActivityPersistence::Encrypted(ActivityStore::new([9; 32], root.clone())),
        ActivitySettings::default(),
        start,
      );
      manager
    };
    let marker = |from, to, id: &str| ActivityDraftedEntry {
      start: (start + chrono::Duration::minutes(from)).to_rfc3339(),
      end: (start + chrono::Duration::minutes(to)).to_rfc3339(),
      entry_id: id.into(),
    };
    let first = marker(0, 42, "first");
    let later = vec![
      marker(32, 80, "second"),
      marker(90, 105, "third"),
      marker(90, 105, "fourth"),
    ];
    let mut manager = open();
    for (key, markers) in [
      ("one", vec![first.clone()]),
      ("two", later.clone()),
      ("one", vec![first.clone()]),
    ] {
      let pending = ActivityPendingBatch {
        idempotency_key: key.into(),
        entries: serde_json::Value::Array(
          markers
            .iter()
            .map(|m| serde_json::json!({"matterId":m.entry_id}))
            .collect(),
        ),
        ranges: markers
          .iter()
          .map(|m| {
            vec![ActivityRange {
              start: m.start.clone(),
              end: m.end.clone(),
            }]
          })
          .collect(),
      };
      manager.reserve_batch_in(&Utc, date, pending).unwrap();
      assert_eq!(
        manager.finish_batch(date, markers).unwrap(),
        BatchReceipt::Saved
      );
      assert!(manager.pending_for_day(date).unwrap().is_none());
    }
    let changed = marker(5, 47, "first");
    manager
      .reserve_batch_in(
        &Utc,
        date,
        ActivityPendingBatch {
          idempotency_key: "one".into(),
          entries: serde_json::json!([{"matterId":"first"}]),
          ranges: vec![vec![ActivityRange {
            start: changed.start.clone(),
            end: changed.end.clone(),
          }]],
        },
      )
      .unwrap();
    assert_eq!(
      manager.finish_batch(date, vec![changed]).unwrap(),
      BatchReceipt::ConflictingReplay
    );
    assert!(manager.pending_for_day(date).unwrap().is_none());
    drop(manager);
    // The existing store reader must open the day without a migration.
    let mut expected = vec![first];
    expected.extend(later);
    assert_eq!(open().drafted_for_day(date).unwrap(), expected);
    std::fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn pending_receipts_keep_the_reserved_day_after_timezone_changes() {
    let west = chrono::FixedOffset::west_opt(12 * 60 * 60).unwrap();
    let east = chrono::FixedOffset::east_opt(14 * 60 * 60).unwrap();
    let start = Utc.with_ymd_and_hms(2026, 1, 2, 0, 30, 0).unwrap();
    let end = start + chrono::Duration::minutes(1);
    for (original_zone, retry_zone) in [(west, east), (east, west)] {
      for encrypted in [false, true] {
        let root = std::env::temp_dir()
          .join(format!("stella-timezone-receipts-{}", uuid::Uuid::new_v4()));
        let store = ActivityStore::new([9; 32], root.clone());
        let date = start.with_timezone(&original_zone).date_naive();
        let wrong_date = start.with_timezone(&retry_zone).date_naive();
        assert_ne!(date, wrong_date);
        let range = ActivityRange {
          start: start.to_rfc3339(),
          end: end.to_rfc3339(),
        };
        let pending = ActivityPendingBatch {
          idempotency_key: "timezone-retry-key".into(),
          entries: serde_json::json!([{"matterId":"matter"}]),
          ranges: vec![vec![range.clone()]],
        };
        let markers = vec![ActivityDraftedEntry {
          start: range.start.clone(),
          end: range.end.clone(),
          entry_id: "entry".into(),
        }];
        let mut manager = ActivityManager::new();
        manager.install(
          if encrypted {
            ActivityPersistence::Encrypted(store.clone())
          } else {
            ActivityPersistence::MemoryOnly
          },
          ActivitySettings::default(),
          end,
        );
        manager
          .reserve_batch_in(&original_zone, date, pending.clone())
          .unwrap();
        if encrypted {
          manager = ActivityManager::new();
          manager.install(
            ActivityPersistence::Encrypted(store.clone()),
            ActivitySettings::default(),
            end,
          );
        }
        assert!(
          validate_draftable_range(&retry_zone, date, &range.start, &range.end)
            .is_err()
        );
        manager
          .reserve_batch_in(&retry_zone, date, pending.clone())
          .unwrap();
        assert!(manager.finish_batch(wrong_date, markers.clone()).is_err());
        assert_eq!(manager.pending_for_day(date).unwrap(), Some(pending));
        assert_eq!(manager.pending_dates().unwrap(), BTreeSet::from([date]));
        manager.finish_batch(date, markers.clone()).unwrap();
        assert!(manager.pending_for_day(date).unwrap().is_none());
        assert!(manager.pending_dates().unwrap().is_empty());
        assert_eq!(manager.drafted_for_day(date).unwrap(), markers);
        assert!(manager.drafted_for_day(wrong_date).unwrap().is_empty());
        if encrypted {
          assert!(store.load_pending(date).unwrap().is_none());
          assert_eq!(store.load_drafted(date).unwrap(), markers);
          assert!(store.load_drafted(wrong_date).unwrap().is_empty());
        }
        ActivityStore::remove(&root).unwrap();
      }
    }
  }

  #[test]
  fn details_are_filtered_at_ingestion_without_opt_in_or_for_name_only_apps() {
    for capture in [false, true] {
      for app_name_only in [false, true] {
        let mut manager = recording_manager();
        manager.set_capture_details(capture, at(0)).unwrap();
        if app_name_only {
          manager
            .set_app_detail_capture(
              "word",
              "Word",
              ActivityAppDetailCapture::AppNameOnly,
              at(0),
            )
            .unwrap();
        }
        manager.observe(at(0), active_details("word"));
        manager.observe(at(5), active_details("word"));
        manager.stop(at(5)).unwrap();
        let recorded = manager.days.values().flatten().collect::<Vec<_>>();
        assert_eq!(recorded.len(), 1);
        assert_eq!(
          recorded[0].window_title.is_some(),
          capture && !app_name_only
        );
        assert_eq!(recorded[0].document.is_some(), capture && !app_name_only);
      }
    }
  }

  #[test]
  fn password_managers_record_and_show_their_app_name_only() {
    for identifier in ["com.1password.1password", "1password.exe"] {
      let mut manager = recording_manager();
      manager.set_capture_details(true, at(0)).unwrap();
      // Recorded before password managers were known: kept, never shown.
      let date = local_date(at(0));
      manager.days.entry(date).or_default().push(ActivitySegment {
        app_identifier: identifier.into(),
        app_name: "1Password".into(),
        window_title: Some("Bank - login".into()),
        document: None,
        browser_host: None,
        matter_id: None,
        call: false,
        start: at(0),
        end: at(5),
      });
      manager.observe(at(10), active_details(identifier));
      manager.observe(at(15), active_details(identifier));
      manager.observe(at(20), Observation::Unattributed);

      let recorded = manager.days.values().flatten().collect::<Vec<_>>();
      assert_eq!(recorded.len(), 2, "{identifier}");
      assert_eq!(recorded[0].window_title.as_deref(), Some("Bank - login"));
      assert_eq!(recorded[1].window_title, None, "{identifier}");
      assert_eq!(recorded[1].document, None, "{identifier}");
      let snapshot = manager.day_snapshot(
        date,
        at(20),
        &ActivityCaller::for_account_test(1, "fixture"),
        0,
        ActivityDetailsAccess::Ready,
      );
      assert!(
        snapshot
          .segments
          .iter()
          .all(|segment| segment.window_title.is_none() && segment.document.is_none()),
        "{identifier}"
      );
    }
  }

  #[test]
  fn a_changing_unread_count_or_unsaved_marker_neither_splits_nor_is_kept() {
    for (identifier, name, titles, kept) in [
      (
        "com.google.chrome",
        "Google Chrome",
        [
          "(3) Inbox - Gmail",
          "(4) Inbox - Gmail",
          "Inbox (5) - Gmail",
        ],
        "Inbox - Gmail",
      ),
      (
        "winword.exe",
        "Microsoft Office",
        [
          "Smlouva.docx - Word",
          "*Smlouva.docx - Word",
          "Smlouva.docx [Compatibility Mode] - Word",
        ],
        "Smlouva.docx",
      ),
      (
        "com.microsoft.word",
        "Microsoft Word",
        [
          "Smlouva.docx",
          "Smlouva.docx — Edited",
          "Smlouva.docx [Compatibility Mode]",
        ],
        "Smlouva.docx",
      ),
    ] {
      let mut manager = recording_manager();
      manager.set_capture_details(true, at(0)).unwrap();
      if identifier == "com.google.chrome" {
        manager
          .set_browser_title_capture(identifier, name, true, at(0))
          .unwrap();
      }
      for (index, title) in titles.into_iter().enumerate() {
        manager.observe(
          at(i64::try_from(index).unwrap() * 5),
          Observation::Active {
            identifier: identifier.into(),
            name: name.into(),
            window_title: Some(title.into()),
            document: None,
            browser_host: None,
            privacy: CapturedWindowPrivacy::Ordinary,
            window: None,
            read: DetailsRead::Answered,
          },
        );
      }
      manager.observe(at(15), Observation::Unattributed);
      let recorded = manager.days.values().flatten().collect::<Vec<_>>();
      assert_eq!(recorded.len(), 1, "{identifier}");
      assert_eq!(recorded[0].window_title.as_deref(), Some(kept));
      assert_eq!((recorded[0].start, recorded[0].end), (at(0), at(15)));
    }
  }

  #[test]
  fn titles_kept_before_normalizing_are_shown_normalized_and_stay_as_kept() {
    let mut manager = recording_manager();
    manager.set_capture_details(true, at(0)).unwrap();
    let date = local_date(at(0));
    for (start, title) in [(0, "(3) Spis 12/2026"), (5, "(4) Spis 12/2026")] {
      manager.days.entry(date).or_default().push(ActivitySegment {
        app_identifier: "com.microsoft.teams2".into(),
        app_name: "Microsoft Teams".into(),
        window_title: Some(title.into()),
        document: None,
        browser_host: None,
        matter_id: None,
        call: false,
        start: at(start),
        end: at(start + 5),
      });
    }
    let snapshot = manager.day_snapshot(
      date,
      at(10),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(
      snapshot
        .segments
        .iter()
        .map(|segment| segment.window_title.as_deref())
        .collect::<Vec<_>>(),
      [Some("Spis 12/2026"), Some("Spis 12/2026")]
    );
    assert_eq!(
      manager.days[&date]
        .iter()
        .map(|segment| segment.window_title.as_deref())
        .collect::<Vec<_>>(),
      [Some("(3) Spis 12/2026"), Some("(4) Spis 12/2026")]
    );
  }

  #[test]
  fn titles_and_documents_split_same_app_segments_in_memory_and_encrypted_files() {
    let root = std::env::temp_dir()
      .join(format!("stella-detail-splits-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([3; 32], root.clone());
    let mut manager = recording_manager();
    manager.persistence = ActivityPersistence::Encrypted(store.clone());
    manager.set_capture_details(true, at(0)).unwrap();
    for (index, (title, document)) in [
      ("Draft", "/private/a.docx"),
      ("Updated", "/private/a.docx"),
      ("Updated", "/private/b.docx"),
    ]
    .into_iter()
    .enumerate()
    {
      for offset in [0, 5] {
        let second = i64::try_from(index).unwrap() * 10 + offset;
        manager.observe(
          at(second),
          Observation::Active {
            identifier: "word".into(),
            name: "Word".into(),
            window_title: Some(title.into()),
            document: Some(document.into()),
            browser_host: None,
            privacy: CapturedWindowPrivacy::Ordinary,
            window: None,
            read: DetailsRead::Answered,
          },
        );
        manager.flush(at(second)).unwrap();
      }
    }
    manager.stop(at(25)).unwrap();
    let recorded = store.load_day(local_date(at(0))).unwrap();
    assert_eq!(recorded.len(), 3);
    assert_eq!(recorded[0].window_title.as_deref(), Some("Draft"));
    assert_eq!(recorded[1].window_title.as_deref(), Some("Updated"));
    assert_eq!(recorded[1].document.as_deref(), Some("/private/a.docx"));
    assert_eq!(recorded[2].document.as_deref(), Some("/private/b.docx"));
    for pair in recorded.windows(2) {
      assert_eq!(pair[0].end, pair[1].start);
    }
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn navigations_split_browser_activity_even_with_the_same_title() {
    let root =
      std::env::temp_dir().join(format!("stella-site-splits-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([3; 32], root.clone());
    let mut manager = recording_manager();
    manager.persistence = ActivityPersistence::Encrypted(store.clone());
    manager.set_capture_details(true, at(0)).unwrap();
    manager
      .set_browser_title_capture("chrome.exe", "Chrome", true, at(0))
      .unwrap();
    for (second, host) in [
      (0, "portal.invalid"),
      (5, "portal.invalid"),
      (10, "registry.invalid"),
      (15, "registry.invalid"),
    ] {
      manager.observe(
        at(second),
        Observation::Active {
          identifier: "chrome.exe".into(),
          name: "Chrome".into(),
          window_title: Some("Sign in".into()),
          document: None,
          browser_host: Some(host.into()),
          privacy: CapturedWindowPrivacy::Ordinary,
          window: None,
          read: DetailsRead::Answered,
        },
      );
      manager.flush(at(second)).unwrap();
    }
    manager.stop(at(15)).unwrap();
    let recorded = store.load_day(local_date(at(0))).unwrap();
    assert_eq!(
      recorded
        .iter()
        .map(|segment| segment.browser_host.as_deref())
        .collect::<Vec<_>>(),
      [Some("portal.invalid"), Some("registry.invalid")],
    );
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn detail_preferences_close_segments_invalidate_pending_captures_and_keep_past_details()
   {
    let mut manager = recording_manager();
    assert!(manager.capture_details());
    assert!(!manager.set_capture_details(true, at(0)).unwrap());
    manager.observe(at(0), active_details("word"));
    manager.observe(at(5), active_details("word"));
    let generation = manager.observation_generation;
    assert!(!manager.set_capture_details(false, at(5)).unwrap());
    assert!(!manager.accepts_observation(generation, true));
    assert!(manager.open.is_none());
    manager.observe(at(10), active_details("word"));
    manager.observe(at(15), active_details("word"));
    manager.stop(at(15)).unwrap();
    let recorded = manager.days.values().flatten().collect::<Vec<_>>();
    assert_eq!(recorded.len(), 2);
    assert!(recorded[0].window_title.is_some());
    assert!(recorded[1].window_title.is_none());
    assert!(manager.set_capture_details(true, at(20)).unwrap());
    let generation = manager.observation_generation;
    manager
      .set_app_detail_capture(
        "WORD",
        "Word",
        ActivityAppDetailCapture::AppNameOnly,
        at(20),
      )
      .unwrap();
    assert!(!manager.accepts_observation(generation, true));
    assert_eq!(manager.settings.app_name_only_apps.len(), 1);
    manager
      .set_app_detail_capture(
        "word",
        "Word",
        ActivityAppDetailCapture::IncludeDetails,
        at(20),
      )
      .unwrap();
    assert!(manager.settings.app_name_only_apps.is_empty());
  }

  #[test]
  fn browser_details_default_to_app_only_and_recognized_apps_are_disclosed() {
    let mut manager = recording_manager();
    manager.set_capture_details(true, at(0)).unwrap();
    let identifier = "com.google.chrome";
    assert!(crate::activity_details::is_browser(
      identifier,
      "Google Chrome"
    ));
    manager.observe(at(0), active_details(identifier));
    manager.observe(at(5), active_details(identifier));
    manager.stop(at(5)).unwrap();
    let recorded = manager.days.values().flatten().collect::<Vec<_>>();
    assert_eq!(recorded.len(), 1);
    assert!(recorded[0].window_title.is_none());
    assert!(recorded[0].document.is_none());
    let caller = ActivityCaller::for_account_test(1, "fixture");
    let snapshot = manager.day_snapshot(
      local_date(at(0)),
      at(5),
      &caller,
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(snapshot.browser_apps.len(), 1);
    assert_eq!(snapshot.browser_apps[0].identifier, identifier);
    assert!(snapshot.browser_title_apps.is_empty());
  }

  #[test]
  fn consented_browsers_remain_disclosed_on_days_without_observations() {
    let mut manager = recording_manager();
    manager
      .set_browser_title_capture("com.google.chrome", "Google Chrome", true, at(0))
      .unwrap();
    let caller = ActivityCaller::for_account_test(1, "fixture");
    let snapshot = manager.day_snapshot(
      local_date(at(0)),
      at(5),
      &caller,
      0,
      ActivityDetailsAccess::Ready,
    );
    assert!(snapshot.segments.is_empty());
    assert_eq!(snapshot.browser_apps.len(), 1);
    assert_eq!(
      snapshot.browser_apps[0].identifier,
      snapshot.browser_title_apps[0].identifier
    );
  }

  #[test]
  fn browsers_with_a_saved_choice_remain_disclosed_on_days_without_observations() {
    let mut manager = recording_manager();
    manager
      .set_app_detail_capture(
        "com.google.chrome",
        "Google Chrome",
        ActivityAppDetailCapture::AppNameOnly,
        at(0),
      )
      .unwrap();
    manager
      .exclude_app(
        "com.apple.safari",
        "Safari",
        ActivityHistoryDisposition::Keep,
      )
      .unwrap();
    manager
      .set_app_detail_capture(
        "com.microsoft.word",
        "Microsoft Word",
        ActivityAppDetailCapture::AppNameOnly,
        at(0),
      )
      .unwrap();
    let caller = ActivityCaller::for_account_test(1, "fixture");
    let snapshot = manager.day_snapshot(
      local_date(at(0)),
      at(5),
      &caller,
      0,
      ActivityDetailsAccess::Ready,
    );
    assert!(snapshot.segments.is_empty());
    let browsers = snapshot
      .browser_apps
      .iter()
      .map(|app| app.identifier.as_str())
      .collect::<Vec<_>>();
    assert_eq!(browsers, ["com.apple.safari", "com.google.chrome"]);
  }

  #[test]
  fn browser_details_and_tray_labels_require_separate_consent_and_never_include_private_windows()
   {
    let identifier = "com.google.chrome";
    for capture in [false, true] {
      for browser_consent in [false, true] {
        for app_name_only in [false, true] {
          for private in [false, true] {
            let mut manager = recording_manager();
            manager.set_capture_details(capture, at(0)).unwrap();
            manager
              .set_browser_title_capture(
                identifier,
                "Google Chrome",
                browser_consent,
                at(0),
              )
              .unwrap();
            if app_name_only {
              manager
                .set_app_detail_capture(
                  identifier,
                  "Google Chrome",
                  ActivityAppDetailCapture::AppNameOnly,
                  at(0),
                )
                .unwrap();
            }
            for second in [0, 5] {
              manager.observe(
                at(second),
                Observation::Active {
                  identifier: identifier.into(),
                  name: "Google Chrome".into(),
                  window_title: Some(
                    if private {
                      "Example — Incognito"
                    } else {
                      "Public title"
                    }
                    .into(),
                  ),
                  document: Some("/private/draft.docx".into()),
                  browser_host: Some("portal.invalid".into()),
                  // Ingestion must independently reject a recognized marker,
                  // even when a producer incorrectly reports ordinary privacy.
                  privacy: CapturedWindowPrivacy::Ordinary,
                  window: None,
                  read: DetailsRead::Answered,
                },
              );
            }
            let details = capture && browser_consent && !app_name_only && !private;
            let open = manager.open.as_ref().unwrap();
            assert_eq!(open.segment.window_title.is_some(), details);
            assert_eq!(open.segment.document.is_some(), details);
            assert_eq!(open.segment.browser_host.is_some(), details);
            let tray = manager.tray_snapshot(at(5)).unwrap();
            assert_eq!(tray.now.as_deref(), details.then_some("draft.docx"));
            assert_eq!(tray.total_ms, 5000);
          }
        }
      }
    }
  }

  #[test]
  fn scoped_exclusions_preserve_old_segments_and_preview_only_available_titles() {
    let mut manager = recording_manager();
    let app = AppExclusion::new("outlook.exe", "Microsoft Outlook").unwrap();
    let rule = ScopedExclusion::new(&app, "OSOBNI").unwrap();
    let sample = |identifier: &str, title: Option<&str>, privacy| Observation::Active {
      identifier: identifier.into(),
      name: identifier.into(),
      window_title: title.map(str::to_owned),
      document: None,
      browser_host: None,
      privacy,
      window: None,
      read: DetailsRead::Answered,
    };
    let ordinary = CapturedWindowPrivacy::Ordinary;
    for (time, identifier, title) in [
      (0, "outlook.exe", "Osobní – Pošta"),
      (5, "outlook.exe", "Osobní – Pošta"),
      (10, "outlook.exe", "Osobní – Kalendář"),
      (15, "outlook.exe", "Osobní – Kalendář"),
      (20, "winword.exe", "Osobní – příloha"),
      (25, "winword.exe", "Osobní – příloha"),
    ] {
      manager.observe(at(time), sample(identifier, Some(title), ordinary));
    }
    let day = local_date(at(0));
    assert_eq!(manager.scoped_exclusion_preview(day, &rule), Ok(2));

    let generation = manager.observation_generation;
    manager
      .set_scoped_exclusion(rule.clone(), true, at(25))
      .unwrap();
    assert!(!manager.accepts_observation(generation, true));
    let same_rule = ScopedExclusion::new(&app, "osobní").unwrap();
    manager
      .set_scoped_exclusion(same_rule, true, at(25))
      .unwrap();
    assert_eq!(
      manager.settings.scoped_exclusions.as_slice(),
      std::slice::from_ref(&rule),
    );

    for time in [30, 35] {
      manager.observe(
        at(time),
        sample("outlook.exe", None, CapturedWindowPrivacy::ScopedExclusion),
      );
    }
    assert_eq!(manager.scoped_exclusion_preview(day, &rule), Ok(2));
    let (day_segments, _) = manager.day_segments(day);
    let hidden = day_segments.last().unwrap();
    assert_eq!(hidden.app_identifier, "outlook.exe");
    assert_eq!((hidden.end - hidden.start).num_seconds(), 5);
    assert!(hidden.window_title.is_none());
    manager
      .set_app_detail_capture(
        &app.identifier,
        &app.name,
        ActivityAppDetailCapture::AppNameOnly,
        at(35),
      )
      .unwrap();
    assert_eq!(manager.scoped_exclusion_preview(day, &rule), Ok(0));
    assert!(manager.day_segments(day).0[0].window_title.is_some());
  }

  #[test]
  fn scoped_exclusions_cannot_override_recording_nothing() {
    let mut manager = recording_manager();
    let app = AppExclusion::new("outlook.exe", "Microsoft Outlook").unwrap();
    manager
      .set_scoped_exclusion(ScopedExclusion::new(&app, "Osobní").unwrap(), true, at(0))
      .unwrap();
    manager
      .exclude_app(&app.identifier, &app.name, ActivityHistoryDisposition::Keep)
      .unwrap();
    for time in [0, 5] {
      let observation = Observation::Active {
        identifier: app.identifier.clone(),
        name: app.name.clone(),
        window_title: None,
        document: None,
        browser_host: None,
        privacy: CapturedWindowPrivacy::ScopedExclusion,
        window: None,
        read: DetailsRead::Answered,
      };
      manager.observe(at(time), observation);
    }
    assert!(manager.day_segments(local_date(at(0))).0.is_empty());
    assert!(manager.open.is_none());
  }

  #[test]
  fn browser_preferences_stop_pending_captures_and_reject_non_browser_accounts() {
    let mut manager = recording_manager();
    assert_eq!(
      manager
        .set_browser_title_capture("word", "Word", true, at(0))
        .unwrap_err(),
      "activity application is not a browser"
    );
    manager.set_capture_details(true, at(0)).unwrap();
    let generation = manager.observation_generation;
    manager
      .set_browser_title_capture("com.google.Chrome", "Chrome", true, at(0))
      .unwrap();
    assert!(!manager.accepts_observation(generation, true));
    assert_eq!(
      manager.settings.browser_title_apps[0].identifier,
      "com.google.chrome"
    );
    manager.observe(at(0), active_details("com.google.chrome"));
    manager.observe(at(5), active_details("com.google.chrome"));
    let generation = manager.observation_generation;
    manager
      .set_browser_title_capture("com.google.chrome", "Chrome", false, at(5))
      .unwrap();
    assert!(!manager.accepts_observation(generation, true));
    assert!(manager.open.is_none());
    assert!(manager.settings.browser_title_apps.is_empty());
    assert!(
      manager
        .days
        .values()
        .flatten()
        .next()
        .unwrap()
        .window_title
        .is_some()
    );
  }

  #[test]
  fn tray_counts_overlapping_recordings_once() {
    let mut manager = recording_manager();
    manager.observe(at(0), active("word"));
    manager.observe(at(5), active("word"));
    let date = local_date(at(0));
    let mut samples = manager.day_segments(date).0;
    let mut later = samples[0].clone();
    later.start = at(3);
    later.end = at(8);
    samples.insert(0, later);
    manager.open = None;
    manager.days.insert(date, samples);
    assert_eq!(manager.tray_snapshot(at(8)).unwrap().total_ms, 8000);
  }

  #[test]
  fn tray_projection_uses_only_a_document_basename_or_approved_app_name() {
    let mut manager = recording_manager();
    manager.observe(at(0), active("word"));
    manager.observe(at(5), active("word"));
    let tray = manager.tray_snapshot(at(5)).unwrap();
    assert_eq!(tray.now.as_deref(), Some("WORD"));
    assert_eq!(tray.total_ms, 5000);
    manager.set_capture_details(true, at(5)).unwrap();
    for (path, now) in [
      ("/private/folder/draft.docx", "draft.docx"),
      ("C:\\private\\folder\\draft.docx", "draft.docx"),
      ("/Users/someone", "Word"),
    ] {
      let mut path_manager = recording_manager();
      path_manager.set_capture_details(true, at(0)).unwrap();
      for second in [0, 5] {
        path_manager.observe(
          at(second),
          Observation::Active {
            identifier: "word".into(),
            name: "Word".into(),
            window_title: Some("A full sensitive caption".into()),
            document: Some(path.into()),
            browser_host: None,
            privacy: CapturedWindowPrivacy::Ordinary,
            window: None,
            read: DetailsRead::Answered,
          },
        );
      }
      let tray = path_manager.tray_snapshot(at(5)).unwrap();
      assert_eq!(tray.now.as_deref(), Some(now));
    }
    manager
      .set_app_detail_capture(
        "word",
        "Word",
        ActivityAppDetailCapture::AppNameOnly,
        at(20),
      )
      .unwrap();
    manager.observe(at(20), active_details("word"));
    assert!(manager.tray_snapshot(at(20)).unwrap().now.is_none());
    manager
      .set_recording_status(ActivityRecordingStatus::Paused, at(20))
      .unwrap();
    let tray = manager.tray_snapshot(at(20)).unwrap();
    assert_eq!(tray.status, ActivityRecordingStatus::Paused);
    assert!(tray.now.is_none());
  }

  #[test]
  fn private_marker_transitions_split_live_state_and_hide_tray_now() {
    let mut manager = recording_manager();
    manager.set_capture_details(true, at(0)).unwrap();
    manager
      .set_browser_title_capture("com.google.chrome", "Chrome", true, at(0))
      .unwrap();
    for second in [0, 5] {
      manager.observe(at(second), active("com.google.chrome"));
    }
    assert!(manager.tray_snapshot(at(5)).unwrap().now.is_some());
    manager.observe(
      at(10),
      Observation::Active {
        identifier: "com.google.chrome".into(),
        name: "Chrome".into(),
        window_title: None,
        document: None,
        browser_host: None,
        privacy: CapturedWindowPrivacy::Private,
        window: None,
        read: DetailsRead::Answered,
      },
    );
    assert_eq!(manager.open.as_ref().unwrap().segment.start, at(10));
    assert_eq!(
      manager.open.as_ref().unwrap().privacy,
      CapturedWindowPrivacy::Private
    );
    assert!(manager.tray_snapshot(at(10)).unwrap().now.is_none());
    manager.observe(at(15), active("com.google.chrome"));
    assert_eq!(manager.open.as_ref().unwrap().segment.start, at(15));
    assert!(manager.tray_snapshot(at(15)).unwrap().now.is_some());
  }

  struct TimedPauseFixture {
    root: PathBuf,
    binding: (u64, String),
    store: ActivityStore,
  }

  impl TimedPauseFixture {
    fn new() -> Self {
      let root = std::env::temp_dir().join(format!(
        "stella-activity-timed-pause-{}",
        uuid::Uuid::new_v4()
      ));
      Self {
        store: ActivityStore::new([2; 32], root.join("timeline")),
        root,
        binding: (1, "a".repeat(64)),
      }
    }

    fn records(&self) -> CaptureRecords {
      CaptureRecords::at(self.root.join("capture"))
    }

    fn open(&self, now: DateTime<Utc>) -> ActivityManager {
      let mut manager = ActivityManager::new();
      manager
        .select_pause_account(self.binding.1.clone(), || Some(self.records()))
        .unwrap();
      manager.install_account(
        self.binding.clone(),
        ActivityPersistence::Encrypted(self.store.clone()),
        self
          .store
          .load_settings_checked()
          .unwrap()
          .unwrap_or_default(),
        now,
      );
      manager
    }

    fn pause(&self) -> ActivityManager {
      let mut manager = self.open(at(0));
      manager
        .set_recording_status(ActivityRecordingStatus::Recording, at(0))
        .unwrap();
      manager
        .set_recording_choice(
          ActivityRecordingStatus::Paused,
          Some(PauseDuration::Fifteen),
          at(0),
        )
        .unwrap();
      assert!(!manager.is_recording());
      manager
    }
  }

  impl Drop for TimedPauseFixture {
    fn drop(&mut self) {
      drop(std::fs::remove_dir_all(&self.root));
    }
  }

  #[test]
  fn watchdog_disarms_through_a_timed_pause_and_rearms_when_it_expires() {
    let fixture = TimedPauseFixture::new();
    let mut manager = fixture.open(at(0));
    let health = manager.sampler_health();
    manager
      .set_recording_status(ActivityRecordingStatus::Recording, at(0))
      .unwrap();
    let before_pause = health.recording_revision(&fixture.binding).unwrap();

    manager
      .set_recording_choice(
        ActivityRecordingStatus::Paused,
        Some(PauseDuration::Fifteen),
        at(0),
      )
      .unwrap();
    for seconds in (15..900).step_by(15) {
      assert!(!manager.reconcile_pause(at(seconds), Ok(&fixture.binding)));
      assert_eq!(health.recording_revision(&fixture.binding), None);
    }

    assert!(manager.reconcile_pause(at(900), Ok(&fixture.binding)));
    let after_pause = health.recording_revision(&fixture.binding).unwrap();
    assert_ne!(before_pause, after_pause);
    assert!(manager.is_recording());
  }

  #[test]
  fn timed_pause_resumes_at_the_wall_deadline_or_at_the_first_check_after_sleep() {
    for wake in [900, 1_800] {
      let fixture = TimedPauseFixture::new();
      let mut manager = fixture.pause();
      assert_eq!(
        manager.tray_snapshot(at(0)).unwrap().pause,
        Some(Pause::Timed { resume_at: at(900) })
      );
      assert!(!manager.reconcile_pause(at(899), Ok(&fixture.binding)));
      // A backward adjustment extends the wall-clock wait, even if the
      // earlier check was already one second from the deadline.
      assert!(!manager.reconcile_pause(at(-600), Ok(&fixture.binding)));
      assert_eq!(manager.recording_status(), ActivityRecordingStatus::Paused);
      assert!(manager.reconcile_pause(at(wake), Ok(&fixture.binding)));
      assert!(manager.is_recording());
      assert_eq!(manager.recording_pause(), None);
      assert!(fixture.open(at(wake + 5)).is_recording());
    }
  }

  #[test]
  fn timed_pause_reconciles_after_relaunch_without_restarting_its_countdown() {
    let fixture = TimedPauseFixture::new();
    drop(fixture.pause());
    let mut before_deadline = fixture.open(at(300));
    assert_eq!(
      before_deadline.recording_pause(),
      Some(Pause::Timed { resume_at: at(900) })
    );
    assert!(!before_deadline.reconcile_pause(at(300), Ok(&fixture.binding)));
    drop(before_deadline);
    let mut after_deadline = fixture.open(at(1200));
    assert!(!after_deadline.is_recording());
    assert!(after_deadline.reconcile_pause(at(1200), Ok(&fixture.binding)));
    assert!(after_deadline.is_recording());
  }

  #[test]
  fn timed_pause_cannot_resume_after_an_expired_policy_stop_or_unavailable_store() {
    use crate::activity_capture::StopReason;
    for reason in [
      StopReason::BlockedByPolicy,
      StopReason::KeychainNotAnswering,
    ] {
      let fixture = TimedPauseFixture::new();
      let mut manager = fixture.pause();
      if reason == StopReason::BlockedByPolicy {
        assert!(manager.reconcile_pause(at(900), Err(reason)));
      } else {
        manager.install_account(
          fixture.binding.clone(),
          ActivityPersistence::KeychainNotAnswering,
          ActivitySettings::default(),
          at(900),
        );
        assert!(manager.reconcile_pause(at(900), Ok(&fixture.binding)));
      }
      drop(manager);
      let mut recovered = fixture.open(at(901));
      assert_eq!(recovered.recording_pause(), Some(Pause::Manual { reason }));
      assert!(!recovered.reconcile_pause(at(1000), Ok(&fixture.binding)));
      assert_eq!(
        recovered.recording_status(),
        ActivityRecordingStatus::Paused
      );
    }
  }

  #[test]
  fn timed_pause_is_cancelled_on_sign_out_and_cannot_follow_another_account() {
    use crate::activity_capture::StopReason;
    let fixture = TimedPauseFixture::new();
    let mut manager = fixture.pause();
    manager.cancel_pause_on_unlink(Some(fixture.binding.1.clone()), || {
      Some(fixture.records())
    });
    manager.unload_account(at(100)).unwrap();
    assert!(!manager.is_recording());
    let other = (2, "b".repeat(64));
    manager.install_account(
      other.clone(),
      ActivityPersistence::MemoryOnly,
      ActivitySettings::default(),
      at(900),
    );
    assert!(!manager.reconcile_pause(at(900), Ok(&other)));
    assert_eq!(manager.recording_status(), ActivityRecordingStatus::Off);
    assert_eq!(manager.recording_pause(), None);
    let mut relinked = fixture.open(at(1800));
    assert_eq!(
      relinked.recording_pause(),
      Some(Pause::Manual {
        reason: StopReason::SignedOut
      })
    );
    assert!(!relinked.reconcile_pause(at(1800), Ok(&fixture.binding)));
    assert!(!relinked.is_recording());
  }

  #[test]
  fn timed_pause_cancellation_survives_unavailable_records_during_an_account_switch() {
    for cached in [false, true] {
      let fixture = TimedPauseFixture::new();
      let mut manager = fixture.pause();
      if !cached {
        // The account linked before the recorder could load its pause file.
        manager = ActivityManager::new();
      }
      let record = fixture.records().pause_record_path(&fixture.binding.1);
      let backup = record.with_extension("backup");
      std::fs::rename(&record, &backup).unwrap();
      std::fs::create_dir(&record).unwrap();
      manager.cancel_pause_on_unlink(Some(fixture.binding.1.clone()), || {
        Some(fixture.records())
      });
      manager.unload_account(at(100)).unwrap();

      std::fs::remove_dir(&record).unwrap();
      std::fs::rename(&backup, &record).unwrap();
      let other = "b".repeat(64);
      manager
        .select_pause_account(other, || Some(fixture.records()))
        .unwrap();
      assert_eq!(
        fixture.records().load_pause(&fixture.binding.1).unwrap(),
        Some(Pause::Timed { resume_at: at(900) }),
      );

      manager
        .select_pause_account(fixture.binding.1.clone(), || Some(fixture.records()))
        .unwrap();
      manager.install_account(
        (3, fixture.binding.1.clone()),
        ActivityPersistence::Encrypted(fixture.store.clone()),
        fixture.store.load_settings_checked().unwrap().unwrap(),
        at(1800),
      );
      assert!(!manager.reconcile_pause(at(1800), Ok(&(3, fixture.binding.1.clone()))));
      assert!(!manager.is_recording());
      assert_eq!(
        fixture.open(at(1800)).recording_pause(),
        Some(Pause::Manual {
          reason: StopReason::SignedOut
        }),
      );
    }
  }

  #[test]
  fn timed_pause_is_replaced_by_a_new_timed_pause_or_manual_choice() {
    for choice in [
      ActivityRecordingStatus::Paused,
      ActivityRecordingStatus::Recording,
    ] {
      let fixture = TimedPauseFixture::new();
      let mut manager = fixture.pause();
      manager
        .set_recording_choice(
          ActivityRecordingStatus::Paused,
          Some(PauseDuration::Sixty),
          at(100),
        )
        .unwrap();
      assert!(!manager.reconcile_pause(at(900), Ok(&fixture.binding)));
      assert_eq!(
        manager.recording_pause(),
        Some(Pause::Timed {
          resume_at: at(3700)
        })
      );
      manager
        .set_recording_choice(choice, None, at(1000))
        .unwrap();
      let mut reopened = fixture.open(at(4000));
      assert!(!reopened.reconcile_pause(at(4000), Ok(&fixture.binding)));
      assert_eq!(reopened.recording_status(), choice);
      assert_eq!(reopened.recording_pause(), None);
    }
  }

  #[test]
  fn timed_pause_cannot_grant_first_start_consent_or_resume_for_a_stale_binding() {
    let fixture = TimedPauseFixture::new();
    let mut manager = fixture.open(at(0));
    assert!(
      manager
        .set_recording_choice(
          ActivityRecordingStatus::Paused,
          Some(PauseDuration::Fifteen),
          at(0),
        )
        .is_err()
    );
    assert!(
      manager
        .set_recording_choice(ActivityRecordingStatus::Paused, None, at(0))
        .is_err()
    );
    assert_eq!(manager.recording_status(), ActivityRecordingStatus::Off);
    let mut paused = fixture.pause();
    let stale = (2, fixture.binding.1.clone());
    assert!(paused.reconcile_pause(at(900), Ok(&stale)));
    assert!(!paused.is_recording());
    assert!(!paused.reconcile_pause(at(901), Ok(&fixture.binding)));
    assert_eq!(paused.recording_status(), ActivityRecordingStatus::Paused);
  }

  #[test]
  fn timed_pause_consumes_its_deadline_even_if_the_recording_choice_cannot_be_saved() {
    let fixture = TimedPauseFixture::new();
    let mut manager = fixture.pause();
    let settings = fixture.store.root().join("settings.json.enc");
    let backup = settings.with_extension("backup");
    std::fs::rename(&settings, &backup).unwrap();
    std::fs::create_dir(&settings).unwrap();
    assert!(manager.reconcile_pause(at(900), Ok(&fixture.binding)));
    assert!(!manager.is_recording());
    std::fs::remove_dir(&settings).unwrap();
    std::fs::rename(&backup, &settings).unwrap();
    let mut recovered = fixture.open(at(1800));
    assert_eq!(
      recovered.recording_pause(),
      Some(Pause::Manual {
        reason: crate::activity_capture::StopReason::StoreUnreadable,
      })
    );
    assert!(!recovered.reconcile_pause(at(1800), Ok(&fixture.binding)));
    assert!(!recovered.is_recording());
  }

  #[test]
  fn tray_actions_preserve_off_consent_and_require_current_account_binding() {
    let mut manager = ActivityManager::new();
    let namespace = "a".repeat(64);
    manager.install_account(
      (1, namespace.clone()),
      ActivityPersistence::MemoryOnly,
      ActivitySettings::default(),
      at(0),
    );
    assert!(
      manager
        .require_account_binding(&(1, namespace.clone()))
        .is_ok()
    );
    assert!(
      manager
        .require_account_binding(&(2, namespace.clone()))
        .is_err()
    );
    assert!(
      manager
        .require_account_binding(&(1, "b".repeat(64)))
        .is_err()
    );
    for target in [
      ActivityRecordingStatus::Recording,
      ActivityRecordingStatus::Paused,
    ] {
      assert_eq!(
        manager
          .set_recording_from_tray(target, None, at(0))
          .unwrap_err(),
        "activity recording has not started"
      );
      assert_eq!(
        manager.settings.recording_status,
        ActivityRecordingStatus::Off
      );
    }
    manager
      .set_recording_status(ActivityRecordingStatus::Recording, at(0))
      .unwrap();
    manager
      .set_recording_from_tray(ActivityRecordingStatus::Paused, None, at(0))
      .unwrap();
    assert_eq!(
      manager.settings.recording_status,
      ActivityRecordingStatus::Paused
    );
    manager
      .set_recording_from_tray(ActivityRecordingStatus::Recording, None, at(0))
      .unwrap();
    assert_eq!(
      manager.settings.recording_status,
      ActivityRecordingStatus::Recording
    );
    let generation = manager.observation_generation;
    manager
      .set_recording_from_tray(ActivityRecordingStatus::Recording, None, at(0))
      .unwrap();
    assert_eq!(manager.observation_generation, generation);
  }

  #[test]
  fn unreadable_day_has_no_tray_projection() {
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::DeletionOnly(
        std::env::temp_dir().join(uuid::Uuid::new_v4().to_string()),
      ),
      ActivitySettings::default(),
      at(0),
    );
    assert!(manager.tray_snapshot(at(0)).is_none());
  }

  #[test]
  fn detail_metadata_is_bounded_and_sanitized_before_storage() {
    let mut manager = recording_manager();
    manager.set_capture_details(true, at(0)).unwrap();
    let raw = format!("\n{}\u{0000}\r", "é".repeat(400));
    for second in [0, 5] {
      manager.observe(
        at(second),
        Observation::Active {
          identifier: "word".into(),
          name: "Word".into(),
          window_title: Some(raw.clone()),
          document: Some(raw.clone()),
          browser_host: None,
          privacy: CapturedWindowPrivacy::Ordinary,
          window: None,
          read: DetailsRead::Answered,
        },
      );
    }
    manager.stop(at(5)).unwrap();
    let recorded = manager.days.values().flatten().next().unwrap();
    for value in [&recorded.window_title, &recorded.document] {
      let value = value.as_deref().unwrap();
      assert_eq!(value.len(), MAX_DETAIL_BYTES);
      assert!(value.chars().all(|character| !character.is_control()));
      assert_eq!(value, "é".repeat(MAX_DETAIL_BYTES / 2));
    }
  }

  #[test]
  fn accounts_isolate_history_and_consent_after_unlink_and_restart() {
    for restart in [false, true] {
      for enabled_b in [false, true] {
        let root = std::env::temp_dir()
          .join(format!("stella-activity-accounts-{}", uuid::Uuid::new_v4()));
        let store_a = ActivityStore::new([1; 32], root.join("a"));
        let store_b = ActivityStore::new([2; 32], root.join("b"));
        let mut manager = ActivityManager::new();
        manager.install_account(
          (1, "a".into()),
          ActivityPersistence::Encrypted(store_a.clone()),
          ActivitySettings::default(),
          at(0),
        );
        manager
          .set_recording_status(ActivityRecordingStatus::Recording, at(0))
          .unwrap();
        manager.observe(at(0), active("private-a"));
        manager.observe(at(5), active("private-a"));
        let caller_a = ActivityCaller::for_account_test(1, "a");
        assert!(manager.require_caller(&caller_a).is_ok());
        let marker = ActivityDraftedEntry {
          start: at(0).to_rfc3339(),
          end: at(5).to_rfc3339(),
          entry_id: "entry-a".into(),
        };
        manager
          .record_drafted(local_date(at(0)), marker.clone())
          .unwrap();
        manager.unload_account(at(5)).unwrap();
        assert!(!manager.is_initialized());
        assert!(!manager.is_recording());
        assert!(manager.days.is_empty());
        assert!(manager.require_caller(&caller_a).is_err());
        assert_eq!(store_a.load_day(local_date(at(0))).unwrap().len(), 1);
        if restart {
          manager = ActivityManager::new();
        }
        if enabled_b {
          let settings_b = store_b.load_settings_checked().unwrap().unwrap_or_default();
          manager.install_account(
            (2, "b".into()),
            ActivityPersistence::Encrypted(store_b),
            settings_b,
            at(0),
          );
          let caller_b = ActivityCaller::for_account_test(2, "b");
          assert!(manager.require_caller(&caller_b).is_ok());
          assert!(!manager.is_recording());
          assert_eq!(
            manager.settings.recording_status,
            ActivityRecordingStatus::Off
          );
          assert!(
            manager
              .day_snapshot(
                local_date(at(0)),
                at(5),
                &caller_b,
                0,
                ActivityDetailsAccess::Disabled
              )
              .segments
              .is_empty()
          );
          assert!(
            manager
              .drafted_for_day(local_date(at(0)))
              .unwrap()
              .is_empty()
          );
          assert!(manager.require_caller(&caller_a).is_err());
        } else {
          assert!(manager.namespace.is_none());
          assert!(manager.days.is_empty());
          assert!(!manager.is_recording());
        }
        // A's history and consent persist only in A's encrypted namespace.
        let settings_a = store_a.load_settings_checked().unwrap().unwrap();
        assert_eq!(
          settings_a.recording_status,
          ActivityRecordingStatus::Recording
        );
        manager.install_account(
          (3, "a".into()),
          ActivityPersistence::Encrypted(store_a),
          settings_a,
          at(0),
        );
        assert!(manager.is_recording());
        assert!(manager.require_caller(&caller_a).is_err());
        let new_caller_a = ActivityCaller::for_account_test(3, "a");
        assert_eq!(
          manager
            .day_snapshot(
              local_date(at(0)),
              at(5),
              &new_caller_a,
              0,
              ActivityDetailsAccess::Disabled
            )
            .segments
            .len(),
          1
        );
        assert_eq!(
          manager.drafted_for_day(local_date(at(0))).unwrap(),
          vec![marker]
        );
        std::fs::remove_dir_all(root).unwrap();
      }
    }
  }

  #[test]
  fn memory_only_draft_markers_are_unloaded_with_the_linked_account() {
    let mut manager = ActivityManager::new();
    manager.install_account(
      (1, "a".into()),
      ActivityPersistence::MemoryOnly,
      ActivitySettings::default(),
      at(0),
    );
    let day = local_date(at(0));
    manager
      .record_drafted(
        day,
        ActivityDraftedEntry {
          start: at(0).to_rfc3339(),
          end: at(5).to_rfc3339(),
          entry_id: "entry-a".into(),
        },
      )
      .unwrap();
    assert_eq!(manager.drafted_for_day(day).unwrap().len(), 1);
    manager.unload_account(at(5)).unwrap();
    manager.install_account(
      (2, "b".into()),
      ActivityPersistence::MemoryOnly,
      ActivitySettings::default(),
      at(0),
    );
    assert!(manager.drafted_for_day(day).unwrap().is_empty());
  }

  #[test]
  fn consecutive_samples_merge_and_a_switch_starts_a_segment() {
    let mut manager = recording_manager();
    for second in [0, 5, 10] {
      manager.observe(at(second), active("word"));
    }
    manager.observe(at(15), active("mail"));
    manager.observe(at(20), active("mail"));
    manager.observe(at(25), Observation::Unattributed);

    assert_eq!(
      segments(&manager),
      [("word".into(), 0, 15), ("mail".into(), 15, 25)]
    );
    assert!(manager.open.is_none());
  }

  /// Word in front, its window `window` of process 7, as one sample read it:
  /// `title` when it answered, nothing when the read failed.
  fn word_read(window: Option<usize>, title: Option<&str>) -> Observation {
    Observation::Active {
      identifier: "word".into(),
      name: "WORD".into(),
      window_title: title.map(str::to_string),
      document: title.map(|title| format!("/matters/{title}.docx")),
      browser_host: None,
      privacy: CapturedWindowPrivacy::Ordinary,
      window: window.map(|window| FrontWindow::new(7, window)),
      read: if title.is_some() {
        DetailsRead::Answered
      } else {
        DetailsRead::Failed
      },
    }
  }

  fn titled_segments(
    manager: &ActivityManager,
  ) -> Vec<(Option<String>, Option<String>, i64, i64)> {
    manager
      .days
      .values()
      .flatten()
      .map(|segment| {
        (
          segment.window_title.clone(),
          segment.document.clone(),
          (segment.start - at(0)).num_seconds(),
          (segment.end - at(0)).num_seconds(),
        )
      })
      .collect()
  }

  #[test]
  fn a_window_that_does_not_answer_keeps_its_segment_and_document() {
    let mut manager = recording_manager();
    manager.observe(at(0), word_read(Some(1), Some("Lease")));
    // Saving keeps Word from answering for two samples.
    manager.observe(at(5), word_read(Some(1), None));
    manager.observe(at(10), word_read(Some(1), None));
    manager.observe(at(15), word_read(Some(1), Some("Lease")));
    manager.observe(at(20), Observation::Unattributed);

    assert_eq!(
      titled_segments(&manager),
      [(
        Some("Lease".into()),
        Some("/matters/Lease.docx".into()),
        0,
        20
      )]
    );
  }

  #[test]
  fn a_title_never_moves_to_another_or_an_unknown_window() {
    for failed in [word_read(Some(2), None), word_read(None, None)] {
      let mut manager = recording_manager();
      manager.observe(at(0), word_read(Some(1), Some("Lease")));
      manager.observe(at(5), word_read(Some(1), Some("Lease")));
      manager.observe(at(10), failed);
      manager.observe(at(15), Observation::Unattributed);

      assert_eq!(
        titled_segments(&manager),
        [
          (
            Some("Lease".into()),
            Some("/matters/Lease.docx".into()),
            0,
            10
          ),
          (None, None, 10, 15),
        ]
      );
    }
  }

  #[test]
  fn a_failed_read_carries_nothing_to_another_app() {
    let mut manager = recording_manager();
    manager.observe(at(0), word_read(Some(1), Some("Lease")));
    manager.observe(at(5), word_read(Some(1), Some("Lease")));
    // Another app whose window happens to carry the same number.
    manager.observe(
      at(10),
      Observation::Active {
        identifier: "mail".into(),
        name: "MAIL".into(),
        window_title: None,
        document: None,
        browser_host: None,
        privacy: CapturedWindowPrivacy::Ordinary,
        window: Some(FrontWindow::new(7, 1)),
        read: DetailsRead::Failed,
      },
    );
    manager.observe(at(15), Observation::Unattributed);

    let segments = titled_segments(&manager);
    assert_eq!(segments[1], (None, None, 10, 15));
    assert_eq!(
      manager
        .days
        .values()
        .flatten()
        .nth(1)
        .unwrap()
        .app_identifier,
      "mail"
    );
  }

  #[test]
  fn a_private_window_that_does_not_answer_stays_private() {
    let private = |read: DetailsRead| Observation::Active {
      identifier: "com.google.chrome".into(),
      name: "Chrome".into(),
      window_title: None,
      document: None,
      browser_host: None,
      privacy: if read == DetailsRead::Answered {
        CapturedWindowPrivacy::Private
      } else {
        CapturedWindowPrivacy::Ordinary
      },
      window: Some(FrontWindow::new(9, 4)),
      read,
    };
    let mut manager = recording_manager();
    manager.observe(at(0), private(DetailsRead::Answered));
    manager.observe(at(5), private(DetailsRead::Failed));
    manager.observe(at(10), private(DetailsRead::Answered));

    let open = manager.open.as_ref().unwrap();
    assert_eq!(open.privacy, CapturedWindowPrivacy::Private);
    assert_eq!(open.segment.start, at(0));
    assert!(manager.days.values().flatten().next().is_none());
  }

  #[test]
  fn a_passing_shell_window_keeps_the_app_in_use() {
    let mut manager = recording_manager();
    manager.observe(at(0), active("word"));
    manager.observe(at(5), Observation::Passing);
    manager.observe(at(10), active("word"));
    manager.observe(at(15), Observation::Unattributed);

    assert_eq!(segments(&manager), [("word".into(), 0, 15)]);
  }

  /// A working stretch of app switches with continuous input: when each
  /// app came to the front, in milliseconds after `at(0)`, and when the
  /// stretch ends.
  struct SwitchDay {
    switches: Vec<(i64, &'static str)>,
    end: i64,
  }

  impl SwitchDay {
    /// 300 switches among three apps, each staying 2 to 90 seconds, from a
    /// fixed generator so the numbers repeat.
    fn new() -> Self {
      const APPS: [&str; 3] = ["word", "mail", "browser"];
      let mut seed: u64 = 0x5eed;
      let mut next = move |bound: u64| {
        seed = seed
          .wrapping_mul(6_364_136_223_846_793_005)
          .wrapping_add(1_442_695_040_888_963_407);
        i64::try_from((seed >> 33) % bound).unwrap()
      };
      let (mut at_ms, mut app) = (0, 0);
      let mut switches = Vec::new();
      for _ in 0..300 {
        switches.push((at_ms, APPS[app]));
        at_ms += 2_000 + next(88_001);
        app = (app + 1 + usize::try_from(next(2)).unwrap()) % APPS.len();
      }
      Self {
        switches,
        end: at_ms,
      }
    }

    fn app_at(&self, at_ms: i64) -> &'static str {
      let index = self.switches.partition_point(|(start, _)| *start <= at_ms);
      self.switches[index - 1].1
    }

    /// Milliseconds of `[start, end)` that `app` really was in front.
    fn truly_in_front(&self, app: &str, start: i64, end: i64) -> i64 {
      let ends = self
        .switches
        .iter()
        .skip(1)
        .map(|(start, _)| *start)
        .chain([self.end]);
      self
        .switches
        .iter()
        .zip(ends)
        .filter(|((_, truth), _)| *truth == app)
        .map(|((from, _), to)| (end.min(to) - start.max(*from)).max(0))
        .sum()
    }
  }

  /// Milliseconds of `day` the timeline gives to the wrong app or to none,
  /// sampling as the sampler loop does: through the real schedule, told of
  /// each switch as it happens when `switch_events` is set.
  fn misattributed_ms(day: &SwitchDay, switch_events: bool) -> i64 {
    let mut manager = recording_manager();
    // Readings of the sampler's monotonic clock: the stretch starts at zero.
    let instant = |at_ms: i64| Duration::from_millis(u64::try_from(at_ms).unwrap());
    let wall = |at_ms: i64| at(0) + chrono::Duration::milliseconds(at_ms);
    let mut schedule = SampleSchedule::new(Duration::ZERO, SAMPLE_INTERVAL);
    let mut events = day
      .switches
      .iter()
      .map(|(at_ms, _)| *at_ms)
      .filter(|_| switch_events)
      .peekable();
    loop {
      let due = schedule.next_due();
      if let Some(&event) = events.peek()
        && instant(event) < due
      {
        schedule.app_switched(instant(event));
        events.next();
        continue;
      }
      let now = i64::try_from(due.as_millis()).unwrap();
      if now > day.end {
        break;
      }
      if schedule.take_due(due).is_some() {
        manager.observe(wall(now), active(day.app_at(now)));
      }
    }
    manager.stop(wall(day.end)).unwrap();
    let attributed: i64 = manager
      .days
      .values()
      .flatten()
      .map(|segment| {
        day.truly_in_front(
          &segment.app_identifier,
          (segment.start - at(0)).num_milliseconds(),
          (segment.end - at(0)).num_milliseconds(),
        )
      })
      .sum();
    day.end - attributed
  }

  #[test]
  fn switch_events_attribute_a_switch_within_the_settle_delay() {
    let day = SwitchDay::new();
    let switches = i64::try_from(day.switches.len()).unwrap();
    let polled = misattributed_ms(&day, false);
    let event_driven = misattributed_ms(&day, true);
    // Polling alone credits each switch to the previous app until the next
    // poll: about half the interval on average.
    let polled_per_switch = polled / switches;
    assert!(
      (2_000..=3_000).contains(&polled_per_switch),
      "{polled_per_switch} ms per switch"
    );
    // A switch event samples once the front settles. Both ways also lose
    // the stretch's tail after its last sample, under a poll interval in
    // all: a few milliseconds per switch.
    let event_driven_per_switch = event_driven / switches;
    let settle =
      i64::try_from(crate::activity_schedule::SWITCH_SETTLE.as_millis()).unwrap();
    assert!(
      event_driven_per_switch <= settle + 25,
      "{event_driven_per_switch} ms per switch"
    );
    assert!(
      polled >= 8 * event_driven,
      "{polled} ms vs {event_driven} ms"
    );
  }

  #[test]
  fn idle_time_is_not_recorded() {
    let mut manager = recording_manager();
    for second in (0..=400).step_by(5) {
      manager.observe(at(second), active("word"));
    }
    // Five idle minutes reported at 400 s: input stopped at 100 s.
    manager.observe(
      at(405),
      Observation::Idle {
        idle: Duration::from_secs(305),
        display: GapDisplay::StayedOn,
      },
    );

    assert_eq!(segments(&manager), [("word".into(), 0, 100)]);
  }

  #[test]
  fn a_sampling_gap_ends_the_segment_at_the_last_sample() {
    let mut manager = recording_manager();
    manager.observe(at(0), active("word"));
    manager.observe(at(5), active("word"));
    // The machine slept for an hour.
    manager.observe(at(3605), active("word"));
    manager.observe(at(3610), Observation::Unattributed);

    assert_eq!(
      segments(&manager),
      [("word".into(), 0, 5), ("word".into(), 3605, 3610)]
    );
  }

  #[test]
  fn a_single_sample_records_nothing() {
    let mut manager = recording_manager();
    manager.observe(at(0), active("word"));
    manager.observe(
      at(1),
      Observation::Idle {
        idle: Duration::from_secs(600),
        display: GapDisplay::StayedOn,
      },
    );
    assert!(segments(&manager).is_empty());
  }

  #[test]
  fn segments_split_at_local_midnight() {
    let date = NaiveDate::from_ymd_opt(2026, 3, 10).unwrap();
    let midnight = local_midnight(date.succ_opt().unwrap());
    let pieces = split_by_local_day(ActivitySegment {
      app_identifier: "word".into(),
      app_name: "Word".into(),
      window_title: None,
      document: None,
      browser_host: None,
      matter_id: None,
      call: false,
      start: midnight - chrono::Duration::minutes(10),
      end: midnight + chrono::Duration::minutes(5),
    });

    assert_eq!(pieces.len(), 2);
    assert_eq!(pieces[0].0, date);
    assert_eq!(pieces[0].1.end, midnight);
    assert_eq!(pieces[1].0, date.succ_opt().unwrap());
    assert_eq!(pieces[1].1.start, midnight);
    for (piece_date, piece) in &pieces {
      assert_eq!(local_date(piece.start), *piece_date);
    }
  }

  #[test]
  fn excluding_the_open_app_closes_it_and_stops_recording_it() {
    let mut manager = recording_manager();
    manager.observe(at(0), active("word"));
    manager.observe(at(5), active("word"));
    manager
      .exclude_app("WORD", "Word", ActivityHistoryDisposition::Keep)
      .unwrap();

    assert!(manager.is_excluded("word"));
    assert_eq!(segments(&manager), [("word".into(), 0, 5)]);
    assert!(manager.open.is_none());
    manager.remove_exclusion("word").unwrap();
    assert!(!manager.is_excluded("word"));
  }

  #[test]
  fn pausing_closes_the_open_segment() {
    let mut manager = recording_manager();
    manager.observe(at(0), active("word"));
    manager.observe(at(5), active("word"));
    manager
      .set_recording_status(ActivityRecordingStatus::Paused, at(6))
      .unwrap();

    assert!(!manager.is_recording());
    assert_eq!(segments(&manager), [("word".into(), 0, 5)]);
  }

  #[test]
  fn deletion_only_refuses_mutations_until_recovery_state_is_readable() {
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::DeletionOnly(
        std::env::temp_dir()
          .join(format!("stella-activity-missing-{}", uuid::Uuid::new_v4())),
      ),
      ActivitySettings::default(),
      at(0),
    );
    assert!(!manager.is_recording());
    assert!(
      manager
        .set_recording_status(ActivityRecordingStatus::Recording, at(0))
        .is_err()
    );
    assert!(matches!(
      manager.delete_day(local_date(at(0))),
      Err(ActivityDeletionError::Unavailable(_))
    ));
    assert!(matches!(
      manager.delete_all(ActivityDeletionRecovery::Preserve),
      Err(ActivityDeletionError::Unavailable(_))
    ));
    assert!(matches!(
      manager.delete_all(ActivityDeletionRecovery::DiscardMissingKey),
      Err(ActivityDeletionError::Unavailable(_))
    ));
    assert!(matches!(
      manager.delete_all(ActivityDeletionRecovery::DiscardUnreadable),
      Err(ActivityDeletionError::Unavailable(_))
    ));
  }

  #[test]
  fn expired_unreadable_days_do_not_disable_account_recording_or_recovery_scans() {
    let root = std::env::temp_dir().join(format!(
      "stella-expired-unreadable-{}",
      uuid::Uuid::new_v4()
    ));
    let store = ActivityStore::new([9; 32], root.clone());
    let date = local_date(at(0));
    store.save_pending(date, &review_batch()).unwrap();
    std::fs::write(
      root
        .join("days")
        .join(format!("{}.json.enc", format_date(date))),
      b"unreadable ciphertext",
    )
    .unwrap();
    let now = at(0) + chrono::Duration::days(40);
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(store.clone()),
      ActivitySettings::default(),
      now,
    );
    assert_eq!(
      manager.persistence_status(),
      ActivityPersistenceStatus::Encrypted
    );
    assert!(manager.pending_dates().unwrap().is_empty());
    manager
      .set_recording_status(ActivityRecordingStatus::Recording, now)
      .unwrap();
    manager.observe(now, active("word"));
    manager.observe(now + chrono::Duration::seconds(5), active("word"));
    manager.stop(now + chrono::Duration::seconds(5)).unwrap();
    assert_eq!(store.load_day(local_date(now)).unwrap().len(), 1);
    assert!(store.load_day(date).is_err());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn unreadable_file_repair_preserves_unflushed_open_recording_and_readable_pending() {
    let root = std::env::temp_dir()
      .join(format!("stella-open-recovery-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([9; 32], root.clone());
    let settings = recording_manager().settings;
    store.save_settings(&settings).unwrap();
    let current_date = local_date(at(0));
    let pending_date = current_date.checked_sub_days(Days::new(2)).unwrap();
    let mut pending = review_batch();
    pending.ranges[0][0].start = (at(0) - chrono::Duration::days(2)).to_rfc3339();
    pending.ranges[0][0].end = (at(60) - chrono::Duration::days(2)).to_rfc3339();
    store.save_pending(pending_date, &pending).unwrap();
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(store.clone()),
      settings,
      at(0),
    );
    manager.observe(at(0), active("word"));
    manager.observe(at(5), active("word"));
    assert!(manager.open.is_some());
    assert!(store.load_day(current_date).unwrap().is_empty());
    let unreadable_date = current_date.pred_opt().unwrap();
    std::fs::write(
      root
        .join("days")
        .join(format!("{}.json.enc", format_date(unreadable_date))),
      b"unreadable day",
    )
    .unwrap();
    manager
      .repair_unreadable(
        UnreadableRecoveryOptions {
          recovery: ActivityDeletionRecovery::DiscardUnreadable,
          now: at(5),
        },
        || Ok(LocalDataKeyLookup::Found([9; 32])),
      )
      .unwrap();
    assert_eq!(
      manager.persistence_status(),
      ActivityPersistenceStatus::Encrypted
    );
    assert_eq!(manager.tray_snapshot(at(5)).unwrap().total_ms, 5000);
    assert_eq!(store.load_day(current_date).unwrap().len(), 1);
    assert!(store.load_day(unreadable_date).unwrap().is_empty());
    assert_eq!(store.load_pending(pending_date).unwrap(), Some(pending));
    assert_eq!(
      manager.pending_dates().unwrap(),
      BTreeSet::from([pending_date])
    );
    assert_eq!(
      manager.settings.recording_status,
      ActivityRecordingStatus::Recording
    );
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn same_day_unreadable_retry_repair_keeps_known_current_recording() {
    let root = std::env::temp_dir()
      .join(format!("stella-same-day-recovery-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([9; 32], root.clone());
    let settings = recording_manager().settings;
    store.save_settings(&settings).unwrap();
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(store.clone()),
      settings,
      at(0),
    );
    manager.observe(at(0), active("word"));
    manager.observe(at(5), active("word"));
    let date = local_date(at(0));
    manager.reserve_batch(date, review_batch()).unwrap();
    std::fs::write(
      root
        .join("days")
        .join(format!("{}.json.enc", format_date(date))),
      b"unreadable retry",
    )
    .unwrap();
    let snapshot = manager.day_snapshot(
      date,
      at(5),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(snapshot.deletion_status, ActivityDeletionStatus::Unreadable);
    assert_eq!(snapshot.segments.len(), 1);
    manager
      .repair_unreadable(
        UnreadableRecoveryOptions {
          recovery: ActivityDeletionRecovery::DiscardUnreadable,
          now: at(5),
        },
        || Ok(LocalDataKeyLookup::Found([9; 32])),
      )
      .unwrap();
    assert_eq!(manager.tray_snapshot(at(5)).unwrap().total_ms, 5000);
    assert_eq!(store.load_day(date).unwrap().len(), 1);
    assert!(store.load_pending(date).unwrap().is_none());
    assert!(manager.pending_dates().unwrap().is_empty());
    assert_eq!(
      manager.settings.recording_status,
      ActivityRecordingStatus::Recording
    );
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn key_change_during_recovery_preparation_preserves_files_and_cached_recording() {
    let root = std::env::temp_dir()
      .join(format!("stella-key-race-recovery-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([9; 32], root.clone());
    let settings = recording_manager().settings;
    store.save_settings(&settings).unwrap();
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(store.clone()),
      settings,
      at(0),
    );
    manager.observe(at(0), active("word"));
    manager.observe(at(5), active("word"));
    manager.stop(at(5)).unwrap();
    manager.observe(at(5), active("word"));
    manager.observe(at(10), active("word"));
    let date = local_date(at(0));
    let unreadable_date = date.pred_opt().unwrap();
    let unreadable_path = root
      .join("days")
      .join(format!("{}.json.enc", format_date(unreadable_date)));
    std::fs::write(&unreadable_path, b"unreadable day").unwrap();
    let mut keys = [[9; 32], [8; 32]].into_iter();
    assert!(matches!(
      manager.repair_unreadable(
        UnreadableRecoveryOptions {
          recovery: ActivityDeletionRecovery::DiscardUnreadable,
          now: at(10),
        },
        || Ok(LocalDataKeyLookup::Found(keys.next().unwrap()))
      ),
      Err(ActivityDeletionError::Unavailable(_)),
    ));
    assert_eq!(std::fs::read(unreadable_path).unwrap(), b"unreadable day");
    let recorded = store.load_day(date).unwrap();
    assert_eq!(
      recorded
        .iter()
        .map(|segment| (segment.end - segment.start).num_seconds())
        .sum::<i64>(),
      10
    );
    assert_eq!(manager.tray_snapshot(at(10)).unwrap().total_ms, 10000);
    assert_eq!(manager.days.get(&date).unwrap().last().unwrap().end, at(5));
    assert!(manager.open.is_some());
    assert!(store.load_settings_checked().unwrap().is_some());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn failed_settings_reopen_does_not_restore_an_erased_pending_index() {
    let root = std::env::temp_dir()
      .join(format!("stella-recovery-reopen-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([9; 32], root.clone());
    let settings = recording_manager().settings;
    store.save_settings(&settings).unwrap();
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(store.clone()),
      settings,
      at(0),
    );
    manager.observe(at(0), active("word"));
    manager.observe(at(5), active("word"));
    let date = local_date(at(0));
    manager.reserve_batch(date, review_batch()).unwrap();
    std::fs::write(
      root
        .join("days")
        .join(format!("{}.json.enc", format_date(date))),
      b"unreadable retry",
    )
    .unwrap();
    let settings_path = root.join("settings.json.enc");
    let mut lookup_count = 0;
    assert!(matches!(
      manager.repair_unreadable(
        UnreadableRecoveryOptions {
          recovery: ActivityDeletionRecovery::DiscardUnreadable,
          now: at(5),
        },
        || {
          lookup_count += 1;
          if lookup_count == 3 {
            std::fs::remove_file(&settings_path).unwrap();
            std::fs::create_dir(&settings_path).unwrap();
          }
          Ok(LocalDataKeyLookup::Found([9; 32]))
        }
      ),
      Err(ActivityDeletionError::Unavailable(_))
    ));
    assert!(store.load_pending(date).unwrap().is_none());
    assert!(manager.pending_dates().unwrap().is_empty());
    assert!(manager.open.is_some());
    assert_eq!(manager.tray_snapshot(at(5)).unwrap().total_ms, 5000);
    let snapshot = manager.day_snapshot(
      date,
      at(5),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(snapshot.deletion_status, ActivityDeletionStatus::Available);
    assert!(snapshot.pending_batch.is_none());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn retained_unreadable_days_and_changed_keys_offer_confirmed_file_recovery() {
    let root = std::env::temp_dir().join(format!(
      "stella-retained-unreadable-{}",
      uuid::Uuid::new_v4()
    ));
    let store = ActivityStore::new([9; 32], root.clone());
    let date = local_date(at(0));
    let pending = review_batch();
    store.save_pending(date, &pending).unwrap();
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(ActivityStore::new([8; 32], root.clone())),
      ActivitySettings::default(),
      at(0),
    );
    let snapshot = manager.day_snapshot(
      date,
      at(0),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(snapshot.deletion_status, ActivityDeletionStatus::Unreadable);
    assert_eq!(store.load_pending(date).unwrap(), Some(pending));
    std::fs::write(
      root
        .join("days")
        .join(format!("{}.json.enc", format_date(date))),
      b"unreadable ciphertext",
    )
    .unwrap();
    manager.install(
      ActivityPersistence::Encrypted(store),
      ActivitySettings::default(),
      at(0),
    );
    let snapshot = manager.day_snapshot(
      date,
      at(0),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(snapshot.deletion_status, ActivityDeletionStatus::Unreadable);
    ActivityStore::remove(&root).unwrap();
  }

  struct NewerDayFixture {
    root: PathBuf,
    store: ActivityStore,
    primary_path: PathBuf,
    compat_path: PathBuf,
    primary_bytes: Vec<u8>,
  }

  fn newer_day_fixture(
    label: &str,
    date: NaiveDate,
    v1_payload: bool,
  ) -> NewerDayFixture {
    let root = std::env::temp_dir()
      .join(format!("stella-newer-{label}-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([9; 32], root.clone());
    let primary_path = root
      .join("days")
      .join(format!("{}.json.enc", format_date(date)));
    let compat_path = root
      .join("days")
      .join(format!("{}.compat.json.enc", format_date(date)));
    if v1_payload {
      crate::local_store::EncryptedJsonFile::new(
        [9; 32],
        primary_path.clone(),
        "activity",
      )
      .with_associated_data(format!("activity:day:{}", format_date(date)))
      .persist(&serde_json::json!({
        "segments": "future-shape",
        "pendingBatch": { "version": 2, "open": review_batch() },
      }))
      .unwrap();
    } else {
      std::fs::create_dir_all(primary_path.parent().unwrap()).unwrap();
      std::fs::write(&primary_path, br#"{"version":999,"future":"edits"}"#).unwrap();
    }
    let primary_bytes = std::fs::read(&primary_path).unwrap();
    NewerDayFixture {
      root,
      store,
      primary_path,
      compat_path,
      primary_bytes,
    }
  }

  fn recording_settings() -> ActivitySettings {
    ActivitySettings {
      recording_status: ActivityRecordingStatus::Recording,
      retention: ActivityRetention::Week,
      ..ActivitySettings::default()
    }
  }

  #[test]
  fn a_newer_day_keeps_recording_in_sidecar_and_preserves_newer_file_on_erasure() {
    let date = local_date(at(0));
    let f = newer_day_fixture("erasure", date, false);
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(f.store.clone()),
      recording_settings(),
      at(0),
    );
    assert_eq!(
      manager.persistence_status(),
      ActivityPersistenceStatus::Encrypted
    );
    let snapshot = manager.day_snapshot(
      date,
      at(0),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert!(snapshot.newer_format_day.is_some());
    assert!(!snapshot.unreadable);
    assert_eq!(snapshot.deletion_status, ActivityDeletionStatus::Available);
    let settings_snapshot = manager.settings_snapshot(
      date,
      at(0),
      &ActivitySettingsCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(
      settings_snapshot.deletion_status,
      ActivityDeletionStatus::Available
    );
    assert_eq!(
      manager.delete_day(date),
      Ok(ActivityDeletionOutcome::NewerDaysKept)
    );
    assert_eq!(
      manager.delete_all(ActivityDeletionRecovery::Preserve),
      Ok(ActivityDeletionOutcome::NewerDaysKept)
    );
    ActivityStore::remove_unreadable_with_lookup(
      &f.root,
      ActivityDeletionRecovery::DiscardUnreadable,
      || Ok(LocalDataKeyLookup::Found([9; 32])),
    )
    .unwrap();
    assert_eq!(std::fs::read(&f.primary_path).unwrap(), f.primary_bytes);
    ActivityStore::remove(&f.root).unwrap();
  }

  #[test]
  fn newer_format_today_records_through_pause_and_merges_on_upgrade() {
    let today = NaiveDate::from_ymd_opt(2026, 3, 10).unwrap();
    let start = local_day_span(today).0 + chrono::Duration::hours(14);
    let f = newer_day_fixture("pause-upgrade", today, false);

    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(f.store.clone()),
      recording_settings(),
      start,
    );
    assert!(matches!(
      manager.reserve_batch(today, review_batch()),
      Err(BatchReservationError::NotWritable(_))
    ));

    let at_sec = |secs: i64| start + chrono::Duration::seconds(secs);
    manager.observe(at_sec(0), active("word"));
    manager.observe(at_sec(10), active("word"));
    manager.flush(at_sec(10)).unwrap();
    manager
      .set_recording_status(ActivityRecordingStatus::Paused, at_sec(10))
      .unwrap();
    assert!(!manager.is_recording());
    manager
      .set_recording_status(ActivityRecordingStatus::Recording, at_sec(20))
      .unwrap();
    assert!(manager.is_recording());
    assert!(f.compat_path.exists());
    assert_eq!(std::fs::read(&f.primary_path).unwrap(), f.primary_bytes);

    // Primary becomes readable again with an earlier morning segment; next
    // start merges once and removes the sidecar.
    let morning = ActivitySegment {
      app_identifier: "editor".into(),
      app_name: "Editor".into(),
      window_title: None,
      document: None,
      browser_host: None,
      matter_id: None,
      call: false,
      start: local_day_span(today).0 + chrono::Duration::hours(9),
      end: local_day_span(today).0 + chrono::Duration::hours(10),
    };
    crate::local_store::EncryptedJsonFile::new(
      [9; 32],
      f.primary_path.clone(),
      "activity",
    )
    .with_associated_data(format!("activity:day:{}", format_date(today)))
    .persist(&serde_json::json!({ "segments": [morning] }))
    .unwrap();
    let mut upgraded = ActivityManager::new();
    upgraded.install(
      ActivityPersistence::Encrypted(f.store.clone()),
      recording_settings(),
      at_sec(30),
    );
    assert!(!f.compat_path.exists());
    let merged = upgraded.day_snapshot(
      today,
      at_sec(30),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(merged.newer_format_day, None);
    assert_eq!(merged.segments.len(), 2);
    assert_eq!(merged.segments[0].app_identifier, "editor");
    assert_eq!(merged.segments[1].app_identifier, "word");

    ActivityStore::remove(&f.root).unwrap();
  }

  #[test]
  fn newer_format_today_file_keeps_recording_active() {
    for v1_payload in [false, true] {
      let start = Utc.with_ymd_and_hms(2026, 3, 10, 9, 0, 0).unwrap();
      let today = local_date(start);
      let f = newer_day_fixture("today", today, v1_payload);

      let mut manager = ActivityManager::new();
      manager.install(
        ActivityPersistence::Encrypted(f.store.clone()),
        recording_settings(),
        start,
      );
      assert_eq!(
        manager.persistence_status(),
        ActivityPersistenceStatus::Encrypted
      );
      assert!(manager.is_recording());

      manager.observe(start, active("word"));
      manager.observe(start + chrono::Duration::seconds(10), active("word"));
      manager.stop(start + chrono::Duration::seconds(10)).unwrap();

      assert!(f.compat_path.exists());
      assert_eq!(std::fs::read(&f.primary_path).unwrap(), f.primary_bytes);
      let snapshot = manager.day_snapshot(
        today,
        start + chrono::Duration::seconds(10),
        &ActivityCaller::for_account_test(1, "fixture"),
        0,
        ActivityDetailsAccess::Ready,
      );
      assert!(snapshot.newer_format_day.is_some());
      assert!(!snapshot.unreadable);
      assert_eq!(snapshot.segments.len(), 1);
      assert_eq!(snapshot.segments[0].app_identifier, "word");

      ActivityStore::remove(&f.root).unwrap();
    }
  }

  #[test]
  fn newer_format_today_restarted_twice_uses_one_side_file_without_duplicates() {
    let today = NaiveDate::from_ymd_opt(2026, 3, 10).unwrap();
    let base = local_day_span(today).0 + chrono::Duration::hours(9);
    let f = newer_day_fixture("restarts", today, false);

    // Three sessions on the same day (initial open + closed and opened twice).
    for (app, start_sec, end_sec) in
      [("word", 0_i64, 15_i64), ("mail", 30, 45), ("notes", 60, 75)]
    {
      let mut manager = ActivityManager::new();
      let session_start = base + chrono::Duration::seconds(start_sec);
      let session_end = base + chrono::Duration::seconds(end_sec);
      manager.install(
        ActivityPersistence::Encrypted(f.store.clone()),
        recording_settings(),
        session_start,
      );
      manager.observe(session_start, active(app));
      manager.observe(session_end, active(app));
      manager.stop(session_end).unwrap();
    }

    let mut day_files: Vec<String> = std::fs::read_dir(f.root.join("days"))
      .unwrap()
      .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
      .collect();
    day_files.sort();
    assert_eq!(
      day_files,
      vec![
        format!("{}.compat.json.enc", format_date(today)),
        format!("{}.json.enc", format_date(today)),
      ]
    );
    assert_eq!(std::fs::read(&f.primary_path).unwrap(), f.primary_bytes);

    let segments = f.store.load_day(today).unwrap();
    assert_eq!(
      segments
        .iter()
        .map(|s| (s.app_identifier.as_str(), s.start, s.end))
        .collect::<Vec<_>>(),
      vec![
        ("word", base, base + chrono::Duration::seconds(15)),
        (
          "mail",
          base + chrono::Duration::seconds(30),
          base + chrono::Duration::seconds(45)
        ),
        (
          "notes",
          base + chrono::Duration::seconds(60),
          base + chrono::Duration::seconds(75)
        ),
      ]
    );
    ActivityStore::remove(&f.root).unwrap();
  }

  #[test]
  fn newer_format_today_crossing_midnight_while_recording_splits_side_and_normal_day() {
    let today = NaiveDate::from_ymd_opt(2026, 3, 10).unwrap();
    let tomorrow = today.succ_opt().unwrap();
    let midnight = local_day_span(tomorrow).0;
    let before_midnight = midnight - chrono::Duration::seconds(10);
    let after_midnight = midnight + chrono::Duration::seconds(10);
    let f = newer_day_fixture("midnight", today, false);
    let tomorrow_primary = f
      .root
      .join("days")
      .join(format!("{}.json.enc", format_date(tomorrow)));
    let tomorrow_compat = f
      .root
      .join("days")
      .join(format!("{}.compat.json.enc", format_date(tomorrow)));

    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(f.store.clone()),
      recording_settings(),
      before_midnight,
    );
    manager.observe(before_midnight, active("word"));
    manager.observe(midnight - chrono::Duration::seconds(2), active("word"));
    manager.observe(midnight + chrono::Duration::seconds(2), active("word"));
    manager.observe(after_midnight, active("word"));
    manager.stop(after_midnight).unwrap();

    assert_eq!(std::fs::read(&f.primary_path).unwrap(), f.primary_bytes);
    assert!(f.compat_path.exists());
    assert!(tomorrow_primary.exists());
    assert!(!tomorrow_compat.exists());

    let today_segments = f.store.load_day(today).unwrap();
    assert_eq!(today_segments.len(), 1);
    assert_eq!(today_segments[0].start, before_midnight);
    assert_eq!(today_segments[0].end, midnight);

    let tomorrow_segments = f.store.load_day(tomorrow).unwrap();
    assert_eq!(tomorrow_segments.len(), 1);
    assert_eq!(tomorrow_segments[0].start, midnight);
    assert_eq!(tomorrow_segments[0].end, after_midnight);

    let tomorrow_snap = manager.day_snapshot(
      tomorrow,
      after_midnight,
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(tomorrow_snap.newer_format_day, None);
    assert!(!tomorrow_snap.unreadable);
    assert_eq!(tomorrow_snap.segments, tomorrow_segments);
    ActivityStore::remove(&f.root).unwrap();
  }

  #[test]
  fn primary_becoming_readable_in_live_manager_never_erases_primary_on_snapshot_flush_or_gap()
   {
    let today = NaiveDate::from_ymd_opt(2026, 3, 10).unwrap();
    let afternoon = local_day_span(today).0 + chrono::Duration::hours(14);
    let f = newer_day_fixture("live-repair", today, false);

    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(f.store.clone()),
      recording_settings(),
      afternoon,
    );
    manager.observe(afternoon, active("word"));
    manager.observe(afternoon + chrono::Duration::seconds(10), active("word"));
    manager
      .flush(afternoon + chrono::Duration::seconds(10))
      .unwrap();
    assert!(f.compat_path.exists());

    // Primary becomes readable while the manager is running.
    let morning = ActivitySegment {
      app_identifier: "editor".into(),
      app_name: "Editor".into(),
      window_title: None,
      document: None,
      browser_host: None,
      matter_id: None,
      call: false,
      start: local_day_span(today).0 + chrono::Duration::hours(9),
      end: local_day_span(today).0 + chrono::Duration::hours(10),
    };
    let morning_gap = ActivityGap {
      start: morning.end,
      end: morning.end + chrono::Duration::minutes(10),
      ended_by: GapEnd::Input,
      display: GapDisplay::Locked,
    };
    let primary_file = crate::local_store::EncryptedJsonFile::new(
      [9; 32],
      f.primary_path.clone(),
      "activity",
    )
    .with_associated_data(format!("activity:day:{}", format_date(today)));
    primary_file
      .persist(&serde_json::json!({
        "segments": [morning],
        "gaps": [morning_gap],
      }))
      .unwrap();

    // Snapshot, flush, and gap write while live must NOT merge or overwrite primary.
    let live_snap = manager.day_snapshot(
      today,
      afternoon + chrono::Duration::seconds(15),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert!(live_snap.newer_format_day.is_some());
    manager.observe(afternoon + chrono::Duration::seconds(20), active("word"));
    manager
      .flush(afternoon + chrono::Duration::seconds(20))
      .unwrap();
    let afternoon_gap = ActivityGap {
      start: afternoon + chrono::Duration::minutes(1),
      end: afternoon + chrono::Duration::minutes(10),
      ended_by: GapEnd::Input,
      display: GapDisplay::StayedOn,
    };
    f.store.save_gaps(today, &[afternoon_gap]).unwrap();
    assert!(f.compat_path.exists());

    // Next start merges both without losing morning segments or morning gap.
    let mut restarted = ActivityManager::new();
    restarted.install(
      ActivityPersistence::Encrypted(f.store.clone()),
      recording_settings(),
      afternoon + chrono::Duration::minutes(15),
    );
    assert!(!f.compat_path.exists());
    let segments = f.store.load_day(today).unwrap();
    assert_eq!(segments.len(), 2);
    assert_eq!(segments[0].app_identifier, "editor");
    assert_eq!(segments[1].app_identifier, "word");
    assert_eq!(
      f.store.load_gaps(today).unwrap(),
      vec![morning_gap, afternoon_gap]
    );
    ActivityStore::remove(&f.root).unwrap();
  }

  #[test]
  fn app_deletion_reports_newer_days_kept_and_newer_app_returns_after_update() {
    let today = NaiveDate::from_ymd_opt(2026, 3, 10).unwrap();
    let afternoon = local_day_span(today).0 + chrono::Duration::hours(14);
    let f = newer_day_fixture("app-delete", today, true);

    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(f.store.clone()),
      recording_settings(),
      afternoon,
    );
    manager.observe(afternoon, active("word"));
    manager.observe(afternoon + chrono::Duration::seconds(10), active("word"));
    manager.observe(afternoon + chrono::Duration::seconds(10), active("mail"));
    manager.observe(afternoon + chrono::Duration::seconds(20), active("mail"));
    manager
      .stop(afternoon + chrono::Duration::seconds(20))
      .unwrap();

    assert_eq!(
      manager.exclude_app("mail", "Mail", ActivityHistoryDisposition::Delete),
      Ok(ActivityDeletionOutcome::NewerDaysKept)
    );
    assert_eq!(std::fs::read(&f.primary_path).unwrap(), f.primary_bytes);
    let remaining = f.store.load_day(today).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].app_identifier, "word");

    // After updating (primary becomes readable with earlier mail stretch),
    // the newer file's mail stretch is intact alongside the sidecar's word.
    let morning_mail = ActivitySegment {
      app_identifier: "mail".into(),
      app_name: "Mail".into(),
      window_title: None,
      document: None,
      browser_host: None,
      matter_id: None,
      call: false,
      start: local_day_span(today).0 + chrono::Duration::hours(9),
      end: local_day_span(today).0
        + chrono::Duration::hours(9)
        + chrono::Duration::minutes(15),
    };
    crate::local_store::EncryptedJsonFile::new(
      [9; 32],
      f.primary_path.clone(),
      "activity",
    )
    .with_associated_data(format!("activity:day:{}", format_date(today)))
    .persist(&serde_json::json!({ "segments": [morning_mail] }))
    .unwrap();
    let mut upgraded = ActivityManager::new();
    upgraded.install(
      ActivityPersistence::Encrypted(f.store.clone()),
      recording_settings(),
      afternoon + chrono::Duration::minutes(1),
    );
    let merged = f.store.load_day(today).unwrap();
    assert_eq!(merged.len(), 2);
    assert_eq!(merged[0].app_identifier, "mail");
    assert_eq!(merged[1].app_identifier, "word");
    ActivityStore::remove(&f.root).unwrap();
  }

  #[test]
  fn delete_day_and_keep_history_exclusion_work_on_newer_format_today() {
    let today = NaiveDate::from_ymd_opt(2026, 3, 10).unwrap();
    let start = local_day_span(today).0 + chrono::Duration::hours(10);
    let f = newer_day_fixture("delete-day", today, false);

    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(f.store.clone()),
      recording_settings(),
      start,
    );
    manager.observe(start, active("word"));
    manager.observe(start + chrono::Duration::seconds(10), active("word"));
    manager.stop(start + chrono::Duration::seconds(10)).unwrap();
    assert!(f.compat_path.exists());

    assert_eq!(
      manager.exclude_app("mail", "Mail", ActivityHistoryDisposition::Keep),
      Ok(ActivityDeletionOutcome::Deleted)
    );
    assert!(manager.is_excluded("mail"));

    assert_eq!(
      manager.delete_day(today),
      Ok(ActivityDeletionOutcome::NewerDaysKept)
    );
    assert!(!f.compat_path.exists());
    assert_eq!(std::fs::read(&f.primary_path).unwrap(), f.primary_bytes);
    ActivityStore::remove(&f.root).unwrap();
  }

  #[test]
  fn newer_format_today_restart_without_stop_continues_same_app_in_one_sidecar() {
    let today = NaiveDate::from_ymd_opt(2026, 3, 10).unwrap();
    let start = local_day_span(today).0 + chrono::Duration::hours(10);
    let f = newer_day_fixture("no-stop", today, false);

    let mut first = ActivityManager::new();
    first.install(
      ActivityPersistence::Encrypted(f.store.clone()),
      recording_settings(),
      start,
    );
    first.observe(start, active("word"));
    first.observe(start + chrono::Duration::seconds(10), active("word"));
    // Flush without calling stop() (simulating an abrupt exit).
    first.flush(start + chrono::Duration::seconds(10)).unwrap();
    drop(first);

    let mut second = ActivityManager::new();
    second.install(
      ActivityPersistence::Encrypted(f.store.clone()),
      recording_settings(),
      start + chrono::Duration::seconds(10),
    );
    second.observe(start + chrono::Duration::seconds(10), active("word"));
    second.observe(start + chrono::Duration::seconds(20), active("word"));
    second.stop(start + chrono::Duration::seconds(20)).unwrap();

    let segments = f.store.load_day(today).unwrap();
    assert_eq!(segments.len(), 1);
    assert_eq!(segments[0].start, start);
    assert_eq!(segments[0].end, start + chrono::Duration::seconds(20));
    ActivityStore::remove(&f.root).unwrap();
  }

  #[test]
  fn damaged_primary_beside_sidecar_is_reported_unreadable_and_delete_day_removes_both()
  {
    let today = NaiveDate::from_ymd_opt(2026, 3, 10).unwrap();
    let start = local_day_span(today).0 + chrono::Duration::hours(10);
    let f = newer_day_fixture("damaged-primary", today, false);

    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(f.store.clone()),
      recording_settings(),
      start,
    );
    manager.observe(start, active("word"));
    manager.observe(start + chrono::Duration::seconds(10), active("word"));
    manager.stop(start + chrono::Duration::seconds(10)).unwrap();
    assert!(f.compat_path.exists());

    // Primary becomes damaged while sidecar exists.
    std::fs::write(&f.primary_path, b"damaged primary").unwrap();

    let day_snap = manager.day_snapshot(
      today,
      start + chrono::Duration::seconds(20),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(day_snap.newer_format_day, None);
    assert!(day_snap.unreadable);
    assert_eq!(day_snap.deletion_status, ActivityDeletionStatus::Unreadable);

    let settings_snap = manager.settings_snapshot(
      today,
      start + chrono::Duration::seconds(20),
      &ActivitySettingsCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(
      settings_snap.deletion_status,
      ActivityDeletionStatus::Unreadable
    );

    assert_eq!(
      manager.delete_day(today),
      Ok(ActivityDeletionOutcome::Deleted)
    );
    assert!(!f.compat_path.exists());
    assert!(!f.primary_path.exists());
    ActivityStore::remove(&f.root).unwrap();
  }

  #[test]
  fn assign_and_skip_after_failed_merge_leave_primary_unchanged() {
    let today = NaiveDate::from_ymd_opt(2026, 3, 10).unwrap();
    let start = local_day_span(today).0 + chrono::Duration::hours(10);
    let f = newer_day_fixture("m3-guards", today, false);

    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(f.store.clone()),
      recording_settings(),
      start,
    );
    manager.observe(start, active("word"));
    manager.observe(start + chrono::Duration::seconds(10), active("word"));
    manager.stop(start + chrono::Duration::seconds(10)).unwrap();
    assert!(f.compat_path.exists());

    // Primary is readable and holds existing assignments and skipped rows while
    // the sidecar is still present (as after a failed startup merge).
    let saved_assignment = ActivityManualAssignment {
      start: start.to_rfc3339(),
      end: (start + chrono::Duration::seconds(10)).to_rfc3339(),
      matter_id: "matter-1".into(),
      matter: None,
    };
    crate::local_store::EncryptedJsonFile::new(
      [9; 32],
      f.primary_path.clone(),
      "activity",
    )
    .with_associated_data(format!("activity:day:{}", format_date(today)))
    .persist(&serde_json::json!({
      "segments": [],
      "manualAssignments": [saved_assignment],
      "skipped": ["kept-row"],
    }))
    .unwrap();
    let primary_before = std::fs::read(&f.primary_path).unwrap();

    assert!(
      manager
        .assign_ranges(
          today,
          vec![ActivityManualAssignment {
            start: (start + chrono::Duration::seconds(20)).to_rfc3339(),
            end: (start + chrono::Duration::seconds(30)).to_rfc3339(),
            matter_id: "matter-2".into(),
            matter: None,
          }]
        )
        .is_err()
    );
    assert!(manager.set_skipped(today, "new-row".into(), true).is_err());
    assert_eq!(std::fs::read(&f.primary_path).unwrap(), primary_before);
    ActivityStore::remove(&f.root).unwrap();
  }

  #[test]
  fn failed_merge_at_start_keeps_sidecar_and_continues_recording() {
    let today = NaiveDate::from_ymd_opt(2026, 3, 10).unwrap();
    let start = local_day_span(today).0 + chrono::Duration::hours(10);
    let f = newer_day_fixture("failed-merge", today, false);

    // Record into sidecar first.
    let mut first = ActivityManager::new();
    first.install(
      ActivityPersistence::Encrypted(f.store.clone()),
      recording_settings(),
      start,
    );
    first.observe(start, active("word"));
    first.observe(start + chrono::Duration::seconds(10), active("word"));
    first.stop(start + chrono::Duration::seconds(10)).unwrap();
    assert!(f.compat_path.exists());

    // Simulate a merge failure where primary is still incompatible: startup
    // defers the merge, keeps the sidecar, and continues recording.
    let mut restarted = ActivityManager::new();
    restarted.install(
      ActivityPersistence::Encrypted(f.store.clone()),
      recording_settings(),
      start + chrono::Duration::seconds(20),
    );
    assert_eq!(
      restarted.persistence_status(),
      ActivityPersistenceStatus::Encrypted
    );
    assert!(restarted.is_recording());
    assert!(f.compat_path.exists());

    restarted.observe(start + chrono::Duration::seconds(20), active("mail"));
    restarted.observe(start + chrono::Duration::seconds(30), active("mail"));
    restarted
      .stop(start + chrono::Duration::seconds(30))
      .unwrap();
    assert_eq!(f.store.load_day(today).unwrap().len(), 2);

    ActivityStore::remove(&f.root).unwrap();
  }

  #[test]
  fn keyed_install_preserves_noncanonical_version_999_and_requires_an_updated_app() {
    let root =
      std::env::temp_dir().join(format!("stella-future-name-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([9; 32], root.clone());
    let date = local_date(at(0));
    store.save_pending(date, &review_batch()).unwrap();
    let path = root.join("days").join("future-history.encrypted");
    let original = br#"{"version":999,"futureCiphertext":{"data":"saved"}}"#;
    std::fs::write(&path, original).unwrap();
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(store),
      ActivitySettings::default(),
      at(0),
    );
    let snapshot = manager.day_snapshot(
      date,
      at(0),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(
      snapshot.deletion_status,
      ActivityDeletionStatus::Incompatible
    );
    assert!(matches!(
      manager.delete_all(ActivityDeletionRecovery::DiscardUnreadable),
      Err(ActivityDeletionError::Incompatible)
    ));
    assert_eq!(std::fs::read(&path).unwrap(), original);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn keyed_initialization_records_with_an_unrelated_root_directory() {
    let root = std::env::temp_dir()
      .join(format!("stella-stray-directory-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([9; 32], root.clone());
    let mut original = recording_manager();
    original.observe(at(0), active("word"));
    original.observe(at(5), active("word"));
    original.stop(at(5)).unwrap();
    let date = local_date(at(0));
    store
      .save_day(date, original.days.get(&date).unwrap())
      .unwrap();
    let unrelated = root.join("unrelated");
    std::fs::create_dir(&unrelated).unwrap();
    let contents = unrelated.join("saved.txt");
    std::fs::write(&contents, b"preserved").unwrap();
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(store.clone()),
      original.settings.clone(),
      at(10),
    );
    assert_eq!(
      manager.persistence_status(),
      ActivityPersistenceStatus::Encrypted
    );
    assert!(manager.is_recording());
    assert_eq!(manager.wall_floor, Some(at(5)));
    manager.observe(at(10), active("word"));
    manager.observe(at(15), active("word"));
    manager.stop(at(15)).unwrap();
    let saved = store.load_day(date).unwrap();
    assert_eq!(saved.len(), 2);
    assert_eq!((saved[0].start, saved[0].end), (at(0), at(5)));
    assert_eq!((saved[1].start, saved[1].end), (at(10), at(15)));
    assert_eq!(std::fs::read(&contents).unwrap(), b"preserved");
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn concurrent_initializers_share_one_key_and_leave_a_decryptable_store() {
    use std::sync::{
      Condvar,
      atomic::{AtomicUsize, Ordering},
      mpsc,
    };
    let root = std::env::temp_dir()
      .join(format!("stella-single-flight-{}", uuid::Uuid::new_v4()));
    let state = Arc::new(Mutex::new(ActivityManager::new()));
    let creations = Arc::new(AtomicUsize::new(0));
    let stored_key = Arc::new(Mutex::new(None));
    let release = Arc::new((Mutex::new(false), Condvar::new()));
    let (opened, opening) = mpsc::channel();
    let launch = || {
      let state = Arc::clone(&state);
      let root = root.clone();
      let creations = Arc::clone(&creations);
      let stored_key = Arc::clone(&stored_key);
      let release = Arc::clone(&release);
      let opened = opened.clone();
      std::thread::spawn(move || {
        initialize_account_with(
          &state,
          (1, "account".into()),
          |_| {
            let existing = *stored_key.lock().unwrap();
            opened.send(()).unwrap();
            let (lock, ready) = &*release;
            let mut released = lock.lock().unwrap();
            while !*released {
              released = ready.wait(released).unwrap();
            }
            drop(released);
            let key = existing.unwrap_or_else(|| {
              let generation = creations.fetch_add(1, Ordering::SeqCst) + 1;
              let key = [u8::try_from(generation).unwrap(); 32];
              *stored_key.lock().unwrap() = Some(key);
              key
            });
            (
              ActivityPersistence::Encrypted(ActivityStore::new(key, root)),
              ActivitySettings {
                recording_status: ActivityRecordingStatus::Recording,
                ..ActivitySettings::default()
              },
            )
          },
          |_| true,
        )
      })
    };
    let first = launch();
    opening.recv_timeout(Duration::from_secs(5)).unwrap();
    let second = launch();
    let second_opened = opening.recv_timeout(Duration::from_millis(50));
    let (lock, ready) = &*release;
    *lock.lock().unwrap() = true;
    ready.notify_all();
    assert!(first.join().unwrap());
    assert!(!second.join().unwrap());
    assert!(matches!(
      second_opened,
      Err(mpsc::RecvTimeoutError::Timeout)
    ));
    assert_eq!(creations.load(Ordering::SeqCst), 1);
    let mut manager = state.lock().unwrap();
    manager.observe(at(0), active("word"));
    manager.observe(at(5), active("word"));
    manager.stop(at(5)).unwrap();
    drop(manager);
    let key = stored_key.lock().unwrap().unwrap();
    let reopened = ActivityStore::new(key, root.clone());
    let segments = reopened.load_day(local_date(at(0))).unwrap();
    assert_eq!(segments.len(), 1);
    assert_eq!(segments[0].start, at(0));
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn deleting_a_day_discards_a_zero_duration_open_segment() {
    let mut manager = recording_manager();
    manager.observe(at(0), active("word"));
    assert!(manager.open.is_some());
    assert!(manager.open_pieces().is_empty());
    manager.delete_day(local_date(at(0))).unwrap();
    assert!(manager.open.is_none());
    manager.observe(at(5), active("word"));
    manager.observe(at(10), active("word"));
    manager.stop(at(10)).unwrap();
    assert_eq!(segments(&manager), vec![("word".into(), 5, 10)]);
  }

  #[test]
  fn disabling_the_feature_preserves_linked_retention_processing() {
    for retention in ActivityRetention::ALL {
      let root = std::env::temp_dir()
        .join(format!("stella-gated-retention-{}", uuid::Uuid::new_v4()));
      let store = ActivityStore::new([5; 32], root.clone());
      let mut manager = ActivityManager::new();
      manager.install_account(
        (1, "account".into()),
        ActivityPersistence::Encrypted(store.clone()),
        ActivitySettings {
          recording_status: ActivityRecordingStatus::Recording,
          retention: *retention,
          ..ActivitySettings::default()
        },
        at(0),
      );
      manager.observe(at(0), active("word"));
      manager.observe(at(5), active("word"));
      let generation = manager.observation_generation;
      let state = Arc::new(Mutex::new(manager));
      disable_feature(&state, at(5)).unwrap();
      let mut manager = state.lock().unwrap();
      assert!(manager.is_initialized());
      assert_eq!(manager.namespace.as_deref(), Some("account"));
      assert!(!manager.accepts_observation(generation, false));
      assert!(manager.open.is_none());
      assert_eq!(store.load_day(local_date(at(0))).unwrap().len(), 1);
      assert!(
        manager
          .prune_expired(
            at(0) + chrono::Duration::days(retention.days().try_into().unwrap())
          )
          .unwrap()
      );
      drop(manager);
      assert!(store.load_day(local_date(at(0))).unwrap().is_empty());
      ActivityStore::remove(&root).unwrap();
    }
  }

  #[test]
  fn initialization_preserves_unreadable_expired_days_and_records_after_the_known_boundary()
   {
    let root = std::env::temp_dir().join(format!(
      "stella-expired-unreadable-{}",
      uuid::Uuid::new_v4()
    ));
    let store = ActivityStore::new([5; 32], root.clone());
    let mut original = recording_manager();
    original.observe(at(0), active("word"));
    original.observe(at(5), active("word"));
    original.stop(at(5)).unwrap();
    let retained_date = local_date(at(0));
    store
      .save_day(retained_date, original.days.get(&retained_date).unwrap())
      .unwrap();
    let expired_date = retained_date.checked_sub_days(Days::new(40)).unwrap();
    let expired_path = root
      .join("days")
      .join(format!("{}.json.enc", format_date(expired_date)));
    std::fs::write(&expired_path, b"unreadable envelope").unwrap();
    assert!(store.recorded_until(NaiveDate::MIN).is_err());
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(store.clone()),
      original.settings.clone(),
      at(10),
    );
    assert!(expired_path.exists());
    assert_eq!(
      manager.persistence_status(),
      ActivityPersistenceStatus::Encrypted
    );
    assert!(manager.is_recording());
    assert_eq!(manager.wall_floor, Some(at(5)));
    assert_eq!(store.load_day(retained_date).unwrap().len(), 1);
    manager.observe(at(4), active("word"));
    assert!(manager.open.is_none());
    manager.observe(at(10), active("word"));
    manager.observe(at(15), active("word"));
    manager.stop(at(15)).unwrap();
    let saved = store.load_day(retained_date).unwrap();
    assert_eq!(saved.len(), 2);
    assert_eq!((saved[0].start, saved[0].end), (at(0), at(5)));
    assert_eq!((saved[1].start, saved[1].end), (at(10), at(15)));
    assert_eq!(
      std::fs::read(&expired_path).unwrap(),
      b"unreadable envelope"
    );
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn persisted_days_survive_a_restart_and_expire_with_retention() {
    let root =
      std::env::temp_dir().join(format!("stella-activity-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([5; 32], root.clone());
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(store.clone()),
      ActivitySettings {
        recording_status: ActivityRecordingStatus::Recording,
        ..ActivitySettings::default()
      },
      at(0),
    );
    manager.observe(at(0), active("word"));
    manager.observe(at(5), active("word"));
    manager.flush(at(5)).unwrap();

    let mut restarted = ActivityManager::new();
    restarted.install(
      ActivityPersistence::Encrypted(store.clone()),
      ActivitySettings::default(),
      at(0),
    );
    let day = local_date(at(0));
    assert_eq!(store.load_day(day).unwrap().len(), 1);
    restarted.observe(at(60), active("mail"));
    restarted.observe(at(65), active("mail"));
    restarted.stop(at(66)).unwrap();
    assert_eq!(store.load_day(day).unwrap().len(), 2);

    let much_later = at(0) + chrono::Duration::days(40);
    assert!(restarted.prune_expired(much_later).unwrap());
    assert!(store.load_day(day).unwrap().is_empty());
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn in_flight_foreground_lookup_cannot_commit_after_gate_or_settings_change() {
    use std::sync::{
      atomic::{AtomicBool, Ordering},
      mpsc,
    };
    for transition in [
      "disable",
      "exclude",
      "pause-resume",
      "delete",
      "unlink",
      "details-off",
      "app-name-only",
      "browser-titles-off",
    ] {
      let mut initial = recording_manager();
      initial.set_capture_details(true, at(0)).unwrap();
      initial
        .set_browser_title_capture("com.google.chrome", "Chrome", true, at(0))
        .unwrap();
      let manager = Arc::new(Mutex::new(initial));
      let enabled = Arc::new(AtomicBool::new(true));
      let (started, lookup_started) = mpsc::channel();
      let (resume, lookup_resumed) = mpsc::channel();
      let sampler_manager = Arc::clone(&manager);
      let sampler_enabled = Arc::clone(&enabled);
      let sampler = std::thread::spawn(move || {
        let input = SampleInput {
          generation: Some(sampler_manager.lock().unwrap().observation_generation),
          now: at(5),
          monotonic: Duration::ZERO,
          idle: Ok(Duration::ZERO),
        };
        // Input sampling and the foreground lookup can straddle a command.
        started.send(()).unwrap();
        lookup_resumed.recv().unwrap();
        sampler_manager
          .lock()
          .unwrap()
          .commit_observation(ObservationCommit {
            generation: input.generation.unwrap(),
            enabled: sampler_enabled.load(Ordering::SeqCst),
            now: input.now,
            monotonic: input.monotonic,
            idle: input.idle.ok(),
            observation: active_details(if transition == "browser-titles-off" {
              "com.google.chrome"
            } else {
              "word"
            }),
            partition: partition_in(&Local, at(5)),
          })
      });
      lookup_started.recv().unwrap();
      {
        let mut manager = manager.lock().unwrap();
        match transition {
          "disable" => enabled.store(false, Ordering::SeqCst),
          "exclude" => {
            manager
              .exclude_app("word", "Word", ActivityHistoryDisposition::Keep)
              .unwrap();
          }
          "pause-resume" => {
            manager
              .set_recording_status(ActivityRecordingStatus::Paused, at(0))
              .unwrap();
            manager
              .set_recording_status(ActivityRecordingStatus::Recording, at(0))
              .unwrap();
          }
          "delete" => {
            manager
              .delete_all(ActivityDeletionRecovery::Preserve)
              .unwrap();
          }
          "unlink" => manager.unload_account(at(0)).unwrap(),
          "details-off" => {
            manager.set_capture_details(false, at(0)).unwrap();
          }
          "app-name-only" => manager
            .set_app_detail_capture(
              "word",
              "Word",
              ActivityAppDetailCapture::AppNameOnly,
              at(0),
            )
            .unwrap(),
          "browser-titles-off" => manager
            .set_browser_title_capture("com.google.chrome", "Chrome", false, at(0))
            .unwrap(),
          _ => unreachable!(),
        }
      }
      resume.send(()).unwrap();
      assert!(sampler.join().unwrap().is_none(), "{transition}");
      let manager = manager.lock().unwrap();
      assert!(manager.open.is_none(), "{transition}");
      assert!(manager.days.is_empty(), "{transition}");
      drop(manager);
    }
  }

  #[test]
  fn pending_observations_are_discarded_after_every_recording_boundary() {
    for transition in 0..5 {
      let mut manager = recording_manager();
      let generation = manager.observation_generation;
      match transition {
        0 => {
          manager.stop(at(0)).unwrap();
        }
        1 => {
          manager
            .set_recording_status(ActivityRecordingStatus::Paused, at(0))
            .unwrap();
          manager
            .set_recording_status(ActivityRecordingStatus::Recording, at(0))
            .unwrap();
        }
        2 => {
          manager
            .exclude_app("word", "Word", ActivityHistoryDisposition::Keep)
            .unwrap();
        }
        3 => {
          manager.delete_day(local_date(at(0))).unwrap();
        }
        _ => {
          manager
            .delete_all(ActivityDeletionRecovery::Preserve)
            .unwrap();
        }
      }
      assert!(!manager.accepts_observation(generation, true));
      assert!(!manager.accepts_observation(manager.observation_generation, false));
      assert!(manager.open.is_none());
    }
  }

  #[test]
  fn exclusions_revalidate_at_observation_commit_and_history_choice_is_respected() {
    for disposition in [
      ActivityHistoryDisposition::Keep,
      ActivityHistoryDisposition::Delete,
    ] {
      let mut manager = recording_manager();
      manager.observe(at(0), active("word"));
      manager.observe(at(5), active("word"));
      manager.exclude_app("word", "Word", disposition).unwrap();
      manager.observe(at(10), active("word"));
      assert!(manager.open.is_none());
      match disposition {
        ActivityHistoryDisposition::Keep => {
          assert_eq!(segments(&manager), [("word".into(), 0, 5)])
        }
        ActivityHistoryDisposition::Delete => assert!(segments(&manager).is_empty()),
      }
    }
  }

  #[test]
  fn unknown_idle_readings_preserve_confirmed_activity_without_adding_input() {
    for (platform, outlier) in [
      ("Windows", Duration::from_millis(4_294_897_304)),
      ("macOS", Duration::try_from_secs_f64(512.375).unwrap()),
    ] {
      let mut manager = recording_manager();
      let mut idle = crate::idle_time::IdleTracker::default();
      for second in (0..=90).step_by(5) {
        let clock = monotonic_at(second);
        let raw = match second {
          85 => outlier,
          90 => Duration::from_secs(10),
          _ => Duration::ZERO,
        };
        let reading = idle.accept(clock, Some(raw));
        // Supply the observation the raw value would have selected. An
        // unknown reading must suppress its effects at commit.
        let observation = if raw >= IDLE_THRESHOLD {
          Observation::Idle {
            idle: raw,
            display: GapDisplay::StayedOn,
          }
        } else {
          active("word")
        };
        let now = at(second);
        let committed = manager.commit_observation(ObservationCommit {
          generation: manager.observation_generation,
          enabled: true,
          now,
          monotonic: clock,
          idle: reading.ok(),
          observation,
          partition: partition_in(&Local, now),
        });
        assert_eq!(committed, Some(false), "{platform} at {second}s");
        assert!(manager.open_gap.is_none(), "{platform} at {second}s");
      }
      manager.stop(at(90)).unwrap();
      assert_eq!(segments(&manager), [("word".into(), 0, 80)], "{platform}");
    }
  }

  #[test]
  fn an_idle_bound_before_the_segment_keeps_its_confirmed_prefix() {
    for (previous_input, expected) in
      [(false, vec![]), (true, vec![("word".to_string(), 0, 80)])]
    {
      let mut manager = recording_manager();
      active_at(&mut manager, 0);
      if previous_input {
        for second in (5..=80).step_by(5) {
          active_at(&mut manager, second);
        }
      }
      let last_sample = if previous_input { 80 } else { 0 };
      let second = last_sample + 5;
      let idle = IDLE_THRESHOLD + SAMPLE_INTERVAL;
      sample_gap_at(
        &mut manager,
        at(second),
        monotonic_at(second),
        idle,
        Observation::Idle {
          idle,
          display: GapDisplay::StayedOn,
        },
      );
      assert_eq!(segments(&manager), expected);
      assert_eq!(
        manager.open_gap.as_ref().unwrap().start,
        if previous_input {
          at(80)
        } else {
          at(second - 305)
        },
      );
    }
  }

  #[test]
  fn every_stop_and_flush_before_idle_threshold_persists_only_input_confirmed_time() {
    for stop_second in [10, 60, 120, 240, 299] {
      let root = std::env::temp_dir()
        .join(format!("stella-idle-prefix-{}", uuid::Uuid::new_v4()));
      let store = ActivityStore::new([3; 32], root.clone());
      let mut manager = recording_manager();
      manager.persistence = ActivityPersistence::Encrypted(store.clone());
      let clock = Duration::ZERO;
      manager.observe_at(
        at(0),
        clock,
        Duration::ZERO,
        active("word"),
        partition_in(&Local, at(0)),
      );
      manager.observe_at(
        at(5),
        clock + Duration::from_secs(5),
        Duration::ZERO,
        active("word"),
        partition_in(&Local, at(5)),
      );
      for second in (10..=stop_second).step_by(5) {
        manager.observe_at(
          at(second),
          clock + Duration::from_secs(second as u64),
          Duration::from_secs((second - 5) as u64),
          active("word"),
          partition_in(&Local, at(second)),
        );
      }
      manager.flush(at(stop_second)).unwrap();
      let persisted = store.load_day(local_date(at(0))).unwrap();
      assert_eq!(persisted[0].end, at(5));
      manager.stop(at(stop_second)).unwrap();
      assert_eq!(store.load_day(local_date(at(0))).unwrap()[0].end, at(5));
      ActivityStore::remove(&root).unwrap();
    }
  }

  #[test]
  fn resumed_input_never_reintroduces_observed_idle_across_apps_or_days() {
    let zone = FixedOffset::east_opt(0).unwrap();
    let start = Utc.with_ymd_and_hms(2026, 3, 10, 23, 59, 40).unwrap();
    for switch_app in [false, true] {
      let root = std::env::temp_dir()
        .join(format!("stella-idle-resume-{}", uuid::Uuid::new_v4()));
      let store = ActivityStore::new([3; 32], root.clone());
      let mut manager = recording_manager();
      manager.persistence = ActivityPersistence::Encrypted(store.clone());
      let clock = Duration::ZERO;
      for (second, idle) in [
        (0, 0),
        (5, 0),
        (10, 5),
        (15, 10),
        (20, 0),
        (25, 0),
        (30, 5),
        (35, 10),
        (40, 0),
        (45, 0),
      ] {
        let now = start + chrono::Duration::seconds(second);
        let app = if switch_app && (15..35).contains(&second) {
          "mail"
        } else {
          "word"
        };
        manager.observe_at(
          now,
          clock + Duration::from_secs(second as u64),
          Duration::from_secs(idle),
          active(app),
          partition_in(&zone, now),
        );
        manager.flush(now).unwrap();
      }
      manager.stop(start + chrono::Duration::seconds(45)).unwrap();
      let mut intervals = store
        .day_dates()
        .unwrap()
        .into_iter()
        .flat_map(|date| store.load_day(date).unwrap())
        .collect::<Vec<_>>();
      intervals.sort_by_key(|segment| segment.start);
      assert_eq!(
        intervals
          .iter()
          .map(|segment| (segment.end - segment.start).num_seconds())
          .sum::<i64>(),
        15
      );
      for segment in &intervals {
        for (idle_start, idle_end) in [(5, 20), (25, 40)] {
          let idle_start = start + chrono::Duration::seconds(idle_start);
          let idle_end = start + chrono::Duration::seconds(idle_end);
          assert!(segment.end <= idle_start || segment.start >= idle_end);
        }
      }
      for pair in intervals.windows(2) {
        assert!(pair[0].end <= pair[1].start);
      }
      ActivityStore::remove(&root).unwrap();
    }
  }

  #[test]
  fn continuously_advancing_input_evidence_keeps_sustained_activity() {
    let mut manager = recording_manager();
    let clock = Duration::ZERO;
    for second in [0, 5, 10, 15] {
      let idle = if second == 0 {
        Duration::ZERO
      } else {
        Duration::from_millis(200)
      };
      manager.observe_at(
        at(second),
        clock + Duration::from_secs(second as u64),
        idle,
        active("word"),
        partition_in(&Local, at(second)),
      );
    }
    manager.stop(at(15)).unwrap();
    let recorded = manager.days.values().flatten().collect::<Vec<_>>();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].start, at(0));
    assert_eq!(
      recorded[0].end,
      at(15) - chrono::Duration::milliseconds(200)
    );
  }

  #[test]
  fn resumed_input_before_midnight_is_attributed_from_the_next_foreground_sample() {
    let zone = FixedOffset::east_opt(0).unwrap();
    let start = Utc.with_ymd_and_hms(2026, 3, 10, 23, 59, 45).unwrap();
    let root = std::env::temp_dir()
      .join(format!("stella-midnight-resume-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([3; 32], root.clone());
    let mut manager = recording_manager();
    manager.persistence = ActivityPersistence::Encrypted(store.clone());
    let clock = Duration::ZERO;
    for (second, idle) in [(0, 0), (5, 0), (10, 5), (15, 1), (20, 0)] {
      let now = start + chrono::Duration::seconds(second);
      manager.observe_at(
        now,
        clock + Duration::from_secs(second as u64),
        Duration::from_secs(idle),
        active("word"),
        partition_in(&zone, now),
      );
      manager.flush(now).unwrap();
    }
    manager.stop(start + chrono::Duration::seconds(20)).unwrap();
    let mut recorded = Vec::new();
    for date in store.day_dates().unwrap() {
      for segment in store.load_day(date).unwrap() {
        assert_eq!(segment.start.with_timezone(&zone).date_naive(), date);
        assert_eq!(
          (segment.end - chrono::Duration::nanoseconds(1))
            .with_timezone(&zone)
            .date_naive(),
          date
        );
        recorded.push(segment);
      }
    }
    recorded.sort_by_key(|segment| segment.start);
    assert_eq!(recorded.len(), 2);
    assert_eq!(recorded[0].start, start);
    assert_eq!(recorded[0].end, start + chrono::Duration::seconds(5));
    assert_eq!(recorded[1].start, start + chrono::Duration::seconds(15));
    assert_eq!(recorded[1].end, start + chrono::Duration::seconds(20));
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn fractional_idle_at_the_initial_sample_keeps_advancing_input_activity() {
    let mut manager = recording_manager();
    let clock = Duration::ZERO;
    for second in [0, 5, 10] {
      manager.observe_at(
        at(second),
        clock + Duration::from_secs(second as u64),
        Duration::from_millis(200),
        active("word"),
        partition_in(&Local, at(second)),
      );
    }
    manager.stop(at(10)).unwrap();
    let recorded = manager.days.values().flatten().collect::<Vec<_>>();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].start, at(5));
    assert_eq!(
      recorded[0].end,
      at(10) - chrono::Duration::milliseconds(200)
    );
  }

  #[test]
  fn persisted_overlap_is_discarded_before_flush_or_close() {
    let root = std::env::temp_dir()
      .join(format!("stella-clock-restart-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([3; 32], root.clone());
    let day = local_date(at(0));
    store
      .save_day(
        day,
        &[ActivitySegment {
          app_identifier: "word".into(),
          app_name: "Word".into(),
          window_title: None,
          document: None,
          browser_host: None,
          matter_id: None,
          call: false,
          start: at(0),
          end: at(10),
        }],
      )
      .unwrap();
    let mut manager = recording_manager();
    manager.persistence = ActivityPersistence::Encrypted(store.clone());
    manager.observe(at(5), active("mail"));
    manager.observe(at(10), active("mail"));
    manager.flush(at(10)).unwrap();
    assert_eq!(store.load_day(day).unwrap().len(), 1);
    manager.observe(at(15), active("mail"));
    manager.stop(at(15)).unwrap();
    let persisted = store.load_day(day).unwrap();
    assert_eq!(persisted.len(), 2);
    assert_eq!(persisted[0].end, persisted[1].start);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn excluding_with_delete_removes_cold_encrypted_history_and_preserves_other_apps() {
    let root = std::env::temp_dir()
      .join(format!("stella-excluded-history-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([3; 32], root.clone());
    let day = local_date(at(0));
    let segment = |app: &str, start, end| ActivitySegment {
      app_identifier: app.into(),
      app_name: app.into(),
      window_title: Some(format!("{app} title")),
      document: Some(format!("/private/{app}.docx")),
      browser_host: None,
      matter_id: None,
      call: false,
      start: at(start),
      end: at(end),
    };
    store
      .save_day(day, &[segment("word", 0, 5), segment("mail", 5, 10)])
      .unwrap();
    let mut manager = recording_manager();
    manager.persistence = ActivityPersistence::Encrypted(store.clone());
    manager
      .exclude_app("word", "Word", ActivityHistoryDisposition::Delete)
      .unwrap();
    assert_eq!(store.load_day(day).unwrap(), [segment("mail", 5, 10)]);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn deleting_an_apps_history_forgets_the_skipped_rows_named_after_it() {
    let root = std::env::temp_dir()
      .join(format!("stella-skipped-history-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([3; 32], root.clone());
    let day = local_date(at(0));
    let segment = |app: &str, start, end| ActivitySegment {
      app_identifier: app.into(),
      app_name: app.into(),
      window_title: Some(format!("{app} title")),
      document: Some(format!("/private/{app}.docx")),
      browser_host: None,
      matter_id: None,
      call: false,
      start: at(start),
      end: at(end),
    };
    store
      .save_day(day, &[segment("word", 0, 5), segment("mail", 5, 10)])
      .unwrap();
    let skipped = [
      // Named by the deleted app's document and window: forgotten.
      "unmatched:document:/private/word.docx@0",
      "unmatched:window:word:word title@60000",
      // Still recorded, or naming no recorded detail: kept.
      "unmatched:window:mail:mail title@300000",
      "matter:lease",
      // Named by the stretch still being recorded, not yet in the day.
      "unmatched:app:notes@600000",
    ];
    let mut manager = recording_manager();
    manager.persistence = ActivityPersistence::Encrypted(store.clone());
    for id in skipped {
      manager.set_skipped(day, id.into(), true).unwrap();
    }
    manager.observe(at(10), active("notes"));
    manager
      .exclude_app("word", "Word", ActivityHistoryDisposition::Delete)
      .unwrap();
    assert_eq!(
      store.load_skipped(day).unwrap(),
      [
        "matter:lease",
        "unmatched:app:notes@600000",
        "unmatched:window:mail:mail title@300000"
      ]
    );
    ActivityStore::remove(&root).unwrap();
  }

  /// Everything a deletion may change, in memory and on disk.
  #[derive(Debug, PartialEq)]
  struct HistoryState {
    settings: ActivitySettings,
    days: BTreeMap<NaiveDate, Vec<ActivitySegment>>,
    dirty: BTreeSet<NaiveDate>,
    skipped: BTreeMap<NaiveDate, Vec<String>>,
    open: Option<ActivitySegment>,
    generation: u64,
    files: BTreeMap<PathBuf, Vec<u8>>,
  }

  fn history_state(manager: &ActivityManager, root: &std::path::Path) -> HistoryState {
    HistoryState {
      settings: manager.settings.clone(),
      days: manager.days.clone(),
      dirty: manager.dirty.clone(),
      skipped: manager.skipped.clone(),
      open: manager.open.as_ref().map(|open| open.segment.clone()),
      generation: manager.observation_generation,
      files: directory_bytes(root),
    }
  }

  fn directory_bytes(root: &std::path::Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut files = BTreeMap::new();
    for entry in std::fs::read_dir(root).unwrap() {
      let path = entry.unwrap().path();
      if path.is_dir() {
        files.extend(directory_bytes(&path));
      } else {
        files.insert(path.clone(), std::fs::read(&path).unwrap());
      }
    }
    files
  }

  /// A store that has recorded "mail" today and is still recording it, with
  /// "mail" and a skipped row of it stored yesterday.
  fn recording_mail(label: &str) -> (ActivityManager, ActivityStore, PathBuf) {
    let (today, yesterday) = deletion_days();
    let now = local_day_span(today).0 + chrono::Duration::hours(10);
    let root = std::env::temp_dir()
      .join(format!("stella-exclude-{label}-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([9; 32], root.clone());
    let earlier = local_day_span(yesterday).0 + chrono::Duration::hours(10);
    store
      .save_day(
        yesterday,
        &[ActivitySegment {
          app_identifier: "mail".into(),
          app_name: "Mail".into(),
          window_title: None,
          document: None,
          browser_host: None,
          matter_id: None,
          call: false,
          start: earlier,
          end: earlier + chrono::Duration::minutes(5),
        }],
      )
      .unwrap();
    store
      .save_skipped(yesterday, &["unmatched:app:mail@0".into()])
      .unwrap();
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(store.clone()),
      recording_settings(),
      now,
    );
    store.save_settings(&manager.settings).unwrap();
    for (seconds, app) in [(0, "word"), (10, "word"), (10, "mail"), (20, "mail")] {
      manager.observe(now + chrono::Duration::seconds(seconds), active(app));
    }
    manager.flush(now + chrono::Duration::seconds(20)).unwrap();
    manager.observe(now + chrono::Duration::seconds(25), active("mail"));
    (manager, store, root)
  }

  fn deletion_days() -> (NaiveDate, NaiveDate) {
    (
      NaiveDate::from_ymd_opt(2026, 3, 10).unwrap(),
      NaiveDate::from_ymd_opt(2026, 3, 9).unwrap(),
    )
  }

  #[test]
  fn a_pending_batch_on_any_day_refuses_app_deletion_and_changes_nothing() {
    let (today, yesterday) = deletion_days();
    let old = NaiveDate::from_ymd_opt(2025, 12, 1).unwrap();
    for pending_day in [today, yesterday, old] {
      let (mut manager, store, root) = recording_mail("pending");
      store.save_pending(pending_day, &review_batch()).unwrap();
      let before = history_state(&manager, &root);
      assert_eq!(
        manager.exclude_app("mail", "Mail", ActivityHistoryDisposition::Delete),
        Err(ActivityDeletionError::PendingBatch)
      );
      assert_eq!(history_state(&manager, &root), before);

      assert_eq!(
        manager.exclude_app("mail", "Mail", ActivityHistoryDisposition::Keep),
        Ok(ActivityDeletionOutcome::Deleted)
      );
      assert!(manager.is_excluded("mail"));

      // An app already on the list answers the same.
      let excluded = history_state(&manager, &root);
      assert_eq!(
        manager.exclude_app("mail", "Mail", ActivityHistoryDisposition::Delete),
        Err(ActivityDeletionError::PendingBatch)
      );
      assert_eq!(
        manager.exclude_app("mail", "Mail", ActivityHistoryDisposition::Keep),
        Ok(ActivityDeletionOutcome::Deleted)
      );
      assert_eq!(history_state(&manager, &root), excluded);
      ActivityStore::remove(&root).unwrap();
    }
  }

  #[test]
  fn a_pending_batch_in_memory_refuses_app_deletion_and_changes_nothing() {
    let mut manager = recording_manager();
    manager.observe(at(0), active("word"));
    manager.observe(at(5), active("word"));
    let date = local_date(at(0));
    manager.reserve_batch(date, review_batch()).unwrap();
    let days = manager.days.clone();
    assert_eq!(
      manager.exclude_app("word", "Word", ActivityHistoryDisposition::Delete),
      Err(ActivityDeletionError::PendingBatch)
    );
    assert!(!manager.is_excluded("word"));
    assert!(manager.open.is_some());
    assert_eq!(manager.days, days);
    assert_eq!(
      manager.exclude_app("word", "Word", ActivityHistoryDisposition::Keep),
      Ok(ActivityDeletionOutcome::Deleted)
    );
  }

  /// A merge that failed at start leaves a sidecar beside a readable day,
  /// whose batch is still waiting.
  #[test]
  fn a_pending_batch_beside_a_sidecar_refuses_app_deletion() {
    let (_, yesterday) = deletion_days();
    let (mut manager, store, root) = recording_mail("sidecar");
    store.save_pending(yesterday, &review_batch()).unwrap();
    let days = root.join("days");
    crate::local_store::EncryptedJsonFile::new(
      [9; 32],
      days.join(format!("{}.compat.json.enc", format_date(yesterday))),
      "activity",
    )
    .with_associated_data(format!("activity:day-compat:{}", format_date(yesterday)))
    .persist(&serde_json::json!({ "segments": [] }))
    .unwrap();
    let before = history_state(&manager, &root);
    assert_eq!(
      manager.exclude_app("mail", "Mail", ActivityHistoryDisposition::Delete),
      Err(ActivityDeletionError::PendingBatch)
    );
    assert_eq!(history_state(&manager, &root), before);
    ActivityStore::remove(&root).unwrap();
  }

  /// The sidecar of a day, sealed with `key`.
  fn write_sidecar(
    root: &std::path::Path,
    date: NaiveDate,
    key: [u8; 32],
    day: &serde_json::Value,
  ) {
    crate::local_store::EncryptedJsonFile::new(
      key,
      root
        .join("days")
        .join(format!("{}.compat.json.enc", format_date(date))),
      "activity",
    )
    .with_associated_data(format!("activity:day-compat:{}", format_date(date)))
    .persist(day)
    .unwrap();
  }

  #[test]
  fn an_expired_day_drops_a_sidecar_that_never_opens_and_shows_its_batch() {
    let (today, _) = deletion_days();
    let old = NaiveDate::from_ymd_opt(2025, 12, 1).unwrap();
    let now = local_day_span(today).0 + chrono::Duration::hours(10);
    for closed in [false, true] {
      let (mut manager, store, root) = recording_mail("damaged-sidecar");
      let batch = review_batch();
      store.save_pending(old, &batch).unwrap();
      if closed {
        store.close_batch(old, &batch.idempotency_key).unwrap();
      }
      // Sealed with another key: its bytes can be read and never open.
      write_sidecar(&root, old, [8; 32], &serde_json::json!({ "segments": [] }));
      manager.install(
        ActivityPersistence::Encrypted(store.clone()),
        recording_settings(),
        now,
      );
      assert!(manager.is_recording());
      let snapshot = manager.day_snapshot(
        old,
        now,
        &ActivityCaller::for_account_test(1, "fixture"),
        0,
        ActivityDetailsAccess::Ready,
      );
      if closed {
        assert!(!store.day_dates().unwrap().contains(&old));
        assert_eq!(snapshot.deletion_status, ActivityDeletionStatus::Available);
      } else {
        assert_eq!(snapshot.deletion_status, ActivityDeletionStatus::Pending);
        assert_eq!(snapshot.earliest_date, format_date(old));
        assert_eq!(snapshot.pending_batch, Some(batch.clone()));
        assert!(!snapshot.unreadable);
        // Once the batch is settled, the day expires.
        store.cancel_pending(old, &batch.idempotency_key).unwrap();
        manager.prune_expired(now).unwrap();
        assert!(!store.day_dates().unwrap().contains(&old));
      }
      ActivityStore::remove(&root).unwrap();
    }
  }

  #[test]
  fn an_expired_day_with_a_batch_keeps_a_sidecar_an_update_can_open() {
    let (today, _) = deletion_days();
    let old = NaiveDate::from_ymd_opt(2025, 12, 1).unwrap();
    let now = local_day_span(today).0 + chrono::Duration::hours(10);
    for closed in [false, true] {
      let (mut manager, store, root) = recording_mail("newer-sidecar");
      let batch = review_batch();
      store.save_pending(old, &batch).unwrap();
      if closed {
        store.close_batch(old, &batch.idempotency_key).unwrap();
      }
      let newer = serde_json::json!({ "segments": "future-shape" });
      write_sidecar(&root, old, [9; 32], &newer);
      let history = || {
        ["json.enc", "compat.json.enc"].map(|suffix| {
          std::fs::read(
            root
              .join("days")
              .join(format!("{}.{suffix}", format_date(old))),
          )
          .unwrap()
        })
      };
      let before = history();
      manager.install(
        ActivityPersistence::Encrypted(store),
        recording_settings(),
        now,
      );
      assert_eq!(history(), before);
      assert!(matches!(
        manager.persistence,
        ActivityPersistence::Incompatible(_)
      ));
      ActivityStore::remove(&root).unwrap();
    }
  }

  #[test]
  fn recording_goes_on_beside_a_damaged_day_with_an_empty_sidecar() {
    let (today, _) = deletion_days();
    let now = local_day_span(today).0 + chrono::Duration::hours(10);
    let (mut manager, store, root) = recording_mail("empty-sidecar");
    let main_path = root
      .join("days")
      .join(format!("{}.json.enc", format_date(today)));
    std::fs::write(&main_path, b"damaged").unwrap();
    write_sidecar(
      &root,
      today,
      [9; 32],
      &serde_json::json!({ "segments": [] }),
    );
    manager.install(
      ActivityPersistence::Encrypted(store.clone()),
      recording_settings(),
      now,
    );
    assert!(manager.is_recording());
    for seconds in [0, 10] {
      manager.observe(now + chrono::Duration::seconds(seconds), active("word"));
    }
    manager.stop(now + chrono::Duration::seconds(10)).unwrap();
    assert_eq!(store.load_day(today).unwrap().len(), 1);
    assert_eq!(std::fs::read(&main_path).unwrap(), b"damaged");
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn a_day_that_only_waits_for_the_merge_asks_for_a_restart() {
    let (today, _) = deletion_days();
    let yesterday = today.pred_opt().unwrap();
    let now = local_day_span(today).0 + chrono::Duration::hours(10);
    let f = newer_day_fixture("restart", today, false);
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(f.store.clone()),
      recording_settings(),
      now,
    );
    let recorded = ActivitySegment {
      app_identifier: "mail".into(),
      app_name: "Mail".into(),
      window_title: None,
      document: None,
      browser_host: None,
      matter_id: None,
      call: false,
      start: local_day_span(yesterday).0 + chrono::Duration::hours(9),
      end: local_day_span(yesterday).0 + chrono::Duration::hours(10),
    };
    f.store.save_day(yesterday, &[recorded]).unwrap();
    let day_state = |manager: &ActivityManager, date| {
      let snapshot = manager.day_snapshot(
        date,
        now,
        &ActivityCaller::for_account_test(1, "fixture"),
        0,
        ActivityDetailsAccess::Ready,
      );
      serde_json::to_value(&snapshot).unwrap()["newerFormatDay"].clone()
    };
    assert_eq!(day_state(&manager, yesterday), serde_json::Value::Null);
    crate::local_store::EncryptedJsonFile::new(
      [9; 32],
      f.root
        .join("days")
        .join(format!("{}.compat.json.enc", format_date(yesterday))),
      "activity",
    )
    .with_associated_data(format!("activity:day-compat:{}", format_date(yesterday)))
    .persist(&serde_json::json!({ "segments": [] }))
    .unwrap();
    assert_eq!(day_state(&manager, yesterday), "restart");
    assert_eq!(day_state(&manager, today), "update");

    // An update restarts stella too, so it covers both kinds of day.
    let mut exclude = || {
      let outcome = manager
        .exclude_app("mail", "Mail", ActivityHistoryDisposition::Delete)
        .unwrap();
      serde_json::to_value(outcome).unwrap()
    };
    assert_eq!(exclude(), "newerDaysKept");
    std::fs::remove_file(&f.primary_path).unwrap();
    assert_eq!(exclude(), "unmergedDaysKept");
    ActivityStore::remove(&f.root).unwrap();
  }

  /// A merge that failed at start leaves a sidecar beside a readable day. The
  /// day waits for the next start: until then its main file is never taken
  /// for deleted, nor written over.
  #[test]
  fn app_deletion_beside_a_readable_day_waits_for_the_next_merge() {
    let (today, _) = deletion_days();
    let now = local_day_span(today).0 + chrono::Duration::hours(10);
    let root = std::env::temp_dir()
      .join(format!("stella-exclude-unmerged-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([9; 32], root.clone());
    let segment = |app: &str, from: i64, to: i64| ActivitySegment {
      app_identifier: app.into(),
      app_name: app.into(),
      window_title: None,
      document: None,
      browser_host: None,
      matter_id: None,
      call: false,
      start: now - chrono::Duration::minutes(from),
      end: now - chrono::Duration::minutes(to),
    };
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(store.clone()),
      recording_settings(),
      now,
    );
    store
      .save_day(today, &[segment("word", 90, 60), segment("mail", 60, 40)])
      .unwrap();
    let days = root.join("days");
    let main_path = days.join(format!("{}.json.enc", format_date(today)));
    let sidecar_path = days.join(format!("{}.compat.json.enc", format_date(today)));
    crate::local_store::EncryptedJsonFile::new(
      [9; 32],
      sidecar_path.clone(),
      "activity",
    )
    .with_associated_data(format!("activity:day-compat:{}", format_date(today)))
    .persist(&serde_json::json!({ "segments": [segment("mail", 30, 20)] }))
    .unwrap();
    let main_bytes = std::fs::read(&main_path).unwrap();

    for _ in 0..2 {
      assert_eq!(
        manager.exclude_app("mail", "Mail", ActivityHistoryDisposition::Delete),
        Ok(ActivityDeletionOutcome::UnmergedDaysKept)
      );
      assert!(store.load_day(today).unwrap().is_empty());
      assert_eq!(std::fs::read(&main_path).unwrap(), main_bytes);
    }

    for seconds in [0, 10] {
      manager.observe(now + chrono::Duration::seconds(seconds), active("word"));
    }
    manager.stop(now + chrono::Duration::seconds(10)).unwrap();
    assert_eq!(std::fs::read(&main_path).unwrap(), main_bytes);

    let apps = || {
      store
        .load_day(today)
        .unwrap()
        .into_iter()
        .map(|segment| segment.app_identifier)
        .collect::<Vec<_>>()
    };
    let mut reopened = ActivityManager::new();
    reopened.install(
      ActivityPersistence::Encrypted(store.clone()),
      recording_settings(),
      now + chrono::Duration::minutes(1),
    );
    assert!(!sidecar_path.exists());
    assert_eq!(apps(), ["word", "mail", "word"]);
    assert_eq!(
      reopened.exclude_app("mail", "Mail", ActivityHistoryDisposition::Delete),
      Ok(ActivityDeletionOutcome::Deleted)
    );
    assert_eq!(apps(), ["word", "word"]);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn an_unreadable_day_refuses_app_deletion_and_changes_nothing() {
    let (_, yesterday) = deletion_days();
    for with_sidecar in [false, true] {
      let (mut manager, _, root) = recording_mail("unreadable");
      let path = root
        .join("days")
        .join(format!("{}.json.enc", format_date(yesterday)));
      if with_sidecar {
        crate::local_store::EncryptedJsonFile::new(
          [9; 32],
          root
            .join("days")
            .join(format!("{}.compat.json.enc", format_date(yesterday))),
          "activity",
        )
        .with_associated_data(format!("activity:day-compat:{}", format_date(yesterday)))
        .persist(&serde_json::json!({ "segments": [] }))
        .unwrap();
      }
      std::fs::write(&path, b"damaged").unwrap();
      let before = history_state(&manager, &root);
      assert_eq!(
        manager.exclude_app("mail", "Mail", ActivityHistoryDisposition::Delete),
        Err(ActivityDeletionError::Unreadable)
      );
      assert_eq!(history_state(&manager, &root), before);
      ActivityStore::remove(&root).unwrap();
    }
  }

  /// A batch inside a day from a newer release cannot be read, so it cannot
  /// refuse; its file stays as it is and the answer says so.
  #[test]
  fn app_deletion_leaves_a_newer_day_and_its_batch_untouched() {
    let (today, yesterday) = deletion_days();
    let now = local_day_span(today).0 + chrono::Duration::hours(10);
    for v1_payload in [false, true] {
      let f = newer_day_fixture("exclude-newer", yesterday, v1_payload);
      let mut manager = ActivityManager::new();
      manager.install(
        ActivityPersistence::Encrypted(f.store.clone()),
        recording_settings(),
        now,
      );
      for (seconds, app) in [(0, "mail"), (10, "mail"), (10, "word"), (20, "word")] {
        manager.observe(now + chrono::Duration::seconds(seconds), active(app));
      }
      manager.stop(now + chrono::Duration::seconds(20)).unwrap();

      assert_eq!(
        manager.exclude_app("mail", "Mail", ActivityHistoryDisposition::Delete),
        Ok(ActivityDeletionOutcome::NewerDaysKept)
      );
      assert!(manager.is_excluded("mail"));
      assert_eq!(std::fs::read(&f.primary_path).unwrap(), f.primary_bytes);
      assert!(!f.compat_path.exists());
      let remaining = f.store.load_day(today).unwrap();
      assert_eq!(remaining.len(), 1);
      assert_eq!(remaining[0].app_identifier, "word");
      ActivityStore::remove(&f.root).unwrap();
    }
  }

  /// A write can still fail after every check: the answer is an error, and
  /// the same deletion asked again finishes.
  #[cfg(unix)]
  #[test]
  fn app_deletion_that_fails_on_a_write_says_so_and_finishes_when_asked_again() {
    let (today, yesterday) = deletion_days();
    let (mut manager, store, root) = recording_mail("write-failure");
    let path = root
      .join("days")
      .join(format!("{}.json.enc", format_date(today)));
    std::fs::remove_file(&path).unwrap();
    std::os::unix::fs::symlink(root.join("elsewhere"), &path).unwrap();
    assert!(matches!(
      manager.exclude_app("mail", "Mail", ActivityHistoryDisposition::Delete),
      Err(ActivityDeletionError::Unavailable(_))
    ));

    std::fs::remove_file(&path).unwrap();
    assert_eq!(
      manager.exclude_app("mail", "Mail", ActivityHistoryDisposition::Delete),
      Ok(ActivityDeletionOutcome::Deleted)
    );
    assert!(manager.is_excluded("mail"));
    assert!(store.load_day(yesterday).unwrap().is_empty());
    assert!(store.load_skipped(yesterday).unwrap().is_empty());
    let remaining = store.load_day(today).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].app_identifier, "word");
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn blocked_stores_refuse_app_deletion_with_their_own_reason() {
    let root = PathBuf::from("blocked-history");
    let unavailable = || {
      ActivityDeletionError::Unavailable(
        "activity recovery state is unavailable".to_string(),
      )
    };
    for (persistence, expected) in [
      (
        ActivityPersistence::Unreadable(root.clone()),
        ActivityDeletionError::Unreadable,
      ),
      (
        ActivityPersistence::KeyMissing(root.clone()),
        ActivityDeletionError::KeyMissing,
      ),
      (
        ActivityPersistence::Incompatible(root.clone()),
        ActivityDeletionError::Incompatible,
      ),
      (ActivityPersistence::Initializing, unavailable()),
      (ActivityPersistence::KeychainNotAnswering, unavailable()),
      (
        ActivityPersistence::DeletionOnly(root.clone()),
        unavailable(),
      ),
      (ActivityPersistence::KeyUnreadable(root), unavailable()),
    ] {
      let mut manager = ActivityManager::new();
      manager.persistence = persistence;
      let settings = manager.settings.clone();
      assert_eq!(
        manager.exclude_app("mail", "Mail", ActivityHistoryDisposition::Delete),
        Err(expected)
      );
      assert_eq!(manager.settings, settings);
    }
  }

  #[test]
  fn clock_corrections_never_overlap_intervals_or_delay_monotonic_flush() {
    for correction in [-120, -10, 10, 120, 3600] {
      let mut manager = recording_manager();
      let clock = Duration::ZERO;
      for (tick, wall, app) in [
        (0, 0, "a"),
        (5, 5, "a"),
        (10, 10, "b"),
        (15, 15 + correction, "b"),
        (20, 20 + correction, "c"),
        (25, 25 + correction, "c"),
      ] {
        manager.observe_at(
          at(wall),
          clock + Duration::from_secs(tick),
          Duration::ZERO,
          active(app),
          partition_in(&Local, at(wall)),
        );
      }
      manager.stop(at(30 + correction)).unwrap();
      let all = manager.days.values().flatten().collect::<Vec<_>>();
      for pair in all.windows(2) {
        assert!(pair[0].end <= pair[1].start);
      }
      assert!(all.iter().all(|segment| segment.start < segment.end));
      assert!(
        all
          .iter()
          .map(|segment| (segment.end - segment.start).num_seconds())
          .sum::<i64>()
          <= 25
      );
      manager.last_flush = Some(clock);
      assert!(!manager.flush_due(clock + Duration::from_secs(59)));
      assert!(manager.flush_due(clock + Duration::from_secs(60)));
    }
  }

  // A pinned timezone with one transition supplies gap, fold and whole-date
  // cases without depending on the host zone or adding a timezone database.
  #[derive(Clone)]
  struct TransitionZone {
    before: FixedOffset,
    after: FixedOffset,
    transition: chrono::NaiveDateTime,
    local_lookups: std::cell::Cell<usize>,
  }

  impl TimeZone for TransitionZone {
    type Offset = FixedOffset;
    fn from_offset(offset: &FixedOffset) -> Self {
      Self {
        before: *offset,
        after: *offset,
        transition: chrono::NaiveDateTime::MIN,
        local_lookups: std::cell::Cell::new(0),
      }
    }
    fn offset_from_local_date(
      &self,
      date: &NaiveDate,
    ) -> chrono::MappedLocalTime<FixedOffset> {
      self.offset_from_local_datetime(&date.and_hms_opt(0, 0, 0).unwrap())
    }
    fn offset_from_local_datetime(
      &self,
      local: &chrono::NaiveDateTime,
    ) -> chrono::MappedLocalTime<FixedOffset> {
      self.local_lookups.set(self.local_lookups.get() + 1);
      let valid = |offset: FixedOffset| {
        let utc =
          *local - chrono::Duration::seconds(i64::from(offset.local_minus_utc()));
        self.offset_from_utc_datetime(&utc) == offset
      };
      match (valid(self.before), valid(self.after)) {
        (true, true) if self.before != self.after => {
          if self.before.local_minus_utc() > self.after.local_minus_utc() {
            chrono::MappedLocalTime::Ambiguous(self.before, self.after)
          } else {
            chrono::MappedLocalTime::Ambiguous(self.after, self.before)
          }
        }
        (true, _) => chrono::MappedLocalTime::Single(self.before),
        (_, true) => chrono::MappedLocalTime::Single(self.after),
        _ => chrono::MappedLocalTime::None,
      }
    }
    fn offset_from_utc_date(&self, date: &NaiveDate) -> FixedOffset {
      self.offset_from_utc_datetime(&date.and_hms_opt(0, 0, 0).unwrap())
    }
    fn offset_from_utc_datetime(&self, utc: &chrono::NaiveDateTime) -> FixedOffset {
      if *utc < self.transition {
        self.before
      } else {
        self.after
      }
    }
  }

  #[test]
  fn day_boundaries_resolve_midnight_gaps_folds_and_skipped_dates() {
    for (before, after, transition) in [
      (0, 64, Utc.with_ymd_and_hms(2026, 3, 10, 0, 0, 0).unwrap()),
      (
        0,
        86399,
        Utc.with_ymd_and_hms(2026, 3, 10, 0, 0, 0).unwrap(),
      ),
      (
        -3 * 3600,
        -2 * 3600,
        Utc.with_ymd_and_hms(2018, 11, 4, 3, 0, 0).unwrap(),
      ),
      (
        -2 * 3600,
        -3 * 3600,
        Utc.with_ymd_and_hms(2018, 2, 18, 3, 0, 0).unwrap(),
      ),
      (
        -10 * 3600,
        14 * 3600,
        Utc.with_ymd_and_hms(2011, 12, 30, 10, 0, 0).unwrap(),
      ),
    ] {
      let zone = TransitionZone {
        before: FixedOffset::east_opt(before).unwrap(),
        after: FixedOffset::east_opt(after).unwrap(),
        transition: transition.naive_utc(),
        local_lookups: std::cell::Cell::new(0),
      };
      if before > after {
        let fold_date = NaiveDate::from_ymd_opt(2018, 2, 18).unwrap();
        assert!(matches!(
          zone.from_local_datetime(&fold_date.and_hms_opt(0, 0, 0).unwrap()),
          chrono::MappedLocalTime::Ambiguous(_, _)
        ));
        assert_eq!(
          day_start(&zone, fold_date),
          Utc.with_ymd_and_hms(2018, 2, 18, 2, 0, 0).unwrap()
        );
      }
      let original = ActivitySegment {
        app_identifier: "word".into(),
        app_name: "Word".into(),
        window_title: None,
        document: None,
        browser_host: None,
        matter_id: None,
        call: false,
        start: transition - chrono::Duration::seconds(5),
        end: transition + chrono::Duration::seconds(5),
      };
      let boundary_date = original
        .start
        .with_timezone(&zone)
        .date_naive()
        .succ_opt()
        .unwrap();
      zone.local_lookups.set(0);
      let boundary = day_start(&zone, boundary_date);
      assert!(zone.local_lookups.get() < 1600);
      assert!(boundary > original.start);
      if after > before {
        assert_eq!(boundary, transition);
      }
      let pieces = split_by_day_in(&zone, original.clone());
      assert_eq!(
        pieces
          .iter()
          .map(|(_, piece)| (piece.end - piece.start).num_seconds())
          .sum::<i64>(),
        10
      );
      assert_eq!(pieces.first().unwrap().1.start, original.start);
      assert_eq!(pieces.last().unwrap().1.end, original.end);
      for (date, piece) in pieces {
        assert_eq!(piece.start.with_timezone(&zone).date_naive(), date);
        assert_eq!(
          (piece.end - chrono::Duration::nanoseconds(1))
            .with_timezone(&zone)
            .date_naive(),
          date
        );
      }
    }
  }

  #[test]
  fn restart_in_a_different_zone_cannot_overlap_retained_account_history() {
    let root = std::env::temp_dir().join(format!(
      "stella-zone-clock-restart-{}",
      uuid::Uuid::new_v4()
    ));
    let store = ActivityStore::new([3; 32], root.clone());
    let utc = FixedOffset::east_opt(0).unwrap();
    let west = FixedOffset::west_opt(3600).unwrap();
    let start = Utc.with_ymd_and_hms(2026, 3, 10, 0, 30, 0).unwrap();
    let settings = ActivitySettings {
      recording_status: ActivityRecordingStatus::Recording,
      ..ActivitySettings::default()
    };
    let mut first = ActivityManager::new();
    first.install_account(
      (1, "same-account".into()),
      ActivityPersistence::Encrypted(store.clone()),
      settings.clone(),
      at(0),
    );
    let clock = Duration::ZERO;
    for second in [0, 5, 10, 15] {
      let now = start + chrono::Duration::seconds(second);
      first.observe_at(
        now,
        clock + Duration::from_secs(second as u64),
        Duration::ZERO,
        active("word"),
        partition_in(&utc, now),
      );
    }
    first.stop(start + chrono::Duration::seconds(15)).unwrap();
    let mut restarted = ActivityManager::new();
    restarted.install_account(
      (2, "same-account".into()),
      ActivityPersistence::Encrypted(store.clone()),
      settings,
      at(0),
    );
    assert_eq!(restarted.namespace.as_deref(), Some("same-account"));
    assert_eq!(
      restarted.wall_floor,
      Some(start + chrono::Duration::seconds(15))
    );
    for second in [5, 10, 15, 20] {
      let now = start + chrono::Duration::seconds(second);
      restarted.observe_at(
        now,
        clock + Duration::from_secs((second - 5) as u64),
        Duration::ZERO,
        active("mail"),
        partition_in(&west, now),
      );
      restarted.flush(now).unwrap();
    }
    restarted
      .stop(start + chrono::Duration::seconds(20))
      .unwrap();
    let mut intervals = store
      .day_dates()
      .unwrap()
      .into_iter()
      .flat_map(|date| store.load_day(date).unwrap())
      .collect::<Vec<_>>();
    intervals.sort_by_key(|segment| segment.start);
    assert_eq!(intervals.len(), 2);
    assert_eq!(intervals[0].start, start);
    assert_eq!(intervals[0].end, intervals[1].start);
    assert_eq!(intervals[1].end, start + chrono::Duration::seconds(20));
    assert_eq!(store.day_dates().unwrap().len(), 2);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn an_unreadable_retained_day_prevents_recording_after_installation() {
    let root = std::env::temp_dir().join(format!(
      "stella-unreadable-boundary-{}",
      uuid::Uuid::new_v4()
    ));
    let store = ActivityStore::new([3; 32], root.clone());
    let path = root.join("days/2026-03-10.json.enc");
    local_store::create_private_dir(path.parent().unwrap()).unwrap();
    std::fs::write(&path, b"unreadable ciphertext").unwrap();
    let mut manager = ActivityManager::new();
    manager.install_account(
      (1, "same-account".into()),
      ActivityPersistence::Encrypted(store),
      ActivitySettings {
        recording_status: ActivityRecordingStatus::Recording,
        ..ActivitySettings::default()
      },
      at(0),
    );
    assert_eq!(
      manager.persistence_status(),
      ActivityPersistenceStatus::DeletionOnly
    );
    assert!(!manager.is_recording());
    assert!(!manager.accepts_observation(manager.observation_generation, true));
    assert_eq!(
      manager.settings.recording_status,
      ActivityRecordingStatus::Off
    );
    assert_eq!(std::fs::read(&path).unwrap(), b"unreadable ciphertext");
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn timezone_changes_keep_flushed_prefixes_in_their_opening_partition_once() {
    let root =
      std::env::temp_dir().join(format!("stella-zone-prefix-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([3; 32], root.clone());
    let mut manager = recording_manager();
    manager.persistence = ActivityPersistence::Encrypted(store.clone());
    let utc = FixedOffset::east_opt(0).unwrap();
    let west = FixedOffset::west_opt(3600).unwrap();
    let start = Utc.with_ymd_and_hms(2026, 3, 10, 0, 30, 0).unwrap();
    let clock = Duration::ZERO;
    for second in [0, 5] {
      let now = start + chrono::Duration::seconds(second);
      manager.observe_at(
        now,
        clock + Duration::from_secs(second as u64),
        Duration::ZERO,
        active("word"),
        partition_in(&utc, now),
      );
    }
    manager.flush(start).unwrap();
    for second in [10, 15] {
      let now = start + chrono::Duration::seconds(second);
      manager.observe_at(
        now,
        clock + Duration::from_secs(second as u64),
        Duration::ZERO,
        active("word"),
        partition_in(&west, now),
      );
    }
    manager.stop(start).unwrap();
    let mut intervals = store
      .day_dates()
      .unwrap()
      .into_iter()
      .flat_map(|date| store.load_day(date).unwrap())
      .collect::<Vec<_>>();
    intervals.sort_by_key(|segment| segment.start);
    assert_eq!(
      intervals
        .iter()
        .map(|segment| (segment.end - segment.start).num_seconds())
        .sum::<i64>(),
      15
    );
    for pair in intervals.windows(2) {
      assert_eq!(pair[0].end, pair[1].start);
    }
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn deletion_only_preserves_days_whose_pending_state_cannot_be_read() {
    let root =
      std::env::temp_dir().join(format!("stella-retention-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([3; 32], root.clone());
    let date = local_date(at(0));
    store
      .save_day(
        date,
        &[ActivitySegment {
          app_identifier: "word".into(),
          app_name: "Word".into(),
          window_title: None,
          document: None,
          browser_host: None,
          matter_id: None,
          call: false,
          start: at(0),
          end: at(5),
        }],
      )
      .unwrap();
    let pending = review_batch();
    store.save_pending(date, &pending).unwrap();
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::DeletionOnly(root.clone()),
      ActivitySettings::default(),
      at(0),
    );
    assert!(
      !manager
        .prune_expired(at(0) + chrono::Duration::days(40))
        .unwrap()
    );
    assert_eq!(store.load_day(date).unwrap().len(), 1);
    assert_eq!(store.load_pending(date).unwrap(), Some(pending));
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn frontend_retention_contract_matches_native_values() {
    let contract: serde_json::Value =
      serde_json::from_str(include_str!("../../fixtures/activity-contract.json"))
        .unwrap();
    let native = ActivityRetention::ALL
      .iter()
      .map(|retention| serde_json::to_value(retention).unwrap())
      .collect::<Vec<_>>();
    assert_eq!(contract["retentions"], serde_json::Value::Array(native));
    assert_eq!(contract["maxMetadataBytes"], MAX_DETAIL_BYTES);
    let deletion_statuses = ActivityDeletionStatus::ALL
      .iter()
      .map(|status| {
        let serde_json::Value::String(name) = serde_json::to_value(status).unwrap()
        else {
          panic!("activity deletion status must serialize as a string");
        };
        (name, serde_json::Value::Bool(true))
      })
      .collect::<serde_json::Map<_, _>>();
    assert_eq!(
      contract["deletionStatuses"],
      serde_json::Value::Object(deletion_statuses)
    );
    let deletion_outcomes = [
      ActivityDeletionOutcome::Deleted,
      ActivityDeletionOutcome::NewerDaysKept,
      ActivityDeletionOutcome::UnmergedDaysKept,
    ]
    .iter()
    .map(|outcome| {
      let serde_json::Value::String(name) = serde_json::to_value(outcome).unwrap()
      else {
        panic!("activity deletion outcome must serialize as a string");
      };
      (name, serde_json::Value::Bool(true))
    })
    .collect::<serde_json::Map<_, _>>();
    assert_eq!(
      contract["deletionOutcomes"],
      serde_json::Value::Object(deletion_outcomes)
    );
    let snapshot = ActivityManager::new().day_snapshot(
      local_date(at(0)),
      at(0),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Disabled,
    );
    assert_eq!(
      serde_json::to_value(&snapshot).unwrap()["newerFormatDay"],
      serde_json::Value::Null
    );
    assert_eq!(
      contract["newerFormatDays"],
      serde_json::json!({
        (serde_json::to_value(NewerFormatDay::Update).unwrap().as_str().unwrap()): true,
        (serde_json::to_value(NewerFormatDay::Restart).unwrap().as_str().unwrap()): true,
      })
    );
    let details_access = ActivityDetailsAccess::ALL
      .iter()
      .map(|access| serde_json::to_value(access).unwrap())
      .collect::<Vec<_>>();
    assert_eq!(
      contract["detailsAccess"],
      serde_json::Value::Array(details_access)
    );
    let days = ActivityRetention::ALL
      .iter()
      .map(|retention| serde_json::json!(retention.days()))
      .collect::<Vec<_>>();
    assert_eq!(contract["retentionDays"], serde_json::Value::Array(days));
    let statuses = [
      ActivityRecordingStatus::Off,
      ActivityRecordingStatus::Recording,
      ActivityRecordingStatus::Paused,
    ]
    .iter()
    .map(|status| serde_json::to_value(status).unwrap())
    .collect::<Vec<_>>();
    assert_eq!(
      contract["recordingStatuses"],
      serde_json::Value::Array(statuses)
    );
    let stop_reasons = crate::activity_capture::StopReason::ALL
      .iter()
      .map(|reason| {
        let serde_json::Value::String(name) = serde_json::to_value(reason).unwrap()
        else {
          panic!("an activity stop reason must serialize as a string");
        };
        (name, serde_json::Value::Bool(true))
      })
      .collect::<serde_json::Map<_, _>>();
    assert_eq!(
      contract["stopReasons"],
      serde_json::Value::Object(stop_reasons)
    );
    assert_eq!(contract["gapDisplays"], name_set(GapDisplay::ALL));
    assert_eq!(contract["gapEnds"], name_set(GapEnd::ALL));
    let calendar_sources = [
      ActivityCalendarSource::Off,
      ActivityCalendarSource::Microsoft365,
    ]
    .iter()
    .map(|source| serde_json::to_value(source).unwrap())
    .collect::<Vec<_>>();
    assert_eq!(
      contract["calendarSources"],
      serde_json::Value::Array(calendar_sources)
    );
    assert_eq!(contract["changedEvent"], CHANGED_EVENT);
  }

  /// The serialized names of `values`, as the contract's key sets list them.
  fn name_set<T: Serialize>(values: &[T]) -> serde_json::Value {
    serde_json::Value::Object(
      values
        .iter()
        .map(|value| {
          let serde_json::Value::String(name) = serde_json::to_value(value).unwrap()
          else {
            panic!("a contract value must serialize as a string");
          };
          (name, serde_json::Value::Bool(true))
        })
        .collect(),
    )
  }

  /// The local stella AI approval is gone: drafting consent lives on the
  /// server. A saved approval stays in the file as an unknown key and grants
  /// nothing.
  #[test]
  fn a_saved_local_ai_approval_is_kept_but_grants_nothing() {
    let saved: ActivitySettings = serde_json::from_value(serde_json::json!({
      "recordingStatus": "recording",
      "retention": "month",
      "narrativeAssist": "always",
    }))
    .unwrap();
    assert_eq!(saved.extra["narrativeAssist"], "always");
    assert_eq!(
      serde_json::to_value(&saved).unwrap()["narrativeAssist"],
      "always"
    );
    let mut manager = recording_manager();
    manager.settings = saved;
    let settings = manager.settings_snapshot(
      local_date(at(0)),
      at(0),
      &ActivitySettingsCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert!(
      serde_json::to_value(&settings)
        .unwrap()
        .get("narrativeAssist")
        .is_none()
    );
  }

  pub(super) fn call(identifier: &str, window_title: Option<&str>) -> Observation {
    Observation::Call {
      identifier: identifier.to_string(),
      name: identifier.to_uppercase(),
      window_title: window_title.map(str::to_string),
      browser_host: None,
      in_background: false,
      privacy: CapturedWindowPrivacy::Ordinary,
    }
  }

  /// Samples every five seconds from `from` to `to` inclusive with fresh
  /// input, as the sampler reports both foreground apps and calls.
  fn observe_span(
    manager: &mut ActivityManager,
    from: i64,
    to: i64,
    observation: impl Fn(i64) -> Observation,
  ) {
    for second in (from..=to).step_by(5) {
      manager.observe(at(second), observation(second));
    }
  }

  fn call_flags(manager: &ActivityManager) -> Vec<bool> {
    manager
      .days
      .values()
      .flatten()
      .map(|segment| segment.call)
      .collect()
  }

  #[test]
  fn scoped_exclusions_cut_off_call_metadata_without_losing_call_time() {
    let mut manager = recording_manager();
    let app = "chrome.exe";
    manager
      .set_browser_title_capture(app, app, true, at(0))
      .unwrap();
    for (time, title, host, privacy, in_background) in [
      (
        0,
        Some("Smlouva – Hovor"),
        Some("meet.google.com"),
        CapturedWindowPrivacy::Ordinary,
        false,
      ),
      (
        5,
        Some("Smlouva – Hovor"),
        Some("meet.google.com"),
        CapturedWindowPrivacy::Ordinary,
        false,
      ),
      (
        10,
        None,
        None,
        CapturedWindowPrivacy::ScopedExclusion,
        false,
      ),
      (15, None, None, CapturedWindowPrivacy::Ordinary, true),
      (
        20,
        Some("Porada"),
        None,
        CapturedWindowPrivacy::Ordinary,
        false,
      ),
      (
        25,
        Some("Porada"),
        None,
        CapturedWindowPrivacy::Ordinary,
        false,
      ),
    ] {
      manager.observe(
        at(time),
        Observation::Call {
          identifier: app.into(),
          name: "Google Chrome".into(),
          window_title: title.map(str::to_owned),
          browser_host: host.map(str::to_owned),
          in_background,
          privacy,
        },
      );
    }
    let (segments, _) = manager.day_segments(local_date(at(0)));
    assert_eq!(segments.len(), 3);
    assert_eq!(segments[0].browser_host.as_deref(), Some("meet.google.com"));
    assert_eq!(segments[2].window_title.as_deref(), Some("Porada"));
    let hidden = &segments[1];
    assert!(hidden.call);
    assert_eq!((hidden.start, hidden.end), (at(10), at(20)));
    assert_eq!(
      (&hidden.window_title, &hidden.document, &hidden.browser_host),
      (&None, &None, &None)
    );
  }

  #[test]
  fn a_background_browser_call_keeps_its_site_across_midnight() {
    let midnight = Utc.with_ymd_and_hms(2026, 12, 1, 0, 0, 0).unwrap();
    let mut manager = recording_manager();
    let browser = "chrome.exe";
    let before = midnight - chrono::Duration::seconds(5);
    manager.set_capture_details(true, before).unwrap();
    manager
      .set_browser_title_capture(browser, browser, true, before)
      .unwrap();
    for (offset, host) in [(-5, Some("meet.google.com")), (0, None), (5, None)] {
      let instant = midnight + chrono::Duration::seconds(offset);
      manager.observe_at(
        instant,
        Duration::from_secs(u64::try_from(offset + 5).unwrap()),
        Duration::ZERO,
        Observation::Call {
          identifier: browser.into(),
          name: "Google Chrome".into(),
          window_title: None,
          browser_host: host.map(str::to_owned),
          in_background: host.is_none(),
          privacy: CapturedWindowPrivacy::Ordinary,
        },
        partition_in(&Utc, instant),
      );
    }
    let (segments, _) = manager.day_segments(midnight.date_naive());
    assert_eq!(segments.len(), 1);
    assert_eq!(segments[0].browser_host.as_deref(), Some("meet.google.com"));
    assert_eq!(segments[0].start, midnight);
  }

  #[test]
  fn a_browser_call_uses_the_service_only_when_the_host_is_recorded() {
    let mut manager = recording_manager();
    manager.set_capture_details(true, at(0)).unwrap();
    let browser = "chrome.exe";
    manager
      .set_browser_title_capture(browser, browser, true, at(0))
      .unwrap();
    for (second, host) in [
      (0, "meet.google.com"),
      (5, "meet.google.com"),
      (10, "other.meet.google.com"),
      (15, "other.meet.google.com"),
    ] {
      manager.observe(
        at(second),
        Observation::Call {
          identifier: browser.into(),
          name: "Google Chrome".into(),
          window_title: None,
          browser_host: Some(host.into()),
          in_background: false,
          privacy: CapturedWindowPrivacy::Ordinary,
        },
      );
    }
    let snapshot = manager.day_snapshot(
      local_date(at(0)),
      at(15),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    let names = |snapshot: &ActivityDaySnapshot| {
      snapshot
        .segments
        .iter()
        .map(|segment| segment.app_name.clone())
        .collect::<Vec<_>>()
    };
    assert_eq!(names(&snapshot), ["Google Meet", "Google Chrome"]);
    assert_eq!(
      snapshot.segments[1].browser_host.as_deref(),
      Some("other.meet.google.com")
    );
    manager
      .set_browser_title_capture(browser, browser, false, at(15))
      .unwrap();
    let snapshot = manager.day_snapshot(
      local_date(at(0)),
      at(15),
      &ActivityCaller::for_account_test(1, "fixture"),
      0,
      ActivityDetailsAccess::Ready,
    );
    assert_eq!(names(&snapshot), ["Google Chrome", "Google Chrome"]);
    assert!(
      snapshot
        .segments
        .iter()
        .all(|segment| segment.browser_host.is_none())
    );
  }

  #[test]
  fn a_listened_call_counts_whole_and_ends_at_its_last_sample() {
    let mut manager = recording_manager();
    observe_span(&mut manager, 0, 60, |_| active("word"));
    observe_span(&mut manager, 65, 2465, |_| call("teams", None));
    // The first sample after the call reports 40 minutes without input.
    manager.observe(
      at(2470),
      Observation::Idle {
        idle: Duration::from_secs(2410),
        display: GapDisplay::StayedOn,
      },
    );
    manager.stop(at(2470)).unwrap();
    assert_eq!(
      segments(&manager),
      [("word".to_string(), 0, 65), ("teams".to_string(), 65, 2465)]
    );
    assert_eq!(call_flags(&manager), [false, true]);
  }

  #[test]
  fn a_call_stays_apart_from_the_same_app_in_front() {
    let mut manager = recording_manager();
    observe_span(&mut manager, 0, 30, |_| active("teams"));
    observe_span(&mut manager, 35, 90, |_| call("teams", None));
    observe_span(&mut manager, 95, 120, |_| active("teams"));
    manager.stop(at(120)).unwrap();
    assert_eq!(
      segments(&manager),
      [
        ("teams".to_string(), 0, 35),
        ("teams".to_string(), 35, 90),
        ("teams".to_string(), 95, 120),
      ]
    );
    assert_eq!(call_flags(&manager), [false, true, false]);
  }

  #[test]
  fn an_excluded_call_app_records_nothing() {
    let mut manager = recording_manager();
    manager.settings.excluded_apps = vec![AppExclusion::new("teams", "Teams").unwrap()];
    observe_span(&mut manager, 0, 60, |_| call("teams", None));
    manager.stop(at(60)).unwrap();
    assert!(segments(&manager).is_empty());
  }

  #[test]
  fn a_call_keeps_the_first_title_its_window_showed() {
    let mut manager = recording_manager();
    manager.settings.capture_details = true;
    observe_span(&mut manager, 0, 60, |second| match second {
      0..=15 => call("teams", None),
      20..=40 => call("teams", Some("Nájem skladu | Microsoft Teams")),
      _ => call("teams", Some("Chat | Microsoft Teams")),
    });
    manager.stop(at(60)).unwrap();
    let recorded: Vec<_> = manager.days.values().flatten().collect();
    assert_eq!(recorded.len(), 1);
    assert_eq!(
      recorded[0].window_title.as_deref(),
      Some("Nájem skladu | Microsoft Teams")
    );
  }

  #[test]
  fn files_written_before_calls_read_as_no_call_and_detection_on() {
    let segment: ActivitySegment = serde_json::from_value(serde_json::json!({
      "appIdentifier": "word",
      "appName": "Word",
      "start": "2026-03-10T12:00:00Z",
      "end": "2026-03-10T12:30:00Z",
    }))
    .unwrap();
    assert!(!segment.call);
    // Only call segments carry the field, so other segments stay unchanged.
    assert!(
      serde_json::to_value(&segment)
        .unwrap()
        .get("call")
        .is_none()
    );
    let call = ActivitySegment {
      call: true,
      ..segment
    };
    let written = serde_json::to_value(&call).unwrap();
    assert_eq!(written["call"], true);
    assert!(
      serde_json::from_value::<ActivitySegment>(written)
        .unwrap()
        .call
    );

    let settings: ActivitySettings = serde_json::from_value(serde_json::json!({
      "recordingStatus": "recording",
      "retention": "month",
    }))
    .unwrap();
    assert!(!settings.ignore_calls);
  }

  #[test]
  fn turning_call_detection_off_ends_an_ongoing_call_and_persists() {
    let mut manager = recording_manager();
    observe_span(&mut manager, 0, 60, |_| call("teams", None));
    manager.set_detect_calls(false, at(65)).unwrap();
    assert!(manager.settings.ignore_calls);
    assert_eq!(segments(&manager), [("teams".to_string(), 0, 60)]);
    // Repeating the choice changes nothing; turning it back on restores it.
    manager.set_detect_calls(false, at(70)).unwrap();
    assert!(manager.settings.ignore_calls);
    manager.set_detect_calls(true, at(75)).unwrap();
    assert!(!manager.settings.ignore_calls);
  }

  /// One sampler iteration at `now`, `idle` after the last input, with the
  /// monotonic clock following the wall clock unless the test moves it.
  fn sample_gap_at(
    manager: &mut ActivityManager,
    now: DateTime<Utc>,
    monotonic: Duration,
    idle: Duration,
    observation: Observation,
  ) {
    manager.observe_at(now, monotonic, idle, observation, partition_in(&Local, now));
  }

  /// Drives samples every five seconds from `from` to `to` (seconds after
  /// `at(0)`), input last seen at `last_input`; idle samples report
  /// `display`.
  fn idle_span(
    manager: &mut ActivityManager,
    span: (i64, i64),
    last_input: i64,
    display: impl Fn(i64) -> GapDisplay,
  ) {
    for second in (span.0..=span.1).step_by(5) {
      let idle = Duration::from_secs(u64::try_from(second - last_input).unwrap());
      let observation = if idle >= IDLE_THRESHOLD {
        Observation::Idle {
          idle,
          display: display(second),
        }
      } else {
        active("word")
      };
      sample_gap_at(manager, at(second), monotonic_at(second), idle, observation);
    }
  }

  fn monotonic_at(second: i64) -> Duration {
    Duration::from_secs(u64::try_from(100_000 + second).unwrap())
  }

  fn active_at(manager: &mut ActivityManager, second: i64) {
    sample_gap_at(
      manager,
      at(second),
      monotonic_at(second),
      Duration::ZERO,
      active("word"),
    );
  }

  fn gaps(manager: &ActivityManager) -> Vec<(i64, i64, GapEnd, GapDisplay)> {
    manager
      .gaps
      .values()
      .flatten()
      .map(|gap| {
        (
          (gap.start - at(0)).num_seconds(),
          (gap.end - at(0)).num_seconds(),
          gap.ended_by,
          gap.display,
        )
      })
      .collect()
  }

  #[test]
  fn input_on_the_lock_screen_is_time_away_on_both_platforms() {
    for lock_screen in ["com.apple.loginwindow", "LockApp.exe", "LogonUI.exe"] {
      let mut manager = recording_manager();
      for second in (0..=100).step_by(5) {
        active_at(&mut manager, second);
      }
      // Locked at 100 s; from 650 s the member wakes the screen and types a
      // password, so input is fresh while the lock screen is in front.
      for second in (105..=700).step_by(5) {
        let last_input = if second < 650 { 100 } else { second };
        let idle = Duration::from_secs(u64::try_from(second - last_input).unwrap());
        let observation = lock_screen_observation(lock_screen, idle).unwrap();
        sample_gap_at(
          &mut manager,
          at(second),
          monotonic_at(second),
          idle,
          observation,
        );
      }
      active_at(&mut manager, 705);

      // Word before the lock, nothing on the lock screen, Word again after.
      assert_eq!(
        segments(&manager),
        [("word".into(), 0, 100)],
        "{lock_screen}"
      );
      assert_eq!(
        manager
          .open
          .as_ref()
          .map(|open| (open.segment.app_identifier.as_str(), open.segment.start)),
        Some(("word", at(705))),
        "{lock_screen}"
      );
      assert_eq!(
        gaps(&manager),
        [(100, 705, GapEnd::Input, GapDisplay::Locked)],
        "{lock_screen}"
      );
    }
    assert!(lock_screen_observation("com.microsoft.Word", Duration::ZERO).is_none());
  }

  #[test]
  fn a_gap_is_kept_from_five_minutes_to_four_hours() {
    assert_eq!(MIN_GAP.to_std().unwrap(), IDLE_THRESHOLD);
    let gap = |seconds: i64| ActivityGap {
      start: at(0),
      end: at(seconds),
      ended_by: GapEnd::Input,
      display: GapDisplay::StayedOn,
    };
    assert!(!gap(4 * 60 + 59).kept());
    assert!(gap(5 * 60).kept());
    assert!(gap(4 * 60 * 60).kept());
    assert!(!gap(4 * 60 * 60 + 1).kept());
  }

  #[test]
  fn an_idle_stretch_is_kept_as_a_gap_between_recorded_activity() {
    let mut manager = recording_manager();
    for second in (0..=100).step_by(5) {
      active_at(&mut manager, second);
    }
    let mut tracker = crate::idle_time::IdleTracker::default();
    tracker
      .accept(monotonic_at(100), Some(Duration::ZERO))
      .unwrap();
    for second in (105..=1200).step_by(5) {
      let clock = monotonic_at(second);
      let idle = Duration::from_secs(u64::try_from(second - 100).unwrap());
      let observation = if idle >= IDLE_THRESHOLD {
        Observation::Idle {
          idle,
          display: GapDisplay::StayedOn,
        }
      } else {
        active("word")
      };
      let now = at(second);
      manager
        .commit_observation(ObservationCommit {
          generation: manager.observation_generation,
          enabled: true,
          now,
          monotonic: clock,
          idle: Some(tracker.accept(clock, Some(idle)).unwrap()),
          observation,
          partition: partition_in(&Local, now),
        })
        .unwrap();
    }
    active_at(&mut manager, 1205);
    active_at(&mut manager, 1210);
    manager.stop(at(1210)).unwrap();

    assert_eq!(
      segments(&manager),
      [("word".into(), 0, 100), ("word".into(), 1205, 1210)]
    );
    assert_eq!(
      gaps(&manager),
      [(100, 1205, GapEnd::Input, GapDisplay::StayedOn)]
    );
  }

  #[test]
  fn a_sleep_shorter_than_five_minutes_leaves_no_gap() {
    for (back_after, kept) in [(299, false), (300, true)] {
      let mut manager = recording_manager();
      for second in (0..=100).step_by(5) {
        active_at(&mut manager, second);
      }
      // macOS stops the monotonic clock while asleep.
      sample_gap_at(
        &mut manager,
        at(100 + back_after),
        monotonic_at(105),
        Duration::ZERO,
        active("word"),
      );
      let expected = if kept {
        vec![(100, 100 + back_after, GapEnd::Input, GapDisplay::Slept)]
      } else {
        Vec::new()
      };
      assert_eq!(gaps(&manager), expected, "back after {back_after} s");
    }
  }

  #[test]
  fn a_gap_over_four_hours_is_not_kept() {
    for (away, kept) in [(4 * 60 * 60, true), (4 * 60 * 60 + 5, false)] {
      let mut manager = recording_manager();
      active_at(&mut manager, 0);
      active_at(&mut manager, 5);
      idle_span(&mut manager, (10, 5 + away - 5), 5, |_| {
        GapDisplay::StayedOn
      });
      active_at(&mut manager, 5 + away);
      assert_eq!(gaps(&manager).len(), usize::from(kept), "away {away} s");
    }
  }

  #[test]
  fn a_lock_or_a_sleep_names_the_whole_gap() {
    let mut manager = recording_manager();
    active_at(&mut manager, 0);
    active_at(&mut manager, 5);
    idle_span(&mut manager, (10, 900), 5, |second| {
      if (600..700).contains(&second) {
        GapDisplay::Locked
      } else {
        GapDisplay::StayedOn
      }
    });
    active_at(&mut manager, 905);
    // Locked for a while, then the display slept for an hour.
    idle_span(&mut manager, (910, 1500), 905, |second| {
      if second < 1300 {
        GapDisplay::Locked
      } else {
        GapDisplay::StayedOn
      }
    });
    sample_gap_at(
      &mut manager,
      at(5100),
      monotonic_at(1505),
      Duration::from_secs(5100 - 905),
      Observation::Idle {
        idle: Duration::from_secs(5100 - 905),
        display: GapDisplay::StayedOn,
      },
    );
    sample_gap_at(
      &mut manager,
      at(5105),
      monotonic_at(1510),
      Duration::ZERO,
      active("word"),
    );

    assert_eq!(
      gaps(&manager),
      [
        (5, 905, GapEnd::Input, GapDisplay::Locked),
        (905, 5105, GapEnd::Input, GapDisplay::Slept),
      ]
    );
  }

  #[test]
  fn a_stop_or_a_clock_set_back_ends_a_gap_at_its_last_sample() {
    let mut manager = recording_manager();
    active_at(&mut manager, 0);
    active_at(&mut manager, 5);
    idle_span(&mut manager, (10, 900), 5, |_| GapDisplay::StayedOn);
    manager.stop(at(905)).unwrap();
    assert_eq!(
      gaps(&manager),
      [(5, 900, GapEnd::Stop, GapDisplay::StayedOn)]
    );

    let mut manager = recording_manager();
    active_at(&mut manager, 0);
    active_at(&mut manager, 5);
    idle_span(&mut manager, (10, 900), 5, |_| GapDisplay::StayedOn);
    sample_gap_at(
      &mut manager,
      at(400),
      monotonic_at(905),
      Duration::ZERO,
      active("word"),
    );
    assert_eq!(
      gaps(&manager),
      [(5, 900, GapEnd::Stop, GapDisplay::StayedOn)]
    );
  }

  #[test]
  fn a_call_without_input_is_never_inside_a_gap() {
    let mut manager = recording_manager();
    for second in (0..=60).step_by(5) {
      active_at(&mut manager, second);
    }
    for second in (65..=1200).step_by(5) {
      sample_gap_at(
        &mut manager,
        at(second),
        monotonic_at(second),
        Duration::ZERO,
        call("teams", None),
      );
    }
    // Input last came at 60 s, before the call.
    idle_span(&mut manager, (1205, 1600), 60, |_| GapDisplay::StayedOn);
    active_at(&mut manager, 1605);

    assert_eq!(
      gaps(&manager),
      [(1200, 1605, GapEnd::Input, GapDisplay::StayedOn)]
    );
  }

  #[test]
  fn a_gap_across_midnight_is_split_between_the_days() {
    let date = NaiveDate::from_ymd_opt(2026, 3, 10).unwrap();
    let midnight = local_midnight(date.succ_opt().unwrap());
    let offset = (midnight - at(0)).num_seconds();
    let mut manager = recording_manager();
    active_at(&mut manager, offset - 1200);
    active_at(&mut manager, offset - 1195);
    idle_span(
      &mut manager,
      (offset - 1190, offset + 600),
      offset - 1195,
      |_| GapDisplay::StayedOn,
    );
    active_at(&mut manager, offset + 605);

    assert_eq!(
      gaps(&manager),
      [
        (offset - 1195, offset, GapEnd::DayEnd, GapDisplay::StayedOn),
        (offset, offset + 605, GapEnd::Input, GapDisplay::StayedOn),
      ]
    );
    assert_eq!(
      manager.gaps.keys().copied().collect::<Vec<_>>(),
      [date, date.succ_opt().unwrap()]
    );
  }

  #[test]
  fn gaps_are_written_with_the_day_and_old_days_read_without_them() {
    let root =
      std::env::temp_dir().join(format!("stella-gaps-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([7; 32], root.clone());
    let date = local_date(at(0));
    store
      .save_day(
        date,
        &[ActivitySegment {
          app_identifier: "word".into(),
          app_name: "Word".into(),
          window_title: None,
          document: None,
          browser_host: None,
          matter_id: None,
          call: false,
          start: at(0),
          end: at(5),
        }],
      )
      .unwrap();
    // A file written before gaps existed reads as having none.
    assert!(store.load_gaps(date).unwrap().is_empty());

    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(store.clone()),
      ActivitySettings {
        recording_status: ActivityRecordingStatus::Recording,
        ..ActivitySettings::default()
      },
      at(5),
    );
    active_at(&mut manager, 10);
    active_at(&mut manager, 15);
    idle_span(&mut manager, (20, 700), 15, |_| GapDisplay::Locked);
    active_at(&mut manager, 705);
    manager.stop(at(710)).unwrap();

    let saved = store.load_gaps(date).unwrap();
    assert_eq!(
      saved,
      [ActivityGap {
        start: at(15),
        end: at(705),
        ended_by: GapEnd::Input,
        display: GapDisplay::Locked,
      }]
    );
    assert_eq!(store.load_day(date).unwrap().len(), 2);
    std::fs::remove_dir_all(root).unwrap();
  }

  /// A recording manager on `store`, as a new process installs it.
  fn restarted_on(store: &ActivityStore, now: DateTime<Utc>) -> ActivityManager {
    let mut manager = ActivityManager::new();
    manager.install(
      ActivityPersistence::Encrypted(store.clone()),
      ActivitySettings {
        recording_status: ActivityRecordingStatus::Recording,
        ..ActivitySettings::default()
      },
      now,
    );
    manager
  }

  #[test]
  fn a_gap_after_a_restart_starts_after_the_call_an_earlier_run_recorded() {
    let root =
      std::env::temp_dir().join(format!("stella-gaps-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([7; 32], root.clone());
    let date = local_date(at(0));
    let mut first = restarted_on(&store, at(0));
    active_at(&mut first, 0);
    for second in (5..=600).step_by(5) {
      sample_gap_at(
        &mut first,
        at(second),
        monotonic_at(second),
        Duration::ZERO,
        call("teams", None),
      );
    }
    first.stop(at(600)).unwrap();
    let call_end = store
      .load_day(date)
      .unwrap()
      .iter()
      .filter(|segment| segment.call)
      .map(|segment| segment.end)
      .max()
      .unwrap();
    assert_eq!(call_end, at(600));

    // The app restarts while the computer stays idle; input last came
    // before the call.
    let mut restarted = restarted_on(&store, at(605));
    idle_span(&mut restarted, (605, 1200), 0, |_| GapDisplay::StayedOn);
    active_at(&mut restarted, 1205);
    restarted.stop(at(1210)).unwrap();

    assert_eq!(
      store.load_gaps(date).unwrap(),
      [ActivityGap {
        start: call_end,
        end: at(1205),
        ended_by: GapEnd::Input,
        display: GapDisplay::StayedOn,
      }]
    );
    std::fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn a_restart_never_records_inside_a_gap_an_earlier_run_kept() {
    let root =
      std::env::temp_dir().join(format!("stella-gaps-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([7; 32], root.clone());
    let date = local_date(at(0));
    let mut first = restarted_on(&store, at(0));
    for second in (0..=100).step_by(5) {
      active_at(&mut first, second);
    }
    idle_span(&mut first, (105, 1200), 100, |_| GapDisplay::StayedOn);
    first.stop(at(1200)).unwrap();
    let kept = store.load_gaps(date).unwrap();
    assert_eq!(
      kept,
      [ActivityGap {
        start: at(100),
        end: at(1200),
        ended_by: GapEnd::Stop,
        display: GapDisplay::StayedOn,
      }]
    );

    // A new process whose clock was set back into the kept gap.
    let mut restarted = restarted_on(&store, at(900));
    for second in (900..=1000).step_by(5) {
      active_at(&mut restarted, second);
    }
    restarted.stop(at(1000)).unwrap();
    for segment in store.load_day(date).unwrap() {
      assert!(
        segment.end <= kept[0].start || segment.start >= kept[0].end,
        "recorded time inside a kept gap"
      );
    }
    std::fs::remove_dir_all(root).unwrap();
  }

  /// Whatever the samples, recorded time and gaps never overlap, every gap
  /// is within the kept range and inside its day, and gaps never overlap
  /// each other: what the member may attest is never recorded time.
  #[test]
  fn recorded_time_and_gaps_never_overlap() {
    for seed in 0..64_u64 {
      let mut random = SplitMix(seed);
      let mut manager = recording_manager();
      let mut wall = 0_i64;
      let mut monotonic = 0_i64;
      let mut last_input = 0_i64;
      for _ in 0..400 {
        match random.below(20) {
          // Sleep: wall time passes, the monotonic clock barely moves.
          0 => {
            wall += i64::try_from(60 * (1 + random.below(300))).unwrap();
            monotonic += 5;
          }
          // A clock set back.
          1 => {
            wall -= i64::try_from(1 + random.below(900)).unwrap();
            monotonic += 5;
          }
          // Paused, then resumed at the next sample.
          2 => {
            manager.stop(at(wall)).unwrap();
            continue;
          }
          _ => {
            wall += 5;
            monotonic += 5;
          }
        }
        let observation = match random.below(10) {
          0..=3 => {
            last_input = wall;
            active(if random.below(2) == 0 { "word" } else { "mail" })
          }
          4 => {
            last_input = wall;
            call("teams", None)
          }
          _ => {
            let idle = wall - last_input;
            if idle >= 300 {
              Observation::Idle {
                idle: Duration::from_secs(u64::try_from(idle).unwrap()),
                display: GapDisplay::ALL[usize::try_from(random.below(3)).unwrap()],
              }
            } else {
              active("word")
            }
          }
        };
        let idle =
          Duration::from_secs(u64::try_from((wall - last_input).max(0)).unwrap());
        let idle = match observation {
          Observation::Call { .. } => Duration::ZERO,
          _ => idle,
        };
        sample_gap_at(
          &mut manager,
          at(wall),
          Duration::from_secs(u64::try_from(100_000 + monotonic).unwrap()),
          idle,
          observation,
        );
      }
      manager.stop(at(wall)).unwrap();

      for (date, day_gaps) in &manager.gaps {
        let (day_start, day_end) = local_day_span(*date);
        for pair in day_gaps.windows(2) {
          assert!(pair[0].end <= pair[1].start, "seed {seed}: gaps overlap");
        }
        for gap in day_gaps {
          assert!(gap.kept(), "seed {seed}: a gap outside the kept range");
          assert!(
            gap.start >= day_start && gap.end <= day_end,
            "seed {seed}: a gap outside its day"
          );
          for segment in manager.days.get(date).into_iter().flatten() {
            assert!(
              segment.end <= gap.start || segment.start >= gap.end,
              "seed {seed}: recorded time inside a gap"
            );
          }
        }
      }
    }
  }

  #[test]
  fn calendar_events_stay_off_until_the_user_turns_them_on() {
    let settings: ActivitySettings = serde_json::from_value(serde_json::json!({
      "recordingStatus": "recording",
      "retention": "month",
    }))
    .unwrap();
    assert_eq!(settings.calendar_source, ActivityCalendarSource::Off);
    assert_eq!(
      ActivitySettings::default().calendar_source,
      ActivityCalendarSource::Off
    );
    let mut manager = recording_manager();
    manager
      .set_calendar_source(ActivityCalendarSource::Microsoft365)
      .unwrap();
    assert_eq!(
      manager.calendar_source(),
      ActivityCalendarSource::Microsoft365
    );
    let written = serde_json::to_value(&manager.settings).unwrap();
    assert_eq!(written["calendarSource"], "microsoft365");
    manager
      .set_calendar_source(ActivityCalendarSource::Off)
      .unwrap();
    assert_eq!(manager.calendar_source(), ActivityCalendarSource::Off);
  }

  #[test]
  fn a_keychain_call_that_does_not_answer_is_given_up_and_not_repeated() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    static ABANDONED: AtomicUsize = AtomicUsize::new(0);
    let answer = Duration::from_secs(5);
    let give_up = Duration::from_millis(20);
    // An answer and an error come back as they are.
    assert_eq!(bounded_keychain(&ABANDONED, answer, || Ok(7)), Some(Ok(7)));
    assert_eq!(
      bounded_keychain(&ABANDONED, answer, || Err::<u8, _>("denied".to_string())),
      Some(Err(StoreKeyError::Unreadable("denied".into())))
    );
    // A call that hangs is given up.
    let (release, released) = std::sync::mpsc::channel::<()>();
    assert_eq!(
      bounded_keychain(&ABANDONED, give_up, move || {
        released
          .recv()
          .map(|()| 1)
          .map_err(|error| error.to_string())
      }),
      None
    );
    // While it hangs, no other call starts.
    let started = Arc::new(AtomicBool::new(false));
    let call_started = Arc::clone(&started);
    assert_eq!(
      bounded_keychain(&ABANDONED, answer, move || {
        call_started.store(true, Ordering::SeqCst);
        Ok(2)
      }),
      None
    );
    assert!(!started.load(Ordering::SeqCst));
    // Releasing the hung reader ends it; nobody waits for its answer.
    drop(release);
  }

  #[test]
  fn an_abandoned_keychain_call_counts_until_it_answers() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let abandoned = AtomicUsize::new(0);
    // Given up while waiting: counted until the reader answers.
    let hung = Mutex::new(KeychainCall::Waiting);
    assert!(keychain_given_up(&hung, &abandoned));
    assert_eq!(abandoned.load(Ordering::SeqCst), 1);
    keychain_answered(&hung, &abandoned);
    assert_eq!(abandoned.load(Ordering::SeqCst), 0);
    // Answered as the wait ended: never counted.
    let late = Mutex::new(KeychainCall::Waiting);
    keychain_answered(&late, &abandoned);
    assert!(!keychain_given_up(&late, &abandoned));
    assert_eq!(abandoned.load(Ordering::SeqCst), 0);
  }

  #[test]
  fn a_store_that_cannot_open_names_why_for_its_account() {
    use crate::activity_capture::{FailedStore, StoreFailure};
    let root = PathBuf::from("activity-store");
    let cases = [
      (ActivityPersistence::Initializing, None),
      (ActivityPersistence::MemoryOnly, None),
      (
        ActivityPersistence::KeychainNotAnswering,
        Some(StoreFailure::KeychainNotAnswering),
      ),
      (
        ActivityPersistence::KeyUnreadable(root.clone()),
        Some(StoreFailure::KeyUnavailable),
      ),
      (
        ActivityPersistence::KeyMissing(root.clone()),
        Some(StoreFailure::KeyUnavailable),
      ),
      (
        ActivityPersistence::DeletionOnly(root.clone()),
        Some(StoreFailure::Unreadable),
      ),
      (
        ActivityPersistence::Unreadable(root.clone()),
        Some(StoreFailure::Unreadable),
      ),
      (
        ActivityPersistence::Incompatible(root),
        Some(StoreFailure::Unreadable),
      ),
    ];
    for (persistence, expected) in cases {
      let mut manager = ActivityManager::new();
      manager.install_account(
        (1, CAPTURE_NAMESPACE.into()),
        persistence,
        ActivitySettings::default(),
        at(0),
      );
      assert_eq!(
        manager.failed_store(),
        expected.map(|failure| FailedStore {
          namespace: CAPTURE_NAMESPACE.into(),
          failure,
        })
      );
    }
    // A Keychain that did not answer is asked again: the store does not count
    // as open.
    let mut waiting = ActivityManager::new();
    waiting.install_account(
      (1, CAPTURE_NAMESPACE.into()),
      ActivityPersistence::KeychainNotAnswering,
      ActivitySettings::default(),
      at(0),
    );
    assert!(!waiting.is_initialized());
    // Without an account, nothing is named.
    assert_eq!(ActivityManager::new().failed_store(), None);
  }
}
