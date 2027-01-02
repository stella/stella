//! Serde types for the desktop runner socket, mirroring
//! `@stll/api-contract/desktop-runner`.
//!
//! The tests round-trip every message in the contract's shared fixture file
//! and compare each closed value list, the socket path, the installation
//! header, the close codes and the timings with it, so a field, tag or value
//! that differs from the API fails here.

use std::{collections::BTreeMap, num::NonZeroU32, time::Duration};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub(crate) const PROTOCOL: u32 = 7;
/// Server capability advertised in `welcome` when the API understands
/// `RejectReason::DiskFull`; absent in older servers, which receive
/// `RejectReason::AtCapacity` instead.
pub(crate) const SERVER_CAP_DISK_FULL_REJECTION: &str = "disk_full_rejection";
/// Largest frame either side sends or accepts, in UTF-8 bytes.
pub(crate) const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
/// Sequenced messages one run may store; the API refuses more.
pub(crate) const MAX_MESSAGES_PER_RUN: u32 = 20_000;
/// UTF-8 bytes of sequenced messages one run may store.
pub(crate) const MAX_MESSAGE_BYTES_PER_RUN: u64 = 64 * 1024 * 1024;
/// How long a run may wait for its computer to connect before the API gives
/// it up as not reached.
pub(crate) const UNACCEPTED_RUN: Duration = Duration::from_millis(120_000);
/// Where the runner socket lives under the API base URL.
pub(crate) const PATH: &str = "/v1/desktop/runner";
/// Names the installation the socket belongs to.
pub(crate) const DESKTOP_ID_HEADER: &str = "stella-desktop-id";
/// The API pings this often and closes a socket after two silent intervals.
pub(crate) const PING_INTERVAL: Duration = Duration::from_millis(20_000);
/// The API closes a socket that sent no `hello` within this.
pub(crate) const HELLO_TIMEOUT: Duration = Duration::from_millis(10_000);
/// The close code of a frame the contract rejects; its reason says why.
pub(crate) const POLICY_VIOLATION_CODE: u16 = 1008;
/// Questions one `run.answer` may answer.
pub(crate) const MAX_ANSWERED_QUESTIONS: usize = 32;
/// Answers one question may take.
pub(crate) const MAX_ANSWERS_PER_QUESTION: usize = 64;
/// UTF-16 code units of one answer, as the API counts them.
pub(crate) const MAX_ANSWER_LENGTH: usize = 16_384;
/// UTF-16 code units of a question id.
pub(crate) const MAX_QUESTION_ID_LENGTH: usize = 256;
/// UTF-16 code units of the text one `run.input` steers a running turn with
/// (`DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH`).
pub(crate) const MAX_INPUT_TEXT_LENGTH: usize = 65_536;

/// Why the API closed a runner socket, with the contract's key for each.
macro_rules! close_codes {
  ($($variant:ident => $key:literal, $code:literal, $reason:literal);+ $(;)?) => {
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(crate) enum CloseCode {
      $($variant,)+
    }

    impl CloseCode {
      pub(crate) fn from_code(code: u16) -> Option<Self> {
        match code {
          $($code => Some(Self::$variant),)+
          _ => None,
        }
      }

      #[cfg(test)]
      const ALL: &[Self] = &[$(Self::$variant),+];

      #[cfg(test)]
      const fn contract(self) -> (&'static str, u16, &'static str) {
        match self {
          $(Self::$variant => ($key, $code, $reason),)+
        }
      }
    }
  };
}

close_codes! {
  GoingAway => "goingAway", 1001, "going_away";
  UnsupportedData => "unsupportedData", 1003, "binary_frame";
  TooLarge => "tooLarge", 1009, "too_large";
  InternalError => "internalError", 1011, "internal_error";
  Overloaded => "overloaded", 1013, "overloaded";
  UpgradeRequired => "upgradeRequired", 4001, "upgrade_required";
  Superseded => "superseded", 4002, "superseded";
  HeartbeatTimeout => "heartbeatTimeout", 4003, "heartbeat_timeout";
  SequenceGap => "sequenceGap", 4004, "sequence_gap";
  HelloTimeout => "helloTimeout", 4005, "hello_timeout";
  UnknownRun => "unknownRun", 4006, "unknown_run";
  TooManyRunners => "tooManyRunners", 4007, "too_many_runners";
  CredentialRevoked => "credentialRevoked", 4008, "credential_revoked";
  FeatureDisabled => "featureDisabled", 4009, "feature_disabled";
}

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
      pub(crate) const ALL: &[Self] = &[$(Self::$variant),+];

      pub(crate) const fn wire_name(self) -> &'static str {
        match self {
          $(Self::$variant => $wire),+
        }
      }
    }
  };
}

/// An internally tagged union whose variant list is also its `TAGS` list.
macro_rules! wire_union {
  ($name:ident tagged $tag:literal { $($variant:ident($payload:ty) => $wire:literal),+ $(,)? }) => {
    #[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
    #[serde(tag = $tag)]
    pub(crate) enum $name {
      $(
        #[serde(rename = $wire)]
        $variant($payload),
      )+
    }

    impl $name {
      #[cfg(test)]
      pub(crate) const TAGS: &[&str] = &[$($wire),+];
    }
  };
}

wire_values!(Harness {
  Codex => "codex",
  ClaudeCode => "claude-code",
  Opencode => "opencode",
  Antigravity => "antigravity",
});

wire_values!(HarnessCapability {
  Approvals => "approvals",
  Interrupt => "interrupt",
  Resume => "resume",
  ImageInput => "image_input",
  Steer => "steer",
  Fork => "fork",
  Completion => "completion",
  CompletionAttachments => "completion_attachments",
  NetworkPolicy => "network_policy",
  NetworkAsk => "network_ask",
  PartialAnswers => "partial_answers",
});

// What the desktop can do beside running harnesses: the API sends
// `run.background_stop` only to one that lists `background_stop`, and a
// standing permission for web search only to one that lists its capability.
wire_values!(DesktopCapability {
  BackgroundStop => "background_stop",
  WebSearchPermission => "web_search_permission",
});

wire_values!(AgentPermissionType { WebSearch => "web_search" });

wire_values!(RejectReason {
  HarnessNotInstalled => "harness_not_installed",
  HarnessNeedsLogin => "harness_needs_login",
  HarnessLimited => "harness_limited",
  HarnessUnsupported => "harness_unsupported",
  HarnessUnavailable => "harness_unavailable",
  HarnessVersionUnavailable => "harness_version_unavailable",
  ModelUnavailable => "model_unavailable",
  PolicyUnsupported => "policy_unsupported",
  NetworkPolicyUnsupported => "network_policy_unsupported",
  AtCapacity => "at_capacity",
  DiskFull => "disk_full",
  RunTooLarge => "run_too_large",
  UnknownRun => "unknown_run",
  FolderBusy => "folder_busy",
  FolderUnlinked => "folder_unlinked",
  FolderOffline => "folder_offline",
  FolderMoved => "folder_moved",
  FolderProtected => "folder_protected",
  FolderUnreadable => "folder_unreadable",
});

// How a folder linked on the computer stands, as `hello` and
// `linked_folders.status` report it.
wire_values!(LinkedFolderState {
  Available => "available",
  Offline => "offline",
  Moved => "moved",
  Protected => "protected",
  Unreadable => "unreadable",
});

wire_values!(FolderRestoreOutcome {
  Restored => "restored",
  NoCheckpoint => "no_checkpoint",
  NotNewest => "not_newest",
  FolderBusy => "folder_busy",
  Failed => "failed",
});

wire_values!(FolderDiffOutcome {
  Ok => "ok",
  NoCheckpoint => "no_checkpoint",
  FolderBusy => "folder_busy",
  Failed => "failed",
});

wire_values!(HarnessUnavailableReason {
  HarnessFailed => "harness_failed",
  UnexpectedAnswer => "unexpected_answer",
  ProbeFailed => "probe_failed",
});

wire_values!(ApprovalKind {
  Command => "command",
  FileChange => "file_change",
  McpTool => "mcp_tool",
  Tool => "tool",
});

wire_values!(ApprovalDecision {
  Approve => "approve",
  ApproveForSession => "approve_for_session",
  Deny => "deny",
});

wire_values!(RunOutcome {
  Completed => "completed",
  Interrupted => "interrupted",
  Cancelled => "cancelled",
  Failed => "failed",
  LimitReached => "limit_reached",
  NeedsLogin => "needs_login",
});

// Why a run's harness session cannot be resumed. `SessionNotSaved`: the
// harness could not save the session's latest turns.
wire_values!(SessionLossReason {
  SessionNotSaved => "session_not_saved",
});

// A chat run's sandbox: writes stay in its folder, and the network is open
// or limited by the organization (nothing, the listed hosts, or those and
// each host the member allows when asked).
wire_values!(NetworkPolicy {
  Open => "open",
  Closed => "closed",
  Allowlist => "allowlist",
  Ask => "ask",
});

impl NetworkPolicy {
  /// The capabilities a harness reports to run on this network.
  pub(crate) fn required_capabilities(self) -> &'static [HarnessCapability] {
    match self {
      Self::Open => &[],
      Self::Closed | Self::Allowlist => &[HarnessCapability::NetworkPolicy],
      Self::Ask => &[
        HarnessCapability::NetworkPolicy,
        HarnessCapability::NetworkAsk,
      ],
    }
  }

  /// Whether this network lists hosts (`allowedDomains`).
  fn lists_hosts(self) -> bool {
    matches!(self, Self::Allowlist | Self::Ask)
  }
}

wire_values!(FsPolicy { Workspace => "workspace" });

// A completion run's sandbox: nothing beyond its model, and no files.
wire_values!(CompletionNetworkPolicy { Closed => "closed" });

wire_values!(CompletionFsPolicy { None => "none" });

// What a run is: a chat run names no kind, a completion run names its own.
wire_values!(ChatRunKind { Chat => "chat" });

wire_values!(CompletionRunKind { Completion => "completion" });

// How much a run asks before it acts, from the mode that does least on its
// own; `Ask` is every harness's default.
wire_values!(ApprovalMode {
  Plan => "plan",
  Ask => "ask",
  Auto => "auto",
  FullAuto => "full_auto",
});

// The effort a run asks the model for, weakest first.
wire_values!(ReasoningEffort {
  None => "none",
  Minimal => "minimal",
  Low => "low",
  Medium => "medium",
  High => "high",
  Xhigh => "xhigh",
  Max => "max",
});

/// A run-scoped MCP token. `Debug` never prints it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub(crate) struct McpToken(pub(crate) String);

impl std::fmt::Debug for McpToken {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    formatter.write_str("McpToken(..)")
  }
}

/// Answers to a blocking question, keyed by question id: option labels or
/// free text. They may hold a secret the question asked for, so `Debug`
/// prints only the question ids. Parsing enforces the contract's bounds.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "BTreeMap<String, Vec<String>>")]
pub(crate) struct QuestionAnswers(BTreeMap<String, Vec<String>>);

impl QuestionAnswers {
  pub(crate) fn question_ids(&self) -> impl Iterator<Item = &str> {
    self.0.keys().map(String::as_str)
  }
}

fn utf16_length(value: &str) -> usize {
  value.encode_utf16().count()
}

impl TryFrom<BTreeMap<String, Vec<String>>> for QuestionAnswers {
  type Error = String;

  fn try_from(answers: BTreeMap<String, Vec<String>>) -> Result<Self, Self::Error> {
    if answers.len() > MAX_ANSWERED_QUESTIONS {
      return Err(format!(
        "at most {MAX_ANSWERED_QUESTIONS} questions are answered at once"
      ));
    }
    for (id, given) in &answers {
      if id.is_empty() || utf16_length(id) > MAX_QUESTION_ID_LENGTH {
        return Err("a question id is empty or too long".to_owned());
      }
      if given.len() > MAX_ANSWERS_PER_QUESTION
        || given
          .iter()
          .any(|answer| utf16_length(answer) > MAX_ANSWER_LENGTH)
      {
        return Err(format!("the answers to question {id} exceed the limits"));
      }
    }
    Ok(Self(answers))
  }
}

impl std::fmt::Debug for QuestionAnswers {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    formatter.debug_set().entries(self.question_ids()).finish()
  }
}

/// A TanStack `StreamChunk` or `ModelMessage`, relayed without reading it.
pub(crate) type JsonObject = Map<String, Value>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HarnessModel {
  pub(crate) id: String,
  pub(crate) label: String,
  /// The model the harness runs when none is named; the chat offers it
  /// first as the recommended one. Sent only when set.
  #[serde(default, skip_serializing_if = "std::ops::Not::not")]
  pub(crate) is_default: bool,
  /// The efforts a run of this model may ask for; empty when there is no choice.
  pub(crate) reasoning_efforts: Vec<ReasoningEffort>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReadyHarness {
  pub(crate) id: Harness,
  pub(crate) version: String,
  pub(crate) capabilities: Vec<HarnessCapability>,
  /// The approval modes this desktop can run the harness in; lists `Ask`.
  pub(crate) approval_modes: Vec<ApprovalMode>,
  pub(crate) models: Vec<HarnessModel>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct SignedOutHarness {
  pub(crate) id: Harness,
  pub(crate) version: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LimitedHarness {
  pub(crate) id: Harness,
  pub(crate) version: String,
  pub(crate) resets_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct MissingHarness {
  pub(crate) id: Harness,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct UnsupportedHarness {
  pub(crate) id: Harness,
  /// `None` when this desktop cannot run the harness at any version.
  pub(crate) version: Option<String>,
}

/// An installed harness this desktop could not check, so it can neither offer
/// it nor say it is unsupported.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct UnavailableHarness {
  pub(crate) id: Harness,
  pub(crate) reason: HarnessUnavailableReason,
}

wire_union!(HarnessReport tagged "state" {
  Ready(ReadyHarness) => "ready",
  NeedsLogin(SignedOutHarness) => "needs_login",
  LimitUntil(LimitedHarness) => "limit_until",
  NotInstalled(MissingHarness) => "not_installed",
  Unsupported(UnsupportedHarness) => "unsupported",
  Unavailable(UnavailableHarness) => "unavailable",
});

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActiveRun {
  pub(crate) run_id: String,
  pub(crate) last_seq: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Hello {
  pub(crate) protocol: u32,
  pub(crate) app_version: String,
  pub(crate) sidecar_version: String,
  pub(crate) harnesses: Vec<HarnessReport>,
  pub(crate) active_runs: Vec<ActiveRun>,
  #[serde(default)]
  pub(crate) linked_folders: Vec<LinkedFolderReport>,
  #[serde(default)]
  pub(crate) capabilities: Vec<DesktopCapability>,
}

/// A folder the member linked on this computer, as the API knows it: its id
/// and name, never its path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct LinkedFolderReport {
  pub(crate) id: FolderId,
  pub(crate) name: String,
  pub(crate) state: LinkedFolderState,
}

/// Every linked folder, sent whenever the list or a folder's state changed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct LinkedFoldersStatus {
  pub(crate) folders: Vec<LinkedFolderReport>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct HarnessStatus {
  pub(crate) harness: HarnessReport,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunRef {
  pub(crate) run_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunRejected {
  pub(crate) run_id: String,
  pub(crate) reason: RejectReason,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunEvent {
  pub(crate) run_id: String,
  pub(crate) seq: NonZeroU32,
  pub(crate) chunk: JsonObject,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunApprovalRequest {
  pub(crate) run_id: String,
  pub(crate) seq: NonZeroU32,
  pub(crate) request_id: String,
  pub(crate) kind: ApprovalKind,
  pub(crate) summary: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunFinished {
  pub(crate) run_id: String,
  pub(crate) seq: NonZeroU32,
  pub(crate) outcome: RunOutcome,
  pub(crate) harness_session_id: Option<String>,
  /// Where a completed turn ended in that session; `None` otherwise.
  #[serde(default)]
  pub(crate) harness_boundary: Option<String>,
  /// Set when the run's session cannot be resumed: the API drops it.
  #[serde(default)]
  pub(crate) harness_session_lost: Option<SessionLossReason>,
}

/// How many tasks the harness process a finished run left behind keeps
/// running in the background; 0 once none. Not sequenced: the latest count
/// holds, and every live one is sent again after each `welcome`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunBackground {
  pub(crate) run_id: String,
  pub(crate) count: u32,
}

/// The harness process a finished run's completed turn kept could not save
/// the run's session, as it said only when it exited, after the run's
/// `run.finished`. Not sequenced: the desktop keeps it while the app runs and
/// sends it again after each `welcome`; the API applies it once. The sidecar
/// reports it in the same shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunSessionLost {
  pub(crate) run_id: String,
  pub(crate) reason: SessionLossReason,
}

/// How a folder restore ended; it names no file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderRestored {
  pub(crate) restore_id: String,
  pub(crate) outcome: FolderRestoreOutcome,
}

/// How a count-only folder diff ended: count only, no file names, paths, or sizes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderDiffed {
  pub(crate) request_id: String,
  pub(crate) outcome: FolderDiffOutcome,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub(crate) changed_file_count: Option<u32>,
}

wire_union!(DesktopMessage tagged "type" {
  Hello(Hello) => "hello",
  HarnessStatus(HarnessStatus) => "harness.status",
  RunAccepted(RunRef) => "run.accepted",
  RunRejected(RunRejected) => "run.rejected",
  RunEvent(RunEvent) => "run.event",
  RunApprovalRequest(RunApprovalRequest) => "run.approval_request",
  RunFinished(RunFinished) => "run.finished",
  FolderRestored(FolderRestored) => "folder.restored",
  FolderDiffed(FolderDiffed) => "folder.diffed",
  LinkedFoldersStatus(LinkedFoldersStatus) => "linked_folders.status",
  RunBackground(RunBackground) => "run.background",
  RunSessionLost(RunSessionLost) => "run.session_lost",
});

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResumePoint {
  pub(crate) run_id: String,
  pub(crate) ack_seq: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Welcome {
  pub(crate) protocol: u32,
  pub(crate) resume: Vec<ResumePoint>,
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub(crate) capabilities: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpgradeRequired {
  pub(crate) minimum_protocol: u32,
  pub(crate) current_protocol: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Reconnect {
  pub(crate) after_ms: u32,
}

/// One thing the member lets the run's agent do without asking. A kind or a
/// field this desktop does not know fails the whole message: read without it,
/// the permission would allow more than the member stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub(crate) enum AgentPermission {
  #[serde(rename = "web_search")]
  WebSearch {},
}

/// The member's standing permissions, handed to the sidecar as the API sent
/// them: what the agent does without asking, and the kinds an approval of
/// this run may be made lasting for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct AgentPermissions {
  granted: Vec<AgentPermission>,
  offered: Vec<AgentPermissionType>,
}

/// A chat run's sandbox and approval mode. The network is the organization's
/// limit, handed to the sidecar as the API sent it: `allowed_domains` comes
/// with an `allowlist` (at least one host) or `ask` network and only with
/// them, so a policy that says otherwise does not parse and the run is
/// refused rather than run open.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "RunPolicyFields", into = "RunPolicyFields")]
pub(crate) struct RunPolicy {
  pub(crate) network: NetworkPolicy,
  pub(crate) allowed_domains: Option<AllowedDomains>,
  pub(crate) fs: FsPolicy,
  pub(crate) approvals: ApprovalMode,
  /// The websites the member always allows browser steps on, handed to the
  /// sidecar as the API sent them; the sidecar's browser gate reads them.
  pub(crate) browser_site_grants: Vec<String>,
  pub(crate) agent_permissions: Option<AgentPermissions>,
}

/// `RunPolicy` as it is written, before its network is checked.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct RunPolicyFields {
  network: NetworkPolicy,
  #[serde(
    default,
    rename = "allowedDomains",
    skip_serializing_if = "Option::is_none"
  )]
  allowed_domains: Option<AllowedDomains>,
  fs: FsPolicy,
  approvals: ApprovalMode,
  #[serde(
    default,
    rename = "browserSiteGrants",
    skip_serializing_if = "Vec::is_empty"
  )]
  browser_site_grants: Vec<String>,
  #[serde(
    default,
    rename = "agentPermissions",
    skip_serializing_if = "Option::is_none"
  )]
  agent_permissions: Option<AgentPermissions>,
}

impl TryFrom<RunPolicyFields> for RunPolicy {
  type Error = &'static str;

  fn try_from(fields: RunPolicyFields) -> Result<Self, Self::Error> {
    if fields.network.lists_hosts() != fields.allowed_domains.is_some()
      || (fields.network == NetworkPolicy::Allowlist
        && fields
          .allowed_domains
          .as_ref()
          .is_some_and(AllowedDomains::is_empty))
    {
      return Err(
        "allowedDomains comes with an allowlist (at least one host) or ask network and only with them",
      );
    }
    Ok(Self {
      network: fields.network,
      allowed_domains: fields.allowed_domains,
      fs: fields.fs,
      approvals: fields.approvals,
      browser_site_grants: fields.browser_site_grants,
      agent_permissions: fields.agent_permissions,
    })
  }
}

impl From<RunPolicy> for RunPolicyFields {
  fn from(policy: RunPolicy) -> Self {
    Self {
      network: policy.network,
      allowed_domains: policy.allowed_domains,
      fs: policy.fs,
      approvals: policy.approvals,
      browser_site_grants: policy.browser_site_grants,
      agent_permissions: policy.agent_permissions,
    }
  }
}

/// Most hosts one allowlist holds, as the API's contract says.
const MAX_ALLOWED_DOMAINS: usize = 200;
/// A DNS name's longest written form.
const MAX_DOMAIN_LENGTH: usize = 253;

/// The hosts a network lists: each once, each a lowercase DNS name of two
/// labels or more, optionally led by `*.`. An allowlist lists at least one
/// (`RunPolicy`); an ask network may list none.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "Vec<String>", into = "Vec<String>")]
pub(crate) struct AllowedDomains(Vec<String>);

impl AllowedDomains {
  fn is_empty(&self) -> bool {
    self.0.is_empty()
  }
}

fn is_domain_label(label: &str, last: bool) -> bool {
  let bytes = label.as_bytes();
  let (Some(first), Some(end)) = (bytes.first(), bytes.last()) else {
    return false;
  };
  bytes.len() <= 63
    && bytes
      .iter()
      .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
    && *first != b'-'
    && *end != b'-'
    && (!last || first.is_ascii_lowercase())
}

fn is_allowed_domain(domain: &str) -> bool {
  let name = domain.strip_prefix("*.").unwrap_or(domain);
  let labels: Vec<&str> = name.split('.').collect();
  domain.len() <= MAX_DOMAIN_LENGTH
    && labels.len() >= 2
    && labels
      .iter()
      .enumerate()
      .all(|(index, label)| is_domain_label(label, index + 1 == labels.len()))
}

impl TryFrom<Vec<String>> for AllowedDomains {
  type Error = &'static str;

  fn try_from(domains: Vec<String>) -> Result<Self, Self::Error> {
    let distinct: std::collections::BTreeSet<&str> =
      domains.iter().map(String::as_str).collect();
    if domains.len() > MAX_ALLOWED_DOMAINS
      || distinct.len() != domains.len()
      || !domains.iter().all(|domain| is_allowed_domain(domain))
    {
      return Err("allowedDomains is not a list of distinct hosts");
    }
    Ok(Self(domains))
  }
}

impl From<AllowedDomains> for Vec<String> {
  fn from(domains: AllowedDomains) -> Self {
    domains.0
  }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpBinding {
  pub(crate) server_name: String,
  pub(crate) url: String,
  pub(crate) token: McpToken,
  pub(crate) expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunStart {
  /// Absent in the chat runs the API sends; read for a fixture that names it.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub(crate) kind: Option<ChatRunKind>,
  pub(crate) run_id: String,
  /// The folder the run works in; a chat's runs share one.
  pub(crate) folder_id: String,
  /// A folder the member linked on this computer, worked in instead of the
  /// chat's own; the chat's folder still keeps its cache.
  pub(crate) linked_folder_id: Option<FolderId>,
  pub(crate) harness: Harness,
  pub(crate) harness_version: String,
  pub(crate) model: String,
  /// An effort the desktop reported for the model; `None` leaves it to the harness.
  pub(crate) reasoning_effort: Option<ReasoningEffort>,
  pub(crate) harness_session_id: Option<String>,
  /// Set only with `harness_session_id`: the run continues that session as
  /// a new one holding what it held through this boundary.
  #[serde(default)]
  pub(crate) harness_fork_boundary: Option<String>,
  /// Set only without `harness_session_id`: the chat's last session cannot
  /// be resumed, so the run starts a new one and says why.
  #[serde(default)]
  pub(crate) harness_session_lost: Option<SessionLossReason>,
  pub(crate) instructions: String,
  pub(crate) messages: Vec<JsonObject>,
  /// Files the sidecar copies into the run's folder before the harness starts.
  #[serde(default)]
  pub(crate) attachments: Vec<RunAttachment>,
  pub(crate) policy: RunPolicy,
  pub(crate) mcp: McpBinding,
}

/// A completion run's sandbox, which no other value parses as.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct CompletionPolicy {
  pub(crate) network: CompletionNetworkPolicy,
  pub(crate) fs: CompletionFsPolicy,
}

/// One non-interactive turn over `messages`, with no session, folder, files,
/// MCP token or approvals. Its final message is the answer: JSON matching
/// `output_schema` when one is given.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompletionRunStart {
  pub(crate) kind: CompletionRunKind,
  pub(crate) run_id: String,
  pub(crate) harness: Harness,
  pub(crate) harness_version: String,
  pub(crate) model: String,
  pub(crate) reasoning_effort: Option<ReasoningEffort>,
  pub(crate) instructions: String,
  pub(crate) messages: Vec<JsonObject>,
  /// Images and PDFs the model reads with the messages; sent only to a
  /// harness that reports `completion_attachments`.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub(crate) attachments: Vec<RunAttachment>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub(crate) output_schema: Option<JsonObject>,
  pub(crate) policy: CompletionPolicy,
}

/// A `run.start`, told apart by its `kind`: a completion run names it, a chat
/// run does not.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub(crate) enum RunStartCommand {
  Completion(Box<CompletionRunStart>),
  Chat(Box<RunStart>),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunAttachment {
  pub(crate) path: String,
  pub(crate) url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunInput {
  pub(crate) run_id: String,
  pub(crate) input_id: String,
  pub(crate) message: InputMessage,
}

/// The user message a `run.input` carries, relayed as it came. Parsing
/// enforces the contract: role `user` and text content of 1 to
/// `MAX_INPUT_TEXT_LENGTH` UTF-16 code units.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "JsonObject", into = "JsonObject")]
pub(crate) struct InputMessage(JsonObject);

impl TryFrom<JsonObject> for InputMessage {
  type Error = String;

  fn try_from(message: JsonObject) -> Result<Self, Self::Error> {
    if message.get("role").and_then(Value::as_str) != Some("user") {
      return Err("a run input is a user message".to_owned());
    }
    let Some(text) = message.get("content").and_then(Value::as_str) else {
      return Err("a run input's content is its text".to_owned());
    };
    if text.is_empty() || utf16_length(text) > MAX_INPUT_TEXT_LENGTH {
      return Err("a run input's text is empty or too long".to_owned());
    }
    Ok(Self(message))
  }
}

impl From<InputMessage> for JsonObject {
  fn from(message: InputMessage) -> Self {
    message.0
  }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunApproval {
  pub(crate) run_id: String,
  pub(crate) request_id: String,
  pub(crate) decision: ApprovalDecision,
}

/// Answers to a blocking question the run asked. The request id is the id of
/// the question's interrupt in the run's chunks.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunAnswer {
  pub(crate) run_id: String,
  pub(crate) request_id: String,
  pub(crate) answers: QuestionAnswers,
}

/// The member's website approvals as they stand now, for a run that is
/// going: the whole set, the newest `revision` of which holds. The origins
/// are relayed as the API sent them; the sidecar's browser gate reads them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunSiteGrants {
  pub(crate) run_id: String,
  pub(crate) revision: SiteGrantsRevision,
  pub(crate) origins: Vec<String>,
}

/// The id one `run.site_grants` is sent under. Only a UUID names one.
#[derive(
  Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize,
)]
#[serde(try_from = "String", into = "String")]
pub(crate) struct SiteGrantsRevision(uuid::Uuid);

impl TryFrom<String> for SiteGrantsRevision {
  type Error = uuid::Error;

  fn try_from(id: String) -> Result<Self, Self::Error> {
    uuid::Uuid::parse_str(&id).map(Self)
  }
}

impl From<SiteGrantsRevision> for String {
  fn from(id: SiteGrantsRevision) -> Self {
    id.0.to_string()
  }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunTokenRefresh {
  pub(crate) run_id: String,
  pub(crate) token: McpToken,
  pub(crate) expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Ack {
  pub(crate) run_id: String,
  pub(crate) seq: NonZeroU32,
}

/// A chat folder's id. Only a UUID names a folder, so no path rides in it;
/// anything else fails to parse.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub(crate) struct FolderId(uuid::Uuid);

impl FolderId {
  pub(crate) const fn uuid(self) -> uuid::Uuid {
    self.0
  }
}

impl TryFrom<String> for FolderId {
  type Error = uuid::Error;

  fn try_from(id: String) -> Result<Self, Self::Error> {
    uuid::Uuid::parse_str(&id).map(Self)
  }
}

impl From<FolderId> for String {
  fn from(id: FolderId) -> Self {
    id.0.to_string()
  }
}

/// Put a chat's folder back as it was before the run, from the checkpoint the
/// run took. Sent again on a new socket until it is answered.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderRestore {
  pub(crate) restore_id: String,
  pub(crate) folder_id: FolderId,
  /// The linked folder the run worked in, when it worked in one.
  pub(crate) linked_folder_id: Option<FolderId>,
  pub(crate) run_id: String,
}

/// Count how many files in a chat's folder changed since the checkpoint the
/// run took. Count only: no file names, paths, or sizes ever leave the computer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderDiff {
  pub(crate) request_id: String,
  pub(crate) folder_id: FolderId,
  /// The linked folder the run worked in, when it worked in one.
  pub(crate) linked_folder_id: Option<FolderId>,
  pub(crate) run_id: String,
}

wire_union!(ServerMessage tagged "type" {
  Welcome(Welcome) => "welcome",
  UpgradeRequired(UpgradeRequired) => "upgrade_required",
  Reconnect(Reconnect) => "reconnect",
  RunStart(RunStartCommand) => "run.start",
  RunInput(RunInput) => "run.input",
  RunApproval(RunApproval) => "run.approval",
  RunAnswer(RunAnswer) => "run.answer",
  RunSiteGrants(RunSiteGrants) => "run.site_grants",
  RunInterrupt(RunRef) => "run.interrupt",
  RunCancel(RunRef) => "run.cancel",
  RunToken(RunTokenRefresh) => "run.token",
  Ack(Ack) => "ack",
  FolderRestore(FolderRestore) => "folder.restore",
  FolderDiff(FolderDiff) => "folder.diff",
  RunBackgroundStop(RunRef) => "run.background_stop",
});

#[cfg(test)]
mod tests {
  use std::collections::BTreeSet;

  use serde::de::DeserializeOwned;

  use super::*;

  const FIXTURES: &str =
    include_str!("../../../../packages/api-contract/src/desktop-runner.fixtures.json");

  fn fixtures() -> Value {
    serde_json::from_str(FIXTURES).expect("desktop runner fixtures are JSON")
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
    for message in entries(&fixtures, "/valid/desktop") {
      assert_eq!(&round_trip::<DesktopMessage>(message), message);
    }
    for message in entries(&fixtures, "/valid/server") {
      assert_eq!(&round_trip::<ServerMessage>(message), message);
    }
  }

  #[test]
  fn unknown_fields_are_dropped_and_chunk_fields_kept() {
    let fixtures = fixtures();
    for case in entries(&fixtures, "/unknownFields") {
      let output = match case["direction"].as_str() {
        Some("desktop") => round_trip::<DesktopMessage>(&case["input"]),
        Some("server") => round_trip::<ServerMessage>(&case["input"]),
        other => panic!("unknown fixture direction {other:?}"),
      };
      assert_ne!(case["input"], case["parsed"]);
      assert_eq!(output, case["parsed"], "{}", case["name"]);
    }
  }

  #[test]
  fn server_messages_the_contract_rejects_do_not_parse() {
    let fixtures = fixtures();
    for case in entries(&fixtures, "/rejected/server") {
      assert!(
        serde_json::from_value::<ServerMessage>(case["message"].clone()).is_err(),
        "{}",
        case["name"]
      );
    }
  }

  #[test]
  fn closed_values_match_the_contract() {
    let fixtures = fixtures();
    let cases = [
      (
        "harnesses",
        names(Harness::ALL.iter().map(|value| value.wire_name())),
      ),
      (
        "harnessCapabilities",
        names(HarnessCapability::ALL.iter().map(|value| value.wire_name())),
      ),
      (
        "desktopCapabilities",
        names(DesktopCapability::ALL.iter().map(|value| value.wire_name())),
      ),
      (
        "agentPermissionTypes",
        names(
          AgentPermissionType::ALL
            .iter()
            .map(|value| value.wire_name()),
        ),
      ),
      (
        "harnessUnavailableReasons",
        names(
          HarnessUnavailableReason::ALL
            .iter()
            .map(|value| value.wire_name()),
        ),
      ),
      (
        "runRejectReasons",
        names(RejectReason::ALL.iter().map(|value| value.wire_name())),
      ),
      (
        "approvalKinds",
        names(ApprovalKind::ALL.iter().map(|value| value.wire_name())),
      ),
      (
        "approvalDecisions",
        names(ApprovalDecision::ALL.iter().map(|value| value.wire_name())),
      ),
      (
        "runOutcomes",
        names(RunOutcome::ALL.iter().map(|value| value.wire_name())),
      ),
      (
        "folderRestoreOutcomes",
        names(
          FolderRestoreOutcome::ALL
            .iter()
            .map(|value| value.wire_name()),
        ),
      ),
      (
        "folderDiffOutcomes",
        names(FolderDiffOutcome::ALL.iter().map(|value| value.wire_name())),
      ),
      (
        "linkedFolderStates",
        names(LinkedFolderState::ALL.iter().map(|value| value.wire_name())),
      ),
      (
        "networkPolicies",
        names(
          NetworkPolicy::ALL
            .iter()
            .map(|value| value.wire_name())
            .chain(
              CompletionNetworkPolicy::ALL
                .iter()
                .map(|value| value.wire_name()),
            ),
        ),
      ),
      (
        "fsPolicies",
        names(
          FsPolicy::ALL.iter().map(|value| value.wire_name()).chain(
            CompletionFsPolicy::ALL
              .iter()
              .map(|value| value.wire_name()),
          ),
        ),
      ),
      (
        "runKinds",
        names(
          ChatRunKind::ALL
            .iter()
            .map(|value| value.wire_name())
            .chain(CompletionRunKind::ALL.iter().map(|value| value.wire_name())),
        ),
      ),
      (
        "approvalModes",
        names(ApprovalMode::ALL.iter().map(|value| value.wire_name())),
      ),
      (
        "sessionLossReasons",
        names(SessionLossReason::ALL.iter().map(|value| value.wire_name())),
      ),
      (
        "reasoningEfforts",
        names(ReasoningEffort::ALL.iter().map(|value| value.wire_name())),
      ),
      ("harnessStates", names(HarnessReport::TAGS.iter().copied())),
      (
        "desktopMessageTypes",
        names(DesktopMessage::TAGS.iter().copied()),
      ),
      (
        "serverMessageTypes",
        names(ServerMessage::TAGS.iter().copied()),
      ),
    ];
    for (name, rust) in cases {
      assert_eq!(rust, listed(&fixtures, name), "{name}");
    }
  }

  #[test]
  fn protocol_and_frame_limit_match_the_contract() {
    let fixtures = fixtures();
    assert_eq!(fixtures["vocabulary"]["protocol"]["current"], PROTOCOL);
    assert_eq!(
      fixtures["vocabulary"]["maxFrameBytes"].as_u64(),
      u64::try_from(MAX_FRAME_BYTES).ok()
    );
    let limits = &fixtures["vocabulary"]["runLimits"];
    assert_eq!(
      limits["maxMessagesPerRun"].as_u64(),
      Some(u64::from(MAX_MESSAGES_PER_RUN))
    );
    assert_eq!(
      limits["maxMessageBytesPerRun"].as_u64(),
      Some(MAX_MESSAGE_BYTES_PER_RUN)
    );
    assert_eq!(
      limits["unacceptedRunMs"].as_u64(),
      u64::try_from(UNACCEPTED_RUN.as_millis()).ok()
    );
    let answers = &fixtures["vocabulary"]["answerLimits"];
    for (name, rust) in [
      ("maxQuestions", MAX_ANSWERED_QUESTIONS),
      ("maxAnswersPerQuestion", MAX_ANSWERS_PER_QUESTION),
      ("maxAnswerLength", MAX_ANSWER_LENGTH),
      ("maxQuestionIdLength", MAX_QUESTION_ID_LENGTH),
    ] {
      assert_eq!(answers[name].as_u64(), u64::try_from(rust).ok(), "{name}");
    }
  }

  #[test]
  fn answers_take_each_bound_and_refuse_one_past_it() {
    let parses = |answers: Value| {
      serde_json::from_value::<ServerMessage>(serde_json::json!({
        "type": "run.answer",
        "runId": "0192f3a0-6b1c-7d2e-8f30-000000000001",
        "requestId": "0192f3a0-6b1c-7d2e-8f30-0000000000b1",
        "answers": answers,
      }))
      .is_ok()
    };
    let questions = |count: usize| {
      Value::Object(
        (0..count)
          .map(|index| (format!("q{index}"), serde_json::json!(["a"])))
          .collect(),
      )
    };
    let answers = |count: usize| serde_json::json!({ "tone": vec!["a"; count] });
    let answer = |text: String| serde_json::json!({ "tone": [text] });
    let id = |length: usize| {
      let mut map = Map::new();
      map.insert("q".repeat(length), serde_json::json!(["a"]));
      Value::Object(map)
    };
    let cases = [
      (
        "questions",
        questions(MAX_ANSWERED_QUESTIONS),
        questions(MAX_ANSWERED_QUESTIONS + 1),
      ),
      (
        "answers",
        answers(MAX_ANSWERS_PER_QUESTION),
        answers(MAX_ANSWERS_PER_QUESTION + 1),
      ),
      (
        "answer length",
        answer("a".repeat(MAX_ANSWER_LENGTH)),
        answer("a".repeat(MAX_ANSWER_LENGTH + 1)),
      ),
      (
        "question id",
        id(MAX_QUESTION_ID_LENGTH),
        id(MAX_QUESTION_ID_LENGTH + 1),
      ),
    ];
    for (name, at_bound, past_bound) in cases {
      assert!(parses(at_bound), "{name} at the bound");
      assert!(!parses(past_bound), "{name} past the bound");
    }
    // Two UTF-8 bytes, one UTF-16 code unit: the bound is on code units.
    assert!(parses(answer("é".repeat(MAX_ANSWER_LENGTH))));
  }

  #[test]
  fn answers_stay_out_of_debug_output() {
    let fixtures = fixtures();
    for message in entries(&fixtures, "/valid/server") {
      if message["type"] != "run.answer" {
        continue;
      }
      let parsed: ServerMessage = serde_json::from_value(message.clone()).unwrap();
      let debug = format!("{parsed:?}");
      for answers in message["answers"].as_object().unwrap().values() {
        for answer in answers.as_array().unwrap() {
          assert!(!debug.contains(answer.as_str().unwrap()), "{debug}");
        }
      }
      assert!(debug.contains("tone"), "{debug}");
    }
  }

  #[test]
  fn socket_path_header_close_codes_and_timings_match_the_contract() {
    let fixtures = fixtures();
    let vocabulary = &fixtures["vocabulary"];
    assert_eq!(vocabulary["path"], PATH);
    assert_eq!(vocabulary["desktopIdHeader"], DESKTOP_ID_HEADER);
    assert_eq!(vocabulary["policyViolationCode"], POLICY_VIOLATION_CODE);
    let millis = |name: &str| {
      Duration::from_millis(
        vocabulary["timing"][name]
          .as_u64()
          .unwrap_or_else(|| panic!("timing {name}")),
      )
    };
    assert_eq!(millis("pingIntervalMs"), PING_INTERVAL);
    assert_eq!(millis("helloTimeoutMs"), HELLO_TIMEOUT);

    let contract = vocabulary["close"].as_object().expect("close codes");
    let rust: BTreeSet<String> = CloseCode::ALL
      .iter()
      .map(|close| close.contract().0.to_owned())
      .collect();
    assert_eq!(rust, contract.keys().cloned().collect::<BTreeSet<_>>());
    for close in CloseCode::ALL {
      let (key, code, reason) = close.contract();
      assert_eq!(contract[key]["code"], code, "{key}");
      assert_eq!(contract[key]["reason"], reason, "{key}");
      assert_eq!(CloseCode::from_code(code), Some(*close));
    }
    assert_eq!(CloseCode::from_code(POLICY_VIOLATION_CODE), None);
    assert_eq!(CloseCode::from_code(1000), None);
  }

  #[test]
  fn tokens_stay_out_of_debug_output() {
    let fixtures = fixtures();
    for message in entries(&fixtures, "/valid/server") {
      let parsed: ServerMessage = serde_json::from_value(message.clone()).unwrap();
      let debug = format!("{parsed:?}");
      for token in ["run-token-1", "run-token-2"] {
        assert!(!debug.contains(token), "{debug}");
      }
      if let Some(key) = message["outputKey"].as_str() {
        assert!(!debug.contains(key), "{debug}");
      }
    }
  }
}
