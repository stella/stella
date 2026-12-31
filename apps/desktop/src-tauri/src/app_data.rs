//! Single owner of `<data_dir>/legal.stella.desktop` paths and their declared
//! disk-retention policies.
//!
//! Direct calls to `dirs::data_dir` are banned outside this module via
//! `clippy.toml` so every new top-level store or cache under app data must
//! declare an explicit [`StoragePolicy`] here.

#[cfg(unix)]
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

use crate::config::APP_DATA_DIR_NAME;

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
  /// External-CLI home containing durable session/auth state plus an
  /// allowlisted scratch sweep for disposable temp directories.
  AllowlistedScratchSweep,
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
      Self::AgentRuns => StoragePolicy::IdleTtl { days: 30 },
      Self::ClipboardHistory => StoragePolicy::BoundedByCountAndBytes {
        max_bytes: (16 + 256 + 512) * 1024 * 1024,
      },
      Self::Dictation => StoragePolicy::VersionedSingleActive,
      Self::HarnessHome => StoragePolicy::AllowlistedScratchSweep,
      Self::Logs => StoragePolicy::BoundedByCountAndBytes {
        max_bytes: 4 * 1024 * 1024,
      },
      Self::TranscribeHistory => StoragePolicy::BoundedByCountAndBytes {
        max_bytes: 256 * 1024 * 1024,
      },
    }
  }
}

/// `path` without the links it leads through. Its last folders may not exist
/// yet.
#[cfg(unix)]
pub(crate) fn physical(path: &Path) -> io::Result<PathBuf> {
  let mut ancestor = path;
  let mut missing = Vec::new();
  loop {
    match ancestor.canonicalize() {
      Ok(mut physical) => {
        physical.extend(missing.into_iter().rev());
        return Ok(physical);
      }
      Err(error) if error.kind() == io::ErrorKind::NotFound => {
        let (Some(name), Some(parent)) = (ancestor.file_name(), ancestor.parent())
        else {
          return Err(error);
        };
        missing.push(name);
        ancestor = parent;
      }
      Err(error) => return Err(error),
    }
  }
}

/// Whether `path` lies below `folder`, whichever of the two is named through a
/// link: a path stored earlier may still name the data folder by its link. The
/// last part of `path` is taken as it is, so a link that lies elsewhere and
/// only leads into `folder` does not count.
pub(crate) fn lies_in(path: &Path, folder: &Path) -> bool {
  if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
    return false;
  }
  let below = |path: &Path, folder: &Path| path != folder && path.starts_with(folder);
  #[cfg(unix)]
  {
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
      return false;
    };
    match (physical(parent), physical(folder)) {
      (Ok(parent), Ok(folder)) => below(&parent.join(name), &folder),
      _ => false,
    }
  }
  #[cfg(not(unix))]
  below(path, folder)
}

/// The platform user data directory (parent of `APP_DATA_DIR_NAME`), by its
/// real path where it lies behind a link, for example a home folder moved to
/// another disk: paths are compared, and programs started, by the real path.
/// Windows keeps the path as named: a resolved one takes the verbatim form.
/// Read once: a disk that comes later must not change the name in between,
/// because stored paths and `local_store`'s roots are compared by it.
#[expect(
  clippy::disallowed_methods,
  reason = "app_data is the sole owner of dirs::data_dir"
)]
pub(crate) fn system_data_dir() -> Option<PathBuf> {
  static FOLDER: OnceLock<Option<PathBuf>> = OnceLock::new();
  FOLDER
    .get_or_init(|| {
      let named = dirs::data_dir()?;
      #[cfg(unix)]
      let named = physical(&named).unwrap_or(named);
      Some(named)
    })
    .clone()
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

  #[cfg(unix)]
  #[test]
  fn a_path_through_a_link_is_named_by_where_it_leads() {
    let dir = crate::harness_archive::tests::TempDir::new();
    let moved = dir.path().join("moved");
    let linked = dir.path().join("linked");
    crate::local_store::create_private_dir(&moved).unwrap();
    std::os::unix::fs::symlink(&moved, &linked).unwrap();
    let real = moved.canonicalize().unwrap();

    assert_eq!(physical(&linked).unwrap(), real);
    assert_eq!(
      physical(&linked.join("not/yet")).unwrap(),
      real.join("not/yet")
    );
    assert_eq!(physical(&real).unwrap(), real);

    assert!(lies_in(
      &linked.join("editing/a.docx"),
      &real.join("editing")
    ));
    assert!(lies_in(
      &real.join("editing/a.docx"),
      &linked.join("editing")
    ));
    assert!(!lies_in(
      &linked.join("other/a.docx"),
      &real.join("editing")
    ));

    // A link beside the folder may lead into it and still lies beside it.
    let editing = real.join("editing");
    crate::local_store::create_private_dir(&moved.join("editing/copy")).unwrap();
    let beside = dir.path().join("beside");
    std::os::unix::fs::symlink(editing.join("copy"), &beside).unwrap();
    assert!(!lies_in(&beside, &editing));
    // Below a link that leads out of the folder is outside it.
    std::os::unix::fs::symlink(dir.path(), editing.join("out")).unwrap();
    assert!(!lies_in(&editing.join("out/moved"), &editing));
    assert!(!lies_in(&editing.join("copy/../../other"), &editing));
    assert!(!lies_in(&editing, &editing));
    assert!(!lies_in(&linked.join("editing"), &editing));
    assert!(!lies_in(Path::new("editing/copy"), &editing));
  }
}
