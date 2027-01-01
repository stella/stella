//! Only the CLIs' native transcript layouts. Project memory, skills, settings,
//! credentials and unfamiliar entries are never removed with a session.

use std::{
  io::ErrorKind,
  path::{Path, PathBuf},
  time::SystemTime,
};

use uuid::Uuid;

use super::{Inner, ManagedHarness, Operation};
use crate::{
  app_data::RUN_RETENTION,
  local_store::{EntryKind, PrivateEntries, private_entries, remove_expired},
};

/// Includes skipped entries, listing errors and finishing directories. No
/// sorting, recursive removal or transcript reads, even for very large files.
const STEPS_PER_HARNESS: usize = 128;

#[derive(Clone, Copy)]
enum Layout {
  Projects,
  Project(Option<Uuid>),
  Session,
  Subagents,
  Years,
  Months,
  Days,
  Rollouts,
}

struct Directory {
  path: PathBuf,
  layout: Layout,
  entries: PrivateEntries,
}

#[derive(Default)]
pub(super) struct Cursor {
  // At most four directories deep, independent of the number of sessions.
  stack: Vec<Directory>,
}

fn uuid(name: &str) -> bool {
  name.len() == 36 && Uuid::parse_str(name).is_ok()
}

fn digits(name: &str, width: usize) -> bool {
  name.len() == width && name.bytes().all(|byte| byte.is_ascii_digit())
}

impl Layout {
  fn child(self, name: &str) -> Option<Self> {
    match self {
      Self::Projects if name.starts_with('-') || name.get(1..3) == Some("--") => {
        // Claude encodes the working path in the project name. Linked
        // folders need not have a chat UUID at the end.
        let owner = name
          .get(name.len().saturating_sub(36)..)
          .and_then(|id| Uuid::parse_str(id).ok());
        Some(Self::Project(owner))
      }
      Self::Project(_) if uuid(name) => Some(Self::Session),
      Self::Session if name == "subagents" => Some(Self::Subagents),
      Self::Years if digits(name, 4) => Some(Self::Months),
      Self::Months if digits(name, 2) => Some(Self::Days),
      Self::Days if digits(name, 2) => Some(Self::Rollouts),
      _ => None,
    }
  }

  fn transcript(self, name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".jsonl") else {
      return false;
    };
    match self {
      Self::Project(_) => uuid(stem),
      Self::Subagents => stem.strip_prefix("agent-").is_some_and(|id| {
        !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_hexdigit())
      }),
      Self::Rollouts => stem.strip_prefix("rollout-").is_some_and(|suffix| {
        let Some((timestamp, tail)) =
          suffix.split_at_checked("YYYY-MM-DDTHH-MM-SS".len())
        else {
          return false;
        };
        tail.strip_prefix('-').is_some_and(uuid)
          && chrono::NaiveDateTime::parse_from_str(timestamp, "%Y-%m-%dT%H-%M-%S")
            .is_ok()
      }),
      _ => false,
    }
  }
}

impl Cursor {
  fn enter(&mut self, path: PathBuf, layout: Layout) {
    if let Ok(entries) = private_entries(&path) {
      self.stack.push(Directory {
        path,
        layout,
        entries,
      });
    }
  }

  fn step(&mut self, folders: &Path, cutoff: SystemTime) {
    // A project may have become active between passes, even while we
    // were partway through its subagents. A failed lookup also keeps it.
    if let Some(Layout::Project(Some(id))) = self.stack.get(1).map(|dir| dir.layout)
      && !std::fs::symlink_metadata(folders.join(id.to_string()))
        .is_err_and(|error| error.kind() == ErrorKind::NotFound)
    {
      self.stack.truncate(1);
      return;
    }
    let Some(dir) = self.stack.last_mut() else {
      return;
    };
    let Some(entry) = dir.entries.next() else {
      let path = dir.path.clone();
      self.stack.pop();
      if !self.stack.is_empty() {
        expire(&path, cutoff, EntryKind::EmptyDirectory);
      }
      return;
    };
    let name = match entry {
      Ok(name) => name,
      Err(error) => {
        // An iterator may keep reporting the same error indefinitely.
        self.stack.pop();
        tracing::warn!(kind = ?error.kind(), "managed session listing stopped early");
        return;
      }
    };
    let Some(name) = name.to_str() else { return };
    if let Some(layout) = dir.layout.child(name) {
      let path = dir.path.join(name);
      self.enter(path, layout);
    } else if dir.layout.transcript(name) {
      expire(&dir.path.join(name), cutoff, EntryKind::File);
    }
  }
}

fn expire(path: &Path, cutoff: SystemTime, kind: EntryKind) {
  if let Err(error) = remove_expired(path, cutoff, kind)
    && !matches!(
      error.kind(),
      ErrorKind::NotFound | ErrorKind::DirectoryNotEmpty
    )
  {
    tracing::warn!(kind = ?error.kind(), "managed session entry was not removed");
  }
}

pub(super) fn sweep(inner: &Inner, folders: &Path, now: SystemTime) {
  let Some(cutoff) = now.checked_sub(RUN_RETENTION) else {
    return;
  };
  for harness in ManagedHarness::ALL {
    let home = inner.config_dir(harness.into());
    for step in 0..STEPS_PER_HARNESS {
      // The holder was idle at the start of pruning. Serialize each step
      // with acquiring a lease, yielding between entries to a starting run.
      let mut slot = inner.slot(harness.into());
      if !slot.leases.is_empty() || !matches!(slot.operation, Operation::Idle) {
        break;
      }
      if slot.sessions.stack.is_empty() {
        if step != 0 {
          break;
        }
        match harness {
          ManagedHarness::ClaudeCode => {
            slot
              .sessions
              .enter(home.join("projects"), Layout::Projects)
          }
          ManagedHarness::Codex => {
            slot.sessions.enter(home.join("sessions"), Layout::Years)
          }
        }
      }
      slot.sessions.step(folders, cutoff);
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::{
    harness_archive::tests::TempDir,
    harness_installation::HarnessInstallation,
    harness_release::HarnessReleases,
    local_store::{create_private_dir, write_test_fixture},
  };
  use std::{
    fs,
    time::{Duration, UNIX_EPOCH},
  };

  const ID: &str = "c4252f41-27ae-4a46-9644-c444639ac7b7";
  const PROJECT: &str =
    "claude-code/projects/-data-agent-runs-c4252f41-27ae-4a46-9644-c444639ac7b7";
  const DAY: &str = "codex/sessions/2026/01/02";
  const ROLLOUT: &str =
    "rollout-2026-01-02T03-04-05-c4252f41-27ae-4a46-9644-c444639ac7b7.jsonl";
  fn old_time() -> SystemTime {
    UNIX_EPOCH + Duration::from_secs(1_750_000_000)
  }

  fn installation(dir: &TempDir) -> HarnessInstallation {
    HarnessInstallation::open(
      dir.path().join("harness"),
      dir.path().join("harness-home"),
      HarnessReleases {
        codex: None,
        claude_code: None,
        bun: None,
      },
    )
    .unwrap()
  }

  fn file(path: PathBuf, modified: SystemTime) -> PathBuf {
    create_private_dir(path.parent().unwrap()).unwrap();
    write_test_fixture(&path, b"saved").unwrap();
    crate::local_store::open_private(crate::local_store::OpenMode::Lock, &path)
      .unwrap()
      .set_modified(modified)
      .unwrap();
    path
  }

  #[tokio::test]
  async fn prune_expires_only_recognized_transcripts_at_thirty_days() {
    let dir = TempDir::new();
    let app = installation(&dir);
    let home = &app.0.config_root;
    let project = home.join(PROJECT);
    let old = [
      file(project.join(format!("{ID}.jsonl")), old_time()),
      file(
        project.join(ID).join("subagents/agent-abc123.jsonl"),
        old_time(),
      ),
      file(home.join(DAY).join(ROLLOUT), old_time()),
    ];
    let recent = file(
      project.join(format!("{}.jsonl", Uuid::nil())),
      old_time() + Duration::from_secs(1),
    );
    let kept = [
      "codex/auth.json",
      "codex/config.toml",
      "codex/skills/example/SKILL.md",
      "codex/sessions/2026/01/02/notes.jsonl",
      "codex/sessions/2026/01/02/rollout-notes-c4252f41-27ae-4a46-9644-c444639ac7b7.jsonl",
      "claude-code/.credentials.json",
      "claude-code/settings.json",
      "claude-code/skills/example/SKILL.md",
      "claude-code/projects/-data/memory/MEMORY.md",
      "claude-code/projects/-data/notes.jsonl",
      "other/projects/-data/c4252f41-27ae-4a46-9644-c444639ac7b7.jsonl",
    ]
    .map(|path| file(home.join(path), old_time()));
    let folders = dir.path().join("agent-runs");
    let now = old_time() + Duration::from_secs(30 * 86400);
    app
      .prune_unused_at(folders.clone(), now - Duration::from_secs(1))
      .await;
    assert!(old.iter().all(|path| path.is_file()));
    app.prune_unused_at(folders, now).await;
    assert!(old.iter().all(|path| !path.exists()));
    for path in kept.iter().chain([&recent]) {
      assert_eq!(fs::read(path).unwrap(), b"saved");
    }
  }

  #[test]
  fn surviving_chat_and_leased_harness_are_skipped_until_released() {
    let dir = TempDir::new();
    let app = installation(&dir);
    let folders = dir.path().join("agent-runs");
    create_private_dir(&folders.join(ID)).unwrap();
    let home = &app.0.config_root;
    let transcript = file(home.join(PROJECT).join(format!("{ID}.jsonl")), old_time());
    let rollout = file(home.join(DAY).join(ROLLOUT), old_time());
    let codex = ManagedHarness::Codex.into();
    app
      .0
      .slot(codex)
      .leases
      .insert("1".into(), std::num::NonZeroUsize::MIN);
    sweep(&app.0, &folders, old_time() + RUN_RETENTION);
    assert!(transcript.exists() && rollout.exists());
    fs::remove_dir(folders.join(ID)).unwrap();
    app.0.slot(codex).leases.clear();
    sweep(&app.0, &folders, old_time() + RUN_RETENTION);
    assert!(!transcript.exists() && !rollout.exists());
  }

  #[test]
  fn one_large_project_is_drained_across_bounded_passes() {
    let dir = TempDir::new();
    let app = installation(&dir);
    let folders = dir.path().join("agent-runs");
    let project = app.0.config_root.join(PROJECT);
    let files: Vec<_> = (0..STEPS_PER_HARNESS * 2)
      .map(|i| {
        file(
          project.join(format!("{}.jsonl", Uuid::from_u128(i as u128))),
          old_time(),
        )
      })
      .collect();
    let remaining = || files.iter().filter(|path| path.exists()).count();
    sweep(&app.0, &folders, old_time() + RUN_RETENTION);
    let left = remaining();
    assert!((STEPS_PER_HARNESS..files.len()).contains(&left));
    create_private_dir(&folders.join(ID)).unwrap();
    sweep(&app.0, &folders, old_time() + RUN_RETENTION);
    assert_eq!(remaining(), left);
    fs::remove_dir(folders.join(ID)).unwrap();
    for _pass in 0..4 {
      sweep(&app.0, &folders, old_time() + RUN_RETENTION);
    }
    assert_eq!(remaining(), 0);
  }

  #[test]
  fn only_empty_expired_directories_are_pruned() {
    let dir = TempDir::new();
    let app = installation(&dir);
    let home = &app.0.config_root;
    let project = home.join(PROJECT);
    let day = home.join(DAY);
    create_private_dir(&project).unwrap();
    create_private_dir(&day).unwrap();
    let memory = file(
      home.join("claude-code/projects/-other/memory/MEMORY.md"),
      old_time(),
    );
    let modified =
      [&project, &day].map(|path| fs::metadata(path).unwrap().modified().unwrap());
    let folders = dir.path().join("agent-runs");
    let now = modified[0].max(modified[1]);
    sweep(&app.0, &folders, now);
    assert!(project.is_dir() && day.is_dir());
    sweep(&app.0, &folders, now + RUN_RETENTION);
    assert!(!project.exists() && !day.exists());
    assert!(memory.is_file());
    assert!(home.join("codex/sessions").is_dir());
    assert!(home.join("claude-code/projects").is_dir());
  }

  #[cfg(unix)]
  #[test]
  fn skips_links_at_every_level_including_the_managed_root() {
    use std::os::unix::fs::symlink;
    let relative = Path::new(DAY).join(ROLLOUT);
    for ancestor in relative.ancestors() {
      let dir = TempDir::new();
      let app = installation(&dir);
      let outside = dir.path().join("outside");
      let saved = file(outside.join(&relative), old_time());
      let mut link = app.0.config_root.clone();
      link.extend(ancestor.components());
      create_private_dir(link.parent().unwrap()).unwrap();
      symlink(outside.join(ancestor), &link).unwrap();
      sweep(
        &app.0,
        &dir.path().join("agent-runs"),
        old_time() + RUN_RETENTION,
      );
      assert_eq!(fs::read(saved).unwrap(), b"saved");
      assert!(link.is_symlink());
    }
  }
}
