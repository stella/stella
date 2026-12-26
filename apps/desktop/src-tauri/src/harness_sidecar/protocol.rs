//! Serde types for the harness sidecar's socket protocol, mirroring
//! `packages/agent-engine/src/sidecar/protocol.ts`.
//!
//! Values the runner socket already defines (harnesses, decisions, outcomes,
//! policies, MCP tokens, acks) are the runner protocol's own types, so the
//! host relays them without a translation table. The tests round-trip every
//! message in the sidecar's fixture file and compare each closed list with it.

use std::collections::BTreeMap;
use std::num::NonZeroU32;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::runner_protocol::{
  Ack, ApprovalKind, ApprovalMode, Harness, HarnessCapability, JsonObject, McpBinding,
  ReasoningEffort, RunAnswer, RunApproval, RunAttachment, RunInput, RunOutcome,
  RunPolicy, RunRef, RunSessionLost, RunSiteGrants, RunTokenRefresh, SessionLossReason,
};

pub(crate) const SIDECAR_PROTOCOL: u32 = 13;
/// Largest line either side writes or accepts, in UTF-8 bytes.
pub(crate) const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;
/// Runs one `hello` may resume or list.
pub(crate) const MAX_HELD_RUNS: usize = 1000;
/// Beside a run's folder, the sidecar's checkpoints live under the folder's
/// name with this suffix; removing a folder removes them too.
pub(crate) const CHECKPOINT_STORE_SUFFIX: &str = ".checkpoints";
/// Beside a run's folder, a file still arriving: this prefix and a UUID.
pub(crate) const STAGED_FILE_PREFIX: &str = ".incoming-";
/// Hex characters of the holder's secret.
pub(crate) const SECRET_HEX_LENGTH: usize = 64;

/// A closed string value whose variant list is also its `ALL` list.
macro_rules! wire_values {
  ($name:ident { $($variant:ident => $wire:literal),+ $(,)? }) => {
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    pub(crate) enum $name {
      $(
        #[serde(rename = $wire)]
        $variant,
      )+
    }

    #[cfg_attr(
      not(test),
      allow(dead_code, reason = "the tests compare every closed list with the contract")
    )]
    impl $name {
      #[cfg(test)]
      pub(crate) const ALL: &[Self] = &[$(Self::$variant),+];

      pub(crate) const fn wire_name(self) -> &'static str {
        match self {
          $(Self::$variant => $wire),+
        }
      }
    }
  };
}

wire_values!(Rejection {
  TooLarge => "too_large",
  NotJson => "not_json",
  UnknownType => "unknown_type",
  Invalid => "invalid",
  HelloRepeated => "hello_repeated",
  ProtocolMismatch => "protocol_mismatch",
  UnknownRun => "unknown_run",
  DuplicateRun => "duplicate_run",
  Draining => "draining",
  AtCapacity => "at_capacity",
  OriginMismatch => "origin_mismatch",
});

wire_values!(RestoreOutcome {
  Restored => "restored",
  NoCheckpoint => "no_checkpoint",
  NotNewest => "not_newest",
  FolderBusy => "folder_busy",
  Failed => "failed",
});

wire_values!(DiffOutcome {
  Ok => "ok",
  NoCheckpoint => "no_checkpoint",
  FolderBusy => "folder_busy",
  Failed => "failed",
});

wire_values!(HolderMode {
  Serving => "serving",
  Draining => "draining",
});

wire_values!(ProbeFailure {
  HarnessUnavailable => "harness_unavailable",
  ProtocolViolation => "protocol_violation",
  Unsupported => "unsupported",
});

// Why the member's own Claude Code did not clean a dictation up.
wire_values!(DictationFailure {
  NotReady => "not_ready",
  NeedsLogin => "needs_login",
  UsageLimit => "usage_limit",
  AnswerRefused => "answer_refused",
  Failed => "failed",
});

/// The secret the holder writes next to its socket. `Debug` never prints it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub(crate) struct HolderSecret(pub(crate) String);

impl HolderSecret {
  /// The secret as read from its file; `None` unless it is 32 bytes of hex.
  pub(crate) fn parse(text: &str) -> Option<Self> {
    let text = text.trim();
    (text.len() == SECRET_HEX_LENGTH
      && text
        .bytes()
        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
    .then(|| Self(text.to_owned()))
  }
}

impl std::fmt::Debug for HolderSecret {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    formatter.write_str("HolderSecret(..)")
  }
}

/// Where the host's copy of a run ends; the holder sends what follows.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResumePoint {
  pub(crate) run_id: String,
  pub(crate) after_seq: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostHello {
  pub(crate) protocol: u32,
  pub(crate) secret: HolderSecret,
  pub(crate) app_version: String,
  /// The only upstream the sidecar's MCP proxy forwards to.
  pub(crate) api_origin: String,
  pub(crate) resume: Vec<ResumePoint>,
}

/// What the desktop adds to a harness process's launch beyond its managed
/// home, such as Codex on the user's ChatGPT plan. `Debug` names the
/// variables, never their values: they may name a private channel.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HarnessLaunchSettings {
  /// Passed to Codex as `-c <override>`, in order.
  pub(crate) config_overrides: Vec<String>,
  /// Set in the harness's environment.
  pub(crate) environment: BTreeMap<String, String>,
  /// Removed from the environment the harness inherits.
  pub(crate) removed_environment: Vec<String>,
  /// The client name a credential was registered under; `None` keeps the
  /// adapter's own.
  pub(crate) client_name: Option<String>,
  /// The holder reports the harness process (`harness.process`) and waits
  /// for [`HostMessage::HarnessProcessGranted`] before using it.
  pub(crate) process_grant: bool,
}

impl std::fmt::Debug for HarnessLaunchSettings {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    formatter
      .debug_struct("HarnessLaunchSettings")
      .field("config_overrides", &self.config_overrides.len())
      .field("environment", &self.environment.keys().collect::<Vec<_>>())
      .field("removed_environment", &self.removed_environment)
      .field("client_name", &self.client_name)
      .field("process_grant", &self.process_grant)
      .finish()
  }
}

/// Which managed CLI to run and the stella-owned home it runs with.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HarnessProbe {
  pub(crate) request_id: String,
  pub(crate) harness: Harness,
  pub(crate) executable: String,
  pub(crate) config_dir: String,
  pub(crate) launch: HarnessLaunchSettings,
}

/// A run id or probe request id whose harness process the desktop granted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ProcessRef {
  pub(crate) id: String,
}

/// A harness process that waits for the desktop's grant: `id` is its run id
/// or probe request id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct HarnessProcess {
  pub(crate) id: String,
  pub(crate) pid: NonZeroU32,
}

/// A skill folder a run may load: the skill's name and its absolute path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct SkillFolderRef {
  pub(crate) name: String,
  pub(crate) path: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SidecarRunStart {
  pub(crate) run_id: String,
  pub(crate) thread_id: String,
  pub(crate) harness: Harness,
  pub(crate) executable: String,
  pub(crate) config_dir: String,
  pub(crate) launch: HarnessLaunchSettings,
  pub(crate) workspace_dir: String,
  /// The chat's own cache folder, writable in every sandbox.
  pub(crate) cache_dir: String,
  /// What the run's sandboxed commands may not read, apart from the paths
  /// the run itself is handed: every chat's folder, the app's own data and
  /// the member's credential stores.
  pub(crate) unreadable_paths: Vec<String>,
  /// Where the sidecar keeps each step's output (`<runId>/<stepKey>`: a
  /// `{"bytes":<n>}` header line, then the step's kept bytes): beside the
  /// chat's own folder, whatever folder `workspace_dir` names.
  pub(crate) step_output_dir: String,
  pub(crate) model: String,
  pub(crate) reasoning_effort: Option<ReasoningEffort>,
  pub(crate) instructions: String,
  pub(crate) messages: Vec<JsonObject>,
  pub(crate) session: SidecarRunSession,
  /// Files to copy into `workspace_dir` before the harness starts.
  pub(crate) attachments: Vec<RunAttachment>,
  /// The skill folders listed on this computer; never known to the API.
  pub(crate) skill_folders: Vec<SkillFolderRef>,
  /// Directories of managed tools; the adapter puts them first on `PATH`.
  pub(crate) tool_path: Vec<String>,
  pub(crate) policy: RunPolicy,
  pub(crate) mcp: McpBinding,
}

/// A completion run: one tool-free turn over `messages` in a folder the holder
/// makes and removes, with no MCP server, files or approvals. Its events and
/// finish travel like a run's.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SidecarCompletionStart {
  pub(crate) run_id: String,
  pub(crate) harness: Harness,
  pub(crate) executable: String,
  pub(crate) config_dir: String,
  pub(crate) launch: HarnessLaunchSettings,
  pub(crate) model: String,
  pub(crate) reasoning_effort: Option<ReasoningEffort>,
  pub(crate) instructions: String,
  pub(crate) messages: Vec<JsonObject>,
  /// Images and PDFs the holder copies into the completion's folder and
  /// hands the model.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub(crate) attachments: Vec<RunAttachment>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub(crate) output_schema: Option<JsonObject>,
}

/// The native session a run's turn continues: none, the session whole, a
/// new session holding what it held through `boundary`, which leaves the
/// session itself as it was, or none because the chat's last session cannot
/// be resumed (`reason`), which the turn reports.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum SidecarRunSession {
  Fresh,
  #[serde(rename_all = "camelCase")]
  Resume {
    session_id: String,
  },
  #[serde(rename_all = "camelCase")]
  Fork {
    session_id: String,
    boundary: String,
  },
  Lost {
    reason: SessionLossReason,
  },
}

/// Put a run's folder back as it was before the run, from the checkpoint the
/// run took; answered by [`SidecarMessage::FolderRestored`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderRestore {
  pub(crate) request_id: String,
  pub(crate) workspace_dir: String,
  pub(crate) run_id: String,
}

/// Count how many files in a run's folder changed since its checkpoint;
/// answered by [`SidecarMessage::FolderDiffed`]. Count only: no file names,
/// paths, or sizes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderDiff {
  pub(crate) request_id: String,
  pub(crate) workspace_dir: String,
  pub(crate) run_id: String,
}

/// Start Claude Code for the next dictation's cleanup and give it one
/// throwaway turn. Nothing answers it: a cleanup says what it found.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DictationWarm {
  pub(crate) harness: Harness,
  pub(crate) executable: String,
  pub(crate) config_dir: String,
  pub(crate) launch: HarnessLaunchSettings,
  /// The account and organization the process waits for; it never cleans up
  /// for another.
  pub(crate) owner: String,
  /// How long the process waits, warm, for a dictation.
  pub(crate) idle_ms: u64,
}

/// What a person dictated, or its cleaned-up text. `Debug` never prints it.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub(crate) struct DictatedJson(pub(crate) Value);

impl std::fmt::Debug for DictatedJson {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    formatter.write_str("DictatedJson(..)")
  }
}

/// Clean up one dictation in the waiting Claude Code, which ends with it;
/// answered by [`SidecarMessage::DictationCleaned`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DictationCleanUp {
  pub(crate) request_id: String,
  /// Whose dictation it is: a process waiting for anyone else ends instead.
  pub(crate) owner: String,
  /// The request the API takes, without the model it names.
  pub(crate) request: DictatedJson,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DictationRef {
  pub(crate) request_id: String,
}

/// What the desktop writes to the holder.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub(crate) enum HostMessage {
  #[serde(rename = "hello")]
  Hello(HostHello),
  #[serde(rename = "harness.probe")]
  HarnessProbe(HarnessProbe),
  #[serde(rename = "run.start")]
  RunStart(Box<SidecarRunStart>),
  #[serde(rename = "completion.start")]
  CompletionStart(Box<SidecarCompletionStart>),
  /// A user message for the run's running turn; the holder answers with a
  /// `stella.run-input` chunk on the run's stream.
  #[serde(rename = "run.input")]
  RunInput(RunInput),
  #[serde(rename = "run.approval")]
  RunApproval(RunApproval),
  #[serde(rename = "run.answer")]
  RunAnswer(RunAnswer),
  /// The member's website approvals as they stand now; the newest holds.
  #[serde(rename = "run.site_grants")]
  RunSiteGrants(RunSiteGrants),
  #[serde(rename = "run.interrupt")]
  RunInterrupt(RunRef),
  #[serde(rename = "run.cancel")]
  RunCancel(RunRef),
  #[serde(rename = "run.token")]
  RunToken(RunTokenRefresh),
  /// The API stored the run's messages up to `seq`; cumulative.
  #[serde(rename = "ack")]
  Ack(Ack),
  #[serde(rename = "resume")]
  Resume(ResumePoint),
  #[serde(rename = "harness.process_granted")]
  HarnessProcessGranted(ProcessRef),
  #[serde(rename = "folder.restore")]
  FolderRestore(FolderRestore),
  #[serde(rename = "folder.diff")]
  FolderDiff(FolderDiff),
  /// End what the run's completed turn left running in the background;
  /// answered by its next [`SidecarMessage::BackgroundTasks`] of 0.
  #[serde(rename = "background.stop")]
  BackgroundStop(RunRef),
  #[serde(rename = "dictation.warm")]
  DictationWarm(DictationWarm),
  #[serde(rename = "dictation.cool")]
  DictationCool(DictationRef),
  #[serde(rename = "dictation.clean_up")]
  DictationCleanUp(DictationCleanUp),
  #[serde(rename = "dictation.cancel")]
  DictationCancel(DictationRef),
  #[serde(rename = "drain")]
  Drain,
  #[serde(rename = "shutdown")]
  Shutdown,
}

impl HostMessage {
  pub(crate) const TAGS: &[&str] = &[
    "hello",
    "harness.probe",
    "run.start",
    "completion.start",
    "run.input",
    "run.approval",
    "run.answer",
    "run.site_grants",
    "run.interrupt",
    "run.cancel",
    "run.token",
    "ack",
    "resume",
    "harness.process_granted",
    "folder.restore",
    "folder.diff",
    "background.stop",
    "dictation.warm",
    "dictation.cool",
    "dictation.clean_up",
    "dictation.cancel",
    "drain",
    "shutdown",
  ];

  /// The type a holder's rejection names, as the log shows it: one of
  /// `TAGS`, or `other` for anything else the refused line called its type.
  pub(crate) fn logged_tag(tag: Option<&str>) -> &'static str {
    match tag {
      None => "",
      Some(tag) => Self::TAGS
        .iter()
        .copied()
        .find(|known| *known == tag)
        .unwrap_or("other"),
    }
  }
}

/// A run the holder holds: running, or finished and not yet acked.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HeldRun {
  pub(crate) run_id: String,
  pub(crate) harness: Harness,
  /// The run's latest `seq`; 0 before its first message.
  pub(crate) last_seq: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SidecarHello {
  pub(crate) protocol: u32,
  pub(crate) sidecar_version: String,
  pub(crate) mode: HolderMode,
  pub(crate) runs: Vec<HeldRun>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProbedModel {
  pub(crate) id: String,
  pub(crate) label: String,
  pub(crate) is_default: bool,
  pub(crate) reasoning_efforts: Vec<ReasoningEffort>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub(crate) enum ProbeOutcome {
  #[serde(rename = "ready", rename_all = "camelCase")]
  Ready {
    version: String,
    capabilities: Vec<HarnessCapability>,
    approval_modes: Vec<ApprovalMode>,
    models: Vec<ProbedModel>,
  },
  #[serde(rename = "needs_login")]
  NeedsLogin { version: String },
  #[serde(rename = "limit_until", rename_all = "camelCase")]
  LimitUntil { version: String, resets_at: String },
  /// A version the compatibility policy refuses for this desktop release.
  #[serde(rename = "unsupported", rename_all = "camelCase")]
  Unsupported {
    version: String,
    recommended_version: Option<String>,
  },
  #[serde(rename = "failed")]
  Failed {
    reason: ProbeFailure,
    message: String,
  },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HarnessProbed {
  pub(crate) request_id: String,
  pub(crate) harness: Harness,
  pub(crate) outcome: ProbeOutcome,
}

/// A TanStack `StreamChunk`, relayed unread; only its `type` is required.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "JsonObject", into = "JsonObject")]
pub(crate) struct Chunk(pub(crate) JsonObject);

impl TryFrom<JsonObject> for Chunk {
  type Error = &'static str;

  fn try_from(object: JsonObject) -> Result<Self, Self::Error> {
    match object.get("type") {
      Some(Value::String(_)) => Ok(Self(object)),
      _ => Err("a chunk names its type"),
    }
  }
}

impl From<Chunk> for JsonObject {
  fn from(chunk: Chunk) -> Self {
    chunk.0
  }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SidecarRunEvent {
  pub(crate) run_id: String,
  pub(crate) seq: NonZeroU32,
  pub(crate) chunk: Chunk,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SidecarApprovalRequest {
  pub(crate) run_id: String,
  pub(crate) seq: NonZeroU32,
  pub(crate) request_id: String,
  pub(crate) kind: ApprovalKind,
  pub(crate) summary: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SidecarRunFinished {
  pub(crate) run_id: String,
  pub(crate) seq: NonZeroU32,
  pub(crate) outcome: RunOutcome,
  pub(crate) harness_session_id: Option<String>,
  /// Where a completed turn ended in that session; `None` otherwise.
  pub(crate) harness_boundary: Option<String>,
  /// Set when the run's session cannot be resumed; it then names none.
  pub(crate) harness_session_lost: Option<SessionLossReason>,
}

/// The answer to a folder restore; it names no file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderRestored {
  pub(crate) request_id: String,
  pub(crate) outcome: RestoreOutcome,
}

/// The answer to a count-only folder diff: count only, no file names, paths, or sizes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderDiffed {
  pub(crate) request_id: String,
  pub(crate) outcome: DiffOutcome,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub(crate) changed_file_count: Option<u32>,
}

/// How many tasks the harness process a finished run's completed turn kept
/// runs in the background, while its chat waits for the next turn; 0 once
/// there are none. The latest count per run is what holds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackgroundTasks {
  pub(crate) run_id: String,
  pub(crate) count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum DictationOutcome {
  /// The segments the API's answer would hold.
  Cleaned { segments: DictatedJson },
  Failed {
    reason: DictationFailure,
    /// Whether a warm process took the dictation and failed at it.
    warm: bool,
  },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DictationCleaned {
  pub(crate) request_id: String,
  pub(crate) outcome: DictationOutcome,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Rejected {
  pub(crate) reason: Rejection,
  pub(crate) message_type: Option<String>,
  pub(crate) run_id: Option<String>,
}

/// What the holder writes to the desktop.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub(crate) enum SidecarMessage {
  #[serde(rename = "hello")]
  Hello(SidecarHello),
  #[serde(rename = "harness.probed")]
  HarnessProbed(HarnessProbed),
  #[serde(rename = "harness.process")]
  HarnessProcess(HarnessProcess),
  #[serde(rename = "run.event")]
  RunEvent(SidecarRunEvent),
  #[serde(rename = "run.approval_request")]
  RunApprovalRequest(SidecarApprovalRequest),
  #[serde(rename = "run.finished")]
  RunFinished(SidecarRunFinished),
  #[serde(rename = "folder.restored")]
  FolderRestored(FolderRestored),
  #[serde(rename = "folder.diffed")]
  FolderDiffed(FolderDiffed),
  #[serde(rename = "background.tasks")]
  BackgroundTasks(BackgroundTasks),
  /// A kept process could not save its finished run's session, as it said
  /// when it exited.
  #[serde(rename = "run.session_lost")]
  RunSessionLost(RunSessionLost),
  /// The processes that ran for dictations when the holder was told to end
  /// the waiting one have exited.
  #[serde(rename = "dictation.cooled")]
  DictationCooled(DictationRef),
  #[serde(rename = "dictation.cleaned")]
  DictationCleaned(DictationCleaned),
  #[serde(rename = "rejected")]
  Rejected(Rejected),
}

impl SidecarMessage {
  #[cfg(test)]
  pub(crate) const TAGS: &[&str] = &[
    "hello",
    "harness.probed",
    "harness.process",
    "run.event",
    "run.approval_request",
    "run.finished",
    "folder.restored",
    "folder.diffed",
    "background.tasks",
    "run.session_lost",
    "dictation.cooled",
    "dictation.cleaned",
    "rejected",
  ];
}

#[cfg(test)]
mod tests {
  use std::collections::BTreeSet;

  use serde::de::DeserializeOwned;

  use super::*;

  const FIXTURES: &str = include_str!(
    "../../../../../packages/agent-engine/src/sidecar/protocol.fixtures.json"
  );

  fn fixtures() -> Value {
    serde_json::from_str(FIXTURES).expect("sidecar fixtures are JSON")
  }

  fn entries<'a>(fixtures: &'a Value, path: &str) -> &'a [Value] {
    fixtures
      .pointer(path)
      .and_then(Value::as_array)
      .unwrap_or_else(|| panic!("fixture list {path}"))
  }

  fn round_trip<T: Serialize + DeserializeOwned>(message: &Value) -> Value {
    let parsed: T = serde_json::from_value(message.clone())
      .unwrap_or_else(|error| panic!("{message} does not parse: {error}"));
    serde_json::to_value(parsed).expect("message serializes")
  }

  fn listed(fixtures: &Value, name: &str) -> BTreeSet<String> {
    entries(fixtures, &format!("/vocabulary/{name}"))
      .iter()
      .map(|value| value.as_str().expect("vocabulary value").to_owned())
      .collect()
  }

  fn names(values: impl IntoIterator<Item = &'static str>) -> BTreeSet<String> {
    values.into_iter().map(str::to_owned).collect()
  }

  #[test]
  fn every_valid_message_round_trips_unchanged() {
    let fixtures = fixtures();
    for message in entries(&fixtures, "/valid/host") {
      assert_eq!(&round_trip::<HostMessage>(message), message);
    }
    for message in entries(&fixtures, "/valid/sidecar") {
      assert_eq!(&round_trip::<SidecarMessage>(message), message);
    }
  }

  #[test]
  fn sidecar_messages_the_contract_rejects_do_not_parse() {
    let fixtures = fixtures();
    for case in entries(&fixtures, "/rejected/sidecar") {
      assert!(
        serde_json::from_value::<SidecarMessage>(case["message"].clone()).is_err(),
        "{}",
        case["name"]
      );
    }
  }

  #[test]
  fn closed_values_match_the_contract() {
    let fixtures = fixtures();
    let cases = [
      ("hostMessageTypes", names(HostMessage::TAGS.iter().copied())),
      ("messageTypes", names(SidecarMessage::TAGS.iter().copied())),
      (
        "rejections",
        names(Rejection::ALL.iter().map(|value| value.wire_name())),
      ),
      (
        "probeFailures",
        names(ProbeFailure::ALL.iter().map(|value| value.wire_name())),
      ),
      (
        "dictationFailures",
        names(DictationFailure::ALL.iter().map(|value| value.wire_name())),
      ),
      (
        "holderModes",
        names(HolderMode::ALL.iter().map(|value| value.wire_name())),
      ),
      (
        "restoreOutcomes",
        names(RestoreOutcome::ALL.iter().map(|value| value.wire_name())),
      ),
      (
        "diffOutcomes",
        names(DiffOutcome::ALL.iter().map(|value| value.wire_name())),
      ),
    ];
    for (name, rust) in cases {
      assert_eq!(rust, listed(&fixtures, name), "{name}");
    }
  }

  #[test]
  fn every_host_tag_serializes_as_listed() {
    let fixtures = fixtures();
    let tags: BTreeSet<String> = entries(&fixtures, "/valid/host")
      .iter()
      .map(|message| {
        let parsed: HostMessage = serde_json::from_value(message.clone()).unwrap();
        serde_json::to_value(parsed).unwrap()["type"]
          .as_str()
          .unwrap()
          .to_owned()
      })
      .collect();
    assert_eq!(tags, names(HostMessage::TAGS.iter().copied()));
  }

  #[test]
  fn protocol_and_limits_match_the_contract() {
    let fixtures = fixtures();
    assert_eq!(fixtures["vocabulary"]["protocol"], SIDECAR_PROTOCOL);
    assert_eq!(
      fixtures["vocabulary"]["maxLineBytes"].as_u64(),
      u64::try_from(MAX_LINE_BYTES).ok()
    );
    assert_eq!(
      fixtures["vocabulary"]["maxHeldRuns"].as_u64(),
      u64::try_from(MAX_HELD_RUNS).ok()
    );
    assert_eq!(
      fixtures["vocabulary"]["checkpointStoreSuffix"].as_str(),
      Some(CHECKPOINT_STORE_SUFFIX)
    );
    assert_eq!(
      fixtures["vocabulary"]["stagedFilePrefix"].as_str(),
      Some(STAGED_FILE_PREFIX)
    );
  }

  #[test]
  fn tokens_the_secret_and_dictated_text_stay_out_of_debug_output() {
    let fixtures = fixtures();
    let secret = "ab".repeat(32);
    for message in entries(&fixtures, "/valid/host") {
      let parsed: HostMessage = serde_json::from_value(message.clone()).unwrap();
      let debug = format!("{parsed:?}");
      for token in ["run-token-1", "run-token-2", secret.as_str(), "tenant by"] {
        assert!(!debug.contains(token), "{debug}");
      }
    }
    for message in entries(&fixtures, "/valid/sidecar") {
      let parsed: SidecarMessage = serde_json::from_value(message.clone()).unwrap();
      assert!(!format!("{parsed:?}").contains("Send the lease"));
    }
  }

  #[test]
  fn a_secret_is_read_only_as_32_bytes_of_lowercase_hex() {
    let secret = "ab".repeat(32);
    assert_eq!(
      HolderSecret::parse(&format!("{secret}\n")),
      Some(HolderSecret(secret.clone()))
    );
    for refused in [
      String::new(),
      "ab".repeat(31),
      "AB".repeat(32),
      format!("{}zz", "ab".repeat(31)),
    ] {
      assert_eq!(HolderSecret::parse(&refused), None, "{refused}");
    }
  }

  #[test]
  fn a_rejection_is_logged_with_a_known_message_type_only() {
    for &tag in HostMessage::TAGS {
      assert_eq!(HostMessage::logged_tag(Some(tag)), tag);
    }
    assert_eq!(
      HostMessage::logged_tag(Some("Summarise the lease")),
      "other"
    );
    assert_eq!(HostMessage::logged_tag(None), "");
  }
}
