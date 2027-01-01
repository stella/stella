//! The harness host that runs local agent CLIs: it hands the runner's runs
//! to the harness sidecar's holder (`crate::harness_sidecar`) and relays what
//! they produce back through each run's [`RunSink`].
//!
//! - Reports come from a cache of probes, refreshed when the runner first
//!   connects, on an interval, and after a run ends needing a login or out
//!   of its plan's limit. `reports()` reads the cache; a change is announced
//!   on [`HarnessReports::changes`] and the runner sends it as
//!   `harness.status`.
//! - `start` decides synchronously from the cache and the installed CLI,
//!   then hands the run to the holder.
//! - The holder numbers a run's outputs itself. The host drains each run's
//!   channel as it fills and journals the outputs with those numbers
//!   ([`RunSink::relay_all`]), several per write, whether or not a runner
//!   socket is up or a runner runs; it acks the holder only after the
//!   journal holds them. The journal's per-run storage limits bound what a
//!   run may hold; a run past them is cancelled and ends `failed`. A
//!   restarted app resumes the holder after the journaled position
//!   ([`HarnessHost::reattach`]): nothing is lost or sent twice.
//! - A harness process whose launch needs the desktop's authorization (Codex
//!   on the user's ChatGPT plan) is granted when the holder reports it, and
//!   again when a restarted app resumes the run.
//! - `run.input` steers the run's running turn: the holder hands the message
//!   to the harness and answers with a `stella.run-input` chunk on the run's
//!   stream, saying whether the harness took it.
//! - A run works in its chat's folder under the app's data, so the next turn
//!   finds what this one left (`run_folders`), or in a folder the member
//!   linked on this computer (`local_linked_folders`). The chat's folder
//!   keeps the run's cache either way; a linked folder is never removed with
//!   it. A linked folder that is not available now refuses the run with the
//!   reason.
//! - The linked folders are looked at on an interval and whenever the member
//!   links or unlinks one; a change is announced like a report's, and the
//!   runner sends the list as `linked_folders.status`.

use std::{
  collections::{HashMap, HashSet},
  num::NonZeroU32,
  path::{Path, PathBuf},
  sync::{Arc, Mutex, MutexGuard, Once, PoisonError, Weak},
  time::{Duration, SystemTime},
};

use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::{Notify, mpsc, oneshot, watch};
use uuid::Uuid;

use super::disk_pressure::DiskPressure;
use super::harness::{
  EmitError, FolderAnswer, FolderDiffAnswer, Forwarded, HarnessHost, HarnessReports,
  JournaledRun, NotForwarded, RunOutput, RunSink, ServedAccount,
};
use super::journal::{AccountReports, SharedJournal};
use super::run_folders;
use crate::harness_sidecar::{
  self, BackgroundTasks, DictatedJson, DictationOutcome, DictationWarm, DiffOutcome,
  HarnessLaunchSettings, HarnessProbe, HarnessProcess, HarnessSidecar, KeptReport,
  ProbeError, RestoreOutcome, ResumeError, Shutdown, SidecarCompletionStart,
  SidecarDelivery, SidecarFolderDiff, SidecarFolderRestore, SidecarRunOutput,
  SidecarRunSession, SidecarRunStart, SidecarSettings, SkillFolderRef,
};
use crate::local_linked_folders::LinkedFolderRefusal;
use crate::local_store;
use crate::runner_protocol::{
  ApprovalMode, CompletionRunStart, FolderDiff, FolderDiffOutcome, FolderRestore,
  FolderRestoreOutcome, Harness, HarnessCapability, HarnessReport,
  HarnessUnavailableReason, JsonObject, LinkedFolderReport, MAX_FRAME_BYTES,
  MissingHarness, NetworkPolicy, RejectReason, RunAnswer, RunApproval, RunInput,
  RunOutcome, RunSiteGrants, RunStart, RunTokenRefresh, UnavailableHarness,
};

const LOG_TARGET: &str = "desktop_runner::host";
/// How often reports are probed again without a reason to.
pub(crate) const PROBE_INTERVAL: Duration = Duration::from_secs(5 * 60);
/// How soon a ready harness whose probe failed once is probed again. One
/// failed probe (a busy or just-woken computer) keeps it ready until then.
pub(crate) const FAILED_PROBE_RECHECK: Duration = Duration::from_secs(30);
/// Retries of an output the journal could not record, doubling up to this.
const STORAGE_RETRY_CAP: Duration = Duration::from_secs(30);
const STORAGE_RETRY_FIRST: Duration = Duration::from_millis(250);
/// How long a run's start waits for its skill folders. A folder can sit on a
/// mount that hangs, and a start runs on the runner's loop.
const SKILL_FOLDER_BUDGET: Duration = Duration::from_secs(2);
/// How long a run's start or a restore waits to learn whether its linked
/// folder is there; one whose mount does not answer counts as offline.
const LINKED_FOLDER_BUDGET: Duration = Duration::from_secs(2);
/// How often the linked folders are looked at without a reason to: a volume
/// is mounted or ejected with no event the app hears.
const LINKED_FOLDER_INTERVAL: Duration = Duration::from_secs(30);
const OUTPUT_TOO_LARGE: &str = "output_too_large";
/// Outputs journaled in one write at most.
const JOURNAL_BATCH: usize = 256;
/// Room a run message needs in a frame beyond its chunk.
const FRAME_ENVELOPE_BYTES: usize = 1024;

/// An installed harness CLI, kept in place while `lease` lives. So are the
/// managed tools in `tool_path`, the directories its commands find them in.
pub(crate) struct InstalledHarness {
  pub(crate) version: String,
  pub(crate) executable: PathBuf,
  pub(crate) config_dir: PathBuf,
  pub(crate) tool_path: Vec<PathBuf>,
  pub(crate) lease: Box<dyn Send + Sync>,
}

/// Lets one harness process and its descendants use a credential while the
/// returned guard lives.
pub(crate) type ProcessGrant = Arc<dyn Fn(u32) -> Box<dyn Send + Sync> + Send + Sync>;

/// What a harness's launch adds, and who authorizes its processes.
#[derive(Clone)]
pub(crate) struct HarnessCredentials {
  pub(crate) settings: HarnessLaunchSettings,
  /// Present exactly when `settings.process_grant` is set.
  pub(crate) grant: Option<ProcessGrant>,
}

/// Called when a CLI's install has ended; see `LocalHarnesses::on_install_settled`.
pub(crate) type InstallSettled = Arc<dyn Fn() + Send + Sync>;

/// The managed CLIs on this computer and what their launches add.
pub(crate) trait LocalHarnesses: Send + Sync + 'static {
  /// The installed CLI, held in place until the lease drops; `None` when
  /// the harness is not installed here.
  fn installed(&self, harness: Harness) -> Option<InstalledHarness>;
  /// What the harness's launch adds right now; `None` adds nothing.
  fn credentials(&self, harness: Harness) -> BoxFuture<'_, Option<HarnessCredentials>>;
  /// Calls `settled` each time a CLI's install or removal ends, from then
  /// on: what `installed` returns may have changed, so the reports do too.
  fn on_install_settled(&self, settled: InstallSettled);
  /// The skill folders the member listed for this computer, as they stand.
  fn skill_folders(&self) -> Vec<SkillFolderRef>;
  /// The folder a linked folder's id names on this computer, when a run can
  /// work there now.
  fn linked_folder(&self, id: Uuid) -> Result<PathBuf, LinkedFolderRefusal>;
  /// Every linked folder and how it stands now, without its path.
  fn linked_folder_reports(&self) -> Vec<LinkedFolderReport>;
  /// Removes superseded managed harness versions and stale harness-home
  /// sessions and scratch files once no holder is running or draining.
  fn prune_unused(&self, _folders: PathBuf) -> BoxFuture<'_, ()> {
    Box::pin(async {})
  }
}

pub(crate) struct HostSettings {
  /// The supervisor's settings; `api_origin` is the connecting account's.
  pub(crate) sidecar: SidecarSettings,
  /// Where each chat's folder is made, with its checkpoints and cache beside
  /// it.
  pub(crate) workspaces: PathBuf,
  /// What a run's commands may not read besides `workspaces`, where no run
  /// reads but its own folder and cache; the harness re-opens what its turn
  /// needs.
  pub(crate) unreadable: Vec<PathBuf>,
  pub(crate) probe_interval: Duration,
}

#[derive(Clone)]
struct Cached {
  report: HarnessReport,
  credentials: Option<HarnessCredentials>,
  /// A ready report kept through one probe that found the harness
  /// unavailable; the next failed probe replaces it.
  kept_through_failure: bool,
}

impl Cached {
  const fn new(report: HarnessReport, credentials: Option<HarnessCredentials>) -> Self {
    Self {
      report,
      credentials,
      kept_through_failure: false,
    }
  }
}

/// A run this host relays.
struct HostRun {
  /// Journals the run's outputs, whether or not a runner runs.
  sink: RunSink,
  /// Authorizes the run's harness process, when its launch needs that.
  grant: Option<ProcessGrant>,
  /// For the chunks the host makes up itself; unknown for a run picked up
  /// after a restart.
  model: Option<String>,
  thread_id: Option<String>,
  /// The chat folder the run works in; unknown for a run picked up after a
  /// restart, whose holder still refuses a restore of the folder it uses.
  folder_id: Option<Uuid>,
  /// Keeps the computer awake while the run is relayed, its browser steps
  /// included; released whichever way the entry goes.
  _awake: crate::keep_awake::WorkHold,
}

/// The supervisor this host hands commands to.
enum Slot {
  /// None yet; the next connection makes one.
  Open,
  Serving(Serving),
  /// What it held is ending or ended: nothing starts here until a runner is
  /// started again.
  Closed,
}

struct Serving {
  /// The API origin its holder's proxy forwards to.
  origin: String,
  sidecar: HarnessSidecar,
}

/// Whose agents the holders run, on disk from before the first one starts
/// until all have ended, so the next app knows what an earlier one left.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeldFor {
  account: String,
  api_origin: String,
}

const HELD_FOR_FILE: &str = "held-for.json";

impl HeldFor {
  fn read(holder_root: &Path) -> Option<Self> {
    let bytes = std::fs::read(holder_root.join(HELD_FOR_FILE)).ok()?;
    serde_json::from_slice(&bytes).ok()
  }

  fn write(&self, holder_root: &Path) {
    let written = local_store::create_private_dir(holder_root)
      .map_err(|error| error.to_string())
      .and_then(|()| serde_json::to_vec(self).map_err(|error| error.to_string()))
      .and_then(|bytes| {
        local_store::write_private_atomic(&holder_root.join(HELD_FOR_FILE), &bytes)
      });
    if let Err(error) = written {
      tracing::error!(target: LOG_TARGET, error = %error, "the holders' account was not recorded");
    }
  }

  fn forget(holder_root: &Path) {
    match local_store::remove_private(&holder_root.join(HELD_FOR_FILE)) {
      Ok(()) => {}
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
      Err(error) => {
        tracing::warn!(target: LOG_TARGET, kind = ?error.kind(), "the holders' account was not forgotten");
      }
    }
  }
}

/// The account whose agents the holders under `holder_root` run or ran, when
/// one is recorded.
pub(crate) fn held_for(holder_root: &Path) -> Option<String> {
  HeldFor::read(holder_root).map(|held| held.account)
}

/// The Claude Code that waits for a dictation, as this host last asked for it.
/// Starting and ending one is sent to the holder under this lock, so the
/// holder hears of them in the order they were decided here.
#[derive(Default)]
struct DictationSlot {
  /// Moves with every end. Whoever starts a process checked first whether it
  /// is wanted; one that ended meanwhile says the answer is out of date.
  ends: u64,
  /// Keeps the release in place that the process runs from.
  lease: Option<Arc<dyn Send + Sync>>,
}

struct Shared {
  settings: HostSettings,
  /// Where kept harness processes' background counts go, for the runner
  /// to send while a socket is up and again after each `welcome`.
  journal: Arc<SharedJournal>,
  harnesses: Arc<dyn LocalHarnesses>,
  sidecar: Mutex<Slot>,
  /// Starts what looks at this computer once, for every supervisor.
  watching: Once,
  cache: Mutex<Vec<(Harness, Cached)>>,
  /// The linked folders as last looked at.
  linked_folders: Mutex<Vec<LinkedFolderReport>>,
  /// Asks for the linked folders to be looked at again now.
  linked_folders_changed: Notify,
  dictation: Mutex<DictationSlot>,
  changes: watch::Sender<u64>,
  refresh: Notify,
  disk: DiskPressure,
  runs: Mutex<HashMap<String, HostRun>>,
  /// Probes whose harness process may need a grant, by request id.
  probes: Mutex<HashMap<String, ProcessGrant>>,
  /// Held grants, by run id or probe request id.
  grants: Mutex<HashMap<String, Box<dyn Send + Sync>>>,
  /// The folders being restored. Held while a run starts in a folder, a
  /// folder is removed, or a restore begins: none of them overlaps another.
  folders: run_folders::FolderLock,
  /// The restores going on, by the API's restore id. The API sends one again
  /// on each new socket until it is answered; a copy that arrives while it
  /// runs gets no answer of its own, since the one answer goes out on the
  /// socket that is up when it ends.
  restores: Mutex<HashSet<String>>,
  /// Every restore request the host was handed, repeats included, so a test
  /// knows a resend arrived before it moves on.
  #[cfg(all(test, unix))]
  restores_asked: std::sync::atomic::AtomicUsize,
  /// Moves whenever state a test reads changes, so a test waits on it
  /// instead of polling.
  #[cfg(all(test, unix))]
  observed: watch::Sender<u64>,
}

/// One per app: the supervisor and its holder connection outlive runner
/// sockets, which come and go with the network.
#[derive(Clone)]
pub(crate) struct SidecarHarnessHost {
  shared: Arc<Shared>,
}

/// Lets go of the release once a cleanup in it ended, however it did.
struct DictationLease<'a> {
  shared: &'a Shared,
  held: Option<Arc<dyn Send + Sync>>,
}

impl Drop for DictationLease<'_> {
  fn drop(&mut self) {
    if let Some(lease) = self.held.take() {
      self.shared.release_dictation(&lease);
    }
  }
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
  mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl SidecarHarnessHost {
  /// Whether the harness's ready report was kept through a failed probe.
  #[cfg(all(test, unix))]
  pub(crate) fn kept_through_failure(&self, harness: Harness) -> bool {
    self
      .shared
      .cached(harness)
      .is_some_and(|cached| cached.kept_through_failure)
  }

  /// Changes whenever state a test reads changes.
  #[cfg(all(test, unix))]
  pub(crate) fn observed(&self) -> watch::Receiver<u64> {
    self.shared.observed.subscribe()
  }

  /// Hands every later command to `sidecar`.
  #[cfg(all(test, unix))]
  pub(crate) fn connect_to(&self, sidecar: HarnessSidecar) {
    *locked(&self.shared.sidecar) = Slot::Serving(Serving {
      origin: String::new(),
      sidecar,
    });
  }

  /// Stores `report` as a probe that found it does.
  #[cfg(all(test, unix))]
  pub(crate) fn store_report(&self, harness: Harness, report: HarnessReport) {
    self.shared.store(harness, Cached::new(report, None));
  }

  /// Whether a reader of the reports would get them now, without waiting.
  #[cfg(all(test, unix))]
  pub(crate) fn reports_can_be_read(&self) -> bool {
    self.shared.cache.try_lock().is_ok()
  }

  /// How many restore requests the host was handed, repeats included.
  #[cfg(all(test, unix))]
  pub(crate) fn restores_asked(&self) -> usize {
    self
      .shared
      .restores_asked
      .load(std::sync::atomic::Ordering::SeqCst)
  }

  pub(crate) fn new(
    settings: HostSettings,
    harnesses: Arc<dyn LocalHarnesses>,
    journal: Arc<SharedJournal>,
  ) -> Self {
    Self {
      shared: Arc::new(Shared {
        journal,
        folders: Mutex::new(HashSet::new()),
        restores: Mutex::new(HashSet::new()),
        #[cfg(all(test, unix))]
        restores_asked: std::sync::atomic::AtomicUsize::new(0),
        #[cfg(all(test, unix))]
        observed: watch::channel(0).0,
        settings,
        harnesses,
        sidecar: Mutex::new(Slot::Open),
        watching: Once::new(),
        cache: Mutex::new(Vec::new()),
        linked_folders: Mutex::new(Vec::new()),
        linked_folders_changed: Notify::new(),
        dictation: Mutex::default(),
        changes: watch::channel(0).0,
        refresh: Notify::new(),
        disk: DiskPressure::default(),
        runs: Mutex::new(HashMap::new()),
        probes: Mutex::new(HashMap::new()),
        grants: Mutex::new(HashMap::new()),
      }),
    }
  }

  /// A runner starts: its connection may start a holder again.
  pub(crate) fn open(&self) {
    let mut slot = locked(&self.shared.sidecar);
    if matches!(*slot, Slot::Closed) {
      *slot = Slot::Open;
    }
  }

  /// End every run, what finished runs left at work, and the holders
  /// themselves, ones an earlier app left included; every run ends through
  /// its sink. Nothing starts here afterwards until [`Self::open`].
  pub(crate) async fn end(&self) -> Shutdown {
    let shared = &self.shared;
    shared.cool_dictation(None);
    let slot = std::mem::replace(&mut *locked(&shared.sidecar), Slot::Closed);
    let holder_root = &shared.settings.sidecar.holder_root;
    let sidecar = match slot {
      Slot::Serving(serving) => serving.sidecar,
      Slot::Open | Slot::Closed => {
        let mut settings = shared.settings.sidecar.clone();
        if let Some(held) = HeldFor::read(holder_root) {
          settings.api_origin = held.api_origin;
        }
        HarnessSidecar::spawn(settings)
      }
    };
    let shutdown = sidecar.shutdown().await;
    // What was found through the ended holder; the next one asks again.
    locked(&shared.cache).clear();
    shared
      .changes
      .send_modify(|version| *version = version.wrapping_add(1));
    if shutdown == Shutdown::Ended {
      HeldFor::forget(holder_root);
    }
    shutdown
  }
}

impl Shared {
  fn sidecar(&self) -> Option<HarnessSidecar> {
    let slot = locked(&self.sidecar);
    match &*slot {
      Slot::Serving(serving) => Some(serving.sidecar.clone()),
      Slot::Open | Slot::Closed => None,
    }
  }

  fn cached(&self, harness: Harness) -> Option<Cached> {
    locked(&self.cache)
      .iter()
      .find(|(id, _)| *id == harness)
      .map(|(_, cached)| cached.clone())
  }

  /// Keep a ready report through the first probe that finds the harness
  /// unavailable. `true` when it was kept: the caller probes again soon.
  /// The kept report takes the probe's freshly read `credentials` all the
  /// same: a sign-in changes them (a ChatGPT profile's key changes on every
  /// sign-in), and a run starts with the cached ones.
  fn keep_ready_once(
    &self,
    harness: Harness,
    credentials: Option<&HarnessCredentials>,
  ) -> bool {
    let kept = locked(&self.cache)
      .iter_mut()
      .find(|(id, _)| *id == harness)
      .is_some_and(|(_, held)| {
        let keep =
          matches!(held.report, HarnessReport::Ready(_)) && !held.kept_through_failure;
        if keep {
          held.kept_through_failure = true;
          held.credentials = credentials.cloned();
        }
        keep
      });
    #[cfg(all(test, unix))]
    if kept {
      self.observed_changed();
    }
    kept
  }

  /// Tells a waiting test that state it reads changed.
  #[cfg(all(test, unix))]
  fn observed_changed(&self) {
    self
      .observed
      .send_modify(|version| *version = version.wrapping_add(1));
  }

  /// Every installed harness has a report from a probe.
  fn settled(&self) -> bool {
    Harness::ALL.iter().all(|&harness| {
      self.cached(harness).is_some() || self.harnesses.installed(harness).is_none()
    })
  }

  /// Store a probe's result; announce it when the report changed.
  fn store(&self, harness: Harness, cached: Cached) {
    let mut cache = locked(&self.cache);
    let changed = match cache.iter_mut().find(|(id, _)| *id == harness) {
      Some((_, held)) => {
        let changed = held.report != cached.report;
        *held = cached;
        changed
      }
      None => {
        cache.push((harness, cached));
        true
      }
    };
    let usable = cache.iter().any(|(id, held)| {
      *id == harness && matches!(held.report, HarnessReport::Ready(_))
    });
    if harness == Harness::ClaudeCode && !usable {
      // Signed out, removed or out of its plan's allowance. Sent before anyone
      // can read the report, so it never ends a process that was started for
      // a later one.
      self.cool_dictation(None);
    }
    drop(cache);
    #[cfg(all(test, unix))]
    self.observed_changed();
    if changed {
      self
        .changes
        .send_modify(|version| *version = version.wrapping_add(1));
    }
  }

  /// Store the linked folders as looked at; announce them when they changed.
  fn store_linked_folders(&self, reports: Vec<LinkedFolderReport>) {
    let mut held = locked(&self.linked_folders);
    if *held == reports {
      return;
    }
    *held = reports;
    drop(held);
    #[cfg(all(test, unix))]
    self.observed_changed();
    self
      .changes
      .send_modify(|version| *version = version.wrapping_add(1));
  }

  fn cool_dictation(&self, ended: Option<oneshot::Sender<()>>) {
    self.end_waiting(&mut locked(&self.dictation), ended);
  }

  /// Always tells the holder, which does nothing without a process: the
  /// lease can be gone while one still warms up, as after a cleanup that was
  /// skipped meanwhile. `ended` hears once the process has exited, or is
  /// dropped when nobody can say. A process that could not be told goes on
  /// waiting, so its release stays held until its idle wait is over.
  fn end_waiting(&self, slot: &mut DictationSlot, ended: Option<oneshot::Sender<()>>) {
    slot.ends = slot.ends.wrapping_add(1);
    if let Some(sidecar) = self.sidecar()
      && let Err(error) = sidecar.cool_dictation(ended)
    {
      tracing::warn!(target: LOG_TARGET, ?error, "the waiting Claude Code was not ended");
      if error == harness_sidecar::SidecarUnavailable::Busy {
        return;
      }
    }
    slot.lease = None;
  }

  /// Let go of the release, unless a later dictation holds it again.
  fn release_dictation(&self, lease: &Arc<dyn Send + Sync>) {
    locked(&self.dictation)
      .lease
      .take_if(|held| Arc::ptr_eq(held, lease));
  }

  /// End the process `lease` was taken for, unless it ended or was asked for
  /// again since.
  fn end_idle_dictation(&self, lease: &Weak<dyn Send + Sync>) {
    let mut slot = locked(&self.dictation);
    if slot
      .lease
      .as_ref()
      .is_some_and(|held| Weak::ptr_eq(&Arc::downgrade(held), lease))
    {
      self.end_waiting(&mut slot, None);
      // The holder's own idle wait is over too, whether or not it was told.
      slot.lease = None;
    }
  }

  fn workspace(&self, folder_id: Uuid) -> PathBuf {
    self.settings.workspaces.join(folder_id.to_string())
  }
}

impl HostSettings {
  /// What a run may not read: every chat's folder, cache and checkpoints,
  /// of which the harness re-opens the run's own folder and cache, then the
  /// paths the app named.
  fn unreadable_paths(&self) -> Vec<String> {
    std::iter::once(&self.workspaces)
      .chain(&self.unreadable)
      .map(|path| path.to_string_lossy().into_owned())
      .collect()
  }
}

/// The session a start's turn continues. A boundary is a point in the
/// session the start names, so one without a session is no run to start;
/// a lost session names none, so one with a session is none either.
fn run_session(start: &RunStart) -> Result<SidecarRunSession, RejectReason> {
  match (
    &start.harness_session_id,
    &start.harness_fork_boundary,
    start.harness_session_lost,
  ) {
    (None, None, None) => Ok(SidecarRunSession::Fresh),
    (None, None, Some(reason)) => Ok(SidecarRunSession::Lost { reason }),
    (Some(session_id), None, None) => Ok(SidecarRunSession::Resume {
      session_id: session_id.clone(),
    }),
    (Some(session_id), Some(boundary), None) => Ok(SidecarRunSession::Fork {
      session_id: session_id.clone(),
      boundary: boundary.clone(),
    }),
    (None, Some(_), _) | (Some(_), _, Some(_)) => Err(RejectReason::UnknownRun),
  }
}

/// Why a run cannot start here, read from its harness's cached report.
fn refusal(report: Option<&HarnessReport>, start: &RunStart) -> Option<RejectReason> {
  match report {
    None | Some(HarnessReport::NotInstalled(_)) => {
      Some(RejectReason::HarnessNotInstalled)
    }
    Some(HarnessReport::NeedsLogin(_)) => Some(RejectReason::HarnessNeedsLogin),
    Some(HarnessReport::LimitUntil(_)) => Some(RejectReason::HarnessLimited),
    Some(HarnessReport::Unsupported(_)) => Some(RejectReason::HarnessUnsupported),
    Some(HarnessReport::Unavailable(_)) => Some(RejectReason::HarnessUnavailable),
    Some(HarnessReport::Ready(ready)) => {
      if ready.version != start.harness_version {
        Some(RejectReason::HarnessVersionUnavailable)
      } else if !ready.models.iter().any(|model| {
        model.id == start.model
          && start
            .reasoning_effort
            .is_none_or(|effort| model.reasoning_efforts.contains(&effort))
      }) {
        // A model offered without the asked effort is not the model asked for.
        Some(RejectReason::ModelUnavailable)
      } else if !ready.approval_modes.contains(&start.policy.approvals)
        || (start.policy.network == NetworkPolicy::Ask
          && start.policy.approvals == ApprovalMode::Auto)
      {
        // At auto, the harness's own review may approve the hosts a command
        // names, so an ask network never runs there.
        Some(RejectReason::PolicyUnsupported)
      } else if !start
        .policy
        .network
        .required_capabilities()
        .iter()
        .all(|needed| ready.capabilities.contains(needed))
      {
        // A limited network is never handed to a harness that cannot keep it.
        Some(RejectReason::NetworkPolicyUnsupported)
      } else if start.harness_fork_boundary.is_some()
        && !ready.capabilities.contains(&HarnessCapability::Fork)
      {
        // Resuming the whole session instead would hand the harness turns
        // the chat no longer holds.
        Some(RejectReason::HarnessUnsupported)
      } else {
        None
      }
    }
  }
}

/// Why a completion cannot run here, read from its harness's cached report:
/// as for a run, and a harness that does not report completions refuses it.
fn completion_refusal(
  report: Option<&HarnessReport>,
  start: &CompletionRunStart,
) -> Option<RejectReason> {
  match report {
    None | Some(HarnessReport::NotInstalled(_)) => {
      Some(RejectReason::HarnessNotInstalled)
    }
    Some(HarnessReport::NeedsLogin(_)) => Some(RejectReason::HarnessNeedsLogin),
    Some(HarnessReport::LimitUntil(_)) => Some(RejectReason::HarnessLimited),
    Some(HarnessReport::Unsupported(_)) => Some(RejectReason::HarnessUnsupported),
    Some(HarnessReport::Unavailable(_)) => Some(RejectReason::HarnessUnavailable),
    Some(HarnessReport::Ready(ready)) => {
      if ready.version != start.harness_version {
        Some(RejectReason::HarnessVersionUnavailable)
      } else if !ready.capabilities.contains(&HarnessCapability::Completion)
        || (!start.attachments.is_empty()
          && !ready
            .capabilities
            .contains(&HarnessCapability::CompletionAttachments))
      {
        // A file the harness cannot read is refused, never dropped.
        Some(RejectReason::HarnessUnsupported)
      } else if !ready.models.iter().any(|model| {
        model.id == start.model
          && start
            .reasoning_effort
            .is_none_or(|effort| model.reasoning_efforts.contains(&effort))
      }) {
        Some(RejectReason::ModelUnavailable)
      } else {
        None
      }
    }
  }
}

fn sidecar_output(output: SidecarRunOutput) -> RunOutput {
  match output {
    SidecarRunOutput::Event(chunk) => RunOutput::Event(chunk),
    SidecarRunOutput::ApprovalRequest {
      request_id,
      kind,
      summary,
    } => RunOutput::ApprovalRequest {
      request_id,
      kind,
      summary,
    },
    SidecarRunOutput::Finished {
      outcome,
      harness_session_id,
      harness_boundary,
      harness_session_lost,
    } => RunOutput::Finished {
      outcome,
      harness_session_id,
      harness_boundary,
      harness_session_lost,
    },
  }
}

/// A `RUN_ERROR` chunk the host makes up for a run.
fn run_error(
  run_id: &str,
  model: Option<&str>,
  thread_id: Option<&str>,
  code: &str,
  message: &str,
) -> RunOutput {
  let mut chunk = JsonObject::new();
  chunk.insert("type".to_owned(), json!("RUN_ERROR"));
  chunk.insert("runId".to_owned(), json!(run_id));
  if let Some(thread_id) = thread_id {
    chunk.insert("threadId".to_owned(), json!(thread_id));
  }
  if let Some(model) = model {
    chunk.insert("model".to_owned(), json!(model));
  }
  chunk.insert("timestamp".to_owned(), json!(super::client::now_ms()));
  chunk.insert("message".to_owned(), json!(message));
  chunk.insert("code".to_owned(), json!(code));
  chunk.insert(
    "error".to_owned(),
    json!({ "message": message, "code": code }),
  );
  RunOutput::Event(chunk)
}

/// Journal one output the host made up, retrying a write that failed. An
/// output the journal will never take (the run ended, or is past its limit)
/// is dropped.
async fn emit(sink: &RunSink, output: &RunOutput) {
  let mut retry = STORAGE_RETRY_FIRST;
  loop {
    match sink.emit(output.clone()) {
      Err(EmitError::Storage) => {
        tracing::warn!(target: LOG_TARGET, "the runner journal refused a run output; retrying");
        tokio::time::sleep(retry).await;
        retry = retry.saturating_mul(2).min(STORAGE_RETRY_CAP);
      }
      Ok(_) | Err(EmitError::TooLarge | EmitError::Full | EmitError::RunClosed) => {
        return;
      }
    }
  }
}

/// What a batch of holder outputs did to the run.
struct Batch {
  outputs: Vec<(RunOutput, Option<NonZeroU32>)>,
  /// The last holder position in the batch.
  holder_seq: Option<NonZeroU32>,
  outcome: Option<RunOutcome>,
}

/// Journal a run's outputs as the holder delivers them, connected or not,
/// several per journal write, and ack the holder after each write. A run
/// that reached the API's per-run storage limit is cancelled and ends
/// `failed`.
async fn pump(
  shared: Arc<Shared>,
  sidecar: HarnessSidecar,
  run_id: String,
  mut outputs: mpsc::UnboundedReceiver<SidecarDelivery>,
  sink: RunSink,
  lease: Option<Box<dyn Send + Sync>>,
) {
  let (model, thread_id) = locked(&shared.runs)
    .get(&run_id)
    .map(|run| (run.model.clone(), run.thread_id.clone()))
    .unwrap_or_default();
  let mut limited = false;
  let outcome = loop {
    let first = outputs.recv().await.unwrap_or_else(|| {
      // The supervisor always ends a run's channel with its end; a channel
      // closed without one is a run nobody can finish any more.
      tracing::warn!(target: LOG_TARGET, "a run's channel closed before its end");
      SidecarDelivery {
        holder_seq: None,
        output: SidecarRunOutput::Finished {
          outcome: RunOutcome::Failed,
          harness_session_id: None,
          harness_boundary: None,
          harness_session_lost: None,
        },
      }
    });
    let mut deliveries = vec![first];
    while deliveries.len() < JOURNAL_BATCH
      && !matches!(
        deliveries.last().map(|delivery| &delivery.output),
        Some(SidecarRunOutput::Finished { .. })
      )
    {
      match outputs.try_recv() {
        Ok(delivery) => deliveries.push(delivery),
        Err(_empty) => break,
      }
    }
    let mut batch = batch(
      deliveries,
      limited,
      &run_id,
      model.as_deref(),
      thread_id.as_deref(),
    );
    // The end goes in a write of its own, after the rest of its batch: the
    // journal takes an end past the storage limit, so a limit the rest of
    // the batch reached must still make it `failed`.
    let end = batch
      .outputs
      .pop_if(|(output, _)| matches!(output, RunOutput::Finished { .. }));
    let recorded = journal(&sink, batch.outputs).await;
    if recorded.contains(&Err(EmitError::Full)) && !limited {
      tracing::warn!(target: LOG_TARGET, "a run reached the per-run storage limit; cancelling it");
      limited = true;
      if sidecar.cancel(&run_id).is_err() {
        tracing::warn!(target: LOG_TARGET, "a run past its storage limit was not cancelled");
      }
    }
    if let Some((output, holder_seq)) = end {
      let output = if limited { cut_short(output) } else { output };
      if let RunOutput::Finished { outcome, .. } = &output {
        batch.outcome = Some(*outcome);
      }
      let _recorded = journal(&sink, vec![(output, holder_seq)]).await;
    }
    // Journaled, past the limit, or given up by the runner: either way the
    // holder need not keep any of it longer.
    if let Some(seq) = batch.holder_seq
      && sidecar.ack(&run_id, seq).is_err()
    {
      tracing::warn!(target: LOG_TARGET, "the harness holder could not be acked");
    }
    if let Some(outcome) = batch.outcome {
      break outcome;
    }
  };
  // How the run ended, beside the release of its hold: a run that ends while
  // the member still has a question open closes it (the holder reports it),
  // and this line says when and why the computer let the run go.
  tracing::info!(
    target: LOG_TARGET,
    outcome = outcome.wire_name(),
    "a run ended; its hold is released"
  );
  locked(&shared.runs).remove(&run_id);
  locked(&shared.grants).remove(&run_id);
  drop(lease);
  if matches!(outcome, RunOutcome::NeedsLogin | RunOutcome::LimitReached) {
    shared.refresh.notify_one();
  }
}

/// The runner outputs for some holder deliveries: an output too large for
/// a frame becomes an error chunk, and a run cut short at the storage limit
/// ends `failed` whatever it says.
fn batch(
  deliveries: Vec<SidecarDelivery>,
  limited: bool,
  run_id: &str,
  model: Option<&str>,
  thread_id: Option<&str>,
) -> Batch {
  let mut batch = Batch {
    outputs: Vec::with_capacity(deliveries.len()),
    holder_seq: None,
    outcome: None,
  };
  for delivery in deliveries {
    let output = sidecar_output(delivery.output);
    let output = if limited { cut_short(output) } else { output };
    if let RunOutput::Finished { outcome, .. } = &output {
      batch.outcome = Some(*outcome);
    }
    let output = match output {
      RunOutput::Event(chunk) if !fits_a_frame(&chunk) => {
        tracing::warn!(target: LOG_TARGET, "a run output exceeded the frame limit; sent an error instead");
        run_error(
          run_id,
          model,
          thread_id,
          OUTPUT_TOO_LARGE,
          "The harness produced an output larger than the runner can send.",
        )
      }
      output => output,
    };
    batch.holder_seq = delivery.holder_seq.or(batch.holder_seq);
    batch.outputs.push((output, delivery.holder_seq));
  }
  batch
}

/// A run's end as a run the desktop could not keep whole ends: `failed`,
/// and never a point a later run continues from. Any other output is kept.
fn cut_short(output: RunOutput) -> RunOutput {
  match output {
    RunOutput::Finished {
      harness_session_id,
      harness_session_lost,
      ..
    } => RunOutput::Finished {
      outcome: RunOutcome::Failed,
      harness_session_id,
      harness_boundary: None,
      harness_session_lost,
    },
    output => output,
  }
}

/// Whether a chunk leaves room in a frame for the message around it.
fn fits_a_frame(chunk: &JsonObject) -> bool {
  serde_json::to_vec(chunk).is_ok_and(|bytes| {
    bytes.len() <= MAX_FRAME_BYTES.saturating_sub(FRAME_ENVELOPE_BYTES)
  })
}

/// Journal outputs in one write, retrying a write that failed: nothing was
/// journaled then. What happened to each output, in order.
async fn journal(
  sink: &RunSink,
  outputs: Vec<(RunOutput, Option<NonZeroU32>)>,
) -> Vec<Result<NonZeroU32, EmitError>> {
  let mut retry = STORAGE_RETRY_FIRST;
  loop {
    match sink.relay_all(outputs.clone()) {
      Ok(recorded) => return recorded.outcomes,
      Err(_storage) => {
        tracing::warn!(target: LOG_TARGET, "the runner journal refused run outputs; retrying");
        tokio::time::sleep(retry).await;
        retry = retry.saturating_mul(2).min(STORAGE_RETRY_CAP);
      }
    }
  }
}

/// A kept process has a four-hour idle limit. Allow time for it to shut
/// down, but never block sleep indefinitely if a disconnect hid the zero.
pub(super) const BACKGROUND_HOLD_LIMIT: Duration = Duration::from_secs(5 * 60 * 60);

/// Hand every background task count and every lost session of a kept
/// process a holder reports to the account it works for, whose runner sends
/// them upstream.
pub(super) async fn relay_background(
  account: AccountReports,
  mut reports: mpsc::UnboundedReceiver<KeptReport>,
  awake: Arc<crate::keep_awake::KeepAwake>,
) {
  use tokio::time::{Instant, timeout_at};

  // The holder outlives runner sockets. Dropping its channel releases all
  // remaining holds, including those for runs still waiting for a zero.
  let mut holds = HashMap::<String, (Instant, crate::keep_awake::WorkHold)>::new();
  loop {
    let report = match holds.values().map(|(until, _)| *until).min() {
      None => reports.recv().await,
      Some(until) => match timeout_at(until, reports.recv()).await {
        Ok(report) => report,
        Err(_) => {
          let now = Instant::now();
          holds.retain(|_, (until, _)| *until > now);
          continue;
        }
      },
    };
    let Some(report) = report else { break };
    match report {
      KeptReport::Background(BackgroundTasks { run_id, count }) => {
        if count == 0 {
          holds.remove(&run_id);
        } else {
          holds
            .entry(run_id.clone())
            .or_insert_with(|| (Instant::now() + BACKGROUND_HOLD_LIMIT, awake.hold()));
        }
        account.background(run_id, count);
      }
      KeptReport::SessionLost(lost) => account.session_lost(lost),
    }
  }
}

/// Grant every harness process a holder reports for a run or probe whose
/// launch has a credential.
async fn grant_processes(
  shared: Arc<Shared>,
  sidecar: HarnessSidecar,
  mut reports: mpsc::Receiver<HarnessProcess>,
) {
  while let Some(HarnessProcess { id, pid }) = reports.recv().await {
    let grant = locked(&shared.runs)
      .get(&id)
      .and_then(|run| run.grant.clone())
      .or_else(|| locked(&shared.probes).get(&id).cloned());
    let Some(grant) = grant else {
      // The holder's wait times out and the run or probe fails.
      tracing::warn!(target: LOG_TARGET, "a harness process had no credential to grant");
      continue;
    };
    // The new guard is held before the one it replaces drops.
    let previous = locked(&shared.grants).insert(id.clone(), grant(pid.get()));
    drop(previous);
    if sidecar.grant_process(&id).is_err() {
      tracing::warn!(target: LOG_TARGET, "a harness process grant was not delivered");
    }
  }
}

/// The listed skill folders, read on a thread of their own. A list that does
/// not come in time leaves the run without skills, not the runner waiting; the
/// stuck thread ends when the mount answers.
pub(crate) fn skill_folders_within(
  budget: Duration,
  harnesses: Arc<dyn LocalHarnesses>,
) -> Vec<SkillFolderRef> {
  let (sender, receiver) = std::sync::mpsc::channel();
  let reader = std::thread::Builder::new()
    .name("skill-folders".to_owned())
    .spawn(move || {
      let _gone = sender.send(harnesses.skill_folders());
    });
  if let Err(error) = reader {
    tracing::warn!(target: LOG_TARGET, ?error, "the skill folders could not be read");
    return Vec::new();
  }
  receiver.recv_timeout(budget).unwrap_or_else(|_late| {
    tracing::warn!(target: LOG_TARGET, "the skill folders did not answer in time");
    Vec::new()
  })
}

/// The linked folder a run works in, looked at on a thread of its own: a
/// mount that does not answer in time counts as offline, and the stuck thread
/// ends when it answers.
pub(crate) fn linked_folder_within(
  budget: Duration,
  harnesses: Arc<dyn LocalHarnesses>,
  id: Uuid,
) -> Result<PathBuf, LinkedFolderRefusal> {
  let (sender, receiver) = std::sync::mpsc::channel();
  let reader = std::thread::Builder::new()
    .name("linked-folder".to_owned())
    .spawn(move || {
      let _gone = sender.send(harnesses.linked_folder(id));
    });
  if let Err(error) = reader {
    tracing::warn!(target: LOG_TARGET, ?error, "a linked folder could not be looked at");
    return Err(LinkedFolderRefusal::Unreadable);
  }
  receiver.recv_timeout(budget).unwrap_or_else(|_late| {
    tracing::warn!(target: LOG_TARGET, "a linked folder did not answer in time");
    Err(LinkedFolderRefusal::Offline)
  })
}

/// What one look at the linked folders came to.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum LinkedFolderLook {
  /// The reports of a look started now, in time.
  Reports(Vec<LinkedFolderReport>),
  /// The reports of a look that did not end in time before and has since:
  /// the list may have changed meanwhile, so the caller looks again.
  LateReports(Vec<LinkedFolderReport>),
  /// The look has not ended in time; it stays the one in flight.
  Pending,
  /// The look's thread ended without reports.
  Failed,
}

/// The looks at the linked folders, at most one in flight. A look runs on a
/// blocking thread that no timeout can stop, so a mount that does not answer
/// holds one thread until it does, and no further look starts meanwhile.
#[derive(Default)]
pub(crate) struct LinkedFolderLooks {
  in_flight: Option<tokio::task::JoinHandle<Vec<LinkedFolderReport>>>,
}

impl LinkedFolderLooks {
  /// Wait up to `budget` for the look in flight, or for a new one when none
  /// is.
  pub(crate) async fn look(
    &mut self,
    harnesses: &Arc<dyn LocalHarnesses>,
    budget: Duration,
  ) -> LinkedFolderLook {
    let late = self.in_flight.is_some();
    let mut look = self.in_flight.take().unwrap_or_else(|| {
      let harnesses = Arc::clone(harnesses);
      tokio::task::spawn_blocking(move || harnesses.linked_folder_reports())
    });
    match tokio::time::timeout(budget, &mut look).await {
      Ok(Ok(reports)) if late => LinkedFolderLook::LateReports(reports),
      Ok(Ok(reports)) => LinkedFolderLook::Reports(reports),
      Ok(Err(error)) => {
        tracing::warn!(target: LOG_TARGET, ?error, "the linked folders could not be looked at");
        LinkedFolderLook::Failed
      }
      Err(_late) => {
        self.in_flight = Some(look);
        LinkedFolderLook::Pending
      }
    }
  }
}

/// Look at the linked folders now, then on the interval or when the member
/// changed the list. A look that does not finish in time keeps the last
/// reports, and no other look starts until it ends.
async fn watch_linked_folders(shared: Arc<Shared>) {
  let mut looks = LinkedFolderLooks::default();
  loop {
    match looks.look(&shared.harnesses, LINKED_FOLDER_BUDGET).await {
      LinkedFolderLook::Reports(reports) => shared.store_linked_folders(reports),
      LinkedFolderLook::LateReports(reports) => {
        shared.store_linked_folders(reports);
        continue;
      }
      LinkedFolderLook::Pending => {
        tracing::warn!(target: LOG_TARGET, "the linked folders did not answer in time");
      }
      LinkedFolderLook::Failed => {}
    }
    tokio::select! {
      () = tokio::time::sleep(LINKED_FOLDER_INTERVAL) => {}
      () = shared.linked_folders_changed.notified() => {}
    }
  }
}

/// Why a run cannot work in its linked folder, in the runner protocol's words.
const fn linked_folder_reject(refusal: LinkedFolderRefusal) -> RejectReason {
  match refusal {
    LinkedFolderRefusal::Unlinked => RejectReason::FolderUnlinked,
    LinkedFolderRefusal::Offline => RejectReason::FolderOffline,
    LinkedFolderRefusal::Moved => RejectReason::FolderMoved,
    LinkedFolderRefusal::Protected => RejectReason::FolderProtected,
    LinkedFolderRefusal::Unreadable => RejectReason::FolderUnreadable,
  }
}

/// Probe every harness now, then on the interval or when asked to, and
/// soon after a probe that a ready harness was kept through. Folders no run
/// has used for too long are removed on the same beat.
async fn refresh_reports(shared: Arc<Shared>, sidecar: HarnessSidecar) {
  loop {
    let mut recheck = false;
    for &harness in Harness::ALL {
      recheck |= probe(&shared, &sidecar, harness).await.cache == Probed::KeptReady;
    }
    let wait = if recheck {
      FAILED_PROBE_RECHECK.min(shared.settings.probe_interval)
    } else {
      shared.settings.probe_interval
    };
    // Serialize early sweeps with regular maintenance without triggering
    // extra harness probes or postponing the next report.
    let next = tokio::time::sleep(wait);
    tokio::pin!(next);
    loop {
      let held = Arc::clone(&shared);
      let removal = tokio::task::spawn_blocking(move || {
        run_folders::remove_idle(
          &held.settings.workspaces,
          SystemTime::now(),
          &held.folders,
        );
      });
      if removal.await.is_err() {
        tracing::warn!(target: LOG_TARGET, "removing idle run folders stopped early");
      }
      if sidecar.is_idle_and_alone().await == Ok(true) {
        shared
          .harnesses
          .prune_unused(shared.settings.workspaces.clone())
          .await;
      }
      tokio::select! {
        () = &mut next => break,
        () = shared.refresh.notified() => break,
        () = shared.disk.cleanup.notified() => {}
        () = sidecar.stopping() => return,
      }
    }
  }
}

/// What a probe did to the harness's report.
#[derive(Debug, PartialEq, Eq)]
enum Probed {
  Stored,
  /// The probe found a ready harness unavailable once; the ready report
  /// stands until the recheck.
  KeptReady,
}

/// A probe's result: what it did to the cached report, and what it found
/// itself, which differs from the cache when a kept report stands.
struct ProbeResult {
  cache: Probed,
  found: HarnessReport,
}

async fn probe(
  shared: &Shared,
  sidecar: &HarnessSidecar,
  harness: Harness,
) -> ProbeResult {
  let Some(installed) = shared.harnesses.installed(harness) else {
    let found = HarnessReport::NotInstalled(MissingHarness { id: harness });
    shared.store(harness, Cached::new(found.clone(), None));
    return ProbeResult {
      cache: Probed::Stored,
      found,
    };
  };
  let credentials = shared.harnesses.credentials(harness).await;
  let request_id = Uuid::new_v4().to_string();
  if let Some(grant) = credentials.as_ref().and_then(|held| held.grant.clone()) {
    locked(&shared.probes).insert(request_id.clone(), grant);
  }
  let outcome = sidecar
    .probe(HarnessProbe {
      request_id: request_id.clone(),
      harness,
      executable: installed.executable.to_string_lossy().into_owned(),
      config_dir: installed.config_dir.to_string_lossy().into_owned(),
      launch: credentials
        .as_ref()
        .map(|held| held.settings.clone())
        .unwrap_or_default(),
    })
    .await;
  locked(&shared.probes).remove(&request_id);
  locked(&shared.grants).remove(&request_id);
  drop(installed);
  match outcome {
    Ok(outcome) => {
      let report = harness_sidecar::harness_report(harness, &outcome);
      if matches!(report, HarnessReport::Unavailable(_))
        && shared.keep_ready_once(harness, credentials.as_ref())
      {
        tracing::info!(target: LOG_TARGET, "a ready harness failed one probe; checking again soon");
        return ProbeResult {
          cache: Probed::KeptReady,
          found: report,
        };
      }
      shared.store(harness, Cached::new(report.clone(), credentials));
      ProbeResult {
        cache: Probed::Stored,
        found: report,
      }
    }
    // The last report stands until a probe answers again. An installed
    // harness that has none yet is unavailable, never missing.
    Err(error) => {
      tracing::warn!(target: LOG_TARGET, ?error, "a harness could not be probed");
      if !sidecar.is_stopping() && shared.cached(harness).is_none() {
        shared.store(harness, Cached::new(probe_pending(harness), credentials));
      }
      ProbeResult {
        cache: Probed::Stored,
        found: probe_pending(harness),
      }
    }
  }
}

/// The report of an installed harness no probe has answered for yet: not
/// available for now, never missing.
const fn probe_pending(harness: Harness) -> HarnessReport {
  HarnessReport::Unavailable(UnavailableHarness {
    id: harness,
    reason: HarnessUnavailableReason::ProbeFailed,
  })
}

/// The origin an API base URL serves from: what the holder's MCP proxy may
/// forward to.
fn api_origin(api_base_url: &str) -> Option<String> {
  let url = reqwest::Url::parse(api_base_url).ok()?;
  matches!(url.scheme(), "https" | "http").then(|| url.origin().ascii_serialization())
}

impl SidecarHarnessHost {
  /// The relaying of a run the holder took or gave back.
  fn spawn_pump(
    &self,
    sidecar: HarnessSidecar,
    run_id: String,
    outputs: mpsc::UnboundedReceiver<SidecarDelivery>,
    sink: RunSink,
    lease: Option<Box<dyn Send + Sync>>,
  ) {
    tokio::spawn(pump(
      Arc::clone(&self.shared),
      sidecar,
      run_id,
      outputs,
      sink,
      lease,
    ));
  }

  /// Pick up journaled runs this host does not relay yet.
  async fn reclaim(self, sidecar: HarnessSidecar, runs: Vec<JournaledRun>) {
    let held = match sidecar.held_runs().await {
      Ok(held) => held,
      Err(error) => {
        // Tried again on the runner's next connection.
        tracing::warn!(target: LOG_TARGET, ?error, "the harness holder's runs could not be listed");
        locked(&self.shared.runs).retain(|run_id, _run| {
          !runs.iter().any(|journaled| journaled.run_id == *run_id)
        });
        return;
      }
    };
    for run in runs {
      let Some(holder_run) = held.iter().find(|held| held.run_id == run.run_id) else {
        self.lost(run);
        continue;
      };
      // Read now: the first probe after a restart may not have answered yet.
      let grant = self
        .shared
        .harnesses
        .credentials(holder_run.harness)
        .await
        .and_then(|credentials| credentials.grant);
      let sink = locked(&self.shared.runs).get_mut(&run.run_id).map(|entry| {
        entry.grant = grant;
        entry.sink.clone()
      });
      let Some(sink) = sink else {
        continue;
      };
      match sidecar.resume_run(&run.run_id, run.source_seq).await {
        Ok(outputs) => {
          tracing::info!(target: LOG_TARGET, "picked up a run the harness holder kept");
          self.spawn_pump(sidecar.clone(), run.run_id, outputs, sink, None);
        }
        Err(ResumeError::UnknownRun) => self.lost(run),
        Err(error) => {
          // Tried again on the runner's next connection.
          tracing::warn!(target: LOG_TARGET, ?error, "a held run could not be resumed");
          locked(&self.shared.runs).remove(&run.run_id);
        }
      }
    }
  }

  /// A journaled run no holder has any more ends `failed`.
  fn lost(&self, run: JournaledRun) {
    tracing::warn!(target: LOG_TARGET, "a journaled run is gone from the harness holder");
    let Some(entry) = locked(&self.shared.runs).remove(&run.run_id) else {
      return;
    };
    let sink = entry.sink.clone();
    tokio::spawn(async move {
      let failed = RunOutput::Finished {
        outcome: RunOutcome::Failed,
        harness_session_id: None,
        harness_boundary: None,
        harness_session_lost: None,
      };
      // Keeps the sender alive while the end is relayed.
      let _entry = entry;
      emit(&sink, &failed).await;
    });
  }

  /// Hand a run command to the holder; without one, or when the holder
  /// cannot queue it, the command is not taken and the runner leaves it
  /// unrecorded for the API's next resend.
  fn forward(
    &self,
    what: &str,
    send: impl FnOnce(&HarnessSidecar) -> Result<(), harness_sidecar::SidecarUnavailable>,
  ) -> Forwarded {
    let Some(sidecar) = self.shared.sidecar() else {
      tracing::warn!(target: LOG_TARGET, command = what, "a run command found no harness holder");
      return Err(NotForwarded);
    };
    send(&sidecar).map_err(|error| {
      tracing::warn!(target: LOG_TARGET, ?error, command = what, "a run command did not reach the harness holder");
      NotForwarded
    })
  }
}

impl HarnessHost for SidecarHarnessHost {
  fn check_storage(&self) -> Result<(), RejectReason> {
    self.shared.disk.check(&self.shared.settings.workspaces)
  }

  fn sidecar_version(&self) -> String {
    self.shared.settings.sidecar.sidecar_version.clone()
  }

  fn connecting(&self, account: ServedAccount<'_>) {
    let Some(origin) = api_origin(account.api_base_url) else {
      tracing::warn!(target: LOG_TARGET, "the API base URL has no http(s) origin");
      return;
    };
    let mut slot = locked(&self.shared.sidecar);
    match &*slot {
      Slot::Open => {}
      Slot::Serving(serving) => {
        if serving.origin != origin {
          // The holder's MCP proxy forwards to one origin; runs for another
          // API would be refused there, so the app keeps the first.
          tracing::warn!(target: LOG_TARGET, "the runner connects to another API than the harness holder serves");
        }
        return;
      }
      Slot::Closed => return,
    }
    HeldFor {
      account: account.namespace.to_owned(),
      api_origin: origin.clone(),
    }
    .write(&self.shared.settings.sidecar.holder_root);
    let mut settings = self.shared.settings.sidecar.clone();
    settings.api_origin.clone_from(&origin);
    let sidecar = HarnessSidecar::spawn(settings);
    match sidecar.watch_processes() {
      Ok(reports) => {
        tokio::spawn(grant_processes(
          Arc::clone(&self.shared),
          sidecar.clone(),
          reports,
        ));
      }
      Err(error) => {
        tracing::warn!(target: LOG_TARGET, ?error, "harness processes cannot be granted");
      }
    }
    match sidecar.watch_background() {
      Ok(reports) => {
        let kept = AccountReports::new(
          account.namespace.to_owned(),
          Arc::clone(&self.shared.journal),
        );
        tokio::spawn(relay_background(
          kept,
          reports,
          Arc::clone(crate::keep_awake::global()),
        ));
      }
      Err(error) => {
        tracing::warn!(
          target: LOG_TARGET,
          ?error,
          "background task counts cannot be relayed"
        );
      }
    }
    self.shared.watching.call_once(|| {
      tokio::spawn(watch_linked_folders(Arc::clone(&self.shared)));
      // A CLI installed or updated after the app started, or a sign-in or
      // sign-out, is reported without waiting for the next periodic probe.
      let shared = Arc::clone(&self.shared);
      self
        .shared
        .harnesses
        .on_install_settled(Arc::new(move || shared.refresh.notify_one()));
    });
    tokio::spawn(refresh_reports(Arc::clone(&self.shared), sidecar.clone()));
    *slot = Slot::Serving(Serving { origin, sidecar });
  }

  fn reattach(&self, runs: Vec<JournaledRun>) {
    let Some(sidecar) = self.shared.sidecar() else {
      return;
    };
    let mut fresh = Vec::new();
    let mut held = locked(&self.shared.runs);
    for run in runs {
      if held.contains_key(&run.run_id) {
        // Relayed already: its sink journals for any runner.
        continue;
      }
      held.insert(
        run.run_id.clone(),
        HostRun {
          sink: run.sink.clone(),
          grant: None,
          model: None,
          thread_id: None,
          folder_id: None,
          _awake: crate::keep_awake::hold(),
        },
      );
      fresh.push(run);
    }
    drop(held);
    if !fresh.is_empty() {
      tokio::spawn(self.clone().reclaim(sidecar, fresh));
    }
  }

  fn start(&self, start: RunStart, sink: RunSink) -> Result<(), RejectReason> {
    // Only a UUID names a folder.
    let folder_id = Uuid::parse_str(&start.folder_id)
      .map_err(|_not_uuid| RejectReason::UnknownRun)?;
    let session = run_session(&start)?;
    let cached = self.shared.cached(start.harness);
    if cached.is_none() && self.shared.harnesses.installed(start.harness).is_some() {
      // Installed, but its first probe has not answered: not missing.
      return Err(RejectReason::HarnessUnavailable);
    }
    if let Some(reason) = refusal(cached.as_ref().map(|cached| &cached.report), &start)
    {
      return Err(reason);
    }
    let sidecar = self.shared.sidecar().ok_or(RejectReason::AtCapacity)?;
    let installed = self
      .shared
      .harnesses
      .installed(start.harness)
      .ok_or(RejectReason::HarnessNotInstalled)?;
    if installed.version != start.harness_version {
      return Err(RejectReason::HarnessVersionUnavailable);
    }
    // Looked at again on every start: the folder may have gone offline or
    // moved since the member linked it, or come to hold what runs rely on.
    let linked = start
      .linked_folder_id
      .map(|id| {
        linked_folder_within(
          LINKED_FOLDER_BUDGET,
          Arc::clone(&self.shared.harnesses),
          id.uuid(),
        )
        .map_err(linked_folder_reject)
      })
      .transpose()?;
    let chat_folder = self.shared.workspace(folder_id);
    let opened = {
      let restoring = locked(&self.shared.folders);
      if restoring.contains(&folder_id) {
        return Err(RejectReason::FolderBusy);
      }
      let opened = run_folders::open(&chat_folder, SystemTime::now());
      // Held until the folder is recorded as used, so no restore begins in
      // between.
      drop(restoring);
      opened
    };
    if let Err(error) = opened {
      tracing::warn!(target: LOG_TARGET, kind = ?error.kind(), "a run's folder could not be made");
      return Err(RejectReason::AtCapacity);
    }
    // Made with the chat's folder; the one place outside the folder the run
    // works in that it may write.
    let cache = run_folders::chat_cache(&chat_folder);
    // Beside the chat's own folder, where the app drains what a run hands
    // over at its end, whatever folder the run works in: nothing of stella's
    // goes in or beside a linked one.
    let step_output_dir = run_folders::step_output_store(&chat_folder);
    let workspace = linked.unwrap_or(chat_folder);
    let credentials = cached.and_then(|cached| cached.credentials);
    let thread_id = start
      .harness_session_id
      .clone()
      .unwrap_or_else(|| start.run_id.clone());
    locked(&self.shared.runs).insert(
      start.run_id.clone(),
      HostRun {
        sink: sink.clone(),
        grant: credentials.as_ref().and_then(|held| held.grant.clone()),
        model: Some(start.model.clone()),
        thread_id: Some(thread_id.clone()),
        folder_id: Some(folder_id),
        _awake: crate::keep_awake::hold(),
      },
    );
    let run_id = start.run_id.clone();
    let outputs = sidecar.start_run(SidecarRunStart {
      run_id: start.run_id,
      thread_id,
      harness: start.harness,
      executable: installed.executable.to_string_lossy().into_owned(),
      config_dir: installed.config_dir.to_string_lossy().into_owned(),
      launch: credentials.map(|held| held.settings).unwrap_or_default(),
      workspace_dir: workspace.to_string_lossy().into_owned(),
      cache_dir: cache.to_string_lossy().into_owned(),
      unreadable_paths: self.shared.settings.unreadable_paths(),
      step_output_dir: step_output_dir.to_string_lossy().into_owned(),
      skill_folders: skill_folders_within(
        SKILL_FOLDER_BUDGET,
        Arc::clone(&self.shared.harnesses),
      ),
      tool_path: installed
        .tool_path
        .iter()
        .map(|dir| dir.to_string_lossy().into_owned())
        .collect(),
      model: start.model,
      reasoning_effort: start.reasoning_effort,
      instructions: start.instructions,
      messages: start.messages,
      attachments: start.attachments,
      session,
      policy: start.policy,
      mcp: start.mcp,
    });
    let outputs = match outputs {
      Ok(outputs) => outputs,
      Err(error) => {
        tracing::warn!(target: LOG_TARGET, ?error, "the harness holder took no run");
        locked(&self.shared.runs).remove(&run_id);
        return Err(error.reject_reason());
      }
    };
    self.spawn_pump(sidecar, run_id, outputs, sink, Some(installed.lease));
    Ok(())
  }

  /// A completion run: no folder of the member's, no MCP token or files; the
  /// holder runs it in a folder of its own and removes that after.
  fn start_completion(
    &self,
    start: CompletionRunStart,
    sink: RunSink,
  ) -> Result<(), RejectReason> {
    let cached = self.shared.cached(start.harness);
    if cached.is_none() && self.shared.harnesses.installed(start.harness).is_some() {
      // Installed, but its first probe has not answered: not missing.
      return Err(RejectReason::HarnessUnavailable);
    }
    if let Some(reason) =
      completion_refusal(cached.as_ref().map(|cached| &cached.report), &start)
    {
      return Err(reason);
    }
    let sidecar = self.shared.sidecar().ok_or(RejectReason::AtCapacity)?;
    let installed = self
      .shared
      .harnesses
      .installed(start.harness)
      .ok_or(RejectReason::HarnessNotInstalled)?;
    if installed.version != start.harness_version {
      return Err(RejectReason::HarnessVersionUnavailable);
    }
    let credentials = cached.and_then(|cached| cached.credentials);
    locked(&self.shared.runs).insert(
      start.run_id.clone(),
      HostRun {
        sink: sink.clone(),
        grant: credentials.as_ref().and_then(|held| held.grant.clone()),
        model: Some(start.model.clone()),
        thread_id: Some(start.run_id.clone()),
        folder_id: None,
        _awake: crate::keep_awake::hold(),
      },
    );
    let run_id = start.run_id.clone();
    let outputs = sidecar.start_completion(SidecarCompletionStart {
      run_id: start.run_id,
      harness: start.harness,
      executable: installed.executable.to_string_lossy().into_owned(),
      config_dir: installed.config_dir.to_string_lossy().into_owned(),
      launch: credentials.map(|held| held.settings).unwrap_or_default(),
      model: start.model,
      reasoning_effort: start.reasoning_effort,
      instructions: start.instructions,
      messages: start.messages,
      attachments: start.attachments,
      output_schema: start.output_schema,
    });
    let outputs = match outputs {
      Ok(outputs) => outputs,
      Err(error) => {
        tracing::warn!(target: LOG_TARGET, ?error, "the harness holder took no completion");
        locked(&self.shared.runs).remove(&run_id);
        return Err(error.reject_reason());
      }
    };
    self.spawn_pump(sidecar, run_id, outputs, sink, Some(installed.lease));
    Ok(())
  }

  /// A message that steers the run's running turn; the holder answers on the
  /// run's stream whether the harness took it.
  fn input(&self, input: RunInput) -> Forwarded {
    self.forward("input", |sidecar| sidecar.input(input))
  }

  fn approval(&self, approval: RunApproval) -> Forwarded {
    self.forward("approval", |sidecar| sidecar.approval(approval))
  }

  fn answer(&self, answer: RunAnswer) -> Forwarded {
    self.forward("answer", |sidecar| sidecar.answer(answer))
  }

  fn site_grants(&self, grants: RunSiteGrants) -> Forwarded {
    self.forward("site grants", |sidecar| sidecar.site_grants(grants))
  }

  fn interrupt(&self, run_id: &str) -> Forwarded {
    self.forward("interrupt", |sidecar| sidecar.interrupt(run_id))
  }

  fn cancel(&self, run_id: &str) -> Forwarded {
    self.forward("cancel", |sidecar| sidecar.cancel(run_id))
  }

  fn stop_background(&self, run_id: &str) -> Forwarded {
    self.forward("background stop", |sidecar| {
      sidecar.stop_background(run_id.to_owned())
    })
  }

  fn token(&self, refresh: RunTokenRefresh) -> Forwarded {
    self.forward("token", |sidecar| sidecar.token(refresh))
  }

  fn restore_folder(&self, restore: FolderRestore, answer: FolderAnswer) {
    let folder_id = restore.folder_id.uuid();
    // The same restore asked again while it runs: its answer comes when it
    // ends, on whichever socket is up then.
    let fresh = locked(&self.shared.restores).insert(restore.restore_id.clone());
    #[cfg(all(test, unix))]
    self
      .shared
      .restores_asked
      .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    #[cfg(all(test, unix))]
    self.shared.observed_changed();
    if !fresh {
      return;
    }
    // The holder makes the final call: it refuses a restore of a folder one
    // of its runs uses, and a run in a folder it restores. Another restore
    // of the folder is another operation, and refused the same way.
    let in_use = locked(&self.shared.runs)
      .values()
      .any(|run| run.folder_id == Some(folder_id));
    if in_use || !locked(&self.shared.folders).insert(folder_id) {
      locked(&self.shared.restores).remove(&restore.restore_id);
      answer.send(FolderRestoreOutcome::FolderBusy);
      return;
    }
    let Some(sidecar) = self.shared.sidecar() else {
      locked(&self.shared.folders).remove(&folder_id);
      locked(&self.shared.restores).remove(&restore.restore_id);
      answer.send(FolderRestoreOutcome::Failed);
      return;
    };
    let shared = Arc::clone(&self.shared);
    let linked_folder_id = restore.linked_folder_id;
    tokio::spawn(async move {
      let workspace = match linked_folder_id {
        None => shared.workspace(folder_id),
        Some(id) => {
          let harnesses = Arc::clone(&shared.harnesses);
          let looked = tokio::task::spawn_blocking(move || {
            linked_folder_within(LINKED_FOLDER_BUDGET, harnesses, id.uuid())
          })
          .await;
          let Ok(Ok(folder)) = looked else {
            // Nothing is put back in a folder that is not there as linked.
            tracing::warn!(target: LOG_TARGET, "a restore's linked folder is not available");
            locked(&shared.folders).remove(&folder_id);
            locked(&shared.restores).remove(&restore.restore_id);
            answer.send(FolderRestoreOutcome::Failed);
            return;
          };
          folder
        }
      };
      let restored = sidecar
        .restore_folder(SidecarFolderRestore {
          request_id: Uuid::new_v4().to_string(),
          workspace_dir: workspace.to_string_lossy().into_owned(),
          run_id: restore.run_id,
        })
        .await;
      locked(&shared.folders).remove(&folder_id);
      locked(&shared.restores).remove(&restore.restore_id);
      let outcome = match restored {
        Ok(outcome) => folder_outcome(outcome),
        Err(error) => {
          tracing::warn!(target: LOG_TARGET, ?error, "a folder restore got no answer");
          FolderRestoreOutcome::Failed
        }
      };
      tracing::info!(target: LOG_TARGET, outcome = outcome.wire_name(), "a folder restore ended");
      answer.send(outcome);
    });
  }

  fn diff_folder(&self, diff: FolderDiff, answer: FolderDiffAnswer) {
    let folder_id = diff.folder_id.uuid();
    let in_use = locked(&self.shared.runs)
      .values()
      .any(|run| run.folder_id == Some(folder_id))
      || locked(&self.shared.folders).contains(&folder_id);
    if in_use {
      answer.send(FolderDiffOutcome::FolderBusy, None);
      return;
    }
    let Some(sidecar) = self.shared.sidecar() else {
      answer.send(FolderDiffOutcome::Failed, None);
      return;
    };
    let shared = Arc::clone(&self.shared);
    let linked_folder_id = diff.linked_folder_id;
    tokio::spawn(async move {
      let workspace = match linked_folder_id {
        None => shared.workspace(folder_id),
        Some(id) => {
          let harnesses = Arc::clone(&shared.harnesses);
          let looked = tokio::task::spawn_blocking(move || {
            linked_folder_within(LINKED_FOLDER_BUDGET, harnesses, id.uuid())
          })
          .await;
          let Ok(Ok(folder)) = looked else {
            answer.send(FolderDiffOutcome::Failed, None);
            return;
          };
          folder
        }
      };
      let diffed = sidecar
        .diff_folder(SidecarFolderDiff {
          request_id: Uuid::new_v4().to_string(),
          workspace_dir: workspace.to_string_lossy().into_owned(),
          run_id: diff.run_id,
        })
        .await;
      match diffed {
        Ok(result) => {
          let outcome = folder_diff_outcome(result.outcome);
          answer.send(outcome, result.changed_file_count);
        }
        Err(error) => {
          tracing::warn!(target: LOG_TARGET, ?error, "a folder diff got no answer");
          answer.send(FolderDiffOutcome::Failed, None);
        }
      }
    });
  }
}

/// The holder's diff answer in the runner protocol's words.
const fn folder_diff_outcome(outcome: DiffOutcome) -> FolderDiffOutcome {
  match outcome {
    DiffOutcome::Ok => FolderDiffOutcome::Ok,
    DiffOutcome::NoCheckpoint => FolderDiffOutcome::NoCheckpoint,
    DiffOutcome::FolderBusy => FolderDiffOutcome::FolderBusy,
    DiffOutcome::Failed => FolderDiffOutcome::Failed,
  }
}

/// The holder's answer in the runner protocol's words.
const fn folder_outcome(outcome: RestoreOutcome) -> FolderRestoreOutcome {
  match outcome {
    RestoreOutcome::Restored => FolderRestoreOutcome::Restored,
    RestoreOutcome::NoCheckpoint => FolderRestoreOutcome::NoCheckpoint,
    RestoreOutcome::NotNewest => FolderRestoreOutcome::NotNewest,
    RestoreOutcome::FolderBusy => FolderRestoreOutcome::FolderBusy,
    RestoreOutcome::Failed => FolderRestoreOutcome::Failed,
  }
}

impl HarnessReports for SidecarHarnessHost {
  fn reports(&self) -> Vec<HarnessReport> {
    Harness::ALL
      .iter()
      .map(|&harness| match self.shared.cached(harness) {
        Some(cached) => cached.report,
        // Installed and not probed yet: being checked, never missing.
        None if self.shared.harnesses.installed(harness).is_some() => {
          probe_pending(harness)
        }
        None => HarnessReport::NotInstalled(MissingHarness { id: harness }),
      })
      .collect()
  }

  fn settled(&self) -> bool {
    self.shared.settled()
  }

  fn changes(&self) -> Option<watch::Receiver<u64>> {
    Some(self.report_changes())
  }

  fn linked_folders(&self) -> Vec<LinkedFolderReport> {
    locked(&self.shared.linked_folders).clone()
  }
}

impl SidecarHarnessHost {
  /// The harness's report as the last probe left it; `None` before the
  /// first probe answered.
  pub(crate) fn report(&self, harness: Harness) -> Option<HarnessReport> {
    self.shared.cached(harness).map(|cached| cached.report)
  }

  /// Claude Code's report, which says whether it can clean a dictation up.
  pub(crate) fn claude_code_report(&self) -> Option<HarnessReport> {
    self.report(Harness::ClaudeCode)
  }

  /// Changes whenever a harness's report may have changed.
  pub(crate) fn report_changes(&self) -> watch::Receiver<u64> {
    self.shared.changes.subscribe()
  }

  /// Have a Claude Code warm for the next dictation's cleanup, waiting at most
  /// `idle` for the account `wanted_for` names, if it names one. A process
  /// that was ended since `wanted_for` began to look is not started again.
  /// Reads files: not for a thread that records.
  pub(crate) fn warm_dictation(
    &self,
    idle: Duration,
    wanted_for: impl FnOnce() -> Option<String>,
  ) {
    let shared = &self.shared;
    let ends = locked(&shared.dictation).ends;
    let Some(owner) = wanted_for() else {
      return;
    };
    let (Some(sidecar), Some(installed)) = (
      shared.sidecar(),
      shared.harnesses.installed(Harness::ClaudeCode),
    ) else {
      return;
    };
    let credentials = shared
      .cached(Harness::ClaudeCode)
      .and_then(|cached| cached.credentials);
    let warm = DictationWarm {
      harness: Harness::ClaudeCode,
      executable: installed.executable.to_string_lossy().into_owned(),
      config_dir: installed.config_dir.to_string_lossy().into_owned(),
      launch: credentials.map(|held| held.settings).unwrap_or_default(),
      owner,
      idle_ms: u64::try_from(idle.as_millis()).unwrap_or(u64::MAX),
    };
    let lease: Arc<dyn Send + Sync> = Arc::new(installed.lease);
    // The slot alone keeps the release: it goes the moment the process ends.
    let waiting = Arc::downgrade(&lease);
    {
      let mut slot = locked(&shared.dictation);
      if slot.ends != ends {
        return;
      }
      if let Err(error) = sidecar.warm_dictation(warm) {
        tracing::warn!(target: LOG_TARGET, ?error, "no Claude Code was started for a dictation");
        return;
      }
      slot.lease = Some(lease);
    }
    let shared = Arc::clone(shared);
    tauri::async_runtime::spawn(async move {
      tokio::time::sleep(idle).await; // kit-allow: as long as the holder keeps the process waiting
      // The holder counts its own wait, from later on and perhaps through the
      // computer's sleep, so the process ends with its release here.
      shared.end_idle_dictation(&waiting);
    });
  }

  /// End the Claude Code that waits for a dictation.
  pub(crate) fn cool_dictation(&self) {
    self.shared.cool_dictation(None);
  }

  /// End the Claude Code that waits for a dictation and wait until it has
  /// exited, at most `limit`: Windows removes no executable that still runs.
  pub(crate) async fn cool_dictation_and_wait(&self, limit: Duration) {
    let (ended, exited) = oneshot::channel();
    self.shared.cool_dictation(Some(ended));
    // An error means that no holder can say so.
    if tokio::time::timeout(limit, exited).await.is_err() {
      tracing::warn!(target: LOG_TARGET, "the waiting Claude Code did not exit in time");
    }
  }

  /// Clean up one dictation of `owner` in the Claude Code that waits for
  /// them, which ends with it or with the future.
  pub(crate) async fn clean_up_dictation(
    &self,
    owner: String,
    request: DictatedJson,
  ) -> Result<DictationOutcome, ProbeError> {
    let sidecar = self.shared.sidecar().ok_or(ProbeError::SidecarDown)?;
    let mut lease = DictationLease {
      shared: &self.shared,
      held: locked(&self.shared.dictation).lease.clone(),
    };
    let outcome = sidecar.clean_up_dictation(owner, request).await;
    if matches!(outcome, Ok(DictationOutcome::Failed { warm: false, .. })) {
      // None was warm: one may still be starting, for the next dictation.
      lease.held = None;
    }
    outcome
  }

  /// Probe the harness now and answer what this probe found. The cache
  /// takes it as the regular probe does, which may keep a ready report
  /// through one failure; the answer never does. `None` while no supervisor
  /// runs (the runner has not connected yet).
  pub(crate) async fn probe_now(&self, harness: Harness) -> Option<HarnessReport> {
    let sidecar = self.shared.sidecar()?;
    Some(probe(&self.shared, &sidecar, harness).await.found)
  }

  /// The member linked or unlinked a folder: look at the list again now.
  pub(crate) fn linked_folders_changed(&self) {
    self.shared.linked_folders_changed.notify_one();
  }
}
