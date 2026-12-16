//! Settings an organization's administrator fixes for every user of a
//! machine: turning off in-app updates, keeping the activity timeline, its
//! window details, its browser tab titles, its stella AI drafts, clipboard
//! history, dictation, its stella AI transcription or its learning from the
//! user's edits off, and naming the
//! self-hosted server the app trusts without asking. Every switch only
//! turns something off: no key can turn a feature on or choose for a user.
//!
//! macOS reads the app's preference domain through a configuration profile
//! or the machine-wide preferences file; Windows reads
//! `Software\Policies\stella\Desktop` under `HKLM`, then `HKCU` for the
//! switches that only turn features off. The server, which grants trust, is
//! read from `HKLM` alone. A process running as the user can write neither
//! source, so it cannot pre-approve a server. The policy is read once at
//! launch; a change applies on the next launch.

use std::{collections::HashSet, sync::OnceLock};

use crate::config;
use crate::feature_gate::DesktopFeature;

pub const DISABLE_UPDATES: &str = "DisableUpdates";
pub const DISABLE_ACTIVITY: &str = "DisableActivity";
pub const DISABLE_ACTIVITY_DETAILS: &str = "DisableActivityDetails";
pub const DISABLE_ACTIVITY_BROWSER_TITLES: &str = "DisableActivityBrowserTitles";
pub const DISABLE_ACTIVITY_AI_DRAFTS: &str = "DisableActivityAiDrafts";
pub const DISABLE_CLIPBOARD: &str = "DisableClipboard";
pub const DISABLE_DICTATION: &str = "DisableDictation";
pub const DISABLE_DICTATION_CLOUD: &str = "DisableDictationCloud";
pub const DISABLE_DICTATION_LEARN_FROM_EDITS: &str = "DisableDictationLearnFromEdits";
pub const DISABLE_LOCAL_MCP: &str = "DisableLocalMcp";
pub const SERVER_WEB_ORIGIN: &str = "ServerWebOrigin";
pub const SERVER_API_URL: &str = "ServerApiURL";

#[cfg(all(target_os = "windows", debug_assertions))]
const WINDOWS_POLICY_KEY: &str = r"Software\Policies\stella\Desktop Development";
#[cfg(all(target_os = "windows", not(debug_assertions)))]
const WINDOWS_POLICY_KEY: &str = r"Software\Policies\stella\Desktop";

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ManagedPolicy {
  pub updates_disabled: bool,
  pub activity_disabled: bool,
  /// Activity records app names only: no window titles or documents,
  /// whatever the user chose.
  pub activity_details_disabled: bool,
  /// Browsers record their app name only: no tab or window titles, whatever
  /// the user chose for each browser.
  pub activity_browser_titles_disabled: bool,
  /// No stella AI drafts from recorded activity, whatever the user and the
  /// server allow.
  pub activity_ai_drafts_disabled: bool,
  /// No clipboard history: nothing is recorded, and neither the shortcut,
  /// the tray nor a link opens its window.
  pub clipboard_disabled: bool,
  pub dictation: DictationPolicy,
  /// Dictation never reads the field it typed into to learn from the
  /// user's edits, whatever the user chose.
  pub dictation_learn_from_edits_disabled: bool,
  /// Local MCP server stays off, whatever the user chose.
  pub local_mcp_disabled: bool,
  pub server: Option<ManagedServer>,
}

/// How far the organization lets dictation go. Turning dictation off also
/// keeps its audio on the computer, so the two keys make three states.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DictationPolicy {
  /// Whatever the user and the server allow.
  #[default]
  Allowed,
  /// Transcription on this computer only: no audio goes to stella AI,
  /// neither by choice nor as a fallback.
  LocalOnly,
  /// No dictation and no recording transcription: nothing listens for the
  /// hold key or the dictation shortcuts.
  Off,
}

impl DictationPolicy {
  const fn from_flags(disabled: bool, cloud_disabled: bool) -> Self {
    match (disabled, cloud_disabled) {
      (true, _) => Self::Off,
      (false, true) => Self::LocalOnly,
      (false, false) => Self::Allowed,
    }
  }
}

/// A self-hosted server trusted like the build's own: no approval prompt,
/// and the server a new connection goes to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManagedServer {
  pub web_origin: String,
  pub api_base_url: String,
}

impl ManagedPolicy {
  /// Server-gated features that stay off whatever the server decides.
  pub fn blocked_features(&self) -> HashSet<DesktopFeature> {
    DesktopFeature::ALL
      .iter()
      .copied()
      .filter(|feature| match feature {
        DesktopFeature::ActivityTimeline => self.activity_disabled,
        DesktopFeature::Dictation => self.dictation == DictationPolicy::Off,
        // Models whose provider keeps the audio are stella AI models: no
        // separate key, they go with stella AI transcription.
        DesktopFeature::DictationCloud | DesktopFeature::DictationRetainingModels => {
          self.dictation != DictationPolicy::Allowed
        }
        DesktopFeature::LocalAgents => false,
      })
      .collect()
  }

  fn from_source(source: &impl PolicySource) -> Self {
    Self {
      updates_disabled: source.flag(DISABLE_UPDATES),
      activity_disabled: source.flag(DISABLE_ACTIVITY),
      activity_details_disabled: source.flag(DISABLE_ACTIVITY_DETAILS),
      activity_browser_titles_disabled: source.flag(DISABLE_ACTIVITY_BROWSER_TITLES),
      activity_ai_drafts_disabled: source.flag(DISABLE_ACTIVITY_AI_DRAFTS),
      clipboard_disabled: source.flag(DISABLE_CLIPBOARD),
      dictation: DictationPolicy::from_flags(
        source.flag(DISABLE_DICTATION),
        source.flag(DISABLE_DICTATION_CLOUD),
      ),
      dictation_learn_from_edits_disabled: source
        .flag(DISABLE_DICTATION_LEARN_FROM_EDITS),
      local_mcp_disabled: source.flag(DISABLE_LOCAL_MCP),
      server: managed_server(source),
    }
  }
}

/// Reads the machine's managed policy freshly without the process-lifetime
/// cache (used by long-lived headless CLI modes such as `stella-desktop mcp`
/// so policy changes take effect immediately).
pub(crate) fn read_fresh() -> ManagedPolicy {
  // The process keeps the preference domain it read first: drop it, so a
  // profile installed or removed since counts now.
  #[cfg(target_os = "macos")]
  stella_desktop_macos::refresh_managed_preferences(config::APP_DATA_DIR_NAME);
  ManagedPolicy::from_source(&SystemPolicy)
}

pub fn current() -> &'static ManagedPolicy {
  static POLICY: OnceLock<ManagedPolicy> = OnceLock::new();
  POLICY.get_or_init(|| {
    let policy = ManagedPolicy::from_source(&SystemPolicy);
    if policy != ManagedPolicy::default() {
      tracing::info!(
        updates_disabled = policy.updates_disabled,
        activity_disabled = policy.activity_disabled,
        activity_details_disabled = policy.activity_details_disabled,
        activity_browser_titles_disabled = policy.activity_browser_titles_disabled,
        activity_ai_drafts_disabled = policy.activity_ai_drafts_disabled,
        clipboard_disabled = policy.clipboard_disabled,
        dictation = ?policy.dictation,
        dictation_learn_from_edits_disabled = policy.dictation_learn_from_edits_disabled,
        local_mcp_disabled = policy.local_mcp_disabled,
        server = policy
          .server
          .as_ref()
          .map(|server| server.web_origin.as_str()),
        "managed policy applies"
      );
    }
    policy
  })
}

/// Both keys or neither: a server named by half a pair is ignored, as is one
/// the self-host normalizers reject.
fn managed_server(source: &impl PolicySource) -> Option<ManagedServer> {
  let web_origin = source.text(SERVER_WEB_ORIGIN);
  let api_base_url = source.text(SERVER_API_URL);
  let (web_origin, api_base_url) = match (web_origin, api_base_url) {
    (None, None) => return None,
    (Some(web_origin), Some(api_base_url)) => (web_origin, api_base_url),
    _ => {
      tracing::warn!(
        "managed server ignored: {SERVER_WEB_ORIGIN} and {SERVER_API_URL} must both be set"
      );
      return None;
    }
  };
  let normalized =
    config::normalize_self_host_web_origin(&web_origin).and_then(|web| {
      config::normalize_self_host_api_base_url(&api_base_url).map(|api| (web, api))
    });
  match normalized {
    Ok((web_origin, api_base_url)) => Some(ManagedServer {
      web_origin,
      api_base_url,
    }),
    Err(error) => {
      tracing::warn!(%error, "managed server ignored");
      None
    }
  }
}

trait PolicySource {
  fn flag(&self, key: &str) -> bool;
  fn text(&self, key: &str) -> Option<String>;
}

struct SystemPolicy;

#[cfg(target_os = "macos")]
impl PolicySource for SystemPolicy {
  fn flag(&self, key: &str) -> bool {
    use stella_desktop_macos::{ManagedPreference, managed_preference};
    match managed_preference(config::APP_DATA_DIR_NAME, key) {
      Some(ManagedPreference::Bool(value)) => value,
      None => false,
      Some(_) => {
        tracing::warn!(key, "managed preference ignored: expected a boolean");
        false
      }
    }
  }

  fn text(&self, key: &str) -> Option<String> {
    use stella_desktop_macos::{ManagedPreference, managed_preference};
    match managed_preference(config::APP_DATA_DIR_NAME, key)? {
      ManagedPreference::String(value) => non_empty(value),
      _ => {
        tracing::warn!(key, "managed preference ignored: expected a string");
        None
      }
    }
  }
}

#[cfg(target_os = "windows")]
impl PolicySource for SystemPolicy {
  fn flag(&self, key: &str) -> bool {
    use windows_registry::{CURRENT_USER, LOCAL_MACHINE};
    [LOCAL_MACHINE, CURRENT_USER]
      .iter()
      .find_map(|root| {
        root
          .open(WINDOWS_POLICY_KEY)
          .and_then(|policy| policy.get_u32(key))
          .ok()
      })
      .is_some_and(|value| value != 0)
  }

  // Only the server keys are text, and they grant trust: machine policy only.
  fn text(&self, key: &str) -> Option<String> {
    windows_registry::LOCAL_MACHINE
      .open(WINDOWS_POLICY_KEY)
      .and_then(|policy| policy.get_string(key))
      .ok()
      .and_then(non_empty)
  }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
impl PolicySource for SystemPolicy {
  fn flag(&self, _key: &str) -> bool {
    false
  }

  fn text(&self, _key: &str) -> Option<String> {
    None
  }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn non_empty(value: String) -> Option<String> {
  let value = value.trim();
  (!value.is_empty()).then(|| value.to_string())
}

#[cfg(test)]
mod tests {
  use std::collections::HashMap;

  use super::*;

  #[derive(Default)]
  struct Fixture {
    flags: HashMap<&'static str, bool>,
    texts: HashMap<&'static str, &'static str>,
  }

  impl PolicySource for Fixture {
    fn flag(&self, key: &str) -> bool {
      self.flags.get(key).copied().unwrap_or(false)
    }

    fn text(&self, key: &str) -> Option<String> {
      self.texts.get(key).map(|value| (*value).to_string())
    }
  }

  fn server_fixture(web: &'static str, api: &'static str) -> Fixture {
    Fixture {
      texts: HashMap::from([(SERVER_WEB_ORIGIN, web), (SERVER_API_URL, api)]),
      ..Fixture::default()
    }
  }

  #[test]
  fn nothing_set_changes_nothing() {
    assert_eq!(
      ManagedPolicy::from_source(&Fixture::default()),
      ManagedPolicy::default()
    );
  }

  #[test]
  fn the_clipboard_flag_turns_off_clipboard_history_only() {
    let policy = ManagedPolicy::from_source(&Fixture {
      flags: HashMap::from([(DISABLE_CLIPBOARD, true)]),
      ..Fixture::default()
    });
    assert!(policy.clipboard_disabled);
    assert!(!policy.updates_disabled);
    assert!(policy.blocked_features().is_empty());
  }

  #[test]
  fn flags_turn_off_updates_and_the_activity_timeline_only() {
    let policy = ManagedPolicy::from_source(&Fixture {
      flags: HashMap::from([(DISABLE_UPDATES, true), (DISABLE_ACTIVITY, true)]),
      ..Fixture::default()
    });
    assert!(policy.updates_disabled);
    assert_eq!(
      policy.blocked_features(),
      HashSet::from([DesktopFeature::ActivityTimeline])
    );
  }

  #[test]
  fn the_activity_details_flag_turns_off_window_details_only() {
    let policy = ManagedPolicy::from_source(&Fixture {
      flags: HashMap::from([(DISABLE_ACTIVITY_DETAILS, true)]),
      ..Fixture::default()
    });
    assert_eq!(
      policy,
      ManagedPolicy {
        activity_details_disabled: true,
        ..ManagedPolicy::default()
      }
    );
    assert!(policy.blocked_features().is_empty());
  }

  #[test]
  fn the_activity_browser_titles_flag_turns_off_browser_titles_only() {
    let policy = ManagedPolicy::from_source(&Fixture {
      flags: HashMap::from([(DISABLE_ACTIVITY_BROWSER_TITLES, true)]),
      ..Fixture::default()
    });
    assert_eq!(
      policy,
      ManagedPolicy {
        activity_browser_titles_disabled: true,
        ..ManagedPolicy::default()
      }
    );
    assert!(policy.blocked_features().is_empty());
  }

  #[test]
  fn the_activity_ai_drafts_flag_turns_off_drafts_only() {
    let policy = ManagedPolicy::from_source(&Fixture {
      flags: HashMap::from([(DISABLE_ACTIVITY_AI_DRAFTS, true)]),
      ..Fixture::default()
    });
    assert_eq!(
      policy,
      ManagedPolicy {
        activity_ai_drafts_disabled: true,
        ..ManagedPolicy::default()
      }
    );
    assert!(policy.blocked_features().is_empty());
  }

  #[test]
  fn dictation_keys_close_dictation_or_its_stella_ai_transcription() {
    let cloud = HashSet::from([
      DesktopFeature::DictationCloud,
      DesktopFeature::DictationRetainingModels,
    ]);
    let all = HashSet::from([
      DesktopFeature::Dictation,
      DesktopFeature::DictationCloud,
      DesktopFeature::DictationRetainingModels,
    ]);
    for (disabled, cloud_disabled, policy, blocked) in [
      (false, true, DictationPolicy::LocalOnly, cloud),
      (true, false, DictationPolicy::Off, all.clone()),
      (true, true, DictationPolicy::Off, all),
    ] {
      let managed = ManagedPolicy::from_source(&Fixture {
        flags: HashMap::from([
          (DISABLE_DICTATION, disabled),
          (DISABLE_DICTATION_CLOUD, cloud_disabled),
        ]),
        ..Fixture::default()
      });
      assert_eq!(
        managed,
        ManagedPolicy {
          dictation: policy,
          ..ManagedPolicy::default()
        },
        "{disabled} {cloud_disabled}"
      );
      assert_eq!(managed.blocked_features(), blocked, "{policy:?}");
    }
  }

  #[test]
  fn the_learn_from_edits_flag_turns_off_learning_only() {
    let policy = ManagedPolicy::from_source(&Fixture {
      flags: HashMap::from([(DISABLE_DICTATION_LEARN_FROM_EDITS, true)]),
      ..Fixture::default()
    });
    assert_eq!(
      policy,
      ManagedPolicy {
        dictation_learn_from_edits_disabled: true,
        ..ManagedPolicy::default()
      }
    );
    assert!(policy.blocked_features().is_empty());
  }

  // A policy overrides the server: a feature it blocks stays off when the
  // account's decision enables every feature.
  #[test]
  fn blocked_dictation_stays_off_when_the_server_enables_it() {
    use crate::feature_gate::{FeatureAccess, FeatureGates, OffReason, answered};
    for policy in [DictationPolicy::LocalOnly, DictationPolicy::Off] {
      let managed = ManagedPolicy {
        dictation: policy,
        ..ManagedPolicy::default()
      };
      let gates = FeatureGates::blocking(managed.blocked_features());
      gates
        .install(
          gates.generation().unwrap(),
          answered("a", DesktopFeature::ALL.iter().copied().collect()),
        )
        .unwrap();
      for feature in DesktopFeature::ALL {
        let expected = if managed.blocked_features().contains(feature) {
          FeatureAccess::Off(OffReason::BlockedByPolicy)
        } else {
          FeatureAccess::Enabled
        };
        assert_eq!(gates.access(*feature), expected, "{policy:?} {feature:?}");
      }
    }
  }

  // A flag set to false is the same as no flag: there is nothing to force on.
  #[test]
  fn flags_set_to_false_change_nothing() {
    let policy = ManagedPolicy::from_source(&Fixture {
      flags: HashMap::from([
        (DISABLE_ACTIVITY, false),
        (DISABLE_ACTIVITY_DETAILS, false),
        (DISABLE_ACTIVITY_BROWSER_TITLES, false),
        (DISABLE_ACTIVITY_AI_DRAFTS, false),
        (DISABLE_DICTATION, false),
        (DISABLE_DICTATION_CLOUD, false),
        (DISABLE_DICTATION_LEARN_FROM_EDITS, false),
      ]),
      ..Fixture::default()
    });
    assert_eq!(policy, ManagedPolicy::default());
  }

  #[test]
  fn a_server_is_normalized_like_an_approved_self_host() {
    let policy = ManagedPolicy::from_source(&server_fixture(
      "https://stella.firm.example/",
      "https://API.firm.example:443/",
    ));
    assert_eq!(
      policy.server,
      Some(ManagedServer {
        web_origin: "https://stella.firm.example".into(),
        api_base_url: "https://api.firm.example".into(),
      })
    );
  }

  #[test]
  fn half_a_server_or_an_insecure_one_is_ignored() {
    let half = Fixture {
      texts: HashMap::from([(SERVER_WEB_ORIGIN, "https://stella.firm.example")]),
      ..Fixture::default()
    };
    assert_eq!(ManagedPolicy::from_source(&half).server, None);
    for (web, api) in [
      ("http://stella.firm.example", "https://api.firm.example"),
      ("https://stella.firm.example", "http://api.firm.example"),
      (
        "https://stella.firm.example/app",
        "https://api.firm.example",
      ),
    ] {
      assert_eq!(
        ManagedPolicy::from_source(&server_fixture(web, api)).server,
        None,
        "{web} {api}"
      );
    }
  }
}
