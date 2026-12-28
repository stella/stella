//! The harness sidecar: the compiled `packages/agent-engine` program that runs
//! a local coding-agent CLI behind its adapter. It runs detached from the app
//! as the *holder* of its runs, so an update or a crash of the app never
//! stops a run; the app reconnects and picks up where it stopped. A member
//! who quits is asked first (`desktop_runner/quit.rs`).
//!
//! Each sidecar version has its own folder, `<holder_root>/<version>/`
//! (0700): the secret a connection presents first, the holder's log and, for
//! a bundled build, the copy of the binary it runs from, so an update never
//! replaces a running binary. Its socket sits in a short per-user runtime
//! folder instead (a named pipe on Windows); `endpoint.rs` decides the path
//! and passes it to the holder, which records it in its folder so a later
//! launch finds it whatever its own environment says.
//!
//! One supervisor task owns every connection. It connects to the holder of
//! the bundled version, or starts it detached and connects; it reconnects
//! after a dropped connection and resumes each run after the last message it
//! delivered. A holder that is gone fails its runs as `failed`. Holders of
//! other versions are asked to drain: they finish their runs, take no new
//! ones and exit; their folders are removed once nothing listens there.
//!
//! The holder numbers each run's messages (`seq`, from 1). A run's channel
//! carries them in order, without gaps or repeats, each with its holder
//! `seq`; an output the supervisor makes up itself (a run whose holder is
//! gone ends `failed`) carries none. The holder's `seq` is not the runner's:
//! the harness host relays outputs through the runner, which numbers its
//! own stream, and calls [`HarnessSidecar::ack`] with a holder `seq` once
//! the runner's journal holds that output; only then does the holder drop it.
//!
//! A harness process whose launch asks for a grant is reported on the
//! channel from [`HarnessSidecar::watch_processes`]; the holder uses it only
//! after [`HarnessSidecar::grant_process`].
//!
//! Dropping every handle closes the connections and leaves the runs to the
//! holder: that is what an update's relaunch and a crash do. Only an explicit
//! [`HarnessSidecar::shutdown`] stops the runs and the holder.

mod endpoint;
mod protocol;
#[cfg(all(test, unix))]
#[allow(
  clippy::disallowed_methods,
  reason = "tests construct local file fixtures"
)]
pub(crate) mod tests;

use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use tokio::io::{
  AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
  ReadHalf, WriteHalf,
};
use tokio::sync::{mpsc, oneshot};

pub(crate) use endpoint::EndpointError;
use endpoint::Endpoints;
pub(crate) use protocol::{
  BackgroundTasks, CHECKPOINT_STORE_SUFFIX, DictatedJson, DictationCleanUp,
  DictationFailure, DictationOutcome, DictationWarm, DiffOutcome,
  FolderDiff as SidecarFolderDiff, FolderDiffed as SidecarFolderDiffed,
  FolderRestore as SidecarFolderRestore, HarnessLaunchSettings, HarnessProbe,
  HarnessProcess, HeldRun, ProbeOutcome, RestoreOutcome, STAGED_FILE_PREFIX,
  SidecarCompletionStart, SidecarRunSession, SidecarRunStart, SkillFolderRef,
};
use protocol::{
  DictationRef, HolderSecret, HostHello, HostMessage, MAX_HELD_RUNS, MAX_LINE_BYTES,
  ProbeFailure, ProcessRef, Rejection, ResumePoint, SIDECAR_PROTOCOL, SidecarHello,
  SidecarMessage,
};

use crate::runner_protocol::{
  Ack, ApprovalKind, ApprovalMode, Harness, HarnessModel, HarnessReport,
  HarnessUnavailableReason, JsonObject, LimitedHarness, ReadyHarness, ReasoningEffort,
  RejectReason, RunAnswer, RunApproval, RunInput, RunOutcome, RunRef, RunSessionLost,
  RunSiteGrants, RunTokenRefresh, SessionLossReason, SignedOutHarness,
  SiteGrantsRevision, UnavailableHarness, UnsupportedHarness,
};

const LOG_TARGET: &str = "harness_sidecar";
/// Lost sessions of kept processes held while nothing watches them; the
/// oldest go first. Far more than a holder's kept processes end with a loss
/// before the desktop runner starts watching.
const MAX_HELD_SESSION_LOSSES: usize = 64;

/// What a holder reports about the harness processes finished runs kept, on
/// the channel from [`HarnessSidecar::watch_background`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum KeptReport {
  /// How many tasks a kept process runs in the background now.
  Background(BackgroundTasks),
  /// A kept process could not save its finished run's session, as it said
  /// when it exited.
  SessionLost(RunSessionLost),
}
/// Bound on queued commands; beyond it a command is refused as busy.
const COMMAND_QUEUE: usize = 256;
const LINK_EVENT_QUEUE: usize = 256;
/// What the sidecar is named next to the app executable in a bundle.
const BUNDLED_NAME: &str = "stella-agent-sidecar";
const SECRET_FILE: &str = "holder.secret";
/// The variable a source build reads its version from (`env.ts`).
const VERSION_VARIABLE: &str = "STELLA_SIDECAR_VERSION";
/// How often a holder that is starting is tried until `start_timeout`.
const START_POLL: Duration = Duration::from_millis(25);
/// How long [`HarnessSidecar::shutdown`] waits for the holders to end what they
/// run. A holder asks an agent to stop, ends its background work and closes its
/// input, then sends SIGTERM and SIGKILL to all it started, 5 seconds each. The
/// limit is past the last of them, so only a holder that does not answer
/// reaches it.
pub(crate) const SHUTDOWN_GRACE: Duration = Duration::from_secs(30);
/// How long a holder that ended everything may take to exit.
const EXIT_GRACE: Duration = Duration::from_secs(2);
/// How long what a holder started may outlive it once its process was ended
/// from outside: each agent's watcher sees the holder gone, sends SIGTERM and,
/// 5 seconds later, SIGKILL (`packages/agent-engine/src/harness/process-tree.ts`).
/// On Windows the end of the holder's job is waited for this long at most.
pub(crate) const ORPHAN_GRACE: Duration = Duration::from_secs(7);
/// How long [`HarnessSidecar::shutdown`] takes when a holder does not answer:
/// the wait for its answer and for its exit, then the end of its process with
/// what it leaves behind, and a last look whether it is gone.
pub(crate) const FORCED_SHUTDOWN: Duration = SHUTDOWN_GRACE
  .saturating_add(EXIT_GRACE)
  .saturating_add(ORPHAN_GRACE)
  .saturating_add(EXIT_GRACE);
/// Connection attempts after a drop before a holder that answers but does
/// not let the desktop in counts as gone.
const RECONNECT_ATTEMPTS: u32 = 5;

/// How the holder binary is started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Install {
  /// Run the program where it is: a source build or a test stand-in.
  InPlace,
  /// Copy the program into the version's folder and run the copy.
  PerVersionCopy,
}

/// How the sidecar process is started.
#[derive(Debug, Clone)]
pub(crate) struct SidecarLaunch {
  program: PathBuf,
  args: Vec<OsString>,
  env: Vec<(OsString, OsString)>,
  install: Install,
}

impl SidecarLaunch {
  /// The compiled sidecar Tauri places beside the app executable, run from
  /// a copy in the version's folder.
  pub(crate) fn bundled(app_executable: &Path) -> Option<Self> {
    let program = app_executable
      .parent()?
      .join(format!("{BUNDLED_NAME}{}", std::env::consts::EXE_SUFFIX));
    Some(Self::program(program, Vec::new()).per_version_copy())
  }

  /// The sidecar this app runs: the bundled one, or, for a debug build
  /// without one, the checkout's TypeScript entry through `bun` on `PATH`.
  pub(crate) fn for_app(app_executable: &Path) -> Option<Self> {
    let bundled = Self::bundled(app_executable)?;
    if cfg!(debug_assertions) && !bundled.program.exists() {
      return Some(Self::from_source(PathBuf::from("bun")));
    }
    Some(bundled)
  }

  /// A debug build runs the TypeScript entry with `bun` from the checkout.
  pub(crate) fn from_source(bun: PathBuf) -> Self {
    let entry = Path::new(env!("CARGO_MANIFEST_DIR"))
      .join("../../../packages/agent-engine/src/sidecar/main.ts");
    Self::program(bun, vec![entry.into_os_string()])
  }

  pub(crate) fn program(program: PathBuf, args: Vec<OsString>) -> Self {
    Self {
      program,
      args,
      env: Vec::new(),
      install: Install::InPlace,
    }
  }

  /// Run from a copy in the version's folder instead of in place.
  #[must_use]
  pub(crate) fn per_version_copy(mut self) -> Self {
    self.install = Install::PerVersionCopy;
    self
  }

  #[cfg(all(test, unix))]
  #[must_use]
  pub(crate) fn env(
    mut self,
    name: impl Into<OsString>,
    value: impl Into<OsString>,
  ) -> Self {
    self.env.push((name.into(), value.into()));
    self
  }
}

/// Delays between connection attempts: `initial`, doubling up to `max`.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ReconnectBackoff {
  pub(crate) initial: Duration,
  pub(crate) max: Duration,
}

impl ReconnectBackoff {
  pub(crate) const DEFAULT: Self = Self {
    initial: Duration::from_millis(100),
    max: Duration::from_secs(2),
  };

  fn delay(self, failures: u32) -> Duration {
    self
      .initial
      .saturating_mul(2u32.saturating_pow(failures.min(16)))
      .min(self.max)
  }
}

#[derive(Debug, Clone)]
pub(crate) struct SidecarSettings {
  pub(crate) launch: SidecarLaunch,
  /// `<app data>/agent-holder`; each sidecar version has a folder below it.
  pub(crate) holder_root: PathBuf,
  /// Where holder sockets go; `None` in the app, which uses the user's
  /// runtime folder. Either must be private to the user. Unused on Windows.
  pub(crate) socket_dir: Option<PathBuf>,
  /// The bundled sidecar's version, which names its folder.
  pub(crate) sidecar_version: String,
  pub(crate) app_version: String,
  /// The stella API origin; the sidecar's MCP proxy forwards nowhere else.
  pub(crate) api_origin: String,
  pub(crate) hello_timeout: Duration,
  /// How long a holder this supervisor started may take to listen.
  pub(crate) start_timeout: Duration,
  /// How long `shutdown` waits for the holders to stop their runs.
  pub(crate) shutdown_grace: Duration,
  /// How long what a holder started may outlive its process.
  pub(crate) orphan_grace: Duration,
  pub(crate) backoff: ReconnectBackoff,
  /// Folders only holders of earlier versions may still use, removed once
  /// none of them is left (see [`remove_retired_dirs_when_alone`]).
  pub(crate) retired_dirs: Vec<PathBuf>,
}

/// One thing a run produced, in order; the runner's `RunOutput`.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum SidecarRunOutput {
  /// A TanStack `StreamChunk`.
  Event(JsonObject),
  ApprovalRequest {
    request_id: String,
    kind: ApprovalKind,
    summary: String,
  },
  Finished {
    outcome: RunOutcome,
    harness_session_id: Option<String>,
    harness_boundary: Option<String>,
    harness_session_lost: Option<SessionLossReason>,
  },
}

/// One output on a run's channel and where the holder numbered it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct SidecarDelivery {
  /// The holder's `seq`; `None` for the `failed` end the supervisor makes up
  /// when the holder lost the run, which the holder never held.
  pub(crate) holder_seq: Option<NonZeroU32>,
  pub(crate) output: SidecarRunOutput,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SidecarUnavailable {
  /// The command queue is full.
  Busy,
  /// The supervisor stopped.
  Stopped,
  /// The message exceeds the protocol's line limit. The holder would refuse
  /// it and close the connection, so it is refused before it is queued.
  TooLarge,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ProbeError {
  /// No holder was reachable, or it went away before it answered.
  SidecarDown,
  Unavailable(SidecarUnavailable),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ResumeError {
  /// No reachable holder holds the run.
  UnknownRun,
  /// The run already reports through another channel.
  AlreadyClaimed,
  Unavailable(SidecarUnavailable),
}

type ProbeReply = oneshot::Sender<Result<ProbeOutcome, ProbeError>>;
type RestoreReply = oneshot::Sender<Result<RestoreOutcome, ProbeError>>;
type DiffReply = oneshot::Sender<Result<SidecarFolderDiffed, ProbeError>>;
type DictationReply = oneshot::Sender<Result<DictationOutcome, ProbeError>>;
/// Dropped without a word when no holder is left to say so.
type DictationEnded = oneshot::Sender<()>;

/// One host message, serialized within the line limit, newline included.
/// Commands are encoded before they are queued, so the supervisor only ever
/// writes lines within the limit and a write fails on I/O alone.
#[derive(Clone)]
struct HostLine(Vec<u8>);

impl HostLine {
  fn encode(message: &HostMessage) -> Result<Self, SidecarUnavailable> {
    // Host messages hold strings, numbers and JSON objects only, which
    // always serialize; the error arm is unreachable in practice.
    let mut line = serde_json::to_vec(message)
      .map_err(|_unserializable| SidecarUnavailable::TooLarge)?;
    if line.len() > MAX_LINE_BYTES {
      return Err(SidecarUnavailable::TooLarge);
    }
    line.push(b'\n');
    Ok(Self(line))
  }
}

enum Control {
  StartRun {
    run_id: String,
    harness: Harness,
    line: HostLine,
    outputs: mpsc::UnboundedSender<SidecarDelivery>,
  },
  ResumeRun {
    point: ResumePoint,
    outputs: mpsc::UnboundedSender<SidecarDelivery>,
    reply: oneshot::Sender<Result<(), ResumeError>>,
  },
  HeldRuns(oneshot::Sender<Vec<HeldRun>>),
  IsIdleAndAlone(oneshot::Sender<bool>),
  Probe {
    request_id: String,
    line: HostLine,
    reply: ProbeReply,
  },
  Restore {
    request_id: String,
    line: HostLine,
    reply: RestoreReply,
  },
  Diff {
    request_id: String,
    line: HostLine,
    reply: DiffReply,
  },
  /// Starts the holder when none runs.
  WarmDictation(HostLine),
  /// Nothing to a holder that is not connected, which ended its waiting
  /// process with the connection.
  CoolDictation {
    request_id: String,
    line: HostLine,
    /// `None` when nobody waits for it.
    ended: Option<DictationEnded>,
  },
  /// Goes to the holder that has the dictation, unless it answered already.
  CancelDictation {
    request_id: String,
    line: HostLine,
  },
  CleanUpDictation {
    request_id: String,
    line: HostLine,
    reply: DictationReply,
  },
  Forward {
    run_id: String,
    line: HostLine,
  },
  /// A run's website approvals: kept, newest only, and handed again to a
  /// holder that reconnects.
  SiteGrants {
    run_id: String,
    revision: SiteGrantsRevision,
    line: HostLine,
  },
  Ack(Ack),
  WatchProcesses(mpsc::Sender<HarnessProcess>),
  WatchBackground(mpsc::UnboundedSender<KeptReport>),
  StopBackground(String),
  GrantProcess(String),
  Shutdown(oneshot::Sender<Shutdown>),
}

/// Process reports wait here when the watcher is slow; beyond it they are
/// dropped and the holder's wait for a grant times out.
const PROCESS_QUEUE: usize = 64;

/// A handle to the supervised holder; clones share it.
#[derive(Clone)]
pub(crate) struct HarnessSidecar {
  controls: mpsc::Sender<Control>,
}

impl HarnessSidecar {
  /// Start supervising on the current Tokio runtime. The supervisor first
  /// connects to holders that are already running, so their runs are listed
  /// by [`Self::held_runs`] before any other command is handled.
  pub(crate) fn spawn(settings: SidecarSettings) -> Self {
    let (controls, receiver) = mpsc::channel(COMMAND_QUEUE);
    tokio::spawn(Supervisor::new(settings, receiver).run());
    Self { controls }
  }

  /// One whose supervisor has room for `commands` and takes none of them;
  /// dropping the second value stops it.
  #[cfg(all(test, unix))]
  pub(crate) fn stalled(commands: usize) -> (Self, impl Sized) {
    let (controls, receiver) = mpsc::channel(commands);
    (Self { controls }, receiver)
  }

  /// Every harness process a holder reports for a grant from now on; a
  /// later call replaces the earlier watcher.
  pub(crate) fn watch_processes(
    &self,
  ) -> Result<mpsc::Receiver<HarnessProcess>, SidecarUnavailable> {
    let (reports, receiver) = mpsc::channel(PROCESS_QUEUE);
    self.control(Control::WatchProcesses(reports))?;
    Ok(receiver)
  }

  /// What each kept harness process runs in the background, and each session
  /// one could not save, from now on; a later call replaces the earlier
  /// watcher. Unbounded: the watcher keeps only the latest count of a run, so
  /// a dropped report (a 0 above all) would leave it showing work that ended,
  /// and a dropped loss would let a later turn resume that session.
  pub(crate) fn watch_background(
    &self,
  ) -> Result<mpsc::UnboundedReceiver<KeptReport>, SidecarUnavailable> {
    let (reports, receiver) = mpsc::unbounded_channel();
    self.control(Control::WatchBackground(reports))?;
    Ok(receiver)
  }

  /// The desktop authorized the process reported for this run or probe id.
  pub(crate) fn grant_process(&self, id: &str) -> Result<(), SidecarUnavailable> {
    self.control(Control::GrantProcess(id.to_owned()))
  }

  /// Resolves once [`Self::shutdown`] began or the supervisor is gone.
  pub(crate) async fn stopping(&self) {
    self.controls.closed().await;
  }

  pub(crate) fn is_stopping(&self) -> bool {
    self.controls.is_closed()
  }

  fn control(&self, control: Control) -> Result<(), SidecarUnavailable> {
    self
      .controls
      .try_send(control)
      .map_err(|error| match error {
        mpsc::error::TrySendError::Full(_) => SidecarUnavailable::Busy,
        mpsc::error::TrySendError::Closed(_) => SidecarUnavailable::Stopped,
      })
  }

  /// Hand a run to the holder. Everything it produces arrives on the
  /// returned channel, `seq` 1 first, ending with
  /// [`SidecarRunOutput::Finished`].
  pub(crate) fn start_run(
    &self,
    start: SidecarRunStart,
  ) -> Result<mpsc::UnboundedReceiver<SidecarDelivery>, SidecarUnavailable> {
    let run_id = start.run_id.clone();
    let harness = start.harness;
    let line = HostLine::encode(&HostMessage::RunStart(Box::new(start)))?;
    let (outputs, receiver) = mpsc::unbounded_channel();
    self.control(Control::StartRun {
      run_id,
      harness,
      line,
      outputs,
    })?;
    Ok(receiver)
  }

  /// Start a completion run on a holder; its outputs arrive like a run's.
  pub(crate) fn start_completion(
    &self,
    start: SidecarCompletionStart,
  ) -> Result<mpsc::UnboundedReceiver<SidecarDelivery>, SidecarUnavailable> {
    let run_id = start.run_id.clone();
    let harness = start.harness;
    let line = HostLine::encode(&HostMessage::CompletionStart(Box::new(start)))?;
    let (outputs, receiver) = mpsc::unbounded_channel();
    self.control(Control::StartRun {
      run_id,
      harness,
      line,
      outputs,
    })?;
    Ok(receiver)
  }

  /// Every run the reachable holders hold, running or finished and not yet
  /// acked, with the latest `seq` known for each.
  pub(crate) async fn held_runs(&self) -> Result<Vec<HeldRun>, SidecarUnavailable> {
    let (reply, answer) = oneshot::channel();
    self.control(Control::HeldRuns(reply))?;
    answer
      .await
      .map_err(|_supervisor_gone| SidecarUnavailable::Stopped)
  }

  /// Whether no older holder directory exists, no holder is draining, and no
  /// run, probe, or background task is active. Fails closed on directory errors.
  pub(crate) async fn is_idle_and_alone(&self) -> Result<bool, SidecarUnavailable> {
    let (reply, answer) = oneshot::channel();
    self.control(Control::IsIdleAndAlone(reply))?;
    answer
      .await
      .map_err(|_supervisor_gone| SidecarUnavailable::Stopped)
  }

  /// Report a held run on a new channel, from the message after `after_seq`
  /// on: what a runner does for each run the API resumes after a restart.
  pub(crate) async fn resume_run(
    &self,
    run_id: &str,
    after_seq: u32,
  ) -> Result<mpsc::UnboundedReceiver<SidecarDelivery>, ResumeError> {
    let (outputs, receiver) = mpsc::unbounded_channel();
    let (reply, answer) = oneshot::channel();
    self
      .control(Control::ResumeRun {
        point: ResumePoint {
          run_id: run_id.to_owned(),
          after_seq,
        },
        outputs,
        reply,
      })
      .map_err(ResumeError::Unavailable)?;
    answer.await.map_err(|_supervisor_gone| {
      ResumeError::Unavailable(SidecarUnavailable::Stopped)
    })??;
    Ok(receiver)
  }

  /// The API stored the run's messages up to `seq`; the holder drops them.
  pub(crate) fn ack(
    &self,
    run_id: &str,
    seq: NonZeroU32,
  ) -> Result<(), SidecarUnavailable> {
    self.control(Control::Ack(Ack {
      run_id: run_id.to_owned(),
      seq,
    }))
  }

  pub(crate) fn approval(
    &self,
    approval: RunApproval,
  ) -> Result<(), SidecarUnavailable> {
    self.forward(approval.run_id.clone(), &HostMessage::RunApproval(approval))
  }

  /// A user message for the run's running turn; the run's stream says
  /// whether its harness took it.
  pub(crate) fn input(&self, input: RunInput) -> Result<(), SidecarUnavailable> {
    self.forward(input.run_id.clone(), &HostMessage::RunInput(input))
  }

  /// Answers to a blocking question the run asked.
  pub(crate) fn answer(&self, answer: RunAnswer) -> Result<(), SidecarUnavailable> {
    self.forward(answer.run_id.clone(), &HostMessage::RunAnswer(answer))
  }

  /// The member's website approvals as they stand now.
  pub(crate) fn site_grants(
    &self,
    grants: RunSiteGrants,
  ) -> Result<(), SidecarUnavailable> {
    let run_id = grants.run_id.clone();
    let revision = grants.revision;
    let line = HostLine::encode(&HostMessage::RunSiteGrants(grants))?;
    self.control(Control::SiteGrants {
      run_id,
      revision,
      line,
    })
  }

  pub(crate) fn interrupt(&self, run_id: &str) -> Result<(), SidecarUnavailable> {
    self.forward(
      run_id.to_owned(),
      &HostMessage::RunInterrupt(RunRef {
        run_id: run_id.to_owned(),
      }),
    )
  }

  pub(crate) fn cancel(&self, run_id: &str) -> Result<(), SidecarUnavailable> {
    self.forward(
      run_id.to_owned(),
      &HostMessage::RunCancel(RunRef {
        run_id: run_id.to_owned(),
      }),
    )
  }

  /// A newer MCP token for the run; the sidecar's proxy uses it next.
  pub(crate) fn token(
    &self,
    refresh: RunTokenRefresh,
  ) -> Result<(), SidecarUnavailable> {
    self.forward(refresh.run_id.clone(), &HostMessage::RunToken(refresh))
  }

  fn forward(
    &self,
    run_id: String,
    message: &HostMessage,
  ) -> Result<(), SidecarUnavailable> {
    let line = HostLine::encode(message)?;
    self.control(Control::Forward { run_id, line })
  }

  /// End what `run_id`'s completed turn left running in the background; the
  /// watcher hears its count of 0 once the work is gone.
  pub(crate) fn stop_background(
    &self,
    run_id: String,
  ) -> Result<(), SidecarUnavailable> {
    self.control(Control::StopBackground(run_id))
  }

  /// Put a run folder back as the checkpoint of `restore.run_id` saved it.
  /// The caller makes sure no run uses the folder meanwhile.
  pub(crate) async fn restore_folder(
    &self,
    restore: SidecarFolderRestore,
  ) -> Result<RestoreOutcome, ProbeError> {
    let request_id = restore.request_id.clone();
    let line = HostLine::encode(&HostMessage::FolderRestore(restore))
      .map_err(ProbeError::Unavailable)?;
    let (reply, answer) = oneshot::channel();
    self
      .control(Control::Restore {
        request_id,
        line,
        reply,
      })
      .map_err(ProbeError::Unavailable)?;
    answer.await.map_err(|_supervisor_gone| {
      ProbeError::Unavailable(SidecarUnavailable::Stopped)
    })?
  }

  /// Count how many files in a run folder differ from `diff.run_id`'s checkpoint.
  /// Count only: no file names, paths, or sizes.
  pub(crate) async fn diff_folder(
    &self,
    diff: SidecarFolderDiff,
  ) -> Result<SidecarFolderDiffed, ProbeError> {
    let request_id = diff.request_id.clone();
    let line = HostLine::encode(&HostMessage::FolderDiff(diff))
      .map_err(ProbeError::Unavailable)?;
    let (reply, answer) = oneshot::channel();
    self
      .control(Control::Diff {
        request_id,
        line,
        reply,
      })
      .map_err(ProbeError::Unavailable)?;
    answer.await.map_err(|_supervisor_gone| {
      ProbeError::Unavailable(SidecarUnavailable::Stopped)
    })?
  }

  /// Have Claude Code waiting for the next dictation's cleanup.
  pub(crate) fn warm_dictation(
    &self,
    warm: DictationWarm,
  ) -> Result<(), SidecarUnavailable> {
    let line = HostLine::encode(&HostMessage::DictationWarm(warm))?;
    self.control(Control::WarmDictation(line))
  }

  /// End the Claude Code that waits for a dictation. `ended` hears once it has
  /// exited, and is dropped when no holder is left to say so.
  pub(crate) fn cool_dictation(
    &self,
    ended: Option<oneshot::Sender<()>>,
  ) -> Result<(), SidecarUnavailable> {
    let request_id = uuid::Uuid::new_v4().to_string();
    let line = HostLine::encode(&HostMessage::DictationCool(DictationRef {
      request_id: request_id.clone(),
    }))?;
    self.control(Control::CoolDictation {
      request_id,
      line,
      ended,
    })
  }

  /// Clean up one dictation of `owner` in the Claude Code that waits for
  /// them. Dropping the future ends that process: its answer is not wanted
  /// any more.
  pub(crate) async fn clean_up_dictation(
    &self,
    owner: String,
    request: DictatedJson,
  ) -> Result<DictationOutcome, ProbeError> {
    let request_id = uuid::Uuid::new_v4().to_string();
    let line = HostLine::encode(&HostMessage::DictationCleanUp(DictationCleanUp {
      request_id: request_id.clone(),
      owner,
      request,
    }))
    .map_err(ProbeError::Unavailable)?;
    let (reply, answer) = oneshot::channel();
    self
      .control(Control::CleanUpDictation {
        request_id: request_id.clone(),
        line,
        reply,
      })
      .map_err(ProbeError::Unavailable)?;
    let mut cancel = CancelDictation {
      sidecar: self,
      request_id: Some(request_id),
    };
    let answered = answer.await;
    cancel.request_id = None;
    answered.map_err(|_supervisor_gone| {
      ProbeError::Unavailable(SidecarUnavailable::Stopped)
    })?
  }

  /// The harness's version, account state and models, without a prompt.
  pub(crate) async fn probe(
    &self,
    probe: HarnessProbe,
  ) -> Result<ProbeOutcome, ProbeError> {
    let request_id = probe.request_id.clone();
    let line = HostLine::encode(&HostMessage::HarnessProbe(probe))
      .map_err(ProbeError::Unavailable)?;
    let (reply, answer) = oneshot::channel();
    self
      .control(Control::Probe {
        request_id,
        line,
        reply,
      })
      .map_err(ProbeError::Unavailable)?;
    answer.await.map_err(|_supervisor_gone| {
      ProbeError::Unavailable(SidecarUnavailable::Stopped)
    })?
  }

  /// End every run and everything a run left at work, let every holder exit,
  /// and stop supervising. Holders of other versions, and ones an earlier app
  /// left, end too. An app that relaunches for an update does not call this:
  /// runs keep going in the holder.
  pub(crate) async fn shutdown(&self) -> Shutdown {
    let (done, stopped) = oneshot::channel();
    if self.controls.send(Control::Shutdown(done)).await.is_err() {
      return Shutdown::Unconfirmed;
    }
    stopped.await.unwrap_or(Shutdown::Unconfirmed)
  }
}

/// What [`HarnessSidecar::shutdown`] found once it was done.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[must_use = "a holder that did not end may still run an agent"]
pub(crate) enum Shutdown {
  /// No holder is left. One that exited had ended what it started. Where its
  /// process had to be ended, its job is gone with it on Windows; on Unix the
  /// watchers of its agents had the time to end them, which nobody checks.
  Ended,
  /// A holder is still there, or nobody could say.
  Unconfirmed,
}

/// Ends a dictation's cleanup nobody waits for any more.
struct CancelDictation<'a> {
  sidecar: &'a HarnessSidecar,
  request_id: Option<String>,
}

impl Drop for CancelDictation<'_> {
  fn drop(&mut self) {
    let Some(request_id) = self.request_id.take() else {
      return;
    };
    let sent = HostLine::encode(&HostMessage::DictationCancel(DictationRef {
      request_id: request_id.clone(),
    }))
    .and_then(|line| {
      self
        .sidecar
        .control(Control::CancelDictation { request_id, line })
    });
    if let Err(error) = sent {
      // The holder ends it at its own time limit.
      tracing::warn!(target: LOG_TARGET, ?error, "a dictation's cleanup was not cancelled");
    }
  }
}

/// The runner's report for a probed harness. A ready harness with no model
/// it can offer is reported as unsupported at that version. A probe that
/// failed is unsupported only when the sidecar has no adapter for the
/// harness; a harness that did not start, stopped answering or answered in a
/// way the sidecar cannot read is unavailable, since nothing says another
/// version or another try would not run.
pub(crate) fn harness_report(
  harness: Harness,
  outcome: &ProbeOutcome,
) -> HarnessReport {
  match outcome {
    ProbeOutcome::Ready {
      version,
      capabilities,
      approval_modes,
      models,
    } => {
      let mut seen = std::collections::HashSet::new();
      let models: Vec<HarnessModel> = models
        .iter()
        .filter(|model| seen.insert(model.id.clone()))
        .map(|model| HarnessModel {
          id: model.id.clone(),
          label: model.label.clone(),
          is_default: model.is_default,
          // Each effort once, in the contract's order.
          reasoning_efforts: ReasoningEffort::ALL
            .iter()
            .copied()
            .filter(|effort| model.reasoning_efforts.contains(effort))
            .collect(),
        })
        .collect();
      if models.is_empty() {
        return HarnessReport::Unsupported(UnsupportedHarness {
          id: harness,
          version: Some(version.clone()),
        });
      }
      let mut listed = std::collections::HashSet::new();
      let capabilities = capabilities
        .iter()
        .copied()
        .filter(|capability| listed.insert(capability.wire_name()))
        .collect();
      // Each mode once, in the contract's order; `Ask` is always offered.
      let approval_modes = ApprovalMode::ALL
        .iter()
        .copied()
        .filter(|mode| *mode == ApprovalMode::Ask || approval_modes.contains(mode))
        .collect();
      HarnessReport::Ready(ReadyHarness {
        id: harness,
        version: version.clone(),
        capabilities,
        approval_modes,
        models,
      })
    }
    ProbeOutcome::NeedsLogin { version } => {
      HarnessReport::NeedsLogin(SignedOutHarness {
        id: harness,
        version: version.clone(),
      })
    }
    ProbeOutcome::LimitUntil { version, resets_at } => {
      HarnessReport::LimitUntil(LimitedHarness {
        id: harness,
        version: version.clone(),
        resets_at: resets_at.clone(),
      })
    }
    // The runner report carries the refused version only.
    ProbeOutcome::Unsupported { version, .. } => {
      HarnessReport::Unsupported(UnsupportedHarness {
        id: harness,
        version: Some(version.clone()),
      })
    }
    ProbeOutcome::Failed { reason, .. } => match reason {
      ProbeFailure::Unsupported => HarnessReport::Unsupported(UnsupportedHarness {
        id: harness,
        version: None,
      }),
      ProbeFailure::HarnessUnavailable => {
        HarnessReport::Unavailable(UnavailableHarness {
          id: harness,
          reason: HarnessUnavailableReason::HarnessFailed,
        })
      }
      ProbeFailure::ProtocolViolation => {
        HarnessReport::Unavailable(UnavailableHarness {
          id: harness,
          reason: HarnessUnavailableReason::UnexpectedAnswer,
        })
      }
    },
  }
}

impl SidecarUnavailable {
  /// Why a `run.start` the holder could not take is refused. Only a run
  /// beyond the line limit is too large; a full queue or a stopped
  /// supervisor is this desktop's own capacity, which a later run may find
  /// again.
  pub(crate) const fn reject_reason(self) -> RejectReason {
    match self {
      Self::Busy | Self::Stopped => RejectReason::AtCapacity,
      Self::TooLarge => RejectReason::RunTooLarge,
    }
  }
}

trait HolderStream: AsyncRead + AsyncWrite + Send + Sync + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Sync + Unpin> HolderStream for T {}
type Stream = Box<dyn HolderStream>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OpenError {
  /// Nothing listens: no holder runs for the folder.
  Gone,
  /// A holder answers but the connection failed or was refused.
  Failed,
  /// The holder speaks another protocol.
  Incompatible,
  /// No endpoint can be used: see [`EndpointError`].
  NoEndpoint,
}

#[cfg(unix)]
async fn connect(endpoint: &OsStr) -> Result<Stream, OpenError> {
  match tokio::net::UnixStream::connect(Path::new(endpoint)).await {
    Ok(stream) => Ok(Box::new(stream)),
    Err(error)
      if matches!(
        error.kind(),
        std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
      ) =>
    {
      Err(OpenError::Gone)
    }
    Err(_other) => Err(OpenError::Failed),
  }
}

#[cfg(windows)]
fn connect(endpoint: &OsStr) -> std::future::Ready<Result<Stream, OpenError>> {
  use tokio::net::windows::named_pipe::ClientOptions;
  let opened: Result<Stream, OpenError> = match ClientOptions::new().open(endpoint) {
    Ok(pipe) => Ok(Box::new(pipe)),
    Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(OpenError::Gone),
    // Busy (ERROR_PIPE_BUSY) and the like: a holder is there.
    Err(_other) => Err(OpenError::Failed),
  };
  std::future::ready(opened)
}

fn read_secret(dir: &Path) -> Option<HolderSecret> {
  std::fs::read_to_string(dir.join(SECRET_FILE))
    .ok()
    .and_then(|text| HolderSecret::parse(&text))
}

/// Create the folder for the user alone, or refuse one others can reach.
fn private_dir(dir: &Path) -> std::io::Result<()> {
  // An existing folder is checked as found: creating it privately must not
  // quietly tighten one someone else opened.
  #[cfg(unix)]
  if let Ok(metadata) = std::fs::symlink_metadata(dir) {
    use std::os::unix::fs::PermissionsExt;
    if !metadata.is_dir() || metadata.permissions().mode() & 0o077 != 0 {
      return Err(std::io::Error::new(
        std::io::ErrorKind::PermissionDenied,
        "the holder folder is open to other users",
      ));
    }
  }
  crate::local_store::create_private_dir(dir)
}

/// The program to start: in place, or a copy/APFS clone in the version's folder.
/// An existing copy is reused when its metadata stamp matches (avoiding a full
/// binary read on every launch) or when its bytes equal the bundled program's,
/// so a rebuild under the same version never starts a stale one. The copy is
/// written beside the target and renamed over it, so a holder never starts from
/// a half-written file.
fn installed_program(launch: &SidecarLaunch, dir: &Path) -> std::io::Result<PathBuf> {
  if launch.install == Install::InPlace {
    return Ok(launch.program.clone());
  }
  remove_stale_program_temps(dir);
  let target = dir.join(format!("{BUNDLED_NAME}{}", std::env::consts::EXE_SUFFIX));
  let stamp_path = dir.join(format!(".{BUNDLED_NAME}.stamp"));
  if stamp_matches(&launch.program, &target, &stamp_path) {
    return Ok(target);
  }
  if same_bytes(&launch.program, &target)? {
    write_program_stamp(&launch.program, &target, &stamp_path);
    return Ok(target);
  }
  let temporary = dir.join(format!(".{BUNDLED_NAME}.{}.tmp", uuid::Uuid::new_v4()));
  let copied = (|| -> std::io::Result<()> {
    clone_or_copy_bytes(&launch.program, &temporary)?;
    #[allow(
      clippy::disallowed_methods,
      reason = "local_store created the copy executable and private; its rename \
                would reset the copy to a data file's mode"
    )]
    std::fs::rename(&temporary, &target)?;
    Ok(())
  })();
  if copied.is_err() {
    let _removed = std::fs::remove_file(&temporary);
  } else {
    write_program_stamp(&launch.program, &target, &stamp_path);
  }
  copied.map(|()| target)
}

fn remove_stale_program_temps(dir: &Path) {
  let prefix = format!(".{BUNDLED_NAME}.");
  let Ok(entries) = std::fs::read_dir(dir) else {
    return;
  };
  for entry in entries.filter_map(Result::ok) {
    let name = entry.file_name();
    let Some(name) = name.to_str() else {
      continue;
    };
    if name.starts_with(&prefix) && name.ends_with(".tmp") {
      let _removed = std::fs::remove_file(entry.path());
    }
  }
}

fn file_stamp(path: &Path) -> Option<(u64, u128)> {
  let metadata = std::fs::metadata(path).ok()?;
  if !metadata.is_file() {
    return None;
  }
  let modified = metadata
    .modified()
    .ok()?
    .duration_since(std::time::UNIX_EPOCH)
    .ok()?
    .as_nanos();
  Some((metadata.len(), modified))
}

fn format_program_stamp(source: &Path, target: &Path) -> Option<String> {
  let (src_len, src_mtime) = file_stamp(source)?;
  let (dst_len, dst_mtime) = file_stamp(target)?;
  Some(format!("{src_len}:{src_mtime}:{dst_len}:{dst_mtime}"))
}

fn stamp_matches(source: &Path, target: &Path, stamp_path: &Path) -> bool {
  let Some(expected) = format_program_stamp(source, target) else {
    return false;
  };
  std::fs::read_to_string(stamp_path).is_ok_and(|recorded| recorded == expected)
}

fn write_program_stamp(source: &Path, target: &Path, stamp_path: &Path) {
  if let Some(stamp) = format_program_stamp(source, target) {
    let _written =
      crate::local_store::write_private_atomic(stamp_path, stamp.as_bytes());
  }
}

/// On macOS APFS, clones the bundled binary with zero extra physical disk
/// blocks, then enforces 0o700 and strips any quarantine xattr. Falls back to a
/// plain byte copy on cross-volume/non-APFS errors or other platforms.
fn clone_or_copy_bytes(source: &Path, target: &Path) -> std::io::Result<()> {
  #[cfg(target_os = "macos")]
  {
    if try_clonefile_private(source, target).is_ok() {
      return Ok(());
    }
    let _removed = std::fs::remove_file(target);
  }
  copy_bytes(source, target)
}

#[cfg(target_os = "macos")]
fn try_clonefile_private(source: &Path, target: &Path) -> std::io::Result<()> {
  use rustix::fs::{Mode, OFlags};

  let status = std::process::Command::new("/bin/cp") // kit-allow: invokes macOS APFS clonefile via /bin/cp -c without unsafe FFI
    .arg("-c")
    .arg("--")
    .arg(source)
    .arg(target)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null())
    .status()?;
  if !status.success() {
    return Err(std::io::Error::other("APFS clone did not succeed"));
  }
  #[allow(
    clippy::disallowed_methods,
    reason = "cp -c created the temporary clone; opening with NOFOLLOW enforces 0o700"
  )]
  let fd = rustix::fs::open(
    target,
    OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
    Mode::empty(),
  )
  .map_err(std::io::Error::from)?;
  #[allow(
    clippy::disallowed_methods,
    reason = "clone inherits source permissions; fchmod enforces user-only 0o700"
  )]
  rustix::fs::fchmod(&fd, Mode::from_raw_mode(0o700)).map_err(std::io::Error::from)?;
  rustix::fs::fsync(&fd).map_err(std::io::Error::from)?;
  Ok(())
}

/// Whether `copy` exists with exactly the bytes of `source`.
fn same_bytes(source: &Path, copy: &Path) -> std::io::Result<bool> {
  use std::io::Read as _;
  const CHUNK: usize = 64 * 1024;
  let Ok(mut existing) = std::fs::File::open(copy) else {
    return Ok(false);
  };
  let mut original = std::fs::File::open(source)?;
  if existing.metadata()?.len() != original.metadata()?.len() {
    return Ok(false);
  }
  let mut left = vec![0_u8; CHUNK];
  let mut right = vec![0_u8; CHUNK];
  loop {
    let read = original.read(&mut left)?;
    if read == 0 {
      return Ok(true);
    }
    let found = &mut right[..read];
    if existing.read_exact(found).is_err() || *found != left[..read] {
      return Ok(false);
    }
  }
}

/// A plain byte copy, executable by the user alone; a signature embedded in
/// the binary travels with it.
fn copy_bytes(source: &Path, target: &Path) -> std::io::Result<()> {
  let mut source = std::fs::File::open(source)?;
  let mut copy = crate::local_store::create_harness_file(target, true)?;
  std::io::copy(&mut source, &mut copy)?;
  copy.sync_all()
}

/// Start the holder detached: its own process group (Unix) or a detached
/// process outside the app's job (Windows), stdio closed, never killed when
/// the supervisor or the app goes away. Tokio reaps it if it exits first.
fn spawn_holder(
  launch: &SidecarLaunch,
  program: &Path,
  dir: &Path,
  endpoint: &OsStr,
  version: &str,
) -> std::io::Result<()> {
  let mut command = tokio::process::Command::new(program); // kit-allow: spawns the detached holder process
  command
    .args(&launch.args)
    .arg("--dir")
    .arg(dir)
    .arg("--endpoint")
    .arg(endpoint)
    .envs(launch.env.iter().map(|(name, value)| (name, value)))
    .env(VERSION_VARIABLE, version)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null());
  #[cfg(unix)]
  command.process_group(0);
  #[cfg(windows)]
  {
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    const ERROR_ACCESS_DENIED: i32 = 5;
    command.creation_flags(
      DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB,
    );
    let holder = match command.spawn() {
      // The app's job forbids breaking away; the holder then stays in it.
      Err(error) if error.raw_os_error() == Some(ERROR_ACCESS_DENIED) => {
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
        command.spawn()
      }
      spawned => spawned,
    }?;
    // Nothing reached the holder yet, so it started nothing: whatever it
    // starts from here on is in its job (`end_listener`).
    let contained = holder
      .id()
      .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::NotFound))
      .and_then(|pid| stella_desktop_macos::contain_process(&job_name(endpoint), pid));
    if let Err(error) = contained {
      tracing::error!(target: LOG_TARGET, kind = ?error.kind(), "a harness holder has no job of its own");
    }
    Ok(())
  }
  #[cfg(unix)]
  {
    command.spawn().map(drop)
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LinkRole {
  /// The bundled version's holder: new runs and probes go here.
  Current,
  /// An older version's holder, asked to drain.
  Draining,
}

/// A connection to one holder; dropping it closes the connection.
struct Link {
  id: u64,
  role: LinkRole,
  writer: WriteHalf<Stream>,
  reader: tokio::task::AbortHandle,
}

impl Drop for Link {
  fn drop(&mut self) {
    self.reader.abort();
  }
}

struct Opened {
  hello: SidecarHello,
  reader: BufReader<ReadHalf<Stream>>,
  writer: WriteHalf<Stream>,
}

enum LineError {
  TooLarge,
  Invalid(serde_json::error::Category),
}

enum LinkEvent {
  Message(SidecarMessage),
  Broken(LineError),
  Closed,
}

struct Event {
  dir: PathBuf,
  link: u64,
  event: LinkEvent,
}

/// Who receives a run's outputs.
struct Claim {
  /// `None` once the run's last output was delivered.
  outputs: Option<mpsc::UnboundedSender<SidecarDelivery>>,
  /// The last `seq` delivered on the channel.
  delivered: u32,
}

struct Run {
  /// The folder of the holder that holds the run.
  holder: PathBuf,
  harness: Harness,
  /// The latest `seq` this supervisor knows of.
  last_seq: u32,
  /// The `seq` of the run's last message, once it arrived.
  finished: Option<NonZeroU32>,
  /// `None` for a run a holder listed that no caller resumed yet.
  claim: Option<Claim>,
}

/// The newest website approval set of a run, as its holder is sent it.
struct KeptSiteGrants {
  revision: SiteGrantsRevision,
  line: HostLine,
}

/// A folder restore sent to a holder and not answered yet.
struct PendingRestore {
  holder: PathBuf,
  /// Sent again as it was on a new connection to the holder.
  line: HostLine,
  reply: RestoreReply,
}

struct Supervisor {
  settings: SidecarSettings,
  /// Where holders listen; an error leaves every holder unreachable.
  endpoints: Result<Endpoints, EndpointError>,
  controls: mpsc::Receiver<Control>,
  link_events: mpsc::Sender<Event>,
  events: mpsc::Receiver<Event>,
  links: HashMap<PathBuf, Link>,
  next_link: u64,
  runs: HashMap<String, Run>,
  probes: HashMap<String, (PathBuf, ProbeReply)>,
  /// Folder restores waiting for their holder's answer. One outlives a dropped
  /// connection: the holder may still be writing the folder, so it is asked
  /// again on the next connection and fails only once the holder is gone.
  restores: HashMap<String, PendingRestore>,
  /// Count-only folder diffs waiting for their holder's answer.
  diffs: HashMap<String, (PathBuf, DiffReply)>,
  /// Dictations being cleaned up, with the holder each was sent to.
  dictations: HashMap<String, (PathBuf, DictationReply)>,
  /// Who waits for the waiting Claude Code to have exited, with the holder
  /// that ends it.
  dictations_ending: HashMap<String, (PathBuf, DictationEnded)>,
  /// The newest website approval set of each run, by run id: a write to its
  /// holder may be lost with the connection, and a run that goes on after a
  /// reconnect must still have it.
  site_grants: HashMap<String, KeptSiteGrants>,
  /// Where reported harness processes go.
  processes: Option<mpsc::Sender<HarnessProcess>>,
  /// Where background task counts and lost sessions of kept processes go.
  background: Option<mpsc::UnboundedSender<KeptReport>>,
  /// Lost sessions of kept processes reported while nothing watched, in the
  /// order they came; the next watcher hears them.
  session_losses: Vec<RunSessionLost>,
  /// Each count above 0 and the holder it came from, by run id: a watcher
  /// that comes later hears them, and a holder that is lost takes its kept
  /// processes with it.
  background_counts: HashMap<String, (PathBuf, u32)>,
}

impl Supervisor {
  fn new(settings: SidecarSettings, controls: mpsc::Receiver<Control>) -> Self {
    let (link_events, events) = mpsc::channel(LINK_EVENT_QUEUE);
    let endpoints =
      Endpoints::resolve(&settings.holder_root, settings.socket_dir.as_deref());
    if let Err(error) = &endpoints {
      tracing::error!(target: LOG_TARGET, ?error, "no usable harness holder endpoint");
    }
    Self {
      settings,
      endpoints,
      controls,
      link_events,
      events,
      links: HashMap::new(),
      next_link: 0,
      runs: HashMap::new(),
      probes: HashMap::new(),
      restores: HashMap::new(),
      diffs: HashMap::new(),
      dictations: HashMap::new(),
      dictations_ending: HashMap::new(),
      site_grants: HashMap::new(),
      processes: None,
      background: None,
      background_counts: HashMap::new(),
      session_losses: Vec::new(),
    }
  }

  async fn run(mut self) {
    self.discover().await;
    loop {
      tokio::select! {
        control = self.controls.recv() => match control {
          // Every handle is gone: the app is going. The connections close
          // with the supervisor and the holders keep what is still at work.
          None => return,
          Some(Control::Shutdown(done)) => {
            let shutdown = self.stop_holders().await;
            let _delivered = done.send(shutdown);
            return;
          }
          Some(Control::StartRun { run_id, harness, line, outputs }) => {
            self.start_run(run_id, harness, &line, outputs).await;
          }
          Some(Control::ResumeRun { point, outputs, reply }) => {
            self.resume_run(point, outputs, reply).await;
          }
          Some(Control::HeldRuns(reply)) => {
            let _delivered = reply.send(self.held_runs());
          }
          Some(Control::IsIdleAndAlone(reply)) => {
            let _delivered = reply.send(self.is_idle_and_alone());
          }
          Some(Control::Probe { request_id, line, reply }) => {
            self.probe(request_id, &line, reply).await;
          }
          Some(Control::Restore { request_id, line, reply }) => {
            self.restore(request_id, line, reply).await;
          }
          Some(Control::Diff { request_id, line, reply }) => {
            self.diff(request_id, &line, reply).await;
          }
          Some(Control::WarmDictation(line)) => {
            if let Some(dir) = self.current().await {
              self.write_line(&dir, &line).await;
            }
          }
          Some(Control::CoolDictation { request_id, line, ended }) => {
            self.cool_dictation(request_id, &line, ended).await;
          }
          Some(Control::CancelDictation { request_id, line }) => {
            self.cancel_dictation(&request_id, &line).await;
          }
          Some(Control::CleanUpDictation { request_id, line, reply }) => {
            self.clean_up_dictation(request_id, &line, reply).await;
          }
          Some(Control::Forward { run_id, line }) => {
            self.forward(&run_id, &line).await;
          }
          Some(Control::SiteGrants { run_id, revision, line }) => {
            self.site_grants(run_id, revision, line).await;
          }
          Some(Control::Ack(ack)) => self.ack(ack).await,
          Some(Control::WatchProcesses(reports)) => self.processes = Some(reports),
          Some(Control::WatchBackground(reports)) => self.watch_background(reports),
          Some(Control::StopBackground(run_id)) => self.stop_background(run_id).await,
          Some(Control::GrantProcess(id)) => self.grant_process(id).await,
        },
        Some(event) = self.events.recv() => self.event(event).await,
      }
    }
  }

  /// The endpoint the holder of `dir` recorded, if it passes the checks.
  fn recorded_endpoint(&self, dir: &Path) -> Option<OsString> {
    self.endpoints.as_ref().ok()?.recorded(dir)
  }

  /// A fresh endpoint for the holder of `dir`: where a new one listens.
  fn fresh_endpoint(&self, dir: &Path) -> Result<OsString, OpenError> {
    self
      .endpoints
      .as_ref()
      .map_err(|_unresolved| OpenError::NoEndpoint)?
      .fresh(dir)
      .map_err(|error| {
        tracing::error!(target: LOG_TARGET, ?error, "a harness holder endpoint cannot be used");
        OpenError::NoEndpoint
      })
  }

  fn current_dir(&self) -> PathBuf {
    self
      .settings
      .holder_root
      .join(&self.settings.sidecar_version)
  }

  /// Connect to the holders already running: the bundled version's, whose
  /// runs this app may resume, and older ones, which are asked to drain.
  /// A folder nothing listens in is an old holder's leftover and removed.
  async fn discover(&mut self) {
    let current = self.current_dir();
    if let Ok(opened) = self.open(&current).await {
      self.attach(current.clone(), opened, LinkRole::Current);
    }
    let Ok(entries) = std::fs::read_dir(&self.settings.holder_root) else {
      self.remove_retired_dirs();
      return;
    };
    for entry in entries.flatten() {
      let dir = entry.path();
      if dir == current || !dir.is_dir() {
        continue;
      }
      match self.open(&dir).await {
        Ok(opened) => {
          tracing::info!(
            target: LOG_TARGET,
            sidecar_version = %opened.hello.sidecar_version,
            "draining an older harness holder"
          );
          self.attach(dir.clone(), opened, LinkRole::Draining);
          self.write(&dir, &HostMessage::Drain).await;
        }
        Err(OpenError::Gone) => remove_holder_dir(&dir),
        // A holder this app cannot speak to exits once it is idle.
        Err(OpenError::Failed | OpenError::Incompatible | OpenError::NoEndpoint) => {}
      }
    }
    self.remove_retired_dirs();
  }

  /// Remove the retired folders once no older holder is left to use them.
  fn remove_retired_dirs(&self) {
    remove_retired_dirs_when_alone(
      &self.settings.holder_root,
      &self.current_dir(),
      &self.settings.retired_dirs,
    );
  }

  fn is_idle_and_alone(&self) -> bool {
    if !self.runs.is_empty()
      || !self.probes.is_empty()
      || !self.background_counts.is_empty()
      || self
        .links
        .values()
        .any(|link| link.role == LinkRole::Draining)
    {
      return false;
    }
    let current = self.current_dir();
    match std::fs::read_dir(&self.settings.holder_root) {
      Ok(entries) => !entries.flatten().any(|entry| {
        let dir = entry.path();
        dir != current && dir.is_dir()
      }),
      Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
  }

  /// Where each run this supervisor delivers on `dir` stopped.
  fn resume_points(&self, dir: &Path) -> Vec<ResumePoint> {
    self
      .runs
      .iter()
      .filter_map(|(run_id, run)| {
        let claim = run.claim.as_ref()?;
        (run.holder == dir && claim.outputs.is_some()).then(|| ResumePoint {
          run_id: run_id.clone(),
          after_seq: claim.delivered,
        })
      })
      .take(MAX_HELD_RUNS)
      .collect()
  }

  /// Reach the holder of `dir`: at the endpoint it recorded first, so a
  /// launch whose environment names another runtime folder still finds it,
  /// then at a fresh one. A recorded endpoint nothing listens on is stale
  /// and its record is removed; the secret handshake proves the holder.
  async fn open(&self, dir: &Path) -> Result<Opened, OpenError> {
    let recorded = self.recorded_endpoint(dir);
    if let Some(endpoint) = &recorded {
      match self.open_at(dir, endpoint).await {
        Err(OpenError::Gone) => forget_endpoint(dir, endpoint),
        reached => return reached,
      }
    }
    let fresh = self.fresh_endpoint(dir)?;
    if recorded.as_ref() == Some(&fresh) {
      return Err(OpenError::Gone);
    }
    self.open_at(dir, &fresh).await
  }

  /// Connect at `endpoint` and complete the handshake, resuming this
  /// supervisor's runs.
  async fn open_at(&self, dir: &Path, endpoint: &OsStr) -> Result<Opened, OpenError> {
    let stream = connect(endpoint).await?;
    let secret = read_secret(dir).ok_or(OpenError::Failed)?;
    let (read, mut writer) = tokio::io::split(stream);
    let mut reader = BufReader::new(read);
    let hello = HostMessage::Hello(HostHello {
      protocol: SIDECAR_PROTOCOL,
      secret,
      app_version: self.settings.app_version.clone(),
      api_origin: self.settings.api_origin.clone(),
      resume: self.resume_points(dir),
    });
    write_message(&mut writer, &hello)
      .await
      .map_err(|()| OpenError::Failed)?;
    let answer = tokio::time::timeout(
      self.settings.hello_timeout,
      read_line(&mut reader, MAX_LINE_BYTES),
    )
    .await;
    let Ok(Some(Ok(line))) = answer else {
      return Err(OpenError::Failed);
    };
    match serde_json::from_slice::<SidecarMessage>(&line) {
      Ok(SidecarMessage::Hello(hello)) if hello.protocol == SIDECAR_PROTOCOL => {
        Ok(Opened {
          hello,
          reader,
          writer,
        })
      }
      Ok(SidecarMessage::Rejected(rejected))
        if rejected.reason == Rejection::ProtocolMismatch =>
      {
        Err(OpenError::Incompatible)
      }
      _ => Err(OpenError::Failed),
    }
  }

  /// Keep an open connection and settle the runs its holder lists: runs this
  /// supervisor had there and the holder no longer holds have failed.
  fn attach(&mut self, dir: PathBuf, opened: Opened, role: LinkRole) {
    let id = self.next_link;
    self.next_link = self.next_link.wrapping_add(1);
    let reader = tokio::spawn(read_messages(
      opened.reader,
      dir.clone(),
      id,
      self.link_events.clone(),
    ));
    self.links.insert(
      dir.clone(),
      Link {
        id,
        role,
        writer: opened.writer,
        reader: reader.abort_handle(),
      },
    );
    let listed: HashSet<&str> = opened
      .hello
      .runs
      .iter()
      .map(|held| held.run_id.as_str())
      .collect();
    let lost: Vec<String> = self
      .runs
      .iter()
      .filter(|(run_id, run)| run.holder == dir && !listed.contains(run_id.as_str()))
      .map(|(run_id, _run)| run_id.clone())
      .collect();
    for run_id in lost {
      self.fail_run(&run_id);
    }
    for held in opened.hello.runs {
      let run = self.runs.entry(held.run_id).or_insert_with(|| Run {
        holder: dir.clone(),
        harness: held.harness,
        last_seq: 0,
        finished: None,
        claim: None,
      });
      run.last_seq = run.last_seq.max(held.last_seq);
    }
  }

  /// The bundled version's holder, started if none runs.
  async fn current(&mut self) -> Option<PathBuf> {
    let dir = self.current_dir();
    if self.links.contains_key(&dir) {
      return Some(dir);
    }
    match self.open(&dir).await {
      Ok(opened) => {
        self.attach(dir.clone(), opened, LinkRole::Current);
        self.resend_restores(&dir).await;
        self.resend_site_grants(&dir).await;
        return Some(dir);
      }
      Err(OpenError::Incompatible) => {
        tracing::error!(target: LOG_TARGET, "the harness holder speaks another protocol");
        return None;
      }
      Err(OpenError::NoEndpoint) => return None,
      Err(OpenError::Gone | OpenError::Failed) => {}
    }
    let Ok(endpoint) = self.fresh_endpoint(&dir) else {
      return None;
    };
    if let Err(error) = self.start_holder(&dir, &endpoint) {
      tracing::error!(target: LOG_TARGET, kind = ?error.kind(), "harness holder did not start");
      return None;
    }
    let deadline = Instant::now() + self.settings.start_timeout; // kit-allow: bounds the wait for a real holder process to listen
    loop {
      let opened = self.open(&dir).await;
      let in_time = Instant::now() < deadline; // kit-allow: bounds the wait for a real holder process to listen
      match opened {
        Ok(opened) => {
          tracing::info!(
            target: LOG_TARGET,
            sidecar_version = %opened.hello.sidecar_version,
            "harness holder started"
          );
          self.attach(dir.clone(), opened, LinkRole::Current);
          self.resend_restores(&dir).await;
          self.resend_site_grants(&dir).await;
          return Some(dir);
        }
        Err(OpenError::Incompatible | OpenError::NoEndpoint) => return None,
        Err(OpenError::Gone | OpenError::Failed) if in_time => {
          tokio::time::sleep(START_POLL).await; // kit-allow: polls a real holder process that is starting
        }
        Err(OpenError::Gone | OpenError::Failed) => {
          tracing::error!(target: LOG_TARGET, "harness holder did not answer after it started");
          return None;
        }
      }
    }
  }

  fn start_holder(&self, dir: &Path, endpoint: &OsStr) -> std::io::Result<()> {
    private_dir(dir)?;
    let program = installed_program(&self.settings.launch, dir)?;
    spawn_holder(
      &self.settings.launch,
      &program,
      dir,
      endpoint,
      &self.settings.sidecar_version,
    )
  }

  async fn start_run(
    &mut self,
    run_id: String,
    harness: Harness,
    line: &HostLine,
    outputs: mpsc::UnboundedSender<SidecarDelivery>,
  ) {
    if self.runs.contains_key(&run_id) {
      tracing::warn!(target: LOG_TARGET, "a run was started twice");
      return;
    }
    let Some(dir) = self.current().await else {
      finish_failed(outputs);
      return;
    };
    self.runs.insert(
      run_id,
      Run {
        holder: dir.clone(),
        harness,
        last_seq: 0,
        finished: None,
        claim: Some(Claim {
          outputs: Some(outputs),
          delivered: 0,
        }),
      },
    );
    self.write_line(&dir, line).await;
  }

  async fn resume_run(
    &mut self,
    point: ResumePoint,
    outputs: mpsc::UnboundedSender<SidecarDelivery>,
    reply: oneshot::Sender<Result<(), ResumeError>>,
  ) {
    let claimed = match self.runs.get_mut(&point.run_id) {
      None => Err(ResumeError::UnknownRun),
      Some(run) if run.claim.is_some() => Err(ResumeError::AlreadyClaimed),
      Some(run) => {
        run.claim = Some(Claim {
          outputs: Some(outputs),
          delivered: point.after_seq,
        });
        Ok(run.holder.clone())
      }
    };
    match claimed {
      Ok(dir) => {
        let _delivered = reply.send(Ok(()));
        self.write(&dir, &HostMessage::Resume(point)).await;
      }
      Err(error) => {
        let _delivered = reply.send(Err(error));
      }
    }
  }

  fn held_runs(&self) -> Vec<HeldRun> {
    self
      .runs
      .iter()
      .map(|(run_id, run)| HeldRun {
        run_id: run_id.clone(),
        harness: run.harness,
        last_seq: run.last_seq,
      })
      .collect()
  }

  async fn probe(&mut self, request_id: String, line: &HostLine, reply: ProbeReply) {
    let Some(dir) = self.current().await else {
      let _delivered = reply.send(Err(ProbeError::SidecarDown));
      return;
    };
    self.probes.insert(request_id, (dir.clone(), reply));
    self.write_line(&dir, line).await;
  }

  /// Nothing is started for it: a holder that is not connected has no Claude
  /// Code waiting, and the dictation cannot wait for one.
  async fn clean_up_dictation(
    &mut self,
    request_id: String,
    line: &HostLine,
    reply: DictationReply,
  ) {
    let dir = self.current_dir();
    if !self.links.contains_key(&dir) {
      let _delivered = reply.send(Err(ProbeError::SidecarDown));
      return;
    }
    self.dictations.insert(request_id, (dir.clone(), reply));
    self.write_line(&dir, line).await;
  }

  async fn cool_dictation(
    &mut self,
    request_id: String,
    line: &HostLine,
    ended: Option<DictationEnded>,
  ) {
    let dir = self.current_dir();
    if !self.links.contains_key(&dir) {
      return;
    }
    // Whoever waited may have given up since.
    self
      .dictations_ending
      .retain(|_request_id, (_dir, ended)| !ended.is_closed());
    if let Some(ended) = ended {
      self
        .dictations_ending
        .insert(request_id, (dir.clone(), ended));
    }
    self.write_line(&dir, line).await;
  }

  /// Tells the holder that has the dictation, whichever is current.
  async fn cancel_dictation(&mut self, request_id: &str, line: &HostLine) {
    if let Some((dir, _reply)) = self.dictations.remove(request_id) {
      self.write_line(&dir, line).await;
    }
  }

  async fn diff(&mut self, request_id: String, line: &HostLine, reply: DiffReply) {
    let Some(dir) = self.current().await else {
      let _delivered = reply.send(Err(ProbeError::SidecarDown));
      return;
    };
    self.diffs.insert(request_id, (dir.clone(), reply));
    self.write_line(&dir, line).await;
  }

  async fn restore(&mut self, request_id: String, line: HostLine, reply: RestoreReply) {
    let Some(dir) = self.current().await else {
      let _delivered = reply.send(Err(ProbeError::SidecarDown));
      return;
    };
    self.write_line(&dir, &line).await;
    self.restores.insert(
      request_id,
      PendingRestore {
        holder: dir,
        line,
        reply,
      },
    );
  }

  /// Ask a holder again for the restores it was sent before its connection
  /// dropped or broke: on every new connection to it, whether a reconnect or
  /// a later call that opens one. The holder answers one still running when it
  /// ends, and one it finished as `restored`.
  async fn resend_restores(&mut self, dir: &Path) {
    let lines: Vec<HostLine> = self
      .restores
      .values()
      .filter(|pending| pending.holder == dir)
      .map(|pending| pending.line.clone())
      .collect();
    for line in lines {
      self.write_line(dir, &line).await;
    }
  }

  /// Keep the newest website approvals of a run and hand them to its holder;
  /// an older set than the one kept goes nowhere.
  async fn site_grants(
    &mut self,
    run_id: String,
    revision: SiteGrantsRevision,
    line: HostLine,
  ) {
    let runs = &self.runs;
    self.site_grants.retain(|kept, _| runs.contains_key(kept));
    if self
      .site_grants
      .get(&run_id)
      .is_some_and(|kept| kept.revision >= revision)
    {
      return;
    }
    self.site_grants.insert(
      run_id.clone(),
      KeptSiteGrants {
        revision,
        line: line.clone(),
      },
    );
    self.forward(&run_id, &line).await;
  }

  /// Hand a holder that connected again the newest website approvals of the
  /// runs it holds: the last write may have been lost with the connection.
  async fn resend_site_grants(&mut self, dir: &Path) {
    let runs = &self.runs;
    self.site_grants.retain(|kept, _| runs.contains_key(kept));
    let lines: Vec<HostLine> = self
      .site_grants
      .iter()
      .filter(|(run_id, _)| {
        self
          .runs
          .get(run_id.as_str())
          .is_some_and(|run| run.holder == dir)
      })
      .map(|(_, kept)| kept.line.clone())
      .collect();
    for line in lines {
      self.write_line(dir, &line).await;
    }
  }

  async fn forward(&mut self, run_id: &str, line: &HostLine) {
    let Some(run) = self.runs.get(run_id) else {
      tracing::warn!(target: LOG_TARGET, "a command named a run no holder holds");
      return;
    };
    let dir = run.holder.clone();
    self.write_line(&dir, line).await;
  }

  /// Ask the holder that reported the run's background work to end it. With
  /// none, the work ended and the watcher heard so already.
  async fn stop_background(&mut self, run_id: String) {
    let Some((dir, _count)) = self.background_counts.get(&run_id) else {
      return;
    };
    let dir = dir.clone();
    self
      .write(&dir, &HostMessage::BackgroundStop(RunRef { run_id }))
      .await;
  }

  /// Tell the holder that reported the process for `id` it may use it.
  async fn grant_process(&mut self, id: String) {
    let holder = self
      .runs
      .get(&id)
      .map(|run| run.holder.clone())
      .or_else(|| self.probes.get(&id).map(|(dir, _reply)| dir.clone()));
    let Some(dir) = holder else {
      tracing::warn!(target: LOG_TARGET, "a grant named a run or probe no holder holds");
      return;
    };
    self
      .write(&dir, &HostMessage::HarnessProcessGranted(ProcessRef { id }))
      .await;
  }

  async fn ack(&mut self, ack: Ack) {
    let Some(run) = self.runs.get(&ack.run_id) else {
      return;
    };
    let dir = run.holder.clone();
    if run.finished.is_some_and(|last| ack.seq >= last) {
      self.runs.remove(&ack.run_id);
    }
    self.write(&dir, &HostMessage::Ack(ack)).await;
  }

  /// Write one of the supervisor's own messages (drain, resume, ack, cancel,
  /// shutdown) to a holder.
  async fn write(&mut self, dir: &Path, message: &HostMessage) {
    if let Some(link) = self.links.get_mut(dir) {
      let _written = write_message(&mut link.writer, message).await;
    }
  }

  /// Write a command encoded when it was called. A failed write needs no
  /// handling here: the reader sees the same connection close and reports it
  /// as an event.
  async fn write_line(&mut self, dir: &Path, line: &HostLine) {
    if let Some(link) = self.links.get_mut(dir) {
      let _written = write_line(&mut link.writer, line).await;
    }
  }

  async fn event(&mut self, Event { dir, link, event }: Event) {
    if self.links.get(&dir).map(|current| current.id) != Some(link) {
      // From a connection this supervisor already replaced.
      return;
    }
    match event {
      LinkEvent::Message(message) => self.dispatch(&dir, message),
      LinkEvent::Broken(error) => {
        // The kind only: a line may carry run data.
        let kind = match error {
          LineError::TooLarge => "too_large",
          LineError::Invalid(category) => match category {
            serde_json::error::Category::Io => "io",
            serde_json::error::Category::Syntax => "syntax",
            serde_json::error::Category::Data => "data",
            serde_json::error::Category::Eof => "eof",
          },
        };
        tracing::error!(target: LOG_TARGET, kind, "harness holder broke the protocol");
        self.links.remove(&dir);
        // Its restores stay pending: the holder may still be writing the
        // folder, and the next connection to it asks for them again.
        self.fail_holder(&dir);
      }
      LinkEvent::Closed => self.lost(&dir, link).await,
    }
  }

  /// The connection dropped: reconnect and resume, or fail the holder's
  /// runs when nothing listens any more.
  async fn lost(&mut self, dir: &Path, link: u64) {
    if self.links.get(dir).map(|held| held.id) != Some(link) {
      return;
    }
    let Some(previous) = self.links.remove(dir) else {
      return;
    };
    let role = previous.role;
    drop(previous);
    self.fail_probes(dir);
    let mut gone = false;
    for attempt in 0..RECONNECT_ATTEMPTS {
      match self.open(dir).await {
        Ok(opened) => {
          tracing::info!(target: LOG_TARGET, "reconnected to the harness holder");
          self.attach(dir.to_path_buf(), opened, role);
          if role == LinkRole::Draining {
            self.write(dir, &HostMessage::Drain).await;
          }
          self.resend_restores(dir).await;
          self.resend_site_grants(dir).await;
          return;
        }
        Err(OpenError::Gone) => {
          gone = true;
          break;
        }
        Err(OpenError::Incompatible | OpenError::NoEndpoint) => break,
        Err(OpenError::Failed) => {
          tokio::time::sleep(self.settings.backoff.delay(attempt)).await; // kit-allow: reconnect backoff to a real holder process
        }
      }
    }
    tracing::warn!(target: LOG_TARGET, "harness holder is unreachable; its runs failed");
    self.fail_holder(dir);
    // A restore fails only once nothing listens for the holder: one that is
    // alive but unreachable may still be writing the folder, which stays
    // held until it answers.
    if gone {
      self.fail_restores(dir);
    }
    // As in `discover`: only a holder nothing listens for any more loses its
    // folder. One that is alive but unreachable keeps its secret and
    // endpoint, so a later app can still reach it and resume its runs.
    if role == LinkRole::Draining && gone {
      remove_holder_dir(dir);
      self.remove_retired_dirs();
    }
  }

  fn dispatch(&mut self, dir: &Path, message: SidecarMessage) {
    match message {
      SidecarMessage::Hello(_) => {
        tracing::warn!(target: LOG_TARGET, "harness holder repeated its hello");
      }
      SidecarMessage::HarnessProbed(probed) => {
        if let Some((_dir, reply)) = self.probes.remove(&probed.request_id) {
          let _delivered = reply.send(Ok(probed.outcome));
        }
      }
      SidecarMessage::HarnessProcess(process) => {
        let watched = self
          .processes
          .as_ref()
          .is_some_and(|reports| reports.try_send(process).is_ok());
        if !watched {
          tracing::warn!(target: LOG_TARGET, "a harness process report had no watcher");
        }
      }
      SidecarMessage::RunEvent(event) => {
        self.deliver(
          &event.run_id,
          event.seq,
          SidecarRunOutput::Event(event.chunk.0),
        );
      }
      SidecarMessage::RunApprovalRequest(request) => {
        self.deliver(
          &request.run_id,
          request.seq,
          SidecarRunOutput::ApprovalRequest {
            request_id: request.request_id,
            kind: request.kind,
            summary: request.summary,
          },
        );
      }
      SidecarMessage::RunFinished(finished) => {
        self.deliver(
          &finished.run_id,
          finished.seq,
          SidecarRunOutput::Finished {
            outcome: finished.outcome,
            harness_session_id: finished.harness_session_id,
            harness_boundary: finished.harness_boundary,
            harness_session_lost: finished.harness_session_lost,
          },
        );
      }
      SidecarMessage::FolderRestored(restored) => {
        match self.restores.remove(&restored.request_id) {
          Some(pending) => {
            let _delivered = pending.reply.send(Ok(restored.outcome));
          }
          None => {
            tracing::warn!(
              target: LOG_TARGET,
              outcome = restored.outcome.wire_name(),
              "harness holder answered a folder restore nobody waits for"
            );
          }
        }
      }
      SidecarMessage::FolderDiffed(diffed) => {
        if let Some((_dir, reply)) = self.diffs.remove(&diffed.request_id) {
          let _delivered = reply.send(Ok(diffed));
        }
      }
      SidecarMessage::DictationCooled(cooled) => {
        // Most ends are not waited for.
        if let Some((_dir, ended)) = self.dictations_ending.remove(&cooled.request_id) {
          let _delivered = ended.send(());
        }
      }
      SidecarMessage::DictationCleaned(cleaned) => {
        // A cancelled one may have been answered already: nobody waits.
        if let Some((_dir, reply)) = self.dictations.remove(&cleaned.request_id) {
          let _delivered = reply.send(Ok(cleaned.outcome));
        }
      }
      SidecarMessage::BackgroundTasks(tasks) => {
        if tasks.count == 0 {
          self.background_counts.remove(&tasks.run_id);
        } else {
          self
            .background_counts
            .insert(tasks.run_id.clone(), (dir.to_path_buf(), tasks.count));
        }
        self.report_background(tasks);
      }
      SidecarMessage::RunSessionLost(lost) => self.report_session_lost(lost),
      SidecarMessage::Rejected(rejected) => {
        tracing::warn!(
          target: LOG_TARGET,
          reason = rejected.reason.wire_name(),
          message_type = HostMessage::logged_tag(rejected.message_type.as_deref()),
          "harness holder rejected a message"
        );
        // A run start the holder refused, for any reason, never begins. The
        // holder names the run when the line named it validly; otherwise it
        // is among those that have reported nothing yet.
        let refused_start = rejected.message_type.as_deref() == Some("run.start");
        // A run the holder no longer holds.
        let refused_run = refused_start
          || matches!(rejected.message_type.as_deref(), Some("resume" | "hello"))
            && matches!(
              rejected.reason,
              Rejection::Draining
                | Rejection::AtCapacity
                | Rejection::DuplicateRun
                | Rejection::UnknownRun
            );
        if rejected.message_type.as_deref() == Some("dictation.cool") {
          // Nothing says when it exits: whoever waits goes on without it.
          self.dictations_ending.clear();
        }
        if rejected.message_type.as_deref() == Some("dictation.clean_up") {
          // The rejection names no request; one dictation is cleaned up at a
          // time, so every one still waiting is the refused one.
          for (_request_id, (_dir, reply)) in self.dictations.drain() {
            let _delivered = reply.send(Err(ProbeError::SidecarDown));
          }
        }
        match rejected.run_id {
          Some(run_id) if refused_run => self.fail_run(&run_id),
          None if refused_start => self.fail_silent_runs(),
          _ => {}
        }
      }
    }
  }

  /// Hand one numbered output to the run's channel, exactly once and in
  /// order, without waiting on its consumer. A gap means the holder lost
  /// messages: the run fails here.
  ///
  /// The channel never refuses an output, so how fast its consumer reads ends
  /// no run. What it can hold is bounded by the holder, which keeps a run's
  /// messages until they are acked and ends a run past its storage limits.
  fn deliver(&mut self, run_id: &str, seq: NonZeroU32, output: SidecarRunOutput) {
    let Some(run) = self.runs.get_mut(run_id) else {
      return;
    };
    run.last_seq = run.last_seq.max(seq.get());
    let last = matches!(output, SidecarRunOutput::Finished { .. });
    if last {
      run.finished = Some(seq);
    }
    let Some(claim) = run.claim.as_mut() else {
      return;
    };
    if claim.outputs.is_none() || seq.get() <= claim.delivered {
      return;
    }
    if seq.get() != claim.delivered.saturating_add(1) {
      tracing::error!(target: LOG_TARGET, "harness holder skipped messages of a run");
      if let Some(outputs) = claim.outputs.take() {
        finish_failed(outputs);
      }
      return;
    }
    claim.delivered = seq.get();
    if let Some(outputs) = claim.outputs.as_ref() {
      // A dropped receiver means nobody waits for the run any more.
      let _queued = outputs.send(SidecarDelivery {
        holder_seq: Some(seq),
        output,
      });
    }
    if last {
      claim.outputs = None;
    }
  }

  fn fail_run(&mut self, run_id: &str) {
    let Some(run) = self.runs.remove(run_id) else {
      return;
    };
    if let Some(outputs) = run.claim.and_then(|claim| claim.outputs) {
      finish_failed(outputs);
    }
  }

  /// A refused start that names no run could be any run still waiting for its
  /// first message, and none of those may wait for a run that will never begin.
  fn fail_silent_runs(&mut self) {
    let silent: Vec<String> = self
      .runs
      .iter()
      .filter(|(_run_id, run)| {
        run.last_seq == 0
          && run
            .claim
            .as_ref()
            .is_some_and(|claim| claim.outputs.is_some())
      })
      .map(|(run_id, _run)| run_id.clone())
      .collect();
    for run_id in silent {
      self.fail_run(&run_id);
    }
  }

  /// Every run and probe a gone holder held finishes as failed.
  fn fail_holder(&mut self, dir: &Path) {
    let held: Vec<String> = self
      .runs
      .iter()
      .filter(|(_run_id, run)| run.holder == dir)
      .map(|(run_id, _run)| run_id.clone())
      .collect();
    for run_id in held {
      self.fail_run(&run_id);
    }
    self.fail_probes(dir);
    self.end_background(dir);
  }

  /// The holder's kept processes went with it: each count it reported above
  /// 0 is reported as 0, so no chat keeps showing work that no longer runs.
  fn end_background(&mut self, dir: &Path) {
    let ended: Vec<String> = self
      .background_counts
      .iter()
      .filter(|(_run_id, (holder, _count))| holder.as_path() == dir)
      .map(|(run_id, _count)| run_id.clone())
      .collect();
    for run_id in ended {
      self.background_counts.remove(&run_id);
      self.report_background(BackgroundTasks { run_id, count: 0 });
    }
  }

  /// A new watcher hears every count above 0 a holder reported before it
  /// came (a holder reports a count when it changes, and on hello), then
  /// every lost session nothing heard yet.
  fn watch_background(&mut self, reports: mpsc::UnboundedSender<KeptReport>) {
    self.background = Some(reports);
    let held: Vec<BackgroundTasks> = self
      .background_counts
      .iter()
      .map(|(run_id, (_holder, count))| BackgroundTasks {
        run_id: run_id.clone(),
        count: *count,
      })
      .collect();
    for tasks in held {
      self.report_background(tasks);
    }
    for lost in std::mem::take(&mut self.session_losses) {
      self.report_session_lost(lost);
    }
  }

  fn report_background(&self, tasks: BackgroundTasks) {
    let watched = self
      .background
      .as_ref()
      .is_some_and(|reports| reports.send(KeptReport::Background(tasks)).is_ok());
    if !watched {
      tracing::warn!(target: LOG_TARGET, "a background task count had no watcher");
    }
  }

  /// A lost session goes to the watcher, or waits for the next one: the
  /// holder sends it again only to a new connection.
  fn report_session_lost(&mut self, lost: RunSessionLost) {
    let watched = self.background.as_ref().is_some_and(|reports| {
      reports.send(KeptReport::SessionLost(lost.clone())).is_ok()
    });
    if watched {
      return;
    }
    self
      .session_losses
      .retain(|held| held.run_id != lost.run_id);
    self.session_losses.push(lost);
    if self.session_losses.len() > MAX_HELD_SESSION_LOSSES {
      self.session_losses.remove(0);
    }
  }

  fn fail_probes(&mut self, dir: &Path) {
    let waiting: Vec<String> = self
      .probes
      .iter()
      .filter(|(_request_id, (holder, _reply))| holder == dir)
      .map(|(request_id, _probe)| request_id.clone())
      .collect();
    for request_id in waiting {
      if let Some((_dir, reply)) = self.probes.remove(&request_id) {
        let _delivered = reply.send(Err(ProbeError::SidecarDown));
      }
    }
    let waiting_diffs: Vec<String> = self
      .diffs
      .iter()
      .filter(|(_request_id, (holder, _reply))| holder == dir)
      .map(|(request_id, _diff)| request_id.clone())
      .collect();
    for request_id in waiting_diffs {
      if let Some((_dir, reply)) = self.diffs.remove(&request_id) {
        let _delivered = reply.send(Err(ProbeError::SidecarDown));
      }
    }
    self
      .dictations_ending
      .retain(|_request_id, (holder, _ended)| holder != dir);
    let waiting_dictations: Vec<String> = self
      .dictations
      .iter()
      .filter(|(_request_id, (holder, _reply))| holder == dir)
      .map(|(request_id, _dictation)| request_id.clone())
      .collect();
    for request_id in waiting_dictations {
      if let Some((_dir, reply)) = self.dictations.remove(&request_id) {
        let _delivered = reply.send(Err(ProbeError::SidecarDown));
      }
    }
  }

  fn fail_restores(&mut self, dir: &Path) {
    let restoring: Vec<String> = self
      .restores
      .iter()
      .filter(|(_request_id, pending)| pending.holder == dir)
      .map(|(request_id, _pending)| request_id.clone())
      .collect();
    for request_id in restoring {
      if let Some(pending) = self.restores.remove(&request_id) {
        let _delivered = pending.reply.send(Err(ProbeError::SidecarDown));
      }
    }
  }

  /// Ask every holder to end what it runs and exit, relay what they send
  /// until each connection closes or the grace runs out, and end the process
  /// of a holder that is still there then. A run whose end no holder sent
  /// ends `failed`.
  async fn stop_holders(&mut self) -> Shutdown {
    // Later commands are refused as stopped, not queued.
    self.controls.close();
    let dirs = self.holder_dirs();
    for dir in &dirs {
      if !self.links.contains_key(dir)
        && let Ok(opened) = self.open(dir).await
      {
        self.attach(dir.clone(), opened, LinkRole::Draining);
      }
      self.write(dir, &HostMessage::Shutdown).await;
    }
    let deadline = tokio::time::Instant::now() + self.settings.shutdown_grace; // kit-allow: bounds the shutdown of real holder processes
    while !self.links.is_empty() {
      let Ok(Some(Event { dir, link, event })) =
        tokio::time::timeout_at(deadline, self.events.recv()).await
      else {
        break;
      };
      if self.links.get(&dir).map(|current| current.id) != Some(link) {
        continue;
      }
      match event {
        LinkEvent::Message(message) => self.dispatch(&dir, message),
        LinkEvent::Broken(_) | LinkEvent::Closed => {
          self.links.remove(&dir);
        }
      }
    }
    // A connection can close with its holder still there: a holder is gone
    // once nothing listens for it any more.
    let mut shutdown = Shutdown::Ended;
    for dir in &dirs {
      let gone = !self.links.contains_key(dir) && self.gone(dir).await;
      if !gone && !self.end_holder(dir).await {
        tracing::error!(target: LOG_TARGET, "a harness holder did not end");
        shutdown = Shutdown::Unconfirmed;
      }
    }
    self.links.clear();
    for dir in dirs {
      self.fail_holder(&dir);
      // The holders were told to exit: nothing asks them again.
      self.fail_restores(&dir);
    }
    shutdown
  }

  /// The folder of every holder there may be: linked now, or left on disk by
  /// this version or another.
  fn holder_dirs(&self) -> Vec<PathBuf> {
    let mut dirs: HashSet<PathBuf> = self.links.keys().cloned().collect();
    dirs.extend(holder_dirs_in(&self.settings.holder_root));
    dirs.into_iter().collect()
  }

  /// Whether nothing listens for the holder of `dir` any more, given a moment
  /// to exit.
  async fn gone(&self, dir: &Path) -> bool {
    let deadline = tokio::time::Instant::now() + EXIT_GRACE; // kit-allow: bounds the exit of a real holder process
    loop {
      // Without a place to look, nobody can say.
      let Some(endpoint) = self.endpoint_of(dir) else {
        return false;
      };
      if matches!(connect(&endpoint).await, Err(OpenError::Gone)) {
        return true;
      }
      if tokio::time::Instant::now() >= deadline {
        return false;
      }
      tokio::time::sleep(START_POLL).await; // kit-allow: polls a real holder process that is exiting
    }
  }

  /// The last step for a holder that did not exit: end its process, and with
  /// it what it started. Whether it is gone.
  async fn end_holder(&self, dir: &Path) -> bool {
    let Some(endpoint) = self.endpoint_of(dir) else {
      return false;
    };
    tracing::warn!(target: LOG_TARGET, "a harness holder did not exit; ending its process");
    if let Err(error) = end_listener(&endpoint, self.settings.orphan_grace).await {
      tracing::error!(target: LOG_TARGET, kind = ?error.kind(), "a harness holder's process could not be ended");
      return false;
    }
    self.gone(dir).await
  }

  fn endpoint_of(&self, dir: &Path) -> Option<OsString> {
    self
      .recorded_endpoint(dir)
      .or_else(|| self.fresh_endpoint(dir).ok())
  }
}

/// Whether a holder ever ran under `holder_root` and may still.
pub(crate) fn has_holders(holder_root: &Path) -> bool {
  !holder_dirs_in(holder_root).is_empty()
}

fn holder_dirs_in(holder_root: &Path) -> Vec<PathBuf> {
  std::fs::read_dir(holder_root)
    .map(|entries| {
      entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|dir| dir.is_dir())
        .collect()
    })
    .unwrap_or_default()
}

/// End the process that listens at `endpoint`, and wait out what ends the
/// agents it leaves behind.
///
/// The kernel names that process, for a connection opened just now: it
/// listens at this moment, so its id cannot have passed to another process.
/// Only a holder listens there, since the folder is the user's alone.
#[cfg(unix)]
async fn end_listener(endpoint: &OsStr, orphan_grace: Duration) -> std::io::Result<()> {
  let stream = tokio::net::UnixStream::connect(Path::new(endpoint)).await?;
  let holder = stream
    .peer_cred()?
    .pid()
    .and_then(rustix::process::Pid::from_raw)
    .ok_or(std::io::ErrorKind::NotFound)?;
  rustix::process::kill_process(holder, rustix::process::Signal::KILL)?;
  tokio::time::sleep(orphan_grace).await; // kit-allow: waits out the watchers of real agent processes
  Ok(())
}

/// End the holder that listens at `endpoint` with everything it started: the
/// job it was put into at its start holds exactly those processes.
#[cfg(windows)]
async fn end_listener(endpoint: &OsStr, orphan_grace: Duration) -> std::io::Result<()> {
  let name = job_name(endpoint);
  let ended = tokio::task::spawn_blocking(move || {
    stella_desktop_macos::end_contained(&name, orphan_grace)
  })
  .await
  .map_err(std::io::Error::other)??;
  if ended {
    Ok(())
  } else {
    Err(std::io::ErrorKind::NotFound.into())
  }
}

/// The job of the holder that listens at the pipe `endpoint`: one per pipe, in
/// the user's own session.
#[cfg(windows)]
fn job_name(endpoint: &OsStr) -> String {
  let pipe = endpoint.to_string_lossy();
  format!(r"Local\{}", pipe.rsplit('\\').next().unwrap_or(&pipe))
}

/// A run's channel ends with `failed`.
fn finish_failed(outputs: mpsc::UnboundedSender<SidecarDelivery>) {
  // A dropped receiver means nobody waits for the run any more.
  let _delivered = outputs.send(SidecarDelivery {
    holder_seq: None,
    output: SidecarRunOutput::Finished {
      outcome: RunOutcome::Failed,
      harness_session_id: None,
      harness_boundary: None,
      harness_session_lost: None,
    },
  });
}

/// Remove a stale endpoint record, unless a holder that just started has
/// already replaced it with its own.
fn forget_endpoint(dir: &Path, stale: &OsStr) {
  let file = dir.join(endpoint::ENDPOINT_FILE);
  if std::fs::read_to_string(&file).is_ok_and(|text| OsStr::new(&text) == stale) {
    let _removed = std::fs::remove_file(&file);
  }
}

/// Remove `retired` once the bundled version's folder is the only holder
/// folder left under `holder_root`: an older holder keeps running its runs
/// after an update, with whatever folders its version used, until it drains
/// and its folder goes. When the holder folders cannot be listed, the retired
/// ones stay for a later pass.
pub(crate) fn remove_retired_dirs_when_alone(
  holder_root: &Path,
  current: &Path,
  retired: &[PathBuf],
) {
  if retired.is_empty() {
    return;
  }
  let older_left = match std::fs::read_dir(holder_root) {
    Ok(entries) => entries.flatten().any(|entry| {
      let dir = entry.path();
      dir != current && dir.is_dir()
    }),
    Err(error) => error.kind() != std::io::ErrorKind::NotFound,
  };
  if older_left {
    return;
  }
  for dir in retired {
    match std::fs::remove_dir_all(dir) {
      Ok(()) => {}
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
      Err(error) => {
        tracing::warn!(target: LOG_TARGET, kind = ?error.kind(), "a retired run folder was not removed");
      }
    }
  }
}

fn remove_holder_dir(dir: &Path) {
  if let Err(error) = std::fs::remove_dir_all(dir) {
    tracing::warn!(target: LOG_TARGET, kind = ?error.kind(), "an old harness holder folder was not removed");
  }
}

/// A message the supervisor itself writes (hello, drain, resume, ack, cancel,
/// shutdown).
async fn write_message<W: AsyncWrite + Unpin>(
  writer: &mut W,
  message: &HostMessage,
) -> Result<(), ()> {
  let line = HostLine::encode(message).map_err(|_too_large| {
    tracing::error!(target: LOG_TARGET, "a host message exceeded the line limit");
  })?;
  write_line(writer, &line).await
}

async fn write_line<W: AsyncWrite + Unpin>(
  writer: &mut W,
  line: &HostLine,
) -> Result<(), ()> {
  let written = writer.write_all(&line.0).await;
  let flushed = writer.flush().await;
  written.and(flushed).map_err(|error| {
    tracing::warn!(target: LOG_TARGET, kind = ?error.kind(), "harness holder connection closed");
  })
}

/// One line at most `limit` bytes long, without its newline; `None` at EOF.
async fn read_line<R: AsyncRead + Unpin>(
  reader: &mut BufReader<R>,
  limit: usize,
) -> Option<Result<Vec<u8>, LineError>> {
  let mut line = Vec::new();
  let cap = u64::try_from(limit.saturating_add(1)).unwrap_or(u64::MAX);
  match (&mut *reader).take(cap).read_until(b'\n', &mut line).await {
    Ok(0) | Err(_) => None,
    Ok(_) if line.last() == Some(&b'\n') => {
      line.pop();
      if line.last() == Some(&b'\r') {
        line.pop();
      }
      Some(Ok(line))
    }
    Ok(_) if line.len() > limit => Some(Err(LineError::TooLarge)),
    // The last line before EOF, without a newline.
    Ok(_) => Some(Ok(line)),
  }
}

async fn read_messages<R: AsyncRead + Unpin>(
  mut reader: BufReader<R>,
  dir: PathBuf,
  link: u64,
  events: mpsc::Sender<Event>,
) {
  let send = |event| {
    events.send(Event {
      dir: dir.clone(),
      link,
      event,
    })
  };
  while let Some(line) = read_line(&mut reader, MAX_LINE_BYTES).await {
    let parsed = line.and_then(|line| {
      serde_json::from_slice::<SidecarMessage>(&line)
        .map_err(|error| LineError::Invalid(error.classify()))
    });
    let event = match parsed {
      Ok(message) => LinkEvent::Message(message),
      Err(error) => {
        let _delivered = send(LinkEvent::Broken(error)).await;
        return;
      }
    };
    if send(event).await.is_err() {
      return;
    }
  }
  let _delivered = send(LinkEvent::Closed).await;
}

#[cfg(test)]
#[allow(
  clippy::disallowed_methods,
  reason = "tests construct local file fixtures"
)]
mod retired_dir_tests {
  use super::*;

  struct Place(PathBuf);

  impl Place {
    fn new() -> Self {
      let root =
        std::env::temp_dir().join(format!("retired-dirs-{}", uuid::Uuid::new_v4()));
      std::fs::create_dir_all(root.join("holders/1.5.0")).unwrap();
      std::fs::create_dir_all(root.join("shared-cache/xdg")).unwrap();
      Self(root)
    }
  }

  impl Drop for Place {
    fn drop(&mut self) {
      drop(std::fs::remove_dir_all(&self.0));
    }
  }

  #[test]
  fn a_retired_folder_stays_while_an_older_holder_is_left_and_goes_after() {
    let place = Place::new();
    let holders = place.0.join("holders");
    let current = holders.join("1.5.0");
    let retired = vec![place.0.join("shared-cache")];
    std::fs::create_dir_all(holders.join("1.4.0")).unwrap();
    remove_retired_dirs_when_alone(&holders, &current, &retired);
    assert!(retired[0].join("xdg").is_dir());
    std::fs::remove_dir_all(holders.join("1.4.0")).unwrap();
    remove_retired_dirs_when_alone(&holders, &current, &retired);
    assert!(!retired[0].exists());
  }

  #[test]
  fn a_retired_folder_goes_when_no_holder_ever_ran() {
    let place = Place::new();
    let retired = vec![place.0.join("shared-cache")];
    remove_retired_dirs_when_alone(
      &place.0.join("no-holders"),
      &place.0.join("no-holders/1.5.0"),
      &retired,
    );
    assert!(!retired[0].exists());
  }
}
