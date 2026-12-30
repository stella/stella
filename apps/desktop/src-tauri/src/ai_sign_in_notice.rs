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
  harness_release::ManagedHarness,
  permissions::{self, Permission, PermissionStatus},
};

const STORE_FILE_NAME: &str = "ai-sign-in-notice-v1.json";
/// At most one reminder every 7 days while a sign-in remains expired.
pub const REMINDER_INTERVAL_SECS: i64 = 7 * 24 * 60 * 60;
/// Startup delay so initial launch work settles before checking sign-ins.
const STARTUP_CHECK_DELAY: Duration = Duration::from_secs(15);
/// Cheap periodic health check once a day.
const DAILY_CHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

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
      Self::ChatGpt => SettingsView::Agents(AgentSettingsFocus::Harness(
        ManagedHarness::Codex,
      )),
      Self::ClaudeCode => SettingsView::Agents(AgentSettingsFocus::Harness(
        ManagedHarness::ClaudeCode,
      )),
      Self::Antigravity => SettingsView::Agents(AgentSettingsFocus::Antigravity),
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

  /// Updates state from an observed sign-in status at `now_secs` and returns
  /// `(should_notify, dirty)`.
  ///
  /// When `should_notify` is true, the caller must call `mark_notified` after
  /// actually showing the notification (so a suppressed/ungranted notification
  /// does not burn the 7-day window).
  pub fn observe(
    &mut self,
    tool: AiTool,
    observed: ObservedSignIn,
    now_secs: i64,
  ) -> (bool, bool) {
    let entry = self.tools.entry(tool).or_default();
    match observed {
      ObservedSignIn::SignedIn => {
        let dirty = !entry.was_signed_in || entry.last_notified_at_secs.is_some();
        entry.was_signed_in = true;
        entry.last_notified_at_secs = None;
        (false, dirty)
      }
      ObservedSignIn::NotSignedIn => {
        if !entry.was_signed_in {
          return (false, false);
        }
        (due(entry.last_notified_at_secs, now_secs), false)
      }
      ObservedSignIn::Expired => {
        // ChatGPT sets NeedsReconnect only after a previously working session
        // failed refresh, so even on first run after upgrade it counts as
        // having been signed in before.
        let dirty = !entry.was_signed_in;
        entry.was_signed_in = true;
        (due(entry.last_notified_at_secs, now_secs), dirty)
      }
    }
  }

  pub fn mark_notified(&mut self, tool: AiTool, now_secs: i64) {
    let entry = self.tools.entry(tool).or_default();
    entry.was_signed_in = true;
    entry.last_notified_at_secs = Some(now_secs);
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
  store: Mutex<NoticeStore>,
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
    store: Mutex::new(store),
  });
  listen_for_clicks(app);

  let handle = app.clone();
  tauri::async_runtime::spawn(async move {
    tokio::time::sleep(STARTUP_CHECK_DELAY).await;
    check_all(&handle).await;
    let mut interval = tokio::time::interval(DAILY_CHECK_INTERVAL);
    // First tick completes immediately; consume it so the next check is 24h later.
    interval.tick().await;
    loop {
      interval.tick().await;
      check_all(&handle).await;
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

/// Records an intentional sign-out so no expiry notification fires.
pub fn record_signed_out(app: &AppHandle, tool: AiTool) {
  let Some(state) = app.try_state::<AiSignInNoticeState>() else {
    return;
  };
  if let Ok(mut store) = state.store.lock()
    && store.record_signed_out(tool)
  {
    store.save(&state.path);
  }
}

/// Called when ChatGPT auth state changes during normal app use.
pub fn on_chatgpt_changed(app: &AppHandle) {
  let handle = app.clone();
  tauri::async_runtime::spawn(async move {
    if !local_agents_enabled(&handle) {
      return;
    }
    if let Some(auth) = handle.try_state::<ChatGptAuth>() {
      let status = auth.status().await;
      observe_chatgpt(&handle, &status.state);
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
    if let Some(auth) = handle.try_state::<ClaudeCodeAuth>() {
      let status = auth.status().await;
      observe_claude_code(&handle, &status);
    }
  });
}

fn local_agents_enabled(app: &AppHandle) -> bool {
  app
    .try_state::<FeatureGates>()
    .is_some_and(|gates| gates.is_enabled(DesktopFeature::LocalAgents))
}

async fn check_all(app: &AppHandle) {
  if !local_agents_enabled(app) {
    return;
  }
  if let Some(auth) = app.try_state::<ChatGptAuth>() {
    let status = auth.check_session_health().await;
    observe_chatgpt(app, &status.state);
  }
  if let Some(auth) = app.try_state::<ClaudeCodeAuth>() {
    let status = auth.status().await;
    observe_claude_code(app, &status);
  }
  if let Ok(version) = member_agents::antigravity_installed(false) {
    let status = crate::desktop_runner::antigravity_status(app, version, false).await;
    observe_antigravity(app, &status);
  }
}

fn observe_chatgpt(app: &AppHandle, state: &ChatGptState) {
  let observed = match state {
    ChatGptState::Connected { .. } => ObservedSignIn::SignedIn,
    ChatGptState::NeedsReconnect { .. } => ObservedSignIn::Expired,
    ChatGptState::SignedOut | ChatGptState::SigningIn | ChatGptState::Failed { .. } => {
      return;
    }
  };
  apply_observation(app, AiTool::ChatGpt, observed);
}

fn observe_claude_code(app: &AppHandle, status: &ClaudeCodeStatus) {
  let observed = match status {
    ClaudeCodeStatus::SignedIn { .. } => ObservedSignIn::SignedIn,
    ClaudeCodeStatus::SignedOut => ObservedSignIn::NotSignedIn,
    ClaudeCodeStatus::NotInstalled
    | ClaudeCodeStatus::SigningIn { .. }
    | ClaudeCodeStatus::ApiKey
    | ClaudeCodeStatus::Unknown
    | ClaudeCodeStatus::Failed { .. } => return,
  };
  apply_observation(app, AiTool::ClaudeCode, observed);
}

fn observe_antigravity(app: &AppHandle, status: &AntigravityCliStatus) {
  let observed = match status {
    AntigravityCliStatus::SignedIn { .. } => ObservedSignIn::SignedIn,
    AntigravityCliStatus::SignedOut { .. } => ObservedSignIn::NotSignedIn,
    AntigravityCliStatus::NotInstalled
    | AntigravityCliStatus::TooOld { .. }
    | AntigravityCliStatus::Unchecked { .. } => return,
  };
  apply_observation(app, AiTool::Antigravity, observed);
}

fn apply_observation(app: &AppHandle, tool: AiTool, observed: ObservedSignIn) {
  let Some(state) = app.try_state::<AiSignInNoticeState>() else {
    return;
  };
  let now = now_secs();
  let (should_notify, dirty) = {
    let Ok(mut store) = state.store.lock() else {
      return;
    };
    let result = store.observe(tool, observed, now);
    if result.1 {
      store.save(&state.path);
    }
    result
  };
  let _ = dirty;
  if should_notify && show_notification(app, tool) {
    if let Ok(mut store) = state.store.lock() {
      store.mark_notified(tool, now);
      store.save(&state.path);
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
      store.observe(AiTool::ClaudeCode, ObservedSignIn::NotSignedIn, 1_000),
      (false, false)
    );
    assert_eq!(
      store.observe(AiTool::Antigravity, ObservedSignIn::NotSignedIn, 1_000),
      (false, false)
    );
  }

  #[test]
  fn notifies_once_when_a_working_sign_in_expires_then_every_seven_days() {
    let mut store = NoticeStore::default();
    assert_eq!(
      store.observe(AiTool::ClaudeCode, ObservedSignIn::SignedIn, 100),
      (false, true)
    );

    // First expiry fires immediately.
    assert_eq!(
      store.observe(AiTool::ClaudeCode, ObservedSignIn::NotSignedIn, 200),
      (true, false)
    );
    store.mark_notified(AiTool::ClaudeCode, 200);

    // Quiet for the next 7 days (even across restarts once saved/loaded).
    assert_eq!(
      store.observe(
        AiTool::ClaudeCode,
        ObservedSignIn::NotSignedIn,
        200 + 7 * DAY - 1,
      ),
      (false, false)
    );

    // Reminds again once 7 days have elapsed.
    assert_eq!(
      store.observe(
        AiTool::ClaudeCode,
        ObservedSignIn::NotSignedIn,
        200 + 7 * DAY,
      ),
      (true, false)
    );
  }

  #[test]
  fn chatgpt_needs_reconnect_notifies_even_without_prior_observation() {
    let mut store = NoticeStore::default();
    assert_eq!(
      store.observe(AiTool::ChatGpt, ObservedSignIn::Expired, 500),
      (true, true)
    );
    store.mark_notified(AiTool::ChatGpt, 500);
    assert_eq!(
      store.observe(AiTool::ChatGpt, ObservedSignIn::Expired, 500 + DAY),
      (false, false)
    );
  }

  #[test]
  fn intentional_sign_out_suppresses_notifications() {
    let mut store = NoticeStore::default();
    store.observe(AiTool::ClaudeCode, ObservedSignIn::SignedIn, 100);
    assert!(store.record_signed_out(AiTool::ClaudeCode));
    assert_eq!(
      store.observe(AiTool::ClaudeCode, ObservedSignIn::NotSignedIn, 200),
      (false, false)
    );
  }

  #[test]
  fn signing_in_again_resets_the_reminder_window() {
    let mut store = NoticeStore::default();
    store.observe(AiTool::Antigravity, ObservedSignIn::SignedIn, 100);
    assert_eq!(
      store.observe(AiTool::Antigravity, ObservedSignIn::NotSignedIn, 200),
      (true, false)
    );
    store.mark_notified(AiTool::Antigravity, 200);

    // User signs in again, then later expires again -> notifies immediately.
    assert_eq!(
      store.observe(AiTool::Antigravity, ObservedSignIn::SignedIn, 300),
      (false, true)
    );
    assert_eq!(
      store.observe(AiTool::Antigravity, ObservedSignIn::NotSignedIn, 400),
      (true, false)
    );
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
    store.observe(AiTool::ChatGpt, ObservedSignIn::Expired, 1_000);
    store.mark_notified(AiTool::ChatGpt, 1_000);
    store.save(&path);

    let mut reloaded = NoticeStore::load(&path);
    let _ = fs::remove_dir_all(&dir);
    assert_eq!(
      reloaded.observe(AiTool::ChatGpt, ObservedSignIn::Expired, 1_060),
      (false, false)
    );
    assert_eq!(
      reloaded.observe(
        AiTool::ChatGpt,
        ObservedSignIn::Expired,
        1_000 + 7 * DAY,
      ),
      (true, false)
    );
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
      SettingsView::Agents(AgentSettingsFocus::Harness(ManagedHarness::Codex))
    );
    assert_eq!(
      AiTool::ClaudeCode.settings_view(),
      SettingsView::Agents(AgentSettingsFocus::Harness(ManagedHarness::ClaudeCode))
    );
    assert_eq!(
      AiTool::Antigravity.settings_view(),
      SettingsView::Agents(AgentSettingsFocus::Antigravity)
    );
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
