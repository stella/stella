//! Admission for new local runs. Only cleanup is throttled: the next run
//! must see both newly exhausted space and space the member just freed.

use std::{
  io,
  path::Path,
  sync::{Mutex, PoisonError},
  time::{Duration, Instant},
};

use tokio::sync::Notify;

use crate::runner_protocol::RejectReason;

const MIB: u64 = 1024 * 1024;
const CLEANUP_INTERVAL: Duration = Duration::from_secs(60);

struct Space {
  available: u64,
  total: u64,
}

fn probe(path: &Path) -> io::Result<Space> {
  let stats = fs4::statvfs(path)?;
  Ok(Space {
    available: stats.available_space(),
    total: stats.total_space(),
  })
}

#[derive(Default)]
pub(super) struct DiskPressure {
  last_cleanup: Mutex<Option<Instant>>,
  pub(super) cleanup: Notify,
}

impl DiskPressure {
  pub(super) fn check(&self, folders: &Path) -> Result<(), RejectReason> {
    self.check_with(folders, Instant::now(), probe)
  }

  fn check_with(
    &self,
    folders: &Path,
    now: Instant,
    probe: impl Fn(&Path) -> io::Result<Space>,
  ) -> Result<(), RejectReason> {
    // Before the first chat, only the enclosing data directory may exist.
    // Prefer the actual folder whenever present (it can be a mount point).
    let mut reading = probe(folders);
    if let Err(error) = &reading
      && error.kind() == io::ErrorKind::NotFound
      && let Some(data) = folders.parent()
    {
      reading = probe(data);
    }
    let Space { available, total } = match reading {
      Ok(space) if space.total > 0 => space,
      Ok(_) => {
        tracing::warn!("desktop runner volume reported no size");
        return Ok(());
      }
      Err(error) => {
        tracing::warn!(kind = ?error.kind(), "desktop runner volume space unreadable");
        return Ok(());
      }
    };

    // Scale down on small partitions, cap the reserve on large volumes.
    let low = (total / 20).min(2048 * MIB);
    let critical = (total / 100).min(512 * MIB);
    if available <= low {
      let should_notify = {
        let mut last = self
          .last_cleanup
          .lock()
          .unwrap_or_else(PoisonError::into_inner);
        if last.is_none_or(|at| now.saturating_duration_since(at) >= CLEANUP_INTERVAL) {
          *last = Some(now);
          true
        } else {
          false
        }
      };
      if should_notify {
        self.cleanup.notify_one();
      }
    }
    if available <= critical {
      return Err(RejectReason::AtCapacity);
    }
    Ok(())
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use futures_util::FutureExt;

  const FOLDERS: &str = "data/runs";

  #[test]
  fn reserves_scale_down_and_stop_growing_on_large_disks() {
    for (total, critical, low) in
      [(100 * MIB, MIB, 5 * MIB), (u64::MAX, 512 * MIB, 2048 * MIB)]
    {
      for available in [0, critical, critical + 1, low, low + 1, total] {
        let disk = DiskPressure::default();
        let base = Instant::now(); // kit-allow: monotonic base instant for injected clock
        let result = disk.check_with(Path::new(FOLDERS), base, |path| {
          assert_eq!(path, Path::new(FOLDERS));
          Ok(Space { available, total })
        });
        assert_eq!(
          result,
          if available <= critical {
            Err(RejectReason::AtCapacity)
          } else {
            Ok(())
          }
        );
        assert_eq!(
          disk.cleanup.notified().now_or_never().is_some(),
          available <= low
        );
      }
    }
  }

  #[test]
  fn cleanup_cools_down_but_admission_tracks_every_reading() {
    let disk = DiskPressure::default();
    let now = Instant::now(); // kit-allow: monotonic base instant for injected clock
    for (seconds, available, admitted, cleanup) in [
      (0, 4, true, true),
      (1, 0, false, false),
      (2, 20, true, false),
      (59, 2, true, false),
      (60, 0, false, true),
    ] {
      let result = disk.check_with(
        Path::new(FOLDERS),
        now + Duration::from_secs(seconds),
        |_| {
          Ok(Space {
            available,
            total: 100,
          })
        },
      );
      assert_eq!(result.is_ok(), admitted);
      assert_eq!(disk.cleanup.notified().now_or_never().is_some(), cleanup);
    }
  }

  #[test]
  fn only_a_missing_run_root_uses_the_data_directory() {
    let disk = DiskPressure::default();
    let folders = Path::new(FOLDERS);
    let base = Instant::now(); // kit-allow: monotonic base instant for injected clock
    let result = disk.check_with(folders, base, |path| {
      if path == folders {
        return Err(io::ErrorKind::NotFound.into());
      }
      assert_eq!(path, Path::new("data"));
      Ok(Space {
        available: 0,
        total: 100,
      })
    });
    assert_eq!(result, Err(RejectReason::AtCapacity));
  }

  #[test]
  fn unknown_capacity_neither_refuses_nor_sweeps() {
    let disk = DiskPressure::default();
    let folders = Path::new(FOLDERS);
    for kind in [io::ErrorKind::PermissionDenied, io::ErrorKind::NotFound] {
      disk
        .check_with(folders, Instant::now(), |path| {
          if kind == io::ErrorKind::PermissionDenied {
            assert_eq!(path, folders);
          }
          Err(kind.into())
        })
        .unwrap();
    }
    disk
      .check_with(folders, Instant::now(), |_| {
        Ok(Space {
          available: 0,
          total: 0,
        })
      })
      .unwrap();
    assert!(disk.cleanup.notified().now_or_never().is_none());
  }
}
