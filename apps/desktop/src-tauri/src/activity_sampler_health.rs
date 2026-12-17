//! Ported from screenpipe's apps/screenpipe-app-tauri/src-tauri/src/health.rs at commit 892199f7 (MIT, see NOTICE).

use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::{Action, ActionType, NotificationExt};
use tokio::sync::oneshot;

use crate::activity_capture::{ActivityStopped, CaptureOutage, StopReason};
use crate::activity_store::ActivityStore;

const TICK: Duration = Duration::from_secs(15);
const GRACE: Duration = Duration::from_secs(30);
const STALL_THRESHOLD: u8 = 3;
const CLOCK_TOLERANCE: Duration = Duration::from_secs(5);
pub(crate) const RESTART_LABEL: &str = "tray.activityRestart";
pub(crate) const RESTART_ACTION: &str = "activity-restart";
const STALL_NOTIFICATION: &str = "activity-sampler-stalled";

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[repr(u8)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Phase {
  #[default]
  Waiting,
  CaptureCheck,
  ManagerLock,
  Reading,
  Committing,
  Refreshing,
}

#[derive(Clone)]
struct Recording {
  binding: (u64, String),
  store: Option<ActivityStore>,
}

#[derive(Default)]
pub(crate) struct SamplerHealth {
  last_completed_mono_ms: AtomicU64,
  last_observation: AtomicU64,
  phase: AtomicU8,
  // An odd revision means recording is expected. The revision prevents a pause and
  // resume between checks from carrying the old stall count forward.
  expecting_samples: AtomicU64,
  recording: Mutex<Option<Recording>>,
  // A nonzero value is the completion timestamp (+1) watched by the stall.
  stalled_completion: AtomicU64,
  stalled_revision: AtomicU64,
  first_recovery: AtomicU64,
  reset_sample_boundary: AtomicBool,
  restart_requested: AtomicBool,
  restart_flush: OnceLock<mpsc::Sender<oneshot::Sender<()>>>,
}

// The desktop process owns exactly one sampler. Settings commands still
// publish into its instance through ActivityManager, and diagnostics can
// read it without entering either Activity or session state.
static RUNNING_SAMPLER: OnceLock<Arc<SamplerHealth>> = OnceLock::new();

pub(crate) fn running() -> Option<&'static SamplerHealth> {
  RUNNING_SAMPLER.get().map(Arc::as_ref)
}

impl SamplerHealth {
  pub(crate) fn set_recording(
    &self,
    binding: Option<(&u64, &String)>,
    store: Option<&ActivityStore>,
    recording: bool,
  ) {
    let mut current = self
      .recording
      .lock()
      .unwrap_or_else(std::sync::PoisonError::into_inner);
    let revision = self.expecting_samples.load(Ordering::Relaxed);
    *current = binding
      .filter(|_| recording)
      .map(|(generation, namespace)| Recording {
        binding: (*generation, namespace.clone()),
        store: store.cloned(),
      });
    let next = if current.is_some() {
      (revision | 1).wrapping_add(2)
    } else {
      (revision & !1).wrapping_add(2)
    };
    self.expecting_samples.store(next, Ordering::Release);
    drop(current);
  }

  fn recording(&self, binding: Option<&(u64, String)>) -> Option<(u64, Recording)> {
    let current = self
      .recording
      .lock()
      .unwrap_or_else(std::sync::PoisonError::into_inner);
    let revision = self.expecting_samples.load(Ordering::Acquire);
    current
      .as_ref()
      .filter(|recording| Some(&recording.binding) == binding)
      .map(|recording| (revision, recording.clone()))
  }

  #[cfg(test)]
  pub(crate) fn recording_revision(&self, binding: &(u64, String)) -> Option<u64> {
    self.recording(Some(binding)).map(|(revision, _)| revision)
  }

  pub(crate) fn phase(&self, phase: Phase) {
    self.phase.store(phase as u8, Ordering::Relaxed);
  }

  pub(crate) fn completed(&self, now: Duration) {
    let stamp = millis(now).saturating_add(1);
    if self.stalled() {
      let _already_reported = self.first_recovery.compare_exchange(
        0,
        stamp,
        Ordering::Release,
        Ordering::Relaxed,
      );
    }
    self.phase(Phase::Waiting);
    self.last_completed_mono_ms.store(stamp, Ordering::Release);
  }

  pub(crate) fn observing(&self, now: Duration) {
    self
      .last_observation
      .store(millis(now).saturating_add(1), Ordering::Release);
  }

  /// A completion immediately removes the stalled status, before the next
  /// watchdog tick. A sample that returns after the stall must be discarded.
  pub(crate) fn stalled(&self) -> bool {
    let completion = self.stalled_completion.load(Ordering::Acquire);
    completion != 0
      && self.expecting_samples.load(Ordering::Acquire)
        == self.stalled_revision.load(Ordering::Relaxed)
      && self.last_completed_mono_ms.load(Ordering::Acquire) == completion - 1
  }

  fn publish_stall(&self, revision: u64, completion: u64) {
    self.stalled_revision.store(revision, Ordering::Relaxed);
    self.first_recovery.store(0, Ordering::Relaxed);
    self.reset_sample_boundary.store(true, Ordering::Release);
    self
      .stalled_completion
      .store(completion.saturating_add(1), Ordering::Release);
  }

  pub(crate) fn take_sample_boundary(&self) -> bool {
    self.reset_sample_boundary.swap(false, Ordering::AcqRel)
  }

  pub(crate) async fn flush_for_restart(&self) {
    if let Some(requests) = self.restart_flush.get() {
      let (finished, pending) = oneshot::channel();
      if requests.send(finished).is_ok() {
        let _flush_outcome =
          tokio::time::timeout(Duration::from_secs(2), pending).await;
      }
    }
  }

  pub(crate) fn mark_restart_requested(&self, requested: bool) {
    self.restart_requested.store(requested, Ordering::Release);
  }

  pub(crate) fn exit_may_be_blocked(&self) -> bool {
    self.stalled() || self.restart_requested.load(Ordering::Acquire)
  }

  pub(crate) fn diagnostics(&self) -> Diagnostics {
    let phase = match self.phase.load(Ordering::Relaxed) {
      x if x == Phase::CaptureCheck as u8 => Phase::CaptureCheck,
      x if x == Phase::ManagerLock as u8 => Phase::ManagerLock,
      x if x == Phase::Reading as u8 => Phase::Reading,
      x if x == Phase::Committing as u8 => Phase::Committing,
      x if x == Phase::Refreshing as u8 => Phase::Refreshing,
      _ => Phase::Waiting,
    };
    let completion = self.stalled_completion.load(Ordering::Acquire);
    let stalled = self.stalled();
    Diagnostics {
      sampler_healthy: !stalled,
      sampler_phase: phase,
      stalled_seconds: if stalled {
        millis(crate::activity::monotonic_now())
          .saturating_sub(completion.saturating_sub(2))
          / 1000
      } else {
        0
      },
    }
  }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Diagnostics {
  sampler_healthy: bool,
  sampler_phase: Phase,
  stalled_seconds: u64,
}

fn millis(time: Duration) -> u64 {
  u64::try_from(time.as_millis()).unwrap_or(u64::MAX)
}

#[derive(Clone, Copy)]
struct Clock {
  mono: Duration,
  wall: DateTime<Utc>,
}

impl Clock {
  fn now() -> Self {
    Self {
      mono: crate::activity::monotonic_now(),
      wall: Utc::now(),
    }
  }
  fn wall_at(&self, sample: u64) -> Option<DateTime<Utc>> {
    let elapsed = millis(self.mono).saturating_sub(sample.checked_sub(1)?);
    let elapsed = i64::try_from(elapsed).ok()?;
    self
      .wall
      .checked_sub_signed(chrono::Duration::milliseconds(elapsed))
  }
}

struct Watchdog {
  previous: Clock,
  grace_until: Duration,
  recording_revision: Option<u64>,
  completion: u64,
  misses: u8,
  first_miss: DateTime<Utc>,
}

enum Check {
  Clear {
    end: DateTime<Utc>,
    resumed: bool,
    woke: bool,
  },
  Waiting,
  Stalled {
    start: DateTime<Utc>,
    first: bool,
  },
}

impl Watchdog {
  fn new(now: Clock) -> Self {
    Self {
      previous: now,
      grace_until: now.mono + GRACE,
      recording_revision: None,
      completion: 0,
      misses: 0,
      first_miss: now.wall,
    }
  }

  fn check(
    &mut self,
    now: Clock,
    recording_revision: Option<u64>,
    completion: u64,
    recovery: u64,
  ) -> Check {
    let previous = std::mem::replace(&mut self.previous, now);
    let elapsed = now.mono.saturating_sub(previous.mono);
    let wall_elapsed = (now.wall - previous.wall).to_std();
    let woke = elapsed > TICK * 2
      || wall_elapsed.map_or(true, |wall| wall.abs_diff(elapsed) > CLOCK_TOLERANCE);
    if woke {
      self.grace_until = now.mono + GRACE;
    }

    let changed = self.recording_revision != recording_revision;
    let progressed = self.completion != completion;
    self.recording_revision = recording_revision;
    self.completion = completion;
    if woke || changed || recording_revision.is_none() || progressed {
      self.misses = 0;
      // The next check is the first missed interval after this boundary.
      let end = if woke || changed {
        previous.wall
      } else {
        now.wall_at(recovery).unwrap_or(previous.wall)
      };
      return Check::Clear {
        end,
        resumed: changed || progressed,
        woke,
      };
    }
    if now.mono <= self.grace_until {
      return Check::Waiting;
    }

    if self.misses == 0 {
      self.first_miss = previous.wall;
    }
    self.misses = self.misses.saturating_add(1);
    if self.misses < STALL_THRESHOLD {
      Check::Waiting
    } else {
      Check::Stalled {
        start: self.first_miss,
        first: self.misses == STALL_THRESHOLD,
      }
    }
  }
}

pub(crate) fn stopped(app: &AppHandle) -> Option<ActivityStopped> {
  stopped_for_binding(crate::activity::capture_binding(app).as_ref()?)
}

pub(crate) fn stopped_for_binding(binding: &(u64, String)) -> Option<ActivityStopped> {
  let health = running()?;
  (health.stalled() && health.recording(Some(binding)).is_some()).then_some(
    ActivityStopped {
      reason: StopReason::SamplerStalled,
      intent: crate::activity::ActivityRecordingStatus::Recording,
    },
  )
}

pub(crate) fn restart(app: &AppHandle) {
  if stopped(app).is_some() {
    crate::updater::restart_for_activity(app);
  }
}

fn notify(app: &AppHandle) {
  use crate::i18n::t;
  use crate::logging::best_effort;

  let notification = app.notification();
  best_effort(
    notification.register_action_types(vec![
      ActionType::builder(STALL_NOTIFICATION)
        .actions(vec![
          Action::builder(RESTART_ACTION, t(RESTART_LABEL)).build(),
        ])
        .build(),
    ]),
    "activity restart action was not registered",
  );
  best_effort(
    notification
      .builder()
      .title(t("notification.activityStoppedTitle"))
      .body(t(StopReason::SamplerStalled.notification_key()))
      .action_type_id(STALL_NOTIFICATION)
      .show(),
    "activity stall was not notified",
  );
}

#[derive(Clone)]
struct OutageWrite {
  entry: CaptureOutage,
  store: ActivityStore,
  deletions: u64,
}

impl OutageWrite {
  fn persist(&self) -> Result<bool, String> {
    crate::activity_capture::save_outage(
      &self.store,
      self.deletions,
      self.entry,
      self.entry.end,
    )
  }
}

enum WriteCommand {
  Store(OutageWrite),
  Flushed(oneshot::Sender<()>),
}

struct Episode {
  alerted: Option<(u64, u64)>,
  outage: Option<OutageWrite>,
  last_saved: Duration,
}

impl Episode {
  fn new() -> Self {
    Self {
      alerted: None,
      outage: None,
      last_saved: Duration::ZERO,
    }
  }

  fn extend(
    &mut self,
    store: ActivityStore,
    start: DateTime<Utc>,
    now: Clock,
    writes: &mpsc::Sender<WriteCommand>,
  ) {
    let deletions = store.outage_deletions();
    let mut start = start;
    if self
      .outage
      .as_ref()
      .is_some_and(|outage| outage.deletions != deletions)
    {
      self.outage = None;
      start = now.wall;
    }
    if let Some(outage) = self.outage.as_mut() {
      outage.entry.end = now.wall.max(outage.entry.end);
      if now.mono.saturating_sub(self.last_saved) >= TICK * 4 {
        drop(writes.send(WriteCommand::Store(outage.clone())));
        self.last_saved = now.mono;
      }
    } else {
      let outage = OutageWrite {
        entry: CaptureOutage {
          start,
          end: now.wall,
          reason: StopReason::SamplerStalled,
        },
        store,
        deletions,
      };
      drop(writes.send(WriteCommand::Store(outage.clone())));
      self.outage = Some(outage);
      self.last_saved = now.mono;
    }
  }

  fn flush_for_restart(
    &self,
    now: DateTime<Utc>,
    writes: &mpsc::Sender<WriteCommand>,
    done: oneshot::Sender<()>,
  ) {
    if let Some(mut outage) = self.outage.clone() {
      outage.entry.end = now.max(outage.entry.end);
      drop(writes.send(WriteCommand::Store(outage)));
    }
    drop(writes.send(WriteCommand::Flushed(done)));
  }

  fn close(&mut self, end: DateTime<Utc>, writes: &mpsc::Sender<WriteCommand>) {
    if let Some(mut outage) = self.outage.take() {
      outage.entry.end = end.max(outage.entry.end);
      drop(writes.send(WriteCommand::Store(outage)));
    }
  }
}

pub(crate) fn start(app: AppHandle, health: Arc<SamplerHealth>) {
  if RUNNING_SAMPLER.set(Arc::clone(&health)).is_err() {
    tracing::warn!("activity sampler watchdog is already running");
    return;
  }
  let (flush, flush_requests) = mpsc::channel();
  health.restart_flush.get_or_init(|| flush);
  let action_app = app.clone();
  crate::logging::best_effort(
    app.notification().on_action(move |event| {
      if event.action_id() == RESTART_ACTION {
        restart(&action_app);
      }
    }),
    "activity restart action was not attached",
  );
  let (writes, pending) = mpsc::channel::<WriteCommand>();
  let writer_app = app.clone();
  let writer = std::thread::Builder::new()
    .name("stella-activity-watchdog-outages".into())
    .spawn(move || {
      let mut failed = false;
      for command in pending {
        let write = match command {
          WriteCommand::Store(write) => write,
          WriteCommand::Flushed(done) => {
            let _restart_still_waiting = done.send(());
            continue;
          }
        };
        match write.persist() {
          Ok(true) => {
            failed = false;
            crate::logging::best_effort(
              writer_app.emit(crate::activity::CHANGED_EVENT, ()),
              "activity outage was not announced",
            );
          }
          Ok(false) => {} // A history deletion invalidated this episode.
          Err(_) if !failed => {
            failed = true;
            tracing::warn!("activity sampler outage was not recorded");
          }
          Err(_) => {}
        }
      }
    });
  if writer.is_err() {
    tracing::error!("activity sampler outage writer could not start");
  }
  let initial = Clock::now();
  let spawned = std::thread::Builder::new()
    .name("stella-activity-watchdog".into())
    .spawn(move || {
      let mut watchdog = Watchdog::new(initial);
      let mut episode = Episode::new();
      let mut next = Instant::now() + TICK;
      loop {
        let wait = next.saturating_duration_since(Instant::now());
        if let Ok(done) = flush_requests.recv_timeout(wait) {
          if stopped(&app).is_some() {
            episode.flush_for_restart(Utc::now(), &writes, done);
          }
          continue;
        }
        next = Instant::now() + TICK;
        let now = Clock::now();
        let recording =
          health.recording(crate::activity::capture_binding(&app).as_ref());
        let revision = recording.as_ref().map(|(revision, _)| *revision);
        let completion = health.last_completed_mono_ms.load(Ordering::Acquire);
        let recovery = health.first_recovery.load(Ordering::Acquire);
        match watchdog.check(now, revision, completion, recovery) {
          Check::Clear { end, resumed, woke } => {
            let alerted = health.stalled_completion.swap(0, Ordering::AcqRel) != 0;
            if resumed || (!woke && revision.is_none()) {
              episode.alerted = None;
            }
            episode.close(end, &writes);
            if alerted {
              crate::activity::emit_changed(&app);
            }
          }
          Check::Waiting => {}
          Check::Stalled { start, first } => {
            let Some((revision, recording)) = recording else {
              continue;
            };
            if first {
              health.publish_stall(revision, completion);
            }
            if stopped(&app).is_some() {
              if let Some(store) = recording.store {
                let start = now
                  .wall_at(health.last_observation.load(Ordering::Acquire))
                  .map_or(start, |observation| start.max(observation));
                episode.extend(store, start, now, &writes);
              }
              if first && episode.alerted != Some((revision, completion)) {
                episode.alerted = Some((revision, completion));
                notify(&app);
                crate::activity::emit_changed(&app);
              }
            }
          }
        }
      }
    });
  if spawned.is_err() {
    tracing::error!("activity sampler watchdog could not start");
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::feature_gate::{AccountDecision, DesktopFeature, FeatureGates};

  const NAMESPACE: &str =
    "dda4b12921ffcda0dde94f45ec7797ac4b2dcf177e287fab2b32fdadd37e253de";

  fn clock(mono: u64, wall: i64) -> Clock {
    Clock {
      mono: Duration::from_secs(mono),
      wall: DateTime::<Utc>::UNIX_EPOCH + chrono::Duration::seconds(wall),
    }
  }

  fn at(seconds: u64) -> Clock {
    clock(seconds, i64::try_from(seconds).unwrap())
  }

  fn check(
    watchdog: &mut Watchdog,
    now: Clock,
    revision: Option<u64>,
    health: &SamplerHealth,
  ) -> Check {
    watchdog.check(
      now,
      revision,
      health.last_completed_mono_ms.load(Ordering::Acquire),
      health.first_recovery.load(Ordering::Acquire),
    )
  }

  #[test]
  fn a_blocked_read_and_a_held_manager_lock_are_detected_without_waiting_for_the_sampler()
   {
    for phase in [Phase::Reading, Phase::ManagerLock] {
      let health = SamplerHealth::default();
      let binding = (0, NAMESPACE.to_owned());
      health.set_recording(Some((&binding.0, &binding.1)), None, true);
      health.completed(at(10).mono);
      let (revision, _) = health.recording(Some(&binding)).unwrap();
      let lock = Mutex::new(crate::activity::ActivityManager::new());
      let held = lock.lock().unwrap();
      let (entered, entered_rx) = mpsc::sync_channel(0);
      let (release, release_rx) = mpsc::sync_channel(0);
      std::thread::scope(|scope| {
        let health = &health;
        let lock = &lock;
        let sampler = scope.spawn(move || {
          health.phase(phase);
          entered.send(()).unwrap();
          match phase {
            Phase::Reading => release_rx.recv().unwrap(),
            _ => drop(lock.lock().unwrap()),
          }
          health.completed(at(92).mono);
          health.completed(at(97).mono);
        });
        entered_rx.recv().unwrap();
        let mut watchdog = Watchdog::new(at(0));
        let checks = [15, 30, 45, 60, 75]
          .map(|seconds| check(&mut watchdog, at(seconds), Some(revision), health));
        health.publish_stall(
          revision,
          health.last_completed_mono_ms.load(Ordering::Acquire),
        );
        let continued = check(&mut watchdog, at(90), Some(revision), health);
        let stalled = health.stalled();
        let diagnostic = serde_json::to_value(health.diagnostics());

        drop(held);
        if phase == Phase::Reading {
          release.send(()).unwrap();
        }
        sampler.join().unwrap();
        assert!(
          checks[..4]
            .iter()
            .all(|check| !matches!(check, Check::Stalled { .. }))
        );
        assert!(
          matches!(checks[4], Check::Stalled { start, first: true } if start == at(30).wall)
        );
        assert!(matches!(continued, Check::Stalled { first: false, .. }));
        assert!(stalled);
        let diagnostic = diagnostic.unwrap();
        assert_eq!(diagnostic["samplerHealthy"], false);
        assert_eq!(
          diagnostic["samplerPhase"],
          if phase == Phase::Reading {
            "reading"
          } else {
            "managerLock"
          }
        );
        assert_eq!(diagnostic.as_object().unwrap().len(), 3);
        assert!(!health.stalled());
        let Check::Clear {
          end, resumed: true, ..
        } = check(&mut watchdog, at(105), Some(revision), health)
        else {
          panic!("the first completed iteration should resolve the stall");
        };
        assert_eq!(end, at(92).wall);
      });
    }
  }

  #[test]
  fn sleep_jumps_reset_misses_and_extend_the_grace_from_wake() {
    for (wake, no_alert, detection) in [
      (
        clock(75, 675),
        [
          clock(90, 690),
          clock(105, 705),
          clock(120, 720),
          clock(135, 735),
        ],
        clock(150, 750),
      ),
      (at(675), [at(690), at(705), at(720), at(735)], at(750)),
    ] {
      let health = SamplerHealth::default();
      let mut watchdog = Watchdog::new(at(0));
      for seconds in [15, 30, 45, 60] {
        assert!(!matches!(
          check(&mut watchdog, at(seconds), Some(1), &health),
          Check::Stalled { .. }
        ));
      }
      assert!(matches!(
        check(&mut watchdog, wake, Some(1), &health),
        Check::Clear { woke: true, .. }
      ));
      for now in no_alert {
        assert!(!matches!(
          check(&mut watchdog, now, Some(1), &health),
          Check::Stalled { .. }
        ));
      }
      assert!(matches!(
        check(&mut watchdog, detection, Some(1), &health),
        Check::Stalled { first: true, .. }
      ));
    }
  }

  #[test]
  fn paused_off_policy_and_access_denied_do_not_report_as_stalls() {
    let feature = DesktopFeature::ActivityTimeline;
    for (requested, policy_blocks, access_enabled) in [
      (false, false, true), // Paused or off.
      (true, true, true),
      (true, false, false),
    ] {
      let health = SamplerHealth::default();
      let gates = FeatureGates::blocking(if policy_blocks {
        [feature].into()
      } else {
        Default::default()
      });
      let generation = gates.generation().unwrap();
      let namespace = NAMESPACE.to_owned();
      let answer = AccountDecision::Answered {
        namespace: namespace.clone(),
        expires_at: Utc::now() + chrono::Duration::days(1),
        enabled: if access_enabled {
          [feature].into()
        } else {
          Default::default()
        },
        ai_use: Default::default(),
      };
      assert!(gates.install(generation, answer).is_some());
      health.set_recording(Some((&generation, &namespace)), None, requested);

      let mut watchdog = Watchdog::new(at(0));
      for seconds in (15..=180).step_by(15) {
        let binding =
          crate::activity_capture::capture_binding_in(&gates, None, at(seconds).wall);
        let recording = health
          .recording(binding.as_ref())
          .map(|(revision, _)| revision);
        assert_eq!(recording, None);
        assert!(matches!(
          check(&mut watchdog, at(seconds), recording, &health),
          Check::Clear { .. }
        ));
      }
    }
  }

  #[test]
  fn a_pause_and_resume_between_ticks_clears_the_previous_misses() {
    let health = SamplerHealth::default();
    let namespace = NAMESPACE.to_owned();
    let binding = (0, namespace);
    health.set_recording(Some((&binding.0, &binding.1)), None, true);
    let (first, _) = health.recording(Some(&binding)).unwrap();
    let mut watchdog = Watchdog::new(at(0));
    for seconds in [15, 30, 45, 60] {
      assert!(!matches!(
        check(&mut watchdog, at(seconds), Some(first), &health),
        Check::Stalled { .. }
      ));
    }
    health.set_recording(Some((&binding.0, &binding.1)), None, false);
    health.set_recording(Some((&binding.0, &binding.1)), None, true);
    let (second, _) = health.recording(Some(&binding)).unwrap();
    assert!(matches!(
      check(&mut watchdog, at(75), Some(second), &health),
      Check::Clear { .. }
    ));
    for seconds in [90, 105] {
      assert!(matches!(
        check(&mut watchdog, at(seconds), Some(second), &health),
        Check::Waiting
      ));
    }
    assert!(matches!(
      check(&mut watchdog, at(120), Some(second), &health),
      Check::Stalled { first: true, .. }
    ));
  }

  #[test]
  fn outage_upserts_and_capture_monitor_writes_share_a_store_without_lost_updates() {
    let root = std::env::temp_dir()
      .join(format!("stella-sampler-outages-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([8; 32], root.clone());
    let start = at(30).wall;
    let (writes, jobs) = mpsc::channel();
    let mut episode = Episode::new();
    episode.extend(store.clone(), start, at(75), &writes);
    let WriteCommand::Store(open) = jobs.recv().unwrap() else {
      panic!("stall should enqueue the open outage");
    };
    assert!(open.persist().unwrap());
    assert_eq!(store.load_outages().unwrap(), vec![open.entry]);
    assert_eq!(open.entry.start, start);
    assert_eq!(open.entry.end, at(75).wall);
    assert_eq!(open.entry.reason, StopReason::SamplerStalled);

    episode.close(at(77).wall, &writes);
    let WriteCommand::Store(close) = jobs.recv().unwrap() else {
      panic!("recovery should enqueue the completed outage");
    };
    let refusal = CaptureOutage {
      start: at(78).wall,
      end: at(90).wall,
      reason: StopReason::BlockedByPolicy,
    };
    let deletions = store.outage_deletions();
    let race = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
      let close = &close;
      let race = &race;
      scope.spawn(move || {
        race.wait();
        assert!(close.persist().unwrap());
      });
      race.wait();
      assert!(
        crate::activity_capture::save_outage(&store, deletions, refusal, refusal.end)
          .unwrap()
      );
    });
    let recorded = store.load_outages().unwrap();
    assert_eq!(recorded.len(), 2);
    assert!(recorded.contains(&refusal));
    assert!(recorded.contains(&CaptureOutage {
      end: at(77).wall,
      ..open.entry
    }));

    store.delete_all_days().unwrap();
    assert!(
      !close.persist().unwrap(),
      "a pending write must respect history deletion"
    );
    assert!(store.load_outages().unwrap().is_empty());
    ActivityStore::remove(&root).unwrap();
  }
}
