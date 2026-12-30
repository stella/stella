//! Tells the member, through a system notification, when an AI sign-in that
//! worked before stops working (ChatGPT, Claude Code, or Antigravity).
//!
//! State is persisted on disk (`ai-sign-in-notice-v1.json`) with no tokens or
//! credentials: only whether each tool was previously observed signed in and
//! when the last expiry notification was shown. That lets us:
//! - stay silent for tools never signed in or signed out on purpose;
//! - notify once immediately when an expiry is first observed;
//! - remind at most once every 7 days while it stays expired, across restarts;
//! - reset when the tool signs in again.
//!
//! Clicking the notification opens Settings > AI scrolled to that tool's row.
//! Notifications are shown only when notification permission is already
//! granted, so no permission prompt appears unexpectedly.

use std::{
  collections::BTreeMap,
  fs,
  path::{Path, PathBuf},
  sync::Mutex,
  time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::{
  AgentSettingsFocus, SettingsView,
  chatgpt_auth::{ChatGptAuth, ChatGptState},
  claude_code_auth::{ClaudeCodeAuth, ClaudeCodeStatus},
  desktop_runner::member_agents::{self, AntigravityCliStatus},
  feature_gate::{DesktopFeature, FeatureGates},
  permissions::{self, Permission, PermissionStatus},
};

const STORE_FILE_NAME: &str = "ai-sign-in-notice-v1.json";
/// At most one reminder every 7 days while a sign-in remains expired.
pub const REMINDER_INTERVAL_SECS: i64 = 7 * 24 * 60 * 60;
/// Startup delay so initial launch work settles before checking sign-ins.
const STARTUP_CHECK_DELAY: Duration = Duration::from_secs(15);
/// Short poll tick so OS sleep does not stretch the 24-hour wall-clock cadence.
const CHECK_POLL_INTERVAL: Duration = Duration::from_secs(30 * 60);
/// Wall-clock interval between daily health checks.
pub const DAILY_CHECK_INTERVAL_SECS: i64 = 24 * 60 * 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckKind {
  Startup,
  Daily,
}

/// Whether the Antigravity check should ask the CLI freshly instead of reading
/// a cached report: startup reuses the runner's fresh probe, while the daily
/// check refreshes so a sign-in that expired while idle is noticed.
pub const fn antigravity_refresh(kind: CheckKind) -> bool {
  matches!(kind, CheckKind::Daily)
}

/// Pure wall-clock decision for whether the daily check is due at `now_secs`.
/// If the clock moved backwards (`now_secs < last_check_secs`), clamps the
/// baseline to `now_secs` so the next check runs 24 hours from now.
pub fn daily_check_due(last_check_secs: &mut i64, now_secs: i64) -> bool {
  if now_secs < *last_check_secs {
    *last_check_secs = now_secs;
    return false;
  }
  if now_secs.saturating_sub(*last_check_secs) >= DAILY_CHECK_INTERVAL_SECS {
    *last_check_secs = now_secs;
    return true;
  }
  false
}

const TITLE_KEY: &str = "agentSubscriptions.expiredNotice.title";
const BODY_KEY: &str = "agentSubscriptions.expiredNotice.body";

/// Distinct notification IDs per tool so clicking opens that exact row.
const NOTIFICATION_ID_CHATGPT: i32 = 0x5a10_0001;
const NOTIFICATION_ID_CLAUDE_CODE: i32 = 0x5a10_0002;
const NOTIFICATION_ID_ANTIGRAVITY: i32 = 0x5a10_0003;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiTool {
  ChatGpt,
  ClaudeCode,
  Antigravity,
}

impl AiTool {
  const fn notification_id(self) -> i32 {
    match self {
      Self::ChatGpt => NOTIFICATION_ID_CHATGPT,
      Self::ClaudeCode => NOTIFICATION_ID_CLAUDE_CODE,
      Self::Antigravity => NOTIFICATION_ID_ANTIGRAVITY,
    }
  }

  const fn from_notification_id(id: i32) -> Option<Self> {
    match id {
      NOTIFICATION_ID_CHATGPT => Some(Self::ChatGpt),
      NOTIFICATION_ID_CLAUDE_CODE => Some(Self::ClaudeCode),
      NOTIFICATION_ID_ANTIGRAVITY => Some(Self::Antigravity),
      _ => None,
    }
  }

  const fn title_key(self) -> &'static str {
    match self {
      Self::ChatGpt => "agentSubscriptions.chatGpt",
      Self::ClaudeCode => "agentSubscriptions.claudeCode.title",
      Self::Antigravity => "agentSubscriptions.antigravity.title",
    }
  }

  const fn settings_view(self) -> SettingsView {
    match self {
      Self::ChatGpt => SettingsView::Agents(AgentSettingsFocus::Row(
        crate::AgentSettingsRow::Codex,
      )),
      Self::ClaudeCode => SettingsView::Agents(AgentSettingsFocus::Row(
        crate::AgentSettingsRow::ClaudeCode,
      )),
      Self::Antigravity => SettingsView::Agents(AgentSettingsFocus::Row(
        crate::AgentSettingsRow::Antigravity,
      )),
    }
  }
}

/// Outcome of inspecting one tool's sign-in state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ObservedSignIn {
  /// The tool is currently signed in and working.
  SignedIn,
  /// The tool is no longer signed in (may be expired if previously signed in).
  NotSignedIn,
  /// Explicitly known to need re-authentication (e.g. ChatGPT `NeedsReconnect`).
  Expired,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolNoticeState {
  /// True once this tool was observed signed in, cleared on explicit sign-out.
  pub was_signed_in: bool,
  /// Unix timestamp (seconds) of the last expiry notification for this episode.
  #[serde(default)]
  pub last_notified_at_secs: Option<i64>,
}

/// Reservation returned when an observation decides to show a notification.
/// The 7-day window is reserved atomically under the lock so concurrent checks
/// cannot both notify; if showing the notification fails or is suppressed,
/// pass this back to `release_reservation`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NotificationReservation {
  pub tool: AiTool,
  pub reserved_at_secs: i64,
  pub previous_notified_at_secs: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticeStore {
  #[serde(default)]
  pub tools: BTreeMap<AiTool, ToolNoticeState>,
}

impl NoticeStore {
  pub fn load(path: &Path) -> Self {
    fs::read_to_string(path)
      .ok()
      .and_then(|raw| serde_json::from_str(&raw).ok())
      .unwrap_or_default()
  }

  pub fn save(&self, path: &Path) {
    let Some(parent) = path.parent() else {
      return;
    };
    if let Err(error) = fs::create_dir_all(parent) {
      tracing::warn!(%error, "ai sign-in notice directory could not be created");
      return;
    }
    let Ok(bytes) = serde_json::to_vec_pretty(self) else {
      return;
    };
    let tmp = path.with_extension("json.tmp");
    if let Err(error) = fs::write(&tmp, bytes) {
      tracing::warn!(%error, "ai sign-in notice state could not be written");
      return;
    }
    if let Err(error) = fs::rename(&tmp, path) {
      tracing::warn!(%error, "ai sign-in notice state could not be saved");
      let _ = fs::remove_file(&tmp);
    }
  }

  /// Records an explicit user sign-out: clears history so no expiry reminder
  /// fires for an intentional sign-out. Returns whether state changed.
  pub fn record_signed_out(&mut self, tool: AiTool) -> bool {
    let entry = self.tools.entry(tool).or_default();
    if !entry.was_signed_in && entry.last_notified_at_secs.is_none() {
      return false;
    }
    entry.was_signed_in = false;
    entry.last_notified_at_secs = None;
    true
  }

  /// Updates state from an observed sign-in status at `now_secs` and, if a
  /// notification is due, atomically reserves the 7-day window. Returns
  /// `(reservation, dirty_without_reservation)`.
  pub fn observe_and_reserve(
    &mut self,
    tool: AiTool,
    observed: ObservedSignIn,
    now_secs: i64,
  ) -> (Option<NotificationReservation>, bool) {
    let entry = self.tools.entry(tool).or_default();
    match observed {
      ObservedSignIn::SignedIn => {
        let dirty = !entry.was_signed_in || entry.last_notified_at_secs.is_some();
        entry.was_signed_in = true;
        entry.last_notified_at_secs = None;
        (None, dirty)
      }
      ObservedSignIn::NotSignedIn => {
        if !entry.was_signed_in {
          return (None, false);
        }
        // If the system clock was set back so last_notified is in the future,
        // clamp it to now so reminders resume 7 days from now instead of staying silent.
        if entry
          .last_notified_at_secs
          .is_some_and(|last| last > now_secs)
        {
          entry.last_notified_at_secs = Some(now_secs);
          return (None, true);
        }
        if !due(entry.last_notified_at_secs, now_secs) {
          return (None, false);
        }
        let previous = entry.last_notified_at_secs;
        entry.last_notified_at_secs = Some(now_secs);
        (
          Some(NotificationReservation {
            tool,
            reserved_at_secs: now_secs,
            previous_notified_at_secs: previous,
          }),
          false,
        )
      }
      ObservedSignIn::Expired => {
        // ChatGPT sets NeedsReconnect only after a previously working session
        // failed refresh, so even on first run after upgrade it counts as
        // having been signed in before.
        let mut dirty = !entry.was_signed_in;
        entry.was_signed_in = true;
        if entry
          .last_notified_at_secs
          .is_some_and(|last| last > now_secs)
        {
          entry.last_notified_at_secs = Some(now_secs);
          dirty = true;
          return (None, dirty);
        }
        if !due(entry.last_notified_at_secs, now_secs) {
          return (None, dirty);
        }
        let previous = entry.last_notified_at_secs;
        entry.last_notified_at_secs = Some(now_secs);
        (
          Some(NotificationReservation {
            tool,
            reserved_at_secs: now_secs,
            previous_notified_at_secs: previous,
          }),
          dirty,
        )
      }
    }
  }

  /// Restores the previous timestamp if a reserved notification was not shown,
  /// unless a newer state transition already replaced it.
  pub fn release_reservation(&mut self, reservation: NotificationReservation) {
    if let Some(entry) = self.tools.get_mut(&reservation.tool)
      && entry.last_notified_at_secs == Some(reservation.reserved_at_secs)
    {
      entry.last_notified_at_secs = reservation.previous_notified_at_secs;
    }
  }
}

/// Combines the persisted `NoticeStore` with per-tool in-memory generations
/// bumped on intentional sign-out so an in-flight status check started before
/// sign-out cannot re-mark the tool as signed in.
#[derive(Debug, Default)]
pub struct NoticeTracker {
  pub store: NoticeStore,
  generations: BTreeMap<AiTool, u64>,
}

impl NoticeTracker {
  pub fn new(store: NoticeStore) -> Self {
    Self {
      store,
      generations: BTreeMap::new(),
    }
  }

  pub fn generation(&self, tool: AiTool) -> u64 {
    self.generations.get(&tool).copied().unwrap_or(0)
  }

  pub fn record_signed_out(&mut self, tool: AiTool) -> bool {
    let next = self.generation(tool).wrapping_add(1);
    self.generations.insert(tool, next);
    self.store.record_signed_out(tool)
  }

  pub fn observe_if_current(
    &mut self,
    tool: AiTool,
    expected_generation: u64,
    observed: ObservedSignIn,
    now_secs: i64,
  ) -> (Option<NotificationReservation>, bool) {
    if self.generation(tool) != expected_generation {
      return (None, false);
    }
    self.store.observe_and_reserve(tool, observed, now_secs)
  }

  pub fn release_reservation(&mut self, reservation: NotificationReservation) {
    self.store.release_reservation(reservation);
  }
}

const fn due(last_notified_at_secs: Option<i64>, now_secs: i64) -> bool {
  match last_notified_at_secs {
    None => true,
    Some(last) => now_secs.saturating_sub(last) >= REMINDER_INTERVAL_SECS,
  }
}

fn now_secs() -> i64 {
  chrono::Utc::now().timestamp()
}

pub struct AiSignInNoticeState {
  path: PathBuf,
  tracker: Mutex<NoticeTracker>,
}

fn store_path() -> Option<PathBuf> {
  crate::app_data::system_data_dir()
    .map(|dir| dir.join(crate::config::APP_DATA_DIR_NAME).join(STORE_FILE_NAME))
}

/// Manages persisted reminder state, registers click handling, and starts the
/// startup + daily check loop.
pub fn start(app: &AppHandle) {
  let Some(path) = store_path() else {
    tracing::warn!("ai sign-in notice has no data directory");
    return;
  };
  let store = NoticeStore::load(&path);
  app.manage(AiSignInNoticeState {
    path,
    tracker: Mutex::new(NoticeTracker::new(store)),
  });
  listen_for_clicks(app);

  let handle = app.clone();
  tauri::async_runtime::spawn(async move {
    tokio::time::sleep(STARTUP_CHECK_DELAY).await;
    check_all(&handle, CheckKind::Startup).await;
    let mut last_check_secs = now_secs();
    let mut interval = tokio::time::interval(CHECK_POLL_INTERVAL);
    // First tick completes immediately; consume it so polling starts after one interval.
    interval.tick().await;
    loop {
      interval.tick().await;
      if daily_check_due(&mut last_check_secs, now_secs()) {
        check_all(&handle, CheckKind::Daily).await;
      }
    }
  });
}

fn listen_for_clicks(app: &AppHandle) {
  use tauri_plugin_notification::NotificationExt;

  let handle = app.clone();
  crate::logging::best_effort(
    app.notification().on_action(move |performed| {
      let Some(tool) = performed
        .notification()
        .and_then(|shown| AiTool::from_notification_id(shown.id()))
      else {
        return;
      };
      crate::show_settings(&handle, tool.settings_view());
    }),
    "ai sign-in expiry notice clicks are not heard",
  );
}

fn current_generation(app: &AppHandle, tool: AiTool) -> Option<u64> {
  let state = app.try_state::<AiSignInNoticeState>()?;
  let tracker = state.tracker.lock().ok()?;
  Some(tracker.generation(tool))
}

/// Records an intentional sign-out so no expiry notification fires, and bumps
/// the tool's generation so any in-flight status read is ignored.
pub fn record_signed_out(app: &AppHandle, tool: AiTool) {
  let Some(state) = app.try_state::<AiSignInNoticeState>() else {
    return;
  };
  if let Ok(mut tracker) = state.tracker.lock()
    && tracker.record_signed_out(tool)
  {
    tracker.store.save(&state.path);
  }
}

/// Called when ChatGPT auth state changes during normal app use.
pub fn on_chatgpt_changed(app: &AppHandle) {
  let handle = app.clone();
  tauri::async_runtime::spawn(async move {
    if !local_agents_enabled(&handle) {
      return;
    }
    let Some(generation) = current_generation(&handle, AiTool::ChatGpt) else {
      return;
    };
    if let Some(auth) = handle.try_state::<ChatGptAuth>() {
      let status = auth.status().await;
      observe_chatgpt(&handle, generation, &status.state);
    }
  });
}

/// Called when Claude Code auth state changes during normal app use.
pub fn on_claude_code_changed(app: &AppHandle) {
  let handle = app.clone();
  tauri::async_runtime::spawn(async move {
    if !local_agents_enabled(&handle) {
      return;
    }
    let Some(generation) = current_generation(&handle, AiTool::ClaudeCode) else {
      return;
    };
    if let Some(auth) = handle.try_state::<ClaudeCodeAuth>() {
      let status = auth.status().await;
      observe_claude_code(&handle, generation, &status);
    }
  });
}

fn local_agents_enabled(app: &AppHandle) -> bool {
  app
    .try_state::<FeatureGates>()
    .is_some_and(|gates| gates.is_enabled(DesktopFeature::LocalAgents))
}

async fn check_all(app: &AppHandle, kind: CheckKind) {
  if !local_agents_enabled(app) {
    return;
  }
  if let (Some(generation), Some(auth)) = (
    current_generation(app, AiTool::ChatGpt),
    app.try_state::<ChatGptAuth>(),
  ) {
    let status = auth.check_session_health().await;
    observe_chatgpt(app, generation, &status.state);
  }
  if let (Some(generation), Some(auth)) = (
    current_generation(app, AiTool::ClaudeCode),
    app.try_state::<ClaudeCodeAuth>(),
  ) {
    let status = auth.status().await;
    observe_claude_code(app, generation, &status);
  }
  if let (Some(generation), Ok(version)) = (
    current_generation(app, AiTool::Antigravity),
    member_agents::antigravity_installed(false),
  ) {
    let status = crate::desktop_runner::antigravity_status(
      app,
      version,
      antigravity_refresh(kind),
    )
    .await;
    observe_antigravity(app, generation, &status);
  }
}

fn observe_chatgpt(app: &AppHandle, generation: u64, state: &ChatGptState) {
  let observed = match state {
    ChatGptState::Connected { .. } => ObservedSignIn::SignedIn,
    ChatGptState::NeedsReconnect { .. } => ObservedSignIn::Expired,
    ChatGptState::SignedOut | ChatGptState::SigningIn | ChatGptState::Failed { .. } => {
      return;
    }
  };
  apply_observation(app, AiTool::ChatGpt, generation, observed);
}

fn observe_claude_code(app: &AppHandle, generation: u64, status: &ClaudeCodeStatus) {
  let observed = match status {
    ClaudeCodeStatus::SignedIn { .. } => ObservedSignIn::SignedIn,
    ClaudeCodeStatus::SignedOut => ObservedSignIn::NotSignedIn,
    ClaudeCodeStatus::NotInstalled
    | ClaudeCodeStatus::SigningIn { .. }
    | ClaudeCodeStatus::ApiKey
    | ClaudeCodeStatus::Unknown
    | ClaudeCodeStatus::Failed { .. } => return,
  };
  apply_observation(app, AiTool::ClaudeCode, generation, observed);
}

fn observe_antigravity(
  app: &AppHandle,
  generation: u64,
  status: &AntigravityCliStatus,
) {
  let observed = match status {
    AntigravityCliStatus::SignedIn { .. } => ObservedSignIn::SignedIn,
    AntigravityCliStatus::SignedOut { .. } => ObservedSignIn::NotSignedIn,
    AntigravityCliStatus::NotInstalled
    | AntigravityCliStatus::TooOld { .. }
    | AntigravityCliStatus::Unchecked { .. } => return,
  };
  apply_observation(app, AiTool::Antigravity, generation, observed);
}

fn apply_observation(
  app: &AppHandle,
  tool: AiTool,
  generation: u64,
  observed: ObservedSignIn,
) {
  let Some(state) = app.try_state::<AiSignInNoticeState>() else {
    return;
  };
  let now = now_secs();
  let reservation = {
    let Ok(mut tracker) = state.tracker.lock() else {
      return;
    };
    let (reservation, dirty) =
      tracker.observe_if_current(tool, generation, observed, now);
    if reservation.is_none() && dirty {
      tracker.store.save(&state.path);
    }
    reservation
  };
  if let Some(reservation) = reservation {
    let shown = show_notification(app, tool);
    if let Ok(mut tracker) = state.tracker.lock() {
      if !shown {
        tracker.release_reservation(reservation);
      }
      tracker.store.save(&state.path);
    }
  }
}

fn show_notification(app: &AppHandle, tool: AiTool) -> bool {
  use tauri_plugin_notification::NotificationExt;

  // Never trigger a new OS notification permission prompt at an unexpected moment.
  if permissions::status(app, Permission::Notifications) != PermissionStatus::Granted {
    return false;
  }
  let tool_name = crate::i18n::t(tool.title_key());
  let title = crate::i18n::t_fmt(TITLE_KEY, &[("tool", tool_name)]);
  let body = crate::i18n::t(BODY_KEY);
  app
    .notification()
    .builder()
    .id(tool.notification_id())
    .title(title)
    .body(body)
    .show()
    .inspect_err(|error| {
      tracing::warn!(%error, ?tool, "ai sign-in expiry notice was not notified");
    })
    .is_ok()
}

#[cfg(test)]
mod tests {
  use super::*;

  const DAY: i64 = 24 * 60 * 60;

  #[test]
  fn never_notifies_for_a_tool_never_signed_in() {
    let mut store = NoticeStore::default();
    assert_eq!(
      store.observe_and_reserve(AiTool::ClaudeCode, ObservedSignIn::NotSignedIn, 1_000),
      (None, false)
    );
    assert_eq!(
      store.observe_and_reserve(AiTool::Antigravity, ObservedSignIn::NotSignedIn, 1_000),
      (None, false)
    );
  }

  #[test]
  fn notifies_once_when_a_working_sign_in_expires_then_every_seven_days() {
    let mut store = NoticeStore::default();
    assert_eq!(
      store.observe_and_reserve(AiTool::ClaudeCode, ObservedSignIn::SignedIn, 100),
      (None, true)
    );

    // First expiry reserves immediately.
    let (res, _) =
      store.observe_and_reserve(AiTool::ClaudeCode, ObservedSignIn::NotSignedIn, 200);
    assert!(res.is_some());

    // Quiet for the next 7 days (even across restarts once saved/loaded).
    assert_eq!(
      store.observe_and_reserve(
        AiTool::ClaudeCode,
        ObservedSignIn::NotSignedIn,
        200 + 7 * DAY - 1,
      ),
      (None, false)
    );

    // Reminds again once 7 days have elapsed.
    let (res, _) = store.observe_and_reserve(
      AiTool::ClaudeCode,
      ObservedSignIn::NotSignedIn,
      200 + 7 * DAY,
    );
    assert!(res.is_some());
  }

  #[test]
  fn concurrent_observations_reserve_once_and_release_on_failed_send() {
    let mut store = NoticeStore::default();
    store.observe_and_reserve(AiTool::ChatGpt, ObservedSignIn::SignedIn, 100);

    // Two overlapping checks observe expiry at the same instant: only the first
    // receives a reservation; the second sees the reserved slot and does not send.
    let (first, _) =
      store.observe_and_reserve(AiTool::ChatGpt, ObservedSignIn::Expired, 200);
    let (second, _) =
      store.observe_and_reserve(AiTool::ChatGpt, ObservedSignIn::Expired, 200);
    let reservation = first.expect("first check reserves notification");
    assert_eq!(second, None);

    // If the notification was not shown (e.g. permission denied), releasing the
    // reservation restores the slot so a later check can notify.
    store.release_reservation(reservation);
    let (retried, _) =
      store.observe_and_reserve(AiTool::ChatGpt, ObservedSignIn::Expired, 205);
    assert!(retried.is_some());
  }

  #[test]
  fn stale_observation_started_before_sign_out_is_dropped() {
    let mut tracker = NoticeTracker::default();
    let gen0 = tracker.generation(AiTool::ClaudeCode);
    tracker.observe_if_current(AiTool::ClaudeCode, gen0, ObservedSignIn::SignedIn, 100);

    // A status check starts while signed in and captures gen0.
    let in_flight_gen = tracker.generation(AiTool::ClaudeCode);
    // User signs out on purpose while that check is still running.
    assert!(tracker.record_signed_out(AiTool::ClaudeCode));

    // The stale in-flight check finishes with SignedIn: dropped because its
    // generation is behind.
    assert_eq!(
      tracker.observe_if_current(
        AiTool::ClaudeCode,
        in_flight_gen,
        ObservedSignIn::SignedIn,
        150,
      ),
      (None, false)
    );

    // The next fresh check sees NotSignedIn and does NOT notify.
    let gen1 = tracker.generation(AiTool::ClaudeCode);
    assert_eq!(
      tracker.observe_if_current(
        AiTool::ClaudeCode,
        gen1,
        ObservedSignIn::NotSignedIn,
        200,
      ),
      (None, false)
    );

    // If sign-out itself had failed, a fresh check at gen1 seeing SignedIn
    // re-arms expiry detection normally.
    assert_eq!(
      tracker.observe_if_current(AiTool::ClaudeCode, gen1, ObservedSignIn::SignedIn, 300),
      (None, true)
    );
    let (res, _) = tracker.observe_if_current(
      AiTool::ClaudeCode,
      gen1,
      ObservedSignIn::NotSignedIn,
      400,
    );
    assert!(res.is_some());
  }

  #[test]
  fn chatgpt_needs_reconnect_notifies_even_without_prior_observation() {
    let mut store = NoticeStore::default();
    let (res, dirty) =
      store.observe_and_reserve(AiTool::ChatGpt, ObservedSignIn::Expired, 500);
    assert!(res.is_some());
    assert!(dirty);
    assert_eq!(
      store.observe_and_reserve(AiTool::ChatGpt, ObservedSignIn::Expired, 500 + DAY),
      (None, false)
    );
  }

  #[test]
  fn intentional_sign_out_suppresses_notifications() {
    let mut store = NoticeStore::default();
    store.observe_and_reserve(AiTool::ClaudeCode, ObservedSignIn::SignedIn, 100);
    assert!(store.record_signed_out(AiTool::ClaudeCode));
    assert_eq!(
      store.observe_and_reserve(AiTool::ClaudeCode, ObservedSignIn::NotSignedIn, 200),
      (None, false)
    );
  }

  #[test]
  fn signing_in_again_resets_the_reminder_window() {
    let mut store = NoticeStore::default();
    store.observe_and_reserve(AiTool::Antigravity, ObservedSignIn::SignedIn, 100);
    let (res, _) =
      store.observe_and_reserve(AiTool::Antigravity, ObservedSignIn::NotSignedIn, 200);
    assert!(res.is_some());

    // User signs in again, then later expires again -> notifies immediately.
    assert_eq!(
      store.observe_and_reserve(AiTool::Antigravity, ObservedSignIn::SignedIn, 300),
      (None, true)
    );
    let (res, _) =
      store.observe_and_reserve(AiTool::Antigravity, ObservedSignIn::NotSignedIn, 400);
    assert!(res.is_some());
  }

  #[test]
  fn state_persists_across_restarts_so_restarting_never_notifies_twice() {
    let dir = std::env::temp_dir().join(format!(
      "stella-ai-sign-in-notice-test-{}",
      std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    let path = dir.join(STORE_FILE_NAME);

    let mut store = NoticeStore::default();
    let (res, _) =
      store.observe_and_reserve(AiTool::ChatGpt, ObservedSignIn::Expired, 1_000);
    assert!(res.is_some());
    store.save(&path);

    let mut reloaded = NoticeStore::load(&path);
    let _ = fs::remove_dir_all(&dir);
    assert_eq!(
      reloaded.observe_and_reserve(AiTool::ChatGpt, ObservedSignIn::Expired, 1_060),
      (None, false)
    );
    let (res, _) = reloaded.observe_and_reserve(
      AiTool::ChatGpt,
      ObservedSignIn::Expired,
      1_000 + 7 * DAY,
    );
    assert!(res.is_some());
  }

  #[test]
  fn notification_ids_are_distinct_and_map_to_their_settings_row() {
    let tools = [AiTool::ChatGpt, AiTool::ClaudeCode, AiTool::Antigravity];
    for tool in tools {
      assert_eq!(AiTool::from_notification_id(tool.notification_id()), Some(tool));
    }
    assert_ne!(
      AiTool::ChatGpt.notification_id(),
      AiTool::ClaudeCode.notification_id()
    );
    assert_ne!(
      AiTool::ChatGpt.notification_id(),
      AiTool::Antigravity.notification_id()
    );
    assert_ne!(
      AiTool::ClaudeCode.notification_id(),
      AiTool::Antigravity.notification_id()
    );
    assert_eq!(
      AiTool::ChatGpt.settings_view(),
      SettingsView::Agents(AgentSettingsFocus::Row(crate::AgentSettingsRow::Codex))
    );
    assert_eq!(
      AiTool::ClaudeCode.settings_view(),
      SettingsView::Agents(AgentSettingsFocus::Row(
        crate::AgentSettingsRow::ClaudeCode
      ))
    );
    assert_eq!(
      AiTool::Antigravity.settings_view(),
      SettingsView::Agents(AgentSettingsFocus::Row(
        crate::AgentSettingsRow::Antigravity
      ))
    );
  }

  #[test]
  fn daily_check_refreshes_antigravity_while_startup_reuses_probe() {
    assert!(!antigravity_refresh(CheckKind::Startup));
    assert!(antigravity_refresh(CheckKind::Daily));
  }

  #[test]
  fn daily_check_uses_wall_clock_and_fires_after_sleep() {
    let mut last = 1_000;
    assert!(!daily_check_due(&mut last, 1_000 + DAILY_CHECK_INTERVAL_SECS - 1));
    assert_eq!(last, 1_000);
    // Wall clock jumps forward by 24h (e.g. laptop slept overnight).
    assert!(daily_check_due(&mut last, 1_000 + DAILY_CHECK_INTERVAL_SECS));
    assert_eq!(last, 1_000 + DAILY_CHECK_INTERVAL_SECS);
    // Clock set back clamps baseline without stalling.
    assert!(!daily_check_due(&mut last, 500));
    assert_eq!(last, 500);
    assert!(daily_check_due(&mut last, 500 + DAILY_CHECK_INTERVAL_SECS));
  }

  #[test]
  fn clock_set_back_clamps_future_last_notified_to_now() {
    let mut store = NoticeStore::default();
    store.observe_and_reserve(AiTool::ChatGpt, ObservedSignIn::SignedIn, 10_000);
    let (res, _) =
      store.observe_and_reserve(AiTool::ChatGpt, ObservedSignIn::Expired, 10_000);
    assert!(res.is_some());

    // System clock jumps back to t = 1_000 (last_notified = 10_000 is now in the future).
    // Clamps last_notified to 1_000 and marks dirty so it persists.
    assert_eq!(
      store.observe_and_reserve(AiTool::ChatGpt, ObservedSignIn::Expired, 1_000),
      (None, true)
    );
    // Still quiet before 7 days from clamped time (1_000).
    assert_eq!(
      store.observe_and_reserve(
        AiTool::ChatGpt,
        ObservedSignIn::Expired,
        1_000 + 7 * DAY - 1,
      ),
      (None, false)
    );
    // Reminds 7 days after clamped time (1_000), instead of waiting for 10_000 + 7 days.
    let (res, _) = store.observe_and_reserve(
      AiTool::ChatGpt,
      ObservedSignIn::Expired,
      1_000 + 7 * DAY,
    );
    assert!(res.is_some());
  }

  #[test]
  fn every_locale_has_expiry_notice_strings() {
    for key in [
      TITLE_KEY,
      BODY_KEY,
      AiTool::ChatGpt.title_key(),
      AiTool::ClaudeCode.title_key(),
      AiTool::Antigravity.title_key(),
    ] {
      assert_eq!(
        crate::i18n::locales_missing(key),
        Vec::<&str>::new(),
        "{key}"
      );
    }
  }
}
