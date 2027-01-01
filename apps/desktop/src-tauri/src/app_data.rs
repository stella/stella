//! Single owner of `<data_dir>/legal.stella.desktop` paths and their declared
//! disk-retention policies.
//!
//! Direct calls to `dirs::data_dir` are banned outside this module via
//! `clippy.toml` so every new top-level store or cache under app data must
//! declare an explicit [`StoragePolicy`] here.

use std::{path::PathBuf, time::Duration};

use crate::config::APP_DATA_DIR_NAME;

const RUN_RETENTION_DAYS: u32 = 30;
pub(crate) const RUN_RETENTION: Duration =
  Duration::from_secs(RUN_RETENTION_DAYS as u64 * 24 * 60 * 60);

/// How a top-level entry under `<app data>` is bounded on disk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(
  dead_code,
  reason = "variants and fields document enforced storage contracts checked by tests"
)]
pub(crate) enum StoragePolicy {
  /// Small fixed-size preference, marker, or metadata file(s).
  FixedFiles,
  /// Bounded by explicit item count and/or byte budget enforced by its owner.
  BoundedByCountAndBytes { max_bytes: u64 },
  /// Versioned runtime/sidecar directory keeping one active version and pruning
  /// superseded versions once unleased and idle.
  VersionedSingleActive,
  /// Directory whose entries expire after an inactivity TTL.
  IdleTtl { days: u32 },
  /// Durable CLI configuration and credentials. Only recognized session
  /// files and disposable scratch entries expire.
  AllowlistedHomeSweep { session_days: u32 },
  /// Retired legacy directory removed once older holders have drained.
  Retired,
}

/// Every registered top-level directory or store under `<app data>`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(
  dead_code,
  reason = "registry enumerates every top-level root; some paths are built from root_dir()"
)]
pub(crate) enum AppDataRoot {
  AccountAvatar,
  Activity,
  ActivityCapture,
  AgentHolder,
  AgentPackageCacheRetired,
  AgentRuns,
  ChatGptSubscriptions,
  ClipboardHistory,
  DesktopRunnerJournal,
  Dictation,
  Harness,
  HarnessHome,
  Logs,
  StandInState,
  TranscribeHistory,
  UpdaterLastCheck,
}

impl AppDataRoot {
  #[cfg(test)]
  const ALL: [Self; 16] = [
    Self::AccountAvatar,
    Self::Activity,
    Self::ActivityCapture,
    Self::AgentHolder,
    Self::AgentPackageCacheRetired,
    Self::AgentRuns,
    Self::ChatGptSubscriptions,
    Self::ClipboardHistory,
    Self::DesktopRunnerJournal,
    Self::Dictation,
    Self::Harness,
    Self::HarnessHome,
    Self::Logs,
    Self::StandInState,
    Self::TranscribeHistory,
    Self::UpdaterLastCheck,
  ];

  pub(crate) const fn relative_name(self) -> &'static str {
    match self {
      Self::AccountAvatar => "account-avatar.json",
      Self::Activity => "activity-timeline",
      Self::ActivityCapture => "activity-capture",
      Self::AgentHolder => "agent-holder",
      Self::AgentPackageCacheRetired => "agent-package-cache",
      Self::AgentRuns => "agent-runs",
      Self::ChatGptSubscriptions => "agent-subscriptions",
      Self::ClipboardHistory => "clipboard-history.json.enc",
      Self::DesktopRunnerJournal => "desktop-runner",
      Self::Dictation => "dictation",
      Self::Harness => "harness",
      Self::HarnessHome => "harness-home",
      Self::Logs => "logs",
      Self::StandInState => "runner-stand-in",
      Self::TranscribeHistory => "transcribe-history",
      Self::UpdaterLastCheck => "updater-last-check",
    }
  }

  #[allow(
    dead_code,
    reason = "policy table is asserted exhaustively in tests and documents each root's bound"
  )]
  pub(crate) const fn policy(self) -> StoragePolicy {
    match self {
      Self::AccountAvatar
      | Self::ChatGptSubscriptions
      | Self::DesktopRunnerJournal
      | Self::StandInState
      | Self::UpdaterLastCheck => StoragePolicy::FixedFiles,
      Self::Activity => StoragePolicy::IdleTtl { days: 90 },
      Self::ActivityCapture => StoragePolicy::BoundedByCountAndBytes {
        max_bytes: 8 * 1024 * 1024,
      },
      Self::AgentHolder | Self::Harness => StoragePolicy::VersionedSingleActive,
      Self::AgentPackageCacheRetired => StoragePolicy::Retired,
      Self::AgentRuns => StoragePolicy::IdleTtl {
        days: RUN_RETENTION_DAYS,
      },
      Self::ClipboardHistory => StoragePolicy::BoundedByCountAndBytes {
        max_bytes: (16 + 256 + 512) * 1024 * 1024,
      },
      Self::Dictation => StoragePolicy::VersionedSingleActive,
      Self::HarnessHome => StoragePolicy::AllowlistedHomeSweep {
        session_days: RUN_RETENTION_DAYS,
      },
      Self::Logs => StoragePolicy::BoundedByCountAndBytes {
        max_bytes: 4 * 1024 * 1024,
      },
      Self::TranscribeHistory => StoragePolicy::BoundedByCountAndBytes {
        max_bytes: 256 * 1024 * 1024,
      },
    }
  }
}

/// The platform user data directory (parent of `APP_DATA_DIR_NAME`).
#[expect(
  clippy::disallowed_methods,
  reason = "app_data is the sole owner of dirs::data_dir"
)]
pub(crate) fn system_data_dir() -> Option<PathBuf> {
  dirs::data_dir()
}

/// `<data_dir>/legal.stella.desktop`.
pub(crate) fn root_dir() -> Option<PathBuf> {
  system_data_dir().map(|data| data.join(APP_DATA_DIR_NAME))
}

/// `<data_dir>/legal.stella.desktop/<entry>`.
pub(crate) fn path(root: AppDataRoot) -> Option<PathBuf> {
  root_dir().map(|dir| dir.join(root.relative_name()))
}

#[cfg(test)]
mod tests {
  use std::collections::HashSet;

  use super::*;

  #[test]
  fn every_registered_app_data_root_has_a_unique_name_and_policy() {
    let mut seen = HashSet::new();
    for root in AppDataRoot::ALL {
      let name = root.relative_name();
      assert!(!name.is_empty(), "{root:?} must have a non-empty name");
      assert!(
        !name.contains('/') && !name.contains('\\'),
        "{root:?} must be a top-level entry"
      );
      assert!(seen.insert(name), "duplicate app-data entry name: {name}");
      let _policy = root.policy();
    }
  }
}
