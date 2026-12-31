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
  sync::{Arc, Mutex},
  time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::{
  AgentSettingsFocus, SettingsView,
  chatgpt_auth::{ChatGptAuth, ChatGptState},
  claude_code_auth::{ClaudeCodeAuth, ClaudeCodeStatus},
  desktop_runner::member_agents::{self, AntigravityCliStatus},
  device_preference::DevicePreference,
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

/// Pure wall-clock decision for whether a check is due at `now_secs`, and which
/// kind it should run.
///
/// - `last_check_secs == None` means no check has actually run yet (for
///   example, the startup look happened before the account decision arrived),
///   so the next tick retries as `CheckKind::Startup`.
/// - Once a check completes and the caller records `Some(now_secs)`, the next
///   check is `CheckKind::Daily` after 24 hours.
/// - If the clock moved backwards (`now_secs < last`), clamps the baseline to
///   `now_secs` so the next check runs 24 hours from now.
pub fn next_check_due(
  last_check_secs: &mut Option<i64>,
  now_secs: i64,
) -> Option<CheckKind> {
  let Some(last) = *last_check_secs else {
    return Some(CheckKind::Startup);
  };
  if now_secs < last {
    *last_check_secs = Some(now_secs);
    return None;
  }
  if now_secs.saturating_sub(last) >= DAILY_CHECK_INTERVAL_SECS {
    return Some(CheckKind::Daily);
  }
  None
}

const TITLE_KEY: &str = "agentSubscriptions.expiredNotice.title";
const BODY_KEY: &str = "agentSubscriptions.expiredNotice.body";

/// Distinct notification IDs per tool so clicking opens that exact row.
const NOTIFICATION_ID_CHATGPT: i32 = 0x5a10_0001;
const NOTIFICATION_ID_CLAUDE_CODE: i32 = 0x5a10_0002;
const NOTIFICATION_ID_ANTIGRAVITY: i32 = 0x5a10_0003;

#[derive(
  Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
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
      Self::ChatGpt => {
        SettingsView::Agents(AgentSettingsFocus::Row(crate::AgentSettingsRow::Codex))
      }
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
  pub fn load(preference: &DevicePreference) -> Self {
    preference
      .read()
      .and_then(|raw| serde_json::from_str(&raw).ok())
      .unwrap_or_default()
  }

  pub fn save(&self, preference: &DevicePreference) {
    let Ok(serialized) = serde_json::to_string_pretty(self) else {
      return;
    };
    if let Err(error) = preference.write(&serialized) {
      tracing::warn!(%error, "ai sign-in notice state could not be saved");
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
/// and sign-out holds so observations started before or during an intentional
/// sign-out cannot re-arm expiry detection.
#[derive(Debug, Default)]
pub struct NoticeTracker {
  pub store: NoticeStore,
  generations: BTreeMap<AiTool, u64>,
  signing_out: BTreeMap<AiTool, usize>,
}

impl NoticeTracker {
  pub fn new(store: NoticeStore) -> Self {
    Self {
      store,
      generations: BTreeMap::new(),
      signing_out: BTreeMap::new(),
    }
  }

  pub fn is_signing_out(&self, tool: AiTool) -> bool {
    self.signing_out.get(&tool).copied().unwrap_or(0) > 0
  }

  pub fn generation(&self, tool: AiTool) -> u64 {
    self.generations.get(&tool).copied().unwrap_or(0)
  }

  /// Captures the current observation generation, or `None` while the tool is
  /// held in "signing out" so observations started during sign-out are dropped.
  pub fn begin_observation(&self, tool: AiTool) -> Option<u64> {
    if self.is_signing_out(tool) {
      return None;
    }
    Some(self.generation(tool))
  }

  /// Holds `tool` as signing out in memory and bumps its generation so any
  /// observation started before the click is invalidated.
  pub fn begin_sign_out(&mut self, tool: AiTool) {
    *self.signing_out.entry(tool).or_insert(0) += 1;
    let next = self.generation(tool).wrapping_add(1);
    self.generations.insert(tool, next);
  }

  /// Ends one sign-out hold for `tool` and bumps its generation so any
  /// observation from during the hold cannot apply after it ends.
  /// On success, clears the tool's persisted notice state; on failure, leaves
  /// the state untouched. Returns whether persisted state changed.
  pub fn finish_sign_out(&mut self, tool: AiTool, succeeded: bool) -> bool {
    if let Some(count) = self.signing_out.get_mut(&tool) {
      *count = count.saturating_sub(1);
      if *count == 0 {
        self.signing_out.remove(&tool);
      }
    }
    let next = self.generation(tool).wrapping_add(1);
    self.generations.insert(tool, next);
    if succeeded {
      self.store.record_signed_out(tool)
    } else {
      false
    }
  }

  pub fn observe_if_current(
    &mut self,
    tool: AiTool,
    expected_generation: u64,
    observed: ObservedSignIn,
    now_secs: i64,
  ) -> (Option<NotificationReservation>, bool) {
    if self.is_signing_out(tool) || self.generation(tool) != expected_generation {
      return (None, false);
    }
    self.store.observe_and_reserve(tool, observed, now_secs)
  }

  pub fn release_reservation(&mut self, reservation: NotificationReservation) {
    self.store.release_reservation(reservation);
  }
}

struct NoticeRuntime {
  preference: Option<DevicePreference>,
  tracker: Mutex<NoticeTracker>,
}

/// Holds a tool in the "signing out" state from the click until the sign-out
/// call returns. Calling `finish_signed_out` clears the tool's notice state
/// and ends the hold; dropping the guard on any other path (error, early
/// return, or dropped future) only ends the hold and leaves the state as it
/// was.
#[must_use = "keep the sign-out guard alive until sign-out returns"]
pub struct SignOutGuard {
  runtime: Option<Arc<NoticeRuntime>>,
  tool: AiTool,
  finished: bool,
}

impl SignOutGuard {
  fn new(runtime: Option<Arc<NoticeRuntime>>, tool: AiTool) -> Self {
    if let Some(runtime) = &runtime
      && let Ok(mut tracker) = runtime.tracker.lock()
    {
      tracker.begin_sign_out(tool);
    }
    Self {
      runtime,
      tool,
      finished: false,
    }
  }

  /// Marks the sign-out as succeeded: clears the tool's notice state and ends
  /// the hold.
  pub fn finish_signed_out(mut self) {
    self.finished = true;
    if let Some(runtime) = &self.runtime
      && let Ok(mut tracker) = runtime.tracker.lock()
      && tracker.finish_sign_out(self.tool, true)
      && let Some(preference) = &runtime.preference
    {
      tracker.store.save(preference);
    }
  }
}

impl Drop for SignOutGuard {
  fn drop(&mut self) {
    if self.finished {
      return;
    }
    if let Some(runtime) = &self.runtime
      && let Ok(mut tracker) = runtime.tracker.lock()
    {
      tracker.finish_sign_out(self.tool, false);
    }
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
  runtime: Arc<NoticeRuntime>,
}

/// Manages persisted reminder state, registers click handling, and starts the
/// startup + daily check loop.
pub fn start(app: &AppHandle) {
  let preference = DevicePreference::in_app_data(STORE_FILE_NAME);
  let store = NoticeStore::load(&preference);
  app.manage(AiSignInNoticeState {
    runtime: Arc::new(NoticeRuntime {
      preference: Some(preference),
      tracker: Mutex::new(NoticeTracker::new(store)),
    }),
  });
  listen_for_clicks(app);

  let handle = app.clone();
  tauri::async_runtime::spawn(async move {
    tokio::time::sleep(STARTUP_CHECK_DELAY).await;
    let mut last_check_secs =
      check_all(&handle, CheckKind::Startup).await.then(now_secs);
    let mut interval = tokio::time::interval(CHECK_POLL_INTERVAL);
    // First tick completes immediately; consume it so polling starts after one interval.
    interval.tick().await;
    loop {
      interval.tick().await;
      let now = now_secs();
      if let Some(kind) = next_check_due(&mut last_check_secs, now)
        && check_all(&handle, kind).await
      {
        last_check_secs = Some(now);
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
  let tracker = state.runtime.tracker.lock().ok()?;
  tracker.begin_observation(tool)
}

/// Holds `tool` as signing out in memory until the returned guard completes or
/// drops. Call `finish_signed_out` on success; dropping the guard on error or
/// cancellation only ends the hold.
pub fn begin_sign_out(app: &AppHandle, tool: AiTool) -> SignOutGuard {
  let runtime = app
    .try_state::<AiSignInNoticeState>()
    .map(|state| Arc::clone(&state.runtime));
  SignOutGuard::new(runtime, tool)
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

/// Proof-only entry point for a runner without a real provider session.
/// Enters immediately before `apply_observation` with `NotSignedIn` so the
/// seeded `ai-sign-in-notice-v1.json`, `NoticeStore`, `show_notification`,
/// and click-to-Settings handler all run through the real code path.
#[cfg(feature = "proof-windows-dictation")]
pub(crate) fn observe_proof_not_signed_in(app: &AppHandle, tool: AiTool) {
  if !local_agents_enabled(app) {
    return;
  }
  let Some(generation) = current_generation(app, tool) else {
    return;
  };
  apply_observation(app, tool, generation, ObservedSignIn::NotSignedIn);
}

async fn check_all(app: &AppHandle, kind: CheckKind) -> bool {
  if !local_agents_enabled(app) {
    return false;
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
  true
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
    let Ok(mut tracker) = state.runtime.tracker.lock() else {
      return;
    };
    let (reservation, dirty) =
      tracker.observe_if_current(tool, generation, observed, now);
    if reservation.is_none()
      && dirty
      && let Some(preference) = &state.runtime.preference
    {
      tracker.store.save(preference);
    }
    reservation
  };
  if let Some(reservation) = reservation {
    let shown = show_notification(app, tool);
    if let Ok(mut tracker) = state.runtime.tracker.lock() {
      if !shown {
        tracker.release_reservation(reservation);
      }
      if let Some(preference) = &state.runtime.preference {
        tracker.store.save(preference);
      }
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
      store.observe_and_reserve(
        AiTool::Antigravity,
        ObservedSignIn::NotSignedIn,
        1_000
      ),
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

  fn in_memory_runtime() -> Arc<NoticeRuntime> {
    Arc::new(NoticeRuntime {
      preference: None,
      tracker: Mutex::new(NoticeTracker::default()),
    })
  }

  #[test]
  fn stale_observation_started_before_sign_out_is_dropped() {
    let runtime = in_memory_runtime();
    let gen0 = runtime
      .tracker
      .lock()
      .unwrap()
      .begin_observation(AiTool::ClaudeCode)
      .unwrap();
    runtime.tracker.lock().unwrap().observe_if_current(
      AiTool::ClaudeCode,
      gen0,
      ObservedSignIn::SignedIn,
      100,
    );

    // A status check starts while signed in and captures gen0.
    let in_flight_gen = runtime
      .tracker
      .lock()
      .unwrap()
      .begin_observation(AiTool::ClaudeCode)
      .unwrap();
    // User clicks sign-out and it completes before the stale check returns.
    let guard = SignOutGuard::new(Some(Arc::clone(&runtime)), AiTool::ClaudeCode);
    guard.finish_signed_out();

    // The stale in-flight check finishes after sign-out with SignedIn: dropped
    // because its generation is behind.
    assert_eq!(
      runtime.tracker.lock().unwrap().observe_if_current(
        AiTool::ClaudeCode,
        in_flight_gen,
        ObservedSignIn::SignedIn,
        150,
      ),
      (None, false)
    );

    // The next fresh check sees NotSignedIn and does NOT notify.
    let gen1 = runtime
      .tracker
      .lock()
      .unwrap()
      .begin_observation(AiTool::ClaudeCode)
      .unwrap();
    assert_eq!(
      runtime.tracker.lock().unwrap().observe_if_current(
        AiTool::ClaudeCode,
        gen1,
        ObservedSignIn::NotSignedIn,
        200,
      ),
      (None, false)
    );
  }

  #[test]
  fn check_between_click_and_logout_completion_does_not_rearm_notice() {
    let runtime = in_memory_runtime();
    let gen0 = runtime
      .tracker
      .lock()
      .unwrap()
      .begin_observation(AiTool::ClaudeCode)
      .unwrap();
    runtime.tracker.lock().unwrap().observe_if_current(
      AiTool::ClaudeCode,
      gen0,
      ObservedSignIn::SignedIn,
      100,
    );

    // Click sign-out: tool is held as signing out until the logout call returns.
    let guard = SignOutGuard::new(Some(Arc::clone(&runtime)), AiTool::ClaudeCode);

    // A status check that tries to start while logout is running is dropped.
    assert_eq!(
      runtime
        .tracker
        .lock()
        .unwrap()
        .begin_observation(AiTool::ClaudeCode),
      None
    );
    // Even if an observation attempts to apply with the current generation while
    // held, it is dropped and cannot re-arm the tool.
    let held_gen = runtime
      .tracker
      .lock()
      .unwrap()
      .generation(AiTool::ClaudeCode);
    assert_eq!(
      runtime.tracker.lock().unwrap().observe_if_current(
        AiTool::ClaudeCode,
        held_gen,
        ObservedSignIn::SignedIn,
        150,
      ),
      (None, false)
    );

    // Logout finishes and clears the tool's state.
    guard.finish_signed_out();

    // The changed hook after logout sees NotSignedIn: must not notify.
    let after_logout_gen = runtime
      .tracker
      .lock()
      .unwrap()
      .begin_observation(AiTool::ClaudeCode)
      .unwrap();
    let (res, _) = runtime.tracker.lock().unwrap().observe_if_current(
      AiTool::ClaudeCode,
      after_logout_gen,
      ObservedSignIn::NotSignedIn,
      200,
    );
    assert_eq!(res, None);
  }

  #[test]
  fn failed_sign_out_ends_hold_and_preserves_state_for_later_expiry() {
    let runtime = in_memory_runtime();
    let gen0 = runtime
      .tracker
      .lock()
      .unwrap()
      .begin_observation(AiTool::ChatGpt)
      .unwrap();
    runtime.tracker.lock().unwrap().observe_if_current(
      AiTool::ChatGpt,
      gen0,
      ObservedSignIn::SignedIn,
      100,
    );

    // Sign-out starts, then returns an error (guard dropped without finish_signed_out).
    {
      let _guard = SignOutGuard::new(Some(Arc::clone(&runtime)), AiTool::ChatGpt);
      assert!(
        runtime
          .tracker
          .lock()
          .unwrap()
          .is_signing_out(AiTool::ChatGpt)
      );
    }

    assert!(
      !runtime
        .tracker
        .lock()
        .unwrap()
        .is_signing_out(AiTool::ChatGpt)
    );

    // A real expiry later still produces a notice because state was preserved.
    let gen1 = runtime
      .tracker
      .lock()
      .unwrap()
      .begin_observation(AiTool::ChatGpt)
      .unwrap();
    let (res, _) = runtime.tracker.lock().unwrap().observe_if_current(
      AiTool::ChatGpt,
      gen1,
      ObservedSignIn::NotSignedIn,
      200,
    );
    assert!(res.is_some());
  }

  #[test]
  fn dropped_sign_out_future_ends_hold_and_preserves_state() {
    use std::future::Future;
    use std::task::{Context, Waker};

    let runtime = in_memory_runtime();
    let gen0 = runtime
      .tracker
      .lock()
      .unwrap()
      .begin_observation(AiTool::ClaudeCode)
      .unwrap();
    runtime.tracker.lock().unwrap().observe_if_current(
      AiTool::ClaudeCode,
      gen0,
      ObservedSignIn::SignedIn,
      100,
    );

    let fut_runtime = Arc::clone(&runtime);
    let mut fut = Box::pin(async move {
      let guard = SignOutGuard::new(Some(fut_runtime), AiTool::ClaudeCode);
      std::future::pending::<()>().await;
      guard.finish_signed_out();
    });

    let waker = Waker::noop();
    let mut cx = Context::from_waker(waker);
    assert!(fut.as_mut().poll(&mut cx).is_pending());
    assert!(
      runtime
        .tracker
        .lock()
        .unwrap()
        .is_signing_out(AiTool::ClaudeCode)
    );
    assert_eq!(
      runtime
        .tracker
        .lock()
        .unwrap()
        .begin_observation(AiTool::ClaudeCode),
      None
    );

    // Dropping the in-flight future drops the guard and releases the hold.
    drop(fut);
    assert!(
      !runtime
        .tracker
        .lock()
        .unwrap()
        .is_signing_out(AiTool::ClaudeCode)
    );

    let gen1 = runtime
      .tracker
      .lock()
      .unwrap()
      .begin_observation(AiTool::ClaudeCode)
      .unwrap();
    let (res, _) = runtime.tracker.lock().unwrap().observe_if_current(
      AiTool::ClaudeCode,
      gen1,
      ObservedSignIn::NotSignedIn,
      200,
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
    drop(std::fs::remove_dir_all(&dir));
    let preference = DevicePreference::at(dir.join(STORE_FILE_NAME));

    let mut store = NoticeStore::default();
    let (res, _) =
      store.observe_and_reserve(AiTool::ChatGpt, ObservedSignIn::Expired, 1_000);
    assert!(res.is_some());
    store.save(&preference);

    let mut reloaded = NoticeStore::load(&preference);
    drop(std::fs::remove_dir_all(&dir));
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
      assert_eq!(
        AiTool::from_notification_id(tool.notification_id()),
        Some(tool)
      );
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
  fn next_check_retries_startup_when_not_run_then_waits_24h_and_handles_clock_setback()
  {
    // Not run at start -> due at the next tick, staying CheckKind::Startup.
    let mut last: Option<i64> = None;
    assert_eq!(next_check_due(&mut last, 1_000), Some(CheckKind::Startup));
    // Caller did not record completion (check skipped) -> still due as Startup on next tick.
    assert_eq!(last, None);
    assert_eq!(
      next_check_due(&mut last, 1_000 + 30 * 60),
      Some(CheckKind::Startup)
    );

    // Once a check completes, caller records Some(now) -> quiet until 24h later.
    last = Some(2_800);
    assert_eq!(
      next_check_due(&mut last, 2_800 + DAILY_CHECK_INTERVAL_SECS - 1),
      None
    );
    assert_eq!(last, Some(2_800));
    // Wall clock jumps forward by 24h (e.g. laptop slept overnight) -> due as Daily.
    assert_eq!(
      next_check_due(&mut last, 2_800 + DAILY_CHECK_INTERVAL_SECS),
      Some(CheckKind::Daily)
    );
    // If that daily check did not run, baseline stays unchanged so next tick retries.
    assert_eq!(last, Some(2_800));
    // Once recorded as completed, quiet again.
    let completed = 2_800 + DAILY_CHECK_INTERVAL_SECS;
    last = Some(completed);
    assert_eq!(next_check_due(&mut last, completed + 30 * 60), None);

    // Clock set back clamps baseline without stalling.
    assert_eq!(next_check_due(&mut last, 500), None);
    assert_eq!(last, Some(500));
    assert_eq!(
      next_check_due(&mut last, 500 + DAILY_CHECK_INTERVAL_SECS - 1),
      None
    );
    assert_eq!(
      next_check_due(&mut last, 500 + DAILY_CHECK_INTERVAL_SECS),
      Some(CheckKind::Daily)
    );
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
