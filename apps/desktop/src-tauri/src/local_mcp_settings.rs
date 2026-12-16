//! Per-account opt-in settings and client access token for exposing local
//! on-device data (Activity timeline and Transcribe history) through
//! `stella-desktop mcp`.
//!
//! Off by default: nothing is readable over local MCP until the member turns
//! on a specific source in Desktop Settings. Consent and the per-setup bearer
//! token (`STELLA_LOCAL_MCP_TOKEN`) live directly in the OS Keychain under
//! `local-mcp:consent:v1:<namespace>` (never as a replayable file on disk) and
//! are deleted when both toggles are turned off or when the account
//! disconnects.

use aes_gcm::{Aes256Gcm, Key, aead::Generate};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter as _, WebviewWindow};

use crate::{
  account::{self, LinkedAccountNamespace},
  keychain,
  logging::with_cause_logged,
  managed_policy::{self, DictationPolicy, ManagedPolicy},
};

pub const LOCAL_MCP_SETTINGS_CHANGED_EVENT: &str = "local-mcp-settings-changed";
pub const LOCAL_MCP_TOKEN_ENV: &str = "STELLA_LOCAL_MCP_TOKEN";

/// Per-account opt-in choices and client bearer token stored in Keychain.
/// Both sources default to `false` and `token` defaults to `None`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMcpConsent {
  #[serde(default)]
  pub share_activity: bool,
  #[serde(default)]
  pub share_transcribe: bool,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub token: Option<String>,
}

impl LocalMcpConsent {
  pub fn any_enabled(&self) -> bool {
    self.share_activity || self.share_transcribe
  }

  /// Effective consent after applying the machine's managed policy.
  pub fn effective(&self, policy: &ManagedPolicy) -> Self {
    if policy.local_mcp_disabled {
      return Self::default();
    }
    let share_activity = self.share_activity && !policy.activity_disabled;
    let share_transcribe =
      self.share_transcribe && policy.dictation != DictationPolicy::Off;
    let token = if share_activity || share_transcribe {
      self.token.clone()
    } else {
      None
    };
    Self {
      share_activity,
      share_transcribe,
      token,
    }
  }
}

/// Constant-time comparison for `STELLA_LOCAL_MCP_TOKEN`.
pub(crate) fn token_matches(expected: &str, provided: &str) -> bool {
  let a = expected.as_bytes();
  let b = provided.as_bytes();
  if a.is_empty() || a.len() != b.len() {
    return false;
  }
  let mut diff = 0_u8;
  for (&x, &y) in a.iter().zip(b.iter()) {
    diff |= x ^ y;
  }
  diff == 0
}

fn generate_token() -> String {
  let raw: [u8; 32] = Key::<Aes256Gcm>::generate().into();
  hex::encode(raw)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMcpSettingsSnapshot {
  pub signed_in: bool,
  pub share_activity: bool,
  pub share_transcribe: bool,
  pub blocked_by_policy: bool,
  pub activity_blocked_by_policy: bool,
  pub transcribe_blocked_by_policy: bool,
  pub executable_path: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub config_snippet: Option<String>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMcpSettingsUpdate {
  pub share_activity: Option<bool>,
  pub share_transcribe: Option<bool>,
}

/// Reads the stored opt-in consent and token for `namespace` directly from the
/// OS Keychain. Returns all-off defaults when no entry exists yet.
pub(crate) fn load_consent_read_only(
  namespace: &str,
) -> Result<LocalMcpConsent, String> {
  let Some(raw) = keychain::get_local_mcp_consent(namespace)? else {
    return Ok(LocalMcpConsent::default());
  };
  serde_json::from_str(&raw)
    .map_err(with_cause_logged("Local MCP settings are unreadable"))
}

fn save_consent(namespace: &str, consent: &LocalMcpConsent) -> Result<(), String> {
  if !consent.any_enabled() {
    return keychain::delete_local_mcp_consent(namespace);
  }
  let encoded = serde_json::to_string(consent).map_err(with_cause_logged(
    "Local MCP settings could not be serialized",
  ))?;
  keychain::set_local_mcp_consent(namespace, &encoded)
}

/// Removes an account's local MCP consent and token from Keychain on disconnect.
/// Tells the settings window to read the Local MCP settings again.
pub(crate) fn notify_changed(app: &AppHandle) {
  if app.emit(LOCAL_MCP_SETTINGS_CHANGED_EVENT, ()).is_err() {
    tracing::warn!("local mcp settings change event emit failed");
  }
}

pub(crate) fn erase_account(namespace: &str) -> Result<(), String> {
  keychain::delete_local_mcp_consent(namespace)
}

fn current_executable_path() -> String {
  std::env::current_exe()
    .map(|path| path.display().to_string())
    .unwrap_or_else(|_err| "stella-desktop".to_string())
}

fn format_config_snippet(executable_path: &str, token: &str) -> Result<String, String> {
  let config = serde_json::json!({
    "mcpServers": {
      "stella-local": {
        "command": executable_path,
        "args": ["mcp"],
        "env": {
          LOCAL_MCP_TOKEN_ENV: token
        }
      }
    }
  });
  serde_json::to_string_pretty(&config)
    .map_err(with_cause_logged("Could not format local MCP config"))
}

/// Verifies both the Settings window label AND the bundled app origin
/// (matching `LocalCaller` in `local_window.rs`).
fn require_settings_window(window: &WebviewWindow) -> Result<(), String> {
  if window.label() != crate::SETTINGS_WINDOW_LABEL {
    return Err(
      "Local MCP settings are only available in the Settings window".to_string(),
    );
  }
  let url = window.url().ok();
  let dev_origin = crate::app_window::dev_origin(window.as_ref());
  let origin_ok =
    url.is_some_and(|u| crate::app_window::is_app_origin(&u, dev_origin.as_ref()));
  if !origin_ok {
    return Err(
      "Local MCP settings are only available from the bundled app".to_string(),
    );
  }
  Ok(())
}

fn build_snapshot(
  account_state: LinkedAccountNamespace,
  policy: &ManagedPolicy,
) -> Result<LocalMcpSettingsSnapshot, String> {
  let (signed_in, stored) = match account_state {
    LinkedAccountNamespace::Live(ns) => (true, load_consent_read_only(&ns)?),
    LinkedAccountNamespace::Expired | LinkedAccountNamespace::SignedOut => {
      (false, LocalMcpConsent::default())
    }
  };
  let effective = stored.effective(policy);
  let executable_path = current_executable_path();
  let config_snippet = match effective.token.as_deref() {
    Some(token) if effective.any_enabled() => {
      Some(format_config_snippet(&executable_path, token)?)
    }
    _ => None,
  };
  Ok(LocalMcpSettingsSnapshot {
    signed_in,
    share_activity: effective.share_activity,
    share_transcribe: effective.share_transcribe,
    blocked_by_policy: policy.local_mcp_disabled,
    activity_blocked_by_policy: policy.local_mcp_disabled || policy.activity_disabled,
    transcribe_blocked_by_policy: policy.local_mcp_disabled
      || policy.dictation == DictationPolicy::Off,
    executable_path,
    config_snippet,
  })
}

fn require_live_namespace() -> Result<String, String> {
  match account::linked_account_namespace_sync()? {
    LinkedAccountNamespace::Live(ns) => Ok(ns),
    LinkedAccountNamespace::Expired => Err(
      "Reconnect your stella account before changing local MCP settings".to_string(),
    ),
    LinkedAccountNamespace::SignedOut => {
      Err("Sign in to stella before enabling local MCP".to_string())
    }
  }
}

#[tauri::command]
pub fn local_mcp_get_settings(
  window: WebviewWindow,
) -> Result<LocalMcpSettingsSnapshot, String> {
  require_settings_window(&window)?;
  let account_state = account::linked_account_namespace_sync()?;
  build_snapshot(account_state, managed_policy::current())
}

#[tauri::command]
pub fn local_mcp_set_settings(
  app: AppHandle,
  window: WebviewWindow,
  update: LocalMcpSettingsUpdate,
) -> Result<LocalMcpSettingsSnapshot, String> {
  require_settings_window(&window)?;
  let policy = managed_policy::current();
  if policy.local_mcp_disabled {
    return Err("Local MCP is disabled by your organization's policy".to_string());
  }
  let namespace = require_live_namespace()?;
  let mut consent = load_consent_read_only(&namespace)?;
  if let Some(share_activity) = update.share_activity {
    if share_activity && policy.activity_disabled {
      return Err("Activity is disabled by your organization's policy".to_string());
    }
    consent.share_activity = share_activity;
  }
  if let Some(share_transcribe) = update.share_transcribe {
    if share_transcribe && policy.dictation == DictationPolicy::Off {
      return Err("Dictation is disabled by your organization's policy".to_string());
    }
    consent.share_transcribe = share_transcribe;
  }
  if consent.any_enabled() {
    if consent.token.is_none() {
      consent.token = Some(generate_token());
    }
  } else {
    consent.token = None;
  }
  save_consent(&namespace, &consent)?;
  if app.emit(LOCAL_MCP_SETTINGS_CHANGED_EVENT, ()).is_err() {
    tracing::warn!("local mcp settings change event emit failed");
  }
  build_snapshot(LinkedAccountNamespace::Live(namespace), policy)
}

#[tauri::command]
pub fn local_mcp_rotate_token(
  app: AppHandle,
  window: WebviewWindow,
) -> Result<LocalMcpSettingsSnapshot, String> {
  require_settings_window(&window)?;
  let policy = managed_policy::current();
  if policy.local_mcp_disabled {
    return Err("Local MCP is disabled by your organization's policy".to_string());
  }
  let namespace = require_live_namespace()?;
  let mut consent = load_consent_read_only(&namespace)?;
  if !consent.any_enabled() {
    return Err(
      "Enable at least one local MCP source before rotating the token".to_string(),
    );
  }
  consent.token = Some(generate_token());
  save_consent(&namespace, &consent)?;
  if app.emit(LOCAL_MCP_SETTINGS_CHANGED_EVENT, ()).is_err() {
    tracing::warn!("local mcp settings change event emit failed");
  }
  build_snapshot(LinkedAccountNamespace::Live(namespace), policy)
}

#[tauri::command]
pub fn local_mcp_copy_config(
  app: AppHandle,
  window: WebviewWindow,
) -> Result<(), String> {
  use tauri_plugin_clipboard_manager::ClipboardExt;

  require_settings_window(&window)?;
  let policy = managed_policy::current();
  let namespace = require_live_namespace()?;
  let consent = load_consent_read_only(&namespace)?.effective(policy);
  let Some(token) = consent.token.as_deref() else {
    return Err(
      "Enable a local MCP source before copying the configuration".to_string(),
    );
  };
  let text = format_config_snippet(&current_executable_path(), token)?;
  app.clipboard().write_text(text).map_err(with_cause_logged(
    "Could not copy local MCP config to clipboard",
  ))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn defaults_are_off() {
    let consent = LocalMcpConsent::default();
    assert!(!consent.share_activity);
    assert!(!consent.share_transcribe);
    assert!(consent.token.is_none());
  }

  #[test]
  fn token_matches_is_exact_and_rejects_empty() {
    assert!(!token_matches("", ""));
    assert!(token_matches("abc123", "abc123"));
    assert!(!token_matches("abc123", "abc124"));
    assert!(!token_matches("abc123", "abc12"));
  }

  #[test]
  fn policy_clamps_effective_consent_and_clears_token_when_all_off() {
    let all_on = LocalMcpConsent {
      share_activity: true,
      share_transcribe: true,
      token: Some("tok".to_string()),
    };
    let mut policy = ManagedPolicy::default();
    assert_eq!(all_on.effective(&policy), all_on);

    policy.activity_disabled = true;
    assert_eq!(
      all_on.effective(&policy),
      LocalMcpConsent {
        share_activity: false,
        share_transcribe: true,
        token: Some("tok".to_string()),
      }
    );

    policy.activity_disabled = false;
    policy.dictation = DictationPolicy::Off;
    assert_eq!(
      all_on.effective(&policy),
      LocalMcpConsent {
        share_activity: true,
        share_transcribe: false,
        token: Some("tok".to_string()),
      }
    );

    policy.dictation = DictationPolicy::Allowed;
    policy.local_mcp_disabled = true;
    assert_eq!(all_on.effective(&policy), LocalMcpConsent::default());
  }
}
