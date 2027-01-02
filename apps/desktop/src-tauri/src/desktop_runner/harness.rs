//! Where runs execute. The runner owns the socket, the journal and every
//! position in a run's stream; a harness host only runs what it accepted and
//! reports what it produces through the run's [`RunSink`].

use std::num::NonZeroU32;
use std::sync::Arc;

use tokio::sync::watch;

use super::journal::{AccountReports, Recorded, SharedJournal};
use crate::runner_protocol::{
  ApprovalKind, CompletionRunStart, DesktopMessage, FolderDiff, FolderDiffOutcome,
  FolderDiffed, FolderRestore, FolderRestoreOutcome, FolderRestored, Harness,
  HarnessReport, JsonObject, LinkedFolderReport, MissingHarness, RejectReason,
  RunAnswer, RunApproval, RunInput, RunOutcome, RunSiteGrants, RunStart,
  RunTokenRefresh, SessionLossReason,
};

/// A run command the host could not take (its harness holder is busy or
/// gone). The runner leaves it unrecorded, so the API's next resend of the
/// command reaches the host again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct NotForwarded;

/// Whether the host took a run command.
pub(crate) type Forwarded = Result<(), NotForwarded>;

/// Where the outcome of one folder restore goes: to the socket, if one is up.
/// An answer that never arrives is asked for again: the API sends the restore
/// again on the next socket, and a restore that was done answers `restored`
/// again without touching the folder.
pub(crate) struct FolderAnswer {
  restore_id: String,
  reports: AccountReports,
}

impl FolderAnswer {
  pub(crate) fn new(restore_id: String, reports: AccountReports) -> Self {
    Self {
      restore_id,
      reports,
    }
  }

  pub(crate) fn send(self, outcome: FolderRestoreOutcome) {
    self
      .reports
      .send_unsequenced(DesktopMessage::FolderRestored(FolderRestored {
        restore_id: self.restore_id,
        outcome,
      }));
  }
}

/// Sends the one `folder.diffed` answer to a `folder.diff` command.
pub(crate) struct FolderDiffAnswer {
  request_id: String,
  reports: AccountReports,
}

impl FolderDiffAnswer {
  pub(crate) fn new(request_id: String, reports: AccountReports) -> Self {
    Self {
      request_id,
      reports,
    }
  }

  pub(crate) fn send(
    self,
    outcome: FolderDiffOutcome,
    changed_file_count: Option<u32>,
  ) {
    self
      .reports
      .send_unsequenced(DesktopMessage::FolderDiffed(FolderDiffed {
        request_id: self.request_id,
        outcome,
        changed_file_count,
      }));
  }
}

/// Runs the commands the API sends. Every call returns promptly; a host does
/// its work on its own tasks and reports through the sink it was handed.
///
/// The runner records a run command once the host took it (`Ok`), and drops
/// every later copy of a recorded one before it reaches the host, also across
/// restarts. A command the host did not take reaches it again when the API
/// resends it, and so does one taken just before the app stopped, ahead of
/// its record: the holder refuses a second response to one request.
pub(crate) trait HarnessHost: Send + Sync + 'static {
  /// The version `hello` reports for the process that runs harnesses.
  fn sidecar_version(&self) -> String;
  /// Check local storage before the journal records a new chat or completion.
  fn check_storage(&self) -> Result<(), RejectReason> {
    Ok(())
  }
  /// Take the run or refuse it. After `Ok`, everything the run produces goes
  /// through `sink`, ending with [`RunOutput::Finished`].
  fn start(&self, start: RunStart, sink: RunSink) -> Result<(), RejectReason>;
  /// Take a completion run or refuse it, like [`HarnessHost::start`]. A host
  /// that runs no completions refuses every one.
  fn start_completion(
    &self,
    _start: CompletionRunStart,
    _sink: RunSink,
  ) -> Result<(), RejectReason> {
    Err(RejectReason::HarnessUnsupported)
  }
  fn input(&self, input: RunInput) -> Forwarded;
  fn approval(&self, approval: RunApproval) -> Forwarded;
  /// Answers to a blocking question the run asked.
  fn answer(&self, answer: RunAnswer) -> Forwarded;
  /// The member's website approvals as they stand now; the newest holds.
  fn site_grants(&self, grants: RunSiteGrants) -> Forwarded;
  fn interrupt(&self, run_id: &str) -> Forwarded;
  fn cancel(&self, run_id: &str) -> Forwarded;
  /// End what the finished run left running in the background; its count of
  /// 0 says that it ended.
  fn stop_background(&self, _run_id: &str) -> Forwarded {
    Err(NotForwarded)
  }
  /// A newer MCP token for the run; an older one never follows it. One the
  /// host did not take is not counted as the newest, so it can come again.
  fn token(&self, refresh: RunTokenRefresh) -> Forwarded;
  /// Put a chat's folder back as the run's checkpoint saved it, and answer
  /// through `answer` once done. A host that cannot restore answers `failed`.
  fn restore_folder(&self, _restore: FolderRestore, answer: FolderAnswer) {
    answer.send(FolderRestoreOutcome::Failed);
  }
  /// Count how many files in a chat's folder differ from the run's checkpoint.
  /// Count only: no file names, paths, or sizes.
  fn diff_folder(&self, _diff: FolderDiff, answer: FolderDiffAnswer) {
    answer.send(FolderDiffOutcome::Failed, None);
  }
  /// The runner is about to connect for `account`; called before every
  /// connection attempt.
  fn connecting(&self, _account: ServedAccount<'_>) {}
  /// Every run the runner's journal holds as accepted and not finished, each
  /// with a sink into that journal, after [`Self::connecting`]. A host picks
  /// up the runs it does not run yet (after an app restart, say) from each
  /// one's journaled position on.
  fn reattach(&self, _runs: Vec<JournaledRun>) {}
}

/// The account a runner connects for.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ServedAccount<'a> {
  /// Names its data on this computer.
  pub(crate) namespace: &'a str,
  pub(crate) api_base_url: &'a str,
}

/// A run the journal holds, for [`HarnessHost::reattach`].
pub(crate) struct JournaledRun {
  pub(crate) run_id: String,
  /// The last position of the host's own source the journal holds an
  /// output for (see [`RunSink::relay_all`]); 0 before the first.
  pub(crate) source_seq: u32,
  pub(crate) sink: RunSink,
}

/// What each harness can do on this computer, for `hello`.
pub(crate) trait HarnessReports: Send + Sync + 'static {
  fn reports(&self) -> Vec<HarnessReport>;
  /// Changes whenever a report may have changed; the runner then sends the
  /// changed ones as `harness.status`. `None` when reports never change.
  fn changes(&self) -> Option<watch::Receiver<u64>> {
    None
  }
  /// The folders linked on this computer as last looked at; the runner sends
  /// them in `hello` and, once they change, as `linked_folders.status`.
  fn linked_folders(&self) -> Vec<LinkedFolderReport> {
    Vec::new()
  }
  /// Every installed harness has been probed, so the reports say what it
  /// can do rather than that it is being checked.
  fn settled(&self) -> bool {
    true
  }
}

/// One thing a run produced, in the order it produced them.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum RunOutput {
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
    /// Where a completed turn ended in that session; `None` otherwise.
    harness_boundary: Option<String>,
    /// Set when the run's session cannot be resumed.
    harness_session_lost: Option<SessionLossReason>,
  },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EmitError {
  /// The message would exceed the frame limit; nothing was recorded.
  TooLarge,
  /// The run finished or is not one the runner holds.
  RunClosed,
  /// The journal could not record it.
  Storage,
  /// The run reached the API's per-run storage limit; only its final
  /// message is still taken.
  Full,
}

/// A run's way back to the API. Each output gets the next position in the
/// run's stream once the journal holds it, whether or not a runner socket is
/// up: the socket sends what the journal holds.
#[derive(Clone)]
pub(crate) struct RunSink {
  run_id: String,
  journal: Arc<SharedJournal>,
}

impl RunSink {
  pub(crate) fn new(run_id: String, journal: Arc<SharedJournal>) -> Self {
    Self { run_id, journal }
  }

  /// Journal an output the host made up itself.
  pub(crate) fn emit(&self, output: RunOutput) -> Result<NonZeroU32, EmitError> {
    self.journal.record_output(&self.run_id, output, None)
  }

  /// Journal outputs in order in one write, each with the position its
  /// source numbered it (the harness holder's own `seq`), if any. The
  /// journal keeps the last such position with the outputs, so a host that
  /// comes back after a restart resumes its source after exactly what the
  /// journal holds. `Err` only when the write failed and nothing was
  /// journaled.
  pub(crate) fn relay_all(
    &self,
    outputs: Vec<(RunOutput, Option<NonZeroU32>)>,
  ) -> Result<Recorded, EmitError> {
    self.journal.record_outputs(&self.run_id, outputs)
  }
}

/// The host until a harness sidecar is installed: every run is refused as
/// having no harness.
pub(crate) struct UnavailableHarnessHost {
  app_version: String,
}

impl UnavailableHarnessHost {
  pub(crate) fn new(app_version: String) -> Self {
    Self { app_version }
  }
}

impl HarnessHost for UnavailableHarnessHost {
  fn sidecar_version(&self) -> String {
    self.app_version.clone()
  }

  fn start(&self, _start: RunStart, _sink: RunSink) -> Result<(), RejectReason> {
    Err(RejectReason::HarnessNotInstalled)
  }

  // Nothing is ever accepted, so the runner never forwards these.
  fn input(&self, _input: RunInput) -> Forwarded {
    Err(NotForwarded)
  }
  fn approval(&self, _approval: RunApproval) -> Forwarded {
    Err(NotForwarded)
  }
  fn answer(&self, _answer: RunAnswer) -> Forwarded {
    Err(NotForwarded)
  }
  fn site_grants(&self, _grants: RunSiteGrants) -> Forwarded {
    Err(NotForwarded)
  }
  fn interrupt(&self, _run_id: &str) -> Forwarded {
    Err(NotForwarded)
  }
  fn cancel(&self, _run_id: &str) -> Forwarded {
    Err(NotForwarded)
  }
  fn token(&self, _refresh: RunTokenRefresh) -> Forwarded {
    Err(NotForwarded)
  }
}

/// Reports every harness as not installed until the installer reports them.
pub(crate) struct NoHarnessReports;

impl HarnessReports for NoHarnessReports {
  fn reports(&self) -> Vec<HarnessReport> {
    Harness::ALL
      .iter()
      .map(|&id| HarnessReport::NotInstalled(MissingHarness { id }))
      .collect()
  }
}
