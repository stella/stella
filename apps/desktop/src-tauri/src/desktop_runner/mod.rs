//! Stella Desktop as a runner: one outbound WebSocket to the API that
//! receives run commands and hands them to the local harness host
//! (`sidecar_host.rs`), which runs Codex or Claude Code through the harness
//! sidecar's holder.
//!
//! The runner exists only while the `local-agents` feature is on for the
//! linked account; whenever it is not, whatever agents are at work here is
//! ended (`lifecycle.rs`). The host lives as long as the app, so runs keep
//! their holder connection while the runner reconnects. Without a data folder
//! no host runs, and every run is refused with `harness_not_installed`
//! through the same journal and socket path.

mod awaited_steps;
mod client;
mod disk_pressure;
mod harness;
mod journal;
mod lifecycle;
#[cfg(test)]
mod lifecycle_tests;
pub(crate) mod member_agents;
mod not_ended_notice;
pub(crate) mod quit;
#[cfg(test)]
mod quit_tests;
mod read_limits;
mod run_folders;
mod sidecar_host;
#[cfg(all(test, unix))]
#[allow(
  clippy::disallowed_methods,
  reason = "tests construct local file fixtures"
)]
mod sidecar_host_tests;
#[cfg(all(feature = "dev-runner-stand-in", unix))]
#[allow(
  clippy::disallowed_methods,
  reason = "the development stand-in keeps its link and folders under the checkout's .stella-dev"
)]
pub(crate) mod stand_in;
mod state;
#[cfg(test)]
mod tests;

use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use futures_util::future::BoxFuture;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tokio::sync::watch;

use self::client::{
  Authorized, JournalOpener, Runner, RunnerAuth, RunnerConfig, RunnerParts,
};
use self::harness::{
  HarnessHost, HarnessReports, NoHarnessReports, UnavailableHarnessHost,
};
use self::journal::{Journal, JournalBacking, SharedJournal};
use self::lifecycle::{Agents, Computer, Phase, StartedRunner};
pub(crate) use self::sidecar_host::SidecarHarnessHost;
use self::sidecar_host::{
  HarnessCredentials, HostSettings, InstallSettled, InstalledHarness, LocalHarnesses,
};
pub(crate) use self::state::RunnerState;
use crate::feature_gate::{AgentAccess, FeatureGates};
use crate::harness_installation::HarnessInstallation;
use crate::harness_release::{ManagedHarness, ManagedTool};
use crate::harness_sidecar::{
  self, HarnessLaunchSettings, ReconnectBackoff, Shutdown, SidecarLaunch,
  SidecarSettings, SkillFolderRef,
};
use crate::keychain::LocalDataKey;
use crate::local_store::{self, StoreKey};
use crate::runner_protocol::Harness;

/// Announces a change of what the agents' owner or the runner does; the window
/// reads the owner's part with `desktop_agents_get_phase`.
pub(crate) const STATE_EVENT: &str = "desktop-runner-state-changed";
const DEBUG_PERSISTENCE_ENV: &str = "STELLA_ENABLE_DEBUG_RUNNER_PERSISTENCE";
const JOURNAL_DIRECTORY: &str = "desktop-runner";

/// The agents on this computer: what their owner does with them now, and what
/// a runner of theirs reports.
pub(crate) struct DesktopRunnerControl {
  agents: Agents,
  state: Arc<watch::Sender<RunnerState>>,
  /// The harness host, made by the first runner task or ending; `None` inside
  /// when this computer has no data folder for it.
  host: OnceLock<Option<SidecarHarnessHost>>,
  /// The runners' journal: hosts keep journaling into it while no runner
  /// runs, and the next runner sends what it holds.
  journal: Arc<SharedJournal>,
}

impl Default for DesktopRunnerControl {
  fn default() -> Self {
    Self {
      agents: Agents::default(),
      state: Arc::new(watch::channel(RunnerState::Off).0),
      host: OnceLock::new(),
      journal: Arc::new(SharedJournal::default()),
    }
  }
}

impl DesktopRunnerControl {
  /// Whether a local agent run on this computer has not finished yet; the
  /// updater waits for it before relaunching.
  pub(crate) fn has_running_run(&self) -> bool {
    self.journal.has_running_run()
  }

  /// The harness host, once a runner or an ending made it.
  pub(crate) fn host(&self) -> Option<SidecarHarnessHost> {
    self.host.get().cloned().flatten()
  }

  fn made_host(&self, app: &AppHandle) -> Option<SidecarHarnessHost> {
    self
      .host
      .get_or_init(|| {
        let host = sidecar_host(app, Arc::clone(&self.journal))?;
        crate::dictation_local_cleanup::watch_report(app, host.clone());
        Some(host)
      })
      .clone()
  }

  /// The member linked or unlinked a folder; the host, once there is one,
  /// reports the list again.
  pub(crate) fn linked_folders_changed(&self) {
    if let Some(Some(host)) = self.host.get() {
      host.linked_folders_changed();
    }
  }
}

/// This computer, as the agents' owner acts on it.
struct ThisComputer {
  app: AppHandle,
  /// What else follows the agents being turned on or off.
  turned: AgentsTurned,
  /// The account link and the answer `turned` last heard of.
  heard: Mutex<Option<(u64, bool)>>,
}

/// Called when an account decision turned the agents on or off, and with the
/// first decision after the linked account changed.
pub(crate) type AgentsTurned = Box<dyn Fn(&AppHandle, bool) + Send + Sync>;

impl ThisComputer {
  fn control(&self) -> State<'_, DesktopRunnerControl> {
    self.app.state()
  }
}

impl Computer for ThisComputer {
  fn access(&self) -> AgentAccess {
    self.app.state::<FeatureGates>().agent_access()
  }

  fn left_for(&self) -> Option<String> {
    sidecar_host::held_for(&holder_root()?)
  }

  fn start(&self, account: &str) -> StartedRunner {
    let control = self.control();
    let host = control.made_host(&self.app);
    if let Some(host) = &host {
      host.open();
    }
    let (stop, stopped) = watch::channel(false);
    let task = tokio::spawn(serve(
      self.app.clone(),
      account.to_owned(),
      host,
      Arc::clone(&control.journal),
      Arc::clone(&control.state),
      stopped,
    ));
    StartedRunner { stop, task }
  }

  fn end(&self) -> BoxFuture<'_, Shutdown> {
    Box::pin(async {
      let control = self.control();
      // An app that never had agents starts nothing to end them.
      if control.host().is_none()
        && !holder_root().is_some_and(|root| harness_sidecar::has_holders(&root))
      {
        return Shutdown::Ended;
      }
      match control.made_host(&self.app) {
        Some(host) => host.end().await,
        // The folders are there, so the holders' program is not.
        None => Shutdown::Unconfirmed,
      }
    })
  }

  fn telling(&self) -> bool {
    let control = self.control();
    lifecycle::telling(&control.state.borrow(), &control.journal)
  }

  fn decided(&self, on: bool) {
    let Some(generation) = self.app.state::<FeatureGates>().generation() else {
      return;
    };
    let decided = Some((generation, on));
    let last = std::mem::replace(
      &mut *self.heard.lock().unwrap_or_else(PoisonError::into_inner),
      decided,
    );
    if last != decided {
      (self.turned)(&self.app, on);
    }
  }
}

/// One runner for `account`, until it is stopped.
async fn serve(
  app: AppHandle,
  account: String,
  host: Option<SidecarHarnessHost>,
  journal: Arc<SharedJournal>,
  state: Arc<watch::Sender<RunnerState>>,
  stop: watch::Receiver<bool>,
) {
  let Ok(Ok(desktop_id)) =
    tokio::task::spawn_blocking(crate::presence::desktop_id).await
  else {
    tracing::warn!("desktop runner has no installation id");
    return;
  };
  let app_version = app.package_info().version.to_string();
  let (host, reports): (Arc<dyn HarnessHost>, Arc<dyn HarnessReports>) = match host {
    Some(host) => (Arc::new(host.clone()), Arc::new(host)),
    None => (
      Arc::new(UnavailableHarnessHost::new(app_version.clone())),
      Arc::new(NoHarnessReports),
    ),
  };
  let auth: Arc<dyn RunnerAuth> = Arc::new(AccountAuth { app, account });
  let awaited_steps = run_folders_directory().map(|folders| {
    let held = Arc::clone(&journal);
    awaited_steps::AwaitedSteps::new(awaited_steps::AwaitedStepsParts {
      folders,
      sender: Arc::new(awaited_steps::AccountStepSender {
        auth: Arc::clone(&auth),
        desktop_id,
      }),
      holds: Arc::new(move |run_id: &str| held.get(run_id).is_some()),
      random: unit_random,
    })
  });
  let states = state.subscribe();
  let runner = Runner::new(RunnerParts {
    config: RunnerConfig {
      desktop_id,
      app_version,
      timing: client::RunnerTiming::default(),
      random: unit_random,
    },
    auth,
    journals: Arc::new(EncryptedJournals),
    journal,
    host,
    reports,
    state,
    wakes: crate::presence::subscribe_wakes(),
    stop,
  });
  // What runs could not send by their end is sent beside the runner,
  // never in its way, and stops with it.
  tokio::select! {
    () = runner.run() => {}
    () = send_awaited_steps(awaited_steps, states) => {}
  }
}

/// Follow the account decision with the agents on this computer from now on.
/// `turned` hears when a decision turned them on or off.
pub(crate) fn follow_decisions(app: &AppHandle, turned: AgentsTurned) {
  let computer = ThisComputer {
    app: app.clone(),
    turned,
    heard: Mutex::new(None),
  };
  tauri::async_runtime::spawn(async move {
    let app = computer.app.clone();
    let control = app.state::<DesktopRunnerControl>();
    let agents = &control.agents;
    lifecycle::follow(
      &computer,
      agents.orders.subscribe(),
      &agents.phase,
      lifecycle::TOLD_LIMIT,
    )
    .await;
  });
}

/// A decision was installed: the owner reads what it says now.
pub(crate) fn decision_installed(app: &AppHandle) {
  app.state::<DesktopRunnerControl>().agents.decided();
}

/// Emit a payload-free event whenever what the owner or the runner does
/// changes, and say once in a notification that an agent could not be ended:
/// nobody who turned the agents off elsewhere looks at this app's window.
pub(crate) fn watch_state(app: &AppHandle) {
  let control = app.state::<DesktopRunnerControl>();
  let mut phases = control.agents.phase.subscribe();
  let orders = control.agents.orders.subscribe();
  let mut states = control.state.subscribe();
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    loop {
      tokio::select! {
        changed = phases.changed() => {
          if changed.is_err() {
            return;
          }
          // A member who quits is told in a dialog (`quit.rs`).
          if *phases.borrow_and_update() == Phase::NotEnded
            && !orders.borrow().quitting
          {
            not_ended_notice::show(&app);
          }
        }
        changed = states.changed() => if changed.is_err() {
          return;
        },
      }
      if app.emit(STATE_EVENT, ()).is_err() {
        tracing::warn!("desktop runner state event could not be sent");
      }
    }
  });
}

#[tauri::command]
pub(crate) fn desktop_agents_get_phase(
  window: WebviewWindow,
  control: State<'_, DesktopRunnerControl>,
) -> Result<Phase, String> {
  if window.label() != "main" {
    return Err("the agents' state is not available in this window".into());
  }
  Ok(control.agents.phase())
}

/// Sends the steps runs handed over at their end; never returns. Without a
/// data folder there are none.
async fn send_awaited_steps(
  awaited_steps: Option<awaited_steps::AwaitedSteps>,
  states: watch::Receiver<RunnerState>,
) {
  match awaited_steps {
    Some(awaited_steps) => awaited_steps.run(states).await,
    None => std::future::pending().await,
  }
}

/// The account the runner was started for; for any other one the computer
/// links meanwhile it finds none.
struct AccountAuth {
  app: AppHandle,
  account: String,
}

impl RunnerAuth for AccountAuth {
  fn authorize(&self) -> BoxFuture<'_, Result<Option<Authorized>, String>> {
    Box::pin(async move {
      let state = self.app.state::<crate::account::AccountState>();
      let Some(request) = crate::account::request_account(&state).await? else {
        return Ok(None);
      };
      if request.local_data_namespace() != self.account {
        return Ok(None);
      }
      Ok(Some(Authorized {
        api_base_url: request.api_base_url.clone(),
        bearer: zeroize::Zeroizing::new(request.credential.key.clone()),
        device_key: request.device_key.clone(),
        namespace: request.local_data_namespace(),
        lease: Some(Box::new(request)),
      }))
    })
  }

  fn refused(&self) {
    crate::feature_access::refresh_now(
      crate::feature_access::RefreshCause::RunnerRefused,
    );
  }
}

/// One encrypted journal per account, under its own keychain key.
struct EncryptedJournals;

impl JournalOpener for EncryptedJournals {
  fn open(&self, namespace: &str) -> Journal {
    Journal::open(journal_backing(namespace), client::now_ms())
  }
}

fn journal_backing(namespace: &str) -> JournalBacking {
  if local_store::debug_build_is_memory_only(DEBUG_PERSISTENCE_ENV) {
    return JournalBacking::Memory;
  }
  let Some(root) = crate::app_data::system_data_dir() else {
    return JournalBacking::Memory;
  };
  let directory = root
    .join(crate::config::APP_DATA_DIR_NAME)
    .join(JOURNAL_DIRECTORY)
    .join(namespace);
  let data_exists =
    std::fs::read_dir(&directory).is_ok_and(|mut entries| entries.next().is_some());
  match local_store::resolve_key(LocalDataKey::DesktopRunner(namespace), data_exists) {
    StoreKey::Key(key) => JournalBacking::Encrypted { directory, key },
    // Unreadable records stay on disk; the API drops the runs they held.
    StoreKey::MemoryOnly | StoreKey::DeletionOnly => JournalBacking::Memory,
  }
}

/// Where the host keeps its holders and run folders, under the app's data.
const HOLDER_DIRECTORY: &str = "agent-holder";
const RUNS_DIRECTORY: &str = "agent-runs";
/// Where every run on this computer once shared one cache. Each chat has its
/// own beside its folder now; what is left here is removed once no holder of
/// an earlier version, whose runs may still use it, is left.
const RETIRED_PACKAGE_CACHE_DIRECTORY: &str = "agent-package-cache";

/// Where the runs' folders are, with what sits beside each (its checkpoints,
/// its step outputs, its cache); `None` without a data folder.
pub(crate) fn run_folders_directory() -> Option<std::path::PathBuf> {
  crate::app_data::path(crate::app_data::AppDataRoot::AgentRuns)
}

/// The folders on this computer every run writes to, which a skill folder must
/// stay out of. A linked folder is the member's own and listed apart.
pub(crate) fn run_folders_on_this_computer() -> Vec<std::path::PathBuf> {
  crate::app_data::root_dir()
    .map(|data| {
      vec![
        data.join(RUNS_DIRECTORY),
        data.join(RETIRED_PACKAGE_CACHE_DIRECTORY),
      ]
    })
    .unwrap_or_default()
}

/// Where the holders keep their folders.
fn holder_root() -> Option<std::path::PathBuf> {
  crate::app_data::root_dir().map(|data| data.join(HOLDER_DIRECTORY))
}

/// The app's harness host: the bundled sidecar, the managed CLIs and the
/// ChatGPT connection. `None` without a data folder.
fn sidecar_host(
  app: &AppHandle,
  journal: Arc<SharedJournal>,
) -> Option<SidecarHarnessHost> {
  let Some(data) = crate::app_data::root_dir() else {
    tracing::warn!("the harness host has no data directory");
    return None;
  };
  let launch = std::env::current_exe()
    .ok()
    .and_then(|executable| SidecarLaunch::for_app(&executable))?;
  let version = app.package_info().version.to_string();
  Some(SidecarHarnessHost::new(
    HostSettings {
      sidecar: SidecarSettings {
        launch,
        holder_root: data.join(HOLDER_DIRECTORY),
        socket_dir: None,
        sidecar_version: version.clone(),
        app_version: version,
        // Set from the account the runner connects for.
        api_origin: String::new(),
        hello_timeout: Duration::from_secs(10),
        start_timeout: Duration::from_secs(20),
        shutdown_grace: harness_sidecar::SHUTDOWN_GRACE,
        orphan_grace: harness_sidecar::ORPHAN_GRACE,
        backoff: ReconnectBackoff::DEFAULT,
        retired_dirs: vec![data.join(RETIRED_PACKAGE_CACHE_DIRECTORY)],
      },
      workspaces: data.join(RUNS_DIRECTORY),
      unreadable: read_limits::unreadable_paths(&data, dirs::home_dir().as_deref()),
      probe_interval: sidecar_host::PROBE_INTERVAL,
    },
    Arc::new(ManagedHarnesses { app: app.clone() }),
    journal,
  ))
}

fn sign_in_changes() -> &'static tokio::sync::watch::Sender<u64> {
  static CHANGES: std::sync::OnceLock<tokio::sync::watch::Sender<u64>> =
    std::sync::OnceLock::new();
  CHANGES.get_or_init(|| tokio::sync::watch::channel(0).0)
}

/// A harness sign-in, sign-out or credential changed: its report is probed
/// again now rather than at the next periodic probe.
pub(crate) fn harness_sign_in_changed() {
  sign_in_changes().send_modify(|count| *count = count.wrapping_add(1));
}

/// The member's Antigravity CLI of `version` for Settings, with its sign-in
/// as the run probe found it: the last answer, or a probe run now on
/// `refresh` or when the last one did not answer. One answer for Settings
/// and every run.
pub(crate) async fn antigravity_status(
  app: &AppHandle,
  version: String,
  refresh: bool,
) -> member_agents::AntigravityCliStatus {
  let host = app
    .try_state::<DesktopRunnerControl>()
    .and_then(|control| control.host.get().cloned().flatten());
  let report = match host {
    None => None,
    Some(host) => match host.report(Harness::Antigravity) {
      Some(report)
        if !refresh
          && !matches!(
            report,
            crate::runner_protocol::HarnessReport::Unavailable(_)
          ) =>
      {
        Some(report)
      }
      _ => host.probe_now(Harness::Antigravity).await,
    },
  };
  member_agents::antigravity_sign_in(version, report.as_ref())
}

/// The CLIs the installer manages, and Codex on the user's ChatGPT plan when
/// it is connected.
struct ManagedHarnesses {
  app: AppHandle,
}

impl ManagedHarnesses {
  /// The member's own Antigravity CLI, with a stella-owned folder for what
  /// stella keeps about it; its sign-in stays the CLI's own.
  fn member_antigravity(&self) -> Option<InstalledHarness> {
    let (executable, version) = member_agents::antigravity()?;
    let installation = self.app.try_state::<HarnessInstallation>()?;
    let config_dir = installation.member_agent_dir("antigravity").ok()?;
    Some(InstalledHarness {
      version,
      executable,
      config_dir,
      tool_path: Vec::new(),
      lease: Box::new(()),
    })
  }
}

impl LocalHarnesses for ManagedHarnesses {
  fn skill_folders(&self) -> Vec<SkillFolderRef> {
    crate::local_skill_folders::SkillFolders::for_this_computer().for_run()
  }

  fn linked_folder(
    &self,
    id: uuid::Uuid,
  ) -> Result<std::path::PathBuf, crate::local_linked_folders::LinkedFolderRefusal> {
    crate::local_linked_folders::LinkedFolders::for_this_computer().resolve(id)
  }

  fn linked_folder_reports(&self) -> Vec<crate::runner_protocol::LinkedFolderReport> {
    crate::local_linked_folders::LinkedFolders::for_this_computer().reports()
  }

  fn prune_unused(&self, folders: std::path::PathBuf) -> BoxFuture<'_, ()> {
    let installation = self
      .app
      .try_state::<HarnessInstallation>()
      .map(|state| (*state).clone());
    Box::pin(async move {
      let Some(installation) = installation else {
        return;
      };
      installation.prune_unused(folders).await;
    })
  }

  fn on_install_settled(&self, settled: InstallSettled) {
    // A sign-in, sign-out or new credential changes what a probe finds too.
    let mut sign_ins = sign_in_changes().subscribe();
    let signed = Arc::clone(&settled);
    tauri::async_runtime::spawn(async move {
      while sign_ins.changed().await.is_ok() {
        signed();
      }
    });
    let Some(installation) = self.app.try_state::<HarnessInstallation>() else {
      return;
    };
    for harness in ManagedHarness::ALL {
      let mut states = installation.subscribe(harness);
      let settled = Arc::clone(&settled);
      tauri::async_runtime::spawn(async move {
        // A download changes the state with every chunk; only an install
        // that ended changes what a probe finds.
        while states.changed().await.is_ok() {
          let running = states.borrow_and_update().is_running();
          if !running {
            settled();
          }
        }
      });
    }
  }

  fn installed(&self, harness: Harness) -> Option<InstalledHarness> {
    let managed = match harness {
      Harness::Codex => ManagedHarness::Codex,
      Harness::ClaudeCode => ManagedHarness::ClaudeCode,
      Harness::Antigravity => return self.member_antigravity(),
      // Not run by this desktop.
      Harness::Opencode => return None,
    };
    let installation = self.app.try_state::<HarnessInstallation>()?;
    let lease = installation.acquire(managed).ok()?;
    let (_variable, config_dir) = lease.config_env();
    let version = lease.version().to_owned();
    let executable = lease.executable().to_path_buf();
    let config_dir = config_dir.to_path_buf();
    // A run still starts on a computer whose Bun is not installed yet; its
    // commands then find whatever the computer has.
    let bun = installation.acquire_tool(ManagedTool::Bun).ok();
    let tool_path = bun
      .iter()
      .filter_map(|bun| bun.executable().parent().map(std::path::PathBuf::from))
      .collect();
    Some(InstalledHarness {
      version,
      executable,
      config_dir,
      tool_path,
      lease: Box::new((lease, bun)),
    })
  }

  fn credentials(&self, harness: Harness) -> BoxFuture<'_, Option<HarnessCredentials>> {
    Box::pin(async move {
      if harness != Harness::Codex {
        // Claude Code uses its own sign-in in its stella-owned home.
        return None;
      }
      let launch =
        match crate::chatgpt_auth_commands::codex_chatgpt_launch(&self.app).await {
          Ok(launch) => launch,
          // Not connected: Codex runs on its own home's sign-in, if any.
          Err(crate::codex_managed_token_broker::CodexLaunchError::Access(_)) => {
            return None;
          }
          Err(crate::codex_managed_token_broker::CodexLaunchError::Broker) => {
            tracing::warn!("the ChatGPT token broker is unavailable");
            return None;
          }
        };
      let settings = HarnessLaunchSettings {
        config_overrides: launch.config_overrides.clone(),
        environment: launch
          .environment
          .iter()
          .map(|(name, value)| ((*name).to_owned(), value.clone()))
          .collect(),
        removed_environment: launch
          .removed_environment
          .iter()
          .map(|name| (*name).to_owned())
          .collect(),
        client_name: Some(launch.client_name.to_owned()),
        process_grant: true,
      };
      Some(HarnessCredentials {
        settings,
        grant: Some(Arc::new(move |pid| {
          Box::new(launch.authorize(pid)) as Box<dyn Send + Sync>
        })),
      })
    })
  }
}

/// Uniform in `[0, 1)` from the system random source.
#[allow(
  clippy::cast_precision_loss,
  reason = "the top 53 bits fill an f64 mantissa exactly"
)]
fn unit_random() -> f64 {
  use ring::rand::SecureRandom;
  let mut bytes = [0_u8; 8];
  if ring::rand::SystemRandom::new().fill(&mut bytes).is_err() {
    return 0.5;
  }
  (u64::from_le_bytes(bytes) >> 11) as f64 / (1_u64 << 53) as f64
}
