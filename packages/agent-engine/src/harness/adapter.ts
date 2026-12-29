import { type Result, TaggedError } from "better-result";

import type { AgentHarness } from "@stll/api-contract/agent-harness";
import type {
  ChatAgentPermissionSubject,
  RunAgentPermissions,
} from "@stll/api-contract/chat-agent-permission-subject";
import {
  type ChatLocalRunHarness,
  localRunWebSearch,
} from "@stll/api-contract/chat-run-target";
import type {
  DESKTOP_RUNNER_APPROVAL_DECISIONS,
  DESKTOP_RUNNER_HARNESS_CAPABILITIES,
  DESKTOP_RUNNER_RUN_SANDBOX,
  DesktopRunnerApprovalMode,
  DesktopRunnerNetworkPolicy,
  DesktopRunnerReasoningEffort,
} from "@stll/api-contract/desktop-runner";

import type { StellaSandboxMcpBinding } from "../sandbox";
import type {
  HarnessBoundary,
  HarnessEvent,
  HarnessSessionId,
  HarnessSessionLoss,
} from "./events";
import type { StellaToolsResult } from "./stella-tools";
import type { HarnessTranscriptMessage } from "./transcript-handoff";

/**
 * Guardrails for a turn on the user's own computer, in the runner protocol's
 * terms. A local run's access to stella is bounded by its short-lived,
 * run-scoped MCP token, not by egress rules. Writes stay inside the run's
 * workspace directory, and the harness asks before acting outside that.
 * `approvals` sets how much it asks inside those bounds.
 *
 * `network` is the organization's limit on what else the turn reaches:
 * `open` (no limit), `closed` (nothing beyond its model and stella),
 * `allowlist` (those and `allowedDomains`) or `ask` (those, `allowedDomains`
 * and each other host the member allows through an approval request). A
 * limited turn runs only in a harness that keeps every command and tool to
 * it, checked in effect before the prompt is sent; any other refuses with
 * `network_policy_unavailable`.
 */
export type HarnessRunPolicy = HarnessRunNetwork & {
  fs: (typeof DESKTOP_RUNNER_RUN_SANDBOX)["chat"]["fs"];
  approvals: DesktopRunnerApprovalMode;
  /** The member's standing permissions the run carries; absent means none. */
  agentPermissions?: RunAgentPermissions;
};

/** How the turn's own web search runs in `harness`. */
export const webSearchOf = <THarness extends ChatLocalRunHarness>(
  harness: THarness,
  { agentPermissions, approvals, network }: HarnessRunPolicy,
) =>
  localRunWebSearch({
    approvals,
    granted: agentPermissions?.granted ?? [],
    harness,
    network,
  });

/**
 * What an approval of the agent's own web search may be stored as; `null`
 * where a stored one would not hold. It changes Ask alone
 * (`localRunWebSearch`), so no other level offers it.
 */
export const webSearchStandingPermission = ({
  agentPermissions,
  approvals,
}: HarnessRunPolicy): ChatAgentPermissionSubject | null =>
  approvals === "ask" &&
  agentPermissions?.offered.includes("web_search") === true
    ? { type: "web_search" }
    : null;

/** The turn's network; an allowlist and an ask network name hosts. */
export type HarnessRunNetwork =
  | { network: Exclude<DesktopRunnerNetworkPolicy, "allowlist" | "ask"> }
  | { network: "allowlist" | "ask"; allowedDomains: readonly string[] };

/** Whether the turn's network is limited by the organization. */
export const limitsNetwork = (policy: HarnessRunPolicy) =>
  policy.network !== "open";

/** Whether the member is asked before the turn reaches an unlisted host. */
export const asksForNetwork = (policy: HarnessRunPolicy) =>
  policy.network === "ask";

/**
 * The hosts a limited turn reaches beyond its model and stella without
 * asking.
 */
export const allowedDomainsOf = (policy: HarnessRunPolicy) =>
  policy.network === "allowlist" || policy.network === "ask"
    ? policy.allowedDomains
    : [];

export type HarnessCapability =
  (typeof DESKTOP_RUNNER_HARNESS_CAPABILITIES)[number];
/** Whether an adapter offers each capability; a new one needs its answer. */
export type HarnessCapabilityRecord = Readonly<
  Record<HarnessCapability, boolean>
>;

/** The image formats both harnesses' models read. */
export type HarnessImageMediaType =
  "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/**
 * A file of the turn's request that the harness hands its model as input,
 * beside the copy in the run's folder that the prompt names.
 */
export type HarnessInputFile =
  | { type: "image"; mediaType: HarnessImageMediaType; base64: string }
  | { type: "pdf"; base64: string };
export type HarnessInputFileType = HarnessInputFile["type"];

/**
 * Resuming a native session is an optimization. The caller asks for it only
 * when the previous turn ran on the same engine, device and harness; the
 * adapter falls back to the transcript when the session is gone and reports
 * that as `resume_unavailable` on `session.started`.
 */
export type HarnessContinuationRequest =
  | { type: "fresh" }
  | { type: "resume"; sessionId: HarnessSessionId }
  /**
   * A new native session holding what `sessionId` held through `boundary`
   * (an earlier completed turn's `turn.completed`), for a chat whose history
   * after that turn was replaced. `sessionId` itself is never changed, so a
   * retried start forks the same prefix again.
   */
  | { type: "fork"; sessionId: HarnessSessionId; boundary: HarnessBoundary }
  /**
   * The session the chat's last turn ran in cannot be resumed (`reason`, as
   * an earlier turn's `sessionLost` reported it): the turn starts a new
   * session from the transcript and reports `resume_unavailable` with it.
   */
  | { type: "lost"; reason: HarnessSessionLoss }
  /**
   * The next turn in the process a completed turn left running (see
   * `HarnessLiveSession`): the agent sees what it started in the background.
   * The adapter that made the session continues it, switching the model,
   * reasoning effort and approval mode to the turn's where they differ. When
   * the harness cannot switch one, it ends the session and resumes it in a
   * new process.
   */
  | { type: "live"; session: HarnessLiveSession };

/**
 * A harness process kept after a completed turn because work its agent
 * started in the background (a command, a server, a subagent) still runs.
 * The chat's next turn continues in it, so the agent sees that work through
 * its own tools; ending it ends that work and the process. It ends by itself
 * once nothing runs in the background any more, or when the process exits.
 * Work that ended with a result only the process holds keeps it open, with
 * no task running, until a later turn has read that result.
 */
export type HarnessLiveSession = {
  readonly harness: AgentHarness;
  /** The native session the process holds; a later turn resumes it. */
  readonly sessionId: HarnessSessionId;
  /** `ended` from when it starts to end: no turn continues in it then. */
  readonly status: "open" | "ended";
  /** How many background tasks run now; 0 once the session ended. */
  readonly backgroundTasks: number;
  /**
   * Called whenever `backgroundTasks` changes while the session is kept. A
   * session that ends with tasks running calls it with 0; `ended` settles
   * whether or not any ran.
   */
  watch: (listener: (backgroundTasks: number) => void) => void;
  /** Settles once the process and every background task are gone. */
  readonly ended: Promise<void>;
  /**
   * Once `ended` settled: why the native session cannot be resumed, which a
   * harness may say only as its process exits, or `null` when nothing says
   * so. A later turn must not resume or fork a lost session.
   */
  sessionLost: () => HarnessSessionLoss | null;
  /**
   * Ends every background task through the harness, then the process and
   * everything it started. Every call returns the same ending.
   */
  end: () => Promise<void>;
};

/**
 * A skill folder the member listed on this computer. It reaches the turn from
 * the desktop alone and is never sent to the API.
 */
export type HarnessSkillFolder = {
  /** The skill's name, from its `SKILL.md`. */
  name: string;
  /** Absolute path of the folder holding that `SKILL.md`; never written to. */
  path: string;
};

export type HarnessTurnInput = {
  /** Stella run id; stamped on every chunk the turn produces. */
  runId: string;
  /** Stella thread id; stamped on every chunk the turn produces. */
  threadId: string;
  /** Absolute directory the harness runs in and may write to. */
  workspaceDir: string;
  /**
   * Absolute stella-owned cache directory of the run's chat, beside its
   * folder: package managers and `XDG_CACHE_HOME` tools write there, writable
   * inside every harness sandbox and never shared with another chat.
   */
  cacheDir: string;
  /**
   * Absolute paths the turn's sandboxed commands may not read: every chat's
   * folder, the desktop's own data and the member's credential stores, as
   * the desktop names them. The adapter re-opens inside them only what the
   * turn itself needs, such as its workspace, cache and tools, where the
   * harness's sandbox can limit reads.
   */
  unreadablePaths: readonly string[];
  /** Skills the harness loads for the turn, through its own mechanism. */
  skillFolders: readonly HarnessSkillFolder[];
  /**
   * The hosts those skills declare (`stella-network-hosts`): the only hosts a
   * sandboxed command may reach without the member being asked.
   */
  networkHosts: readonly string[];
  /**
   * Absolute directories of tools the desktop manages, such as Bun, which the
   * turn's commands find ahead of what the computer has.
   */
  toolPath: readonly string[];
  /** A model id the harness itself reported through `probe`. */
  model: string;
  /**
   * An effort `probe` reported for the model, asked of it for this turn;
   * `null` leaves it to the harness.
   */
  reasoningEffort: DesktopRunnerReasoningEffort | null;
  /** Developer instructions for the harness. */
  instructions: string;
  policy: HarnessRunPolicy;
  /** Stella workspace access. */
  mcp: StellaSandboxMcpBinding;
  /**
   * The stella tools and which of them only read, for a harness whose
   * permission request does not say so (`knownStellaTools`).
   */
  stellaTools: () => Promise<StellaToolsResult>;
  /**
   * The member's Chrome through the stella extension, served on this
   * computer; `null` where the holder has no browser bridge.
   */
  browser: StellaSandboxMcpBinding | null;
  /**
   * The persisted conversation, ending with the user message that starts
   * this turn. It is the portable context: a conversation may change engine
   * or harness between turns, so every turn can start from it alone.
   */
  transcript: readonly HarnessTranscriptMessage[];
  /**
   * Files of the last user message the model reads directly, of the types
   * the adapter's `inputFileTypes` lists. Their copies stay in the folder.
   */
  inputFiles: readonly HarnessInputFile[];
  continuation: HarnessContinuationRequest;
};

export type HarnessInteractionResponse =
  | {
      type: "approval";
      requestId: string;
      /** One of the decisions the request offered. */
      decision: (typeof DESKTOP_RUNNER_APPROVAL_DECISIONS)[number];
    }
  | {
      type: "answers";
      requestId: string;
      /** Question id to its answers: option labels or free text. */
      answers: Readonly<Record<string, readonly string[]>>;
    };

export class HarnessRespondError extends TaggedError("HarnessRespondError")<{
  reason:
    | "unknown_request"
    | "already_resolved"
    | "invalid_response"
    | "answer_with_message"
    | "turn_ended";
  message: string;
}> {}

/** A user message that steers a running turn. */
export type HarnessSteerInput = {
  /** The runner's input id; `input.settled` names it. */
  inputId: string;
  /** What the user wrote; never empty. */
  text: string;
};

export class HarnessSteerError extends TaggedError("HarnessSteerError")<{
  reason: "turn_ended";
  message: string;
}> {}

/**
 * One running turn. `events` has a single consumer and ends after exactly one
 * terminal event (`turn.completed`, `turn.interrupted` or `turn.failed`).
 */
export type HarnessTurn = {
  readonly events: AsyncIterable<HarnessEvent>;
  respond: (
    response: HarnessInteractionResponse,
  ) => Promise<Result<void, HarnessRespondError>>;
  /**
   * Hand the running turn a user message without stopping it. Once this
   * returns `Ok`, `events` carries exactly one `input.settled` for the input
   * before its terminal event: `accepted` when the harness took the message
   * into this turn, `rejected` when it did not (it takes no steering, the
   * turn is ending or between attempts). `turn_ended`: the terminal event
   * is already out, so nothing more is emitted.
   */
  steer: (input: HarnessSteerInput) => Promise<Result<void, HarnessSteerError>>;
  /** Stops the turn; `events` then ends with `turn.interrupted`. */
  interrupt: () => Promise<void>;
  /**
   * After `events` ended: the harness process as a live session when the
   * turn completed with work still running in the background, handed to the
   * caller, who then ends it. Otherwise the process is ended and this
   * settles with `null` once it is gone. The first call takes the session.
   */
  release: () => Promise<HarnessLiveSession | null>;
  /**
   * Once `release` or `dispose` settled: why the native session the turn ran
   * in cannot be resumed, which a harness may say only as its process exits,
   * or `null` when nothing says so. A later turn must not resume or fork a
   * lost session.
   */
  sessionLost: () => HarnessSessionLoss | null;
  /**
   * Ends the harness process and everything it started, background work
   * included, unless `release` already handed it over; safe to call more
   * than once.
   */
  dispose: () => Promise<void>;
};

export class HarnessStartError extends TaggedError("HarnessStartError")<{
  reason:
    | "auth_required"
    | "invalid_transcript"
    | "harness_unavailable"
    | "protocol_violation"
    | "start_rejected"
    /**
     * The run's approval mode needs a sandbox the harness cannot start, or
     * the harness did not put the turn's confining settings (the sandbox,
     * the skill folders' rules) in effect.
     */
    | "sandbox_unavailable"
    /**
     * The run's network is limited (`policy.network` other than `open`) and
     * the harness cannot keep the turn to it on this computer, or did not put
     * the limit in effect. Refused before the prompt is sent.
     */
    | "network_policy_unavailable";
  message: string;
}> {}

/** Why a harness that cannot keep a limited network refuses the turn. */
export const networkPolicyRefusal = (harnessName: string) =>
  new HarnessStartError({
    reason: "network_policy_unavailable",
    message: `Your organization limits what the coding agent may reach on the internet, and ${harnessName} cannot keep to that limit on this computer.`,
  });

/** Account state as the harness reports it; credentials never leave it. */
export type HarnessAuth =
  | { type: "signed_in"; method: string; plan: string | null }
  | { type: "signed_out" };

/** A model as the harness lists it; Stella offers nothing else. */
export type HarnessModel = {
  id: string;
  displayName: string;
  isDefault: boolean;
  /** The efforts a turn may ask of the model, of those stella knows. */
  reasoningEfforts: readonly DesktopRunnerReasoningEffort[];
  inputModalities: readonly string[];
};

/** A plan limit the harness reports as exhausted, and when it resets. */
export type HarnessUsageLimit = { resetsAt: string };

export type HarnessProbe = {
  version: string;
  auth: HarnessAuth;
  models: readonly HarnessModel[];
  /** What this harness and adapter can do, as the runner reports it. */
  capabilities: readonly HarnessCapability[];
  /** The approval modes this computer can run the harness in. */
  approvalModes: readonly DesktopRunnerApprovalMode[];
  /**
   * Set when the harness reports its plan limit exhausted with a known
   * reset; `null` when it reports none or cannot say when it resets.
   */
  usageLimit: HarnessUsageLimit | null;
};

export class HarnessProbeError extends TaggedError("HarnessProbeError")<{
  reason: "harness_unavailable" | "protocol_violation";
  message: string;
}> {}

/**
 * One completion: a single non-interactive turn that answers `transcript`
 * with the harness's tools off, nothing reachable beyond its model, no MCP
 * server and no approvals. Its final message is the answer, JSON matching
 * `outputSchema` when one is given; the caller validates it, the harness is
 * not trusted to.
 */
export type HarnessCompletionInput = {
  /** The run the turn belongs to. */
  runId: string;
  /** An empty directory the harness runs in; nothing is written there. */
  workspaceDir: string;
  model: string;
  /** The effort the turn asks the model for; `null` leaves it to the harness. */
  reasoningEffort: DesktopRunnerReasoningEffort | null;
  instructions: string;
  /** The messages to answer, newest last. */
  transcript: readonly HarnessTranscriptMessage[];
  /** Images and PDFs the model reads with the messages. */
  inputFiles: readonly HarnessInputFile[];
  /** A JSON Schema the final message must match, passed to the harness natively. */
  outputSchema: Readonly<Record<string, unknown>> | null;
};

/**
 * A local coding-agent harness. `probe` initializes the harness and reads its
 * account and models without starting a session or sending a prompt, so it
 * is safe as a health check.
 */
export type HarnessAdapter = {
  readonly harness: AgentHarness;
  /** The input files a turn hands its model; any other stays a path. */
  readonly inputFileTypes: readonly HarnessInputFileType[];
  probe: () => Promise<Result<HarnessProbe, HarnessProbeError>>;
  startTurn: (
    input: HarnessTurnInput,
  ) => Promise<Result<HarnessTurn, HarnessStartError>>;
  /**
   * Run a completion (`HarnessCompletionInput`). Absent for a harness that
   * cannot hold its turn to one tool-free answer.
   */
  startCompletion?: (
    input: HarnessCompletionInput,
  ) => Promise<Result<HarnessTurn, HarnessStartError>>;
};
