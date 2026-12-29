import { panic, Result } from "better-result";
import * as v from "valibot";

import type { ChatAgentPermissionSubjectType } from "@stll/api-contract/chat-agent-permission-subject";
import { chatLocalRunToolResultContent } from "@stll/api-contract/chat-local-run-tool";
import {
  CHAT_LOCAL_RUN_WEB_SEARCH,
  type ChatLocalRunWebSearch,
} from "@stll/api-contract/chat-run-target";
import type { DESKTOP_RUNNER_APPROVAL_DECISIONS } from "@stll/api-contract/desktop-runner";
import { isPathInside } from "@stll/portable-path";
import { Temporal } from "@stll/time";

import {
  type HarnessInteractionResponse,
  type HarnessRespondError,
  type HarnessRunPolicy,
  type HarnessSteerInput,
  type HarnessTurn,
  webSearchStandingPermission,
} from "../adapter";
import { changeFields, saidFields, unshownFields } from "../approval-fields";
import {
  type ApprovalField,
  type ApprovalGrant,
  type AskedAbout,
  askedAbout,
  canShowAll,
  followedPath,
  isStillAsked,
  type TouchedPath,
  touchedPaths,
} from "../approval-paths";
import {
  type HarnessApprovalOption,
  type HarnessApprovalRequest,
  harnessContextUsage,
  type HarnessContinuation,
  type HarnessEvent,
  type HarnessFailure,
  type HarnessNotice,
  harnessSessionId,
  type HarnessToolCall,
  type HarnessUsage,
} from "../events";
import type { HarnessRequestProgress } from "../harness-process";
import type { StellaTools } from "../stella-tools";
import { SubagentConversation } from "../step-output";
import {
  HARNESS_TOOL_NAMES,
  nativeToolCall,
  stepOfSubagent,
} from "../tool-parts";
import {
  type Detached,
  type HarnessExit,
  HarnessTurnLifecycle,
  respondError,
  settlesWithin,
} from "../turn-lifecycle";
import type { AcpAnswer, AcpClient, AcpHandlers } from "./client";
import type { AcpAgentDefinition } from "./definition";
import {
  ACP_AGENT_NOTIFICATIONS,
  ACP_AGENT_REQUESTS,
  ACP_ERROR,
  acpBlockText,
  AcpCancelRequestSchema,
  acpEntriesText,
  type AcpPermissionOutcome,
  AcpPromptResponseSchema,
  type AcpRequestId,
  AcpRequestPermissionSchema,
  AcpSessionNotificationSchema,
  type AcpSessionUpdate,
  AcpSessionUpdateSchema,
  type AcpToolCallFields,
  isAcpNoticeSeverity,
  isAcpStopReason,
  isAcpSubagentState,
} from "./protocol";
import {
  type AcpMcpNames,
  type AcpToolCallState,
  type AcpToolEnding,
  type AcpWebSearchTool,
  bareTitle,
  givenChanges,
  harnessToolCall,
  harnessToolResult,
  isFinished,
  mcpToolOfTitle,
  mergeToolCall,
  subagentStepResult,
  toolCallChanged,
  toolCallPaths,
  unquoted,
  webSearchQueryOf,
  withPathsIn,
} from "./tool-calls";

/** The name a plan step is shown under; ACP gives plans no tool of their own. */
const PLAN_TOOL = "plan";

/** The name a subagent's step is shown under; ACP names no tool for it. */
const SUBAGENT_TOOL = "subagent";

type ApprovalDecision = (typeof DESKTOP_RUNNER_APPROVAL_DECISIONS)[number];

/** Each ACP permission option kind as the decision chat offers for it. */
const DECISION_OF_OPTION: Readonly<Record<string, ApprovalDecision>> = {
  allow_once: "approve",
  allow_always: "approve_for_session",
  reject_once: "deny",
  // Chat denies once; a prompt that offers only "reject always" to refuse
  // still has its Deny (`OPTION_PREFERENCE` keeps "reject once" first).
  reject_always: "deny",
};

/**
 * Which option a decision takes when the prompt offers several for it, in
 * whatever order the agent listed them: a one-time refusal before a lasting
 * one, so Deny never answers with a refusal that outlives the step.
 */
const OPTION_PREFERENCE: Readonly<Record<string, number>> = {
  reject_once: 0,
  reject_always: 1,
};

const preferenceOf = (kind: string) =>
  Object.hasOwn(OPTION_PREFERENCE, kind) ? (OPTION_PREFERENCE[kind] ?? 0) : 0;

/** What the member may allow for the rest of the run, beside one step. */
type RunWideAnswer = {
  options: readonly HarnessApprovalOption[];
  /** What it covers, which the card says beside that answer. */
  grants: readonly ApprovalGrant[];
  covers: ChatAgentPermissionSubjectType | null;
  stored: Pick<HarnessApprovalRequest, "standingPermission">;
};
const NOTHING_RUN_WIDE: RunWideAnswer = {
  options: [],
  grants: [],
  covers: null,
  stored: {},
};

/**
 * Allowing every search of the agent's own tool, which `state` is a call of.
 * `once` is the option that lets one go on: the agent is only ever told that.
 */
const runWideSearch = (
  state: AcpToolCallState,
  once: string | null,
  policy: HarnessRunPolicy,
): RunWideAnswer => {
  const standing = webSearchStandingPermission(policy);
  return standing === null || once === null || state.name === null
    ? NOTHING_RUN_WIDE
    : {
        options: [{ id: once, decision: "approve_for_session" }],
        grants: [{ type: "tool", by: "approve_for_session", name: state.name }],
        covers: standing.type,
        stored: { standingPermission: standing },
      };
};

/**
 * `wide` where the card has room to say what it covers; else no run-wide
 * answer, so a step the card can show without it is still asked about.
 */
const showableAnswer = (
  wide: RunWideAnswer,
  fits: (answer: RunWideAnswer) => boolean,
): { runWide: RunWideAnswer; showable: boolean } =>
  fits(wide)
    ? { runWide: wide, showable: true }
    : { runWide: NOTHING_RUN_WIDE, showable: fits(NOTHING_RUN_WIDE) };

/** One answer for each decision the agent offers, its preferred option first. */
const approvalOptionsOf = (
  offered: readonly { kind: string; optionId: string }[],
): HarnessApprovalOption[] => {
  const options: HarnessApprovalOption[] = [];
  const preferred = offered.toSorted(
    (left, right) => preferenceOf(left.kind) - preferenceOf(right.kind),
  );
  for (const { kind, optionId } of preferred) {
    const decision = DECISION_OF_OPTION[kind];
    if (
      decision !== undefined &&
      !options.some((shown) => shown.decision === decision)
    ) {
      options.push({ id: optionId, decision });
    }
  }
  return options;
};

const namesServer = (title: string, server: string) => title.includes(server);

/**
 * Whether a title is only the name of a stella tool, with no server named: it
 * may be that tool, whatever kind the agent gives the call. With no tool list
 * to go by, any single identifier may be one.
 */
const isStellaToolName = (title: string, { all }: StellaTools) => {
  const name = unquoted(bareTitle(title));
  return all === null ? /^\w+$/u.test(name) : all.has(name);
};

/** What stella does with a permission request before the member sees it. */
export type PermissionDisposition = "allow" | "deny" | "ask";

/** An agent's own web search, and how it runs in the turn. */
export type AcpTurnWebSearch = {
  tool: AcpWebSearchTool;
  runs: ChatLocalRunWebSearch;
};

/** The member's lasting answers in the turn's chat (`ChatAnswers`). */
export type AcpChatAnswers = {
  allowed: ReadonlySet<ChatAgentPermissionSubjectType>;
  /** Called for a member's `approve_for_session` the agent was given. */
  allow: (subject: ChatAgentPermissionSubjectType) => void;
};

/** ACP's kind for a call it has no other word for, as an MCP call is. */
const MCP_CALL_KIND = "other";
const READ_KINDS: ReadonlySet<string> = new Set(["read", "search", "think"]);
const WRITE_KINDS: ReadonlySet<string> = new Set(["edit", "delete", "move"]);

/**
 * stella's answer to a permission request at the turn's approval mode. A
 * step that touches a path the turn may not read is refused in every mode;
 * reading inside the run's folder never asks; writing inside it and fetching
 * from the web do not ask in auto; a stella tool that only reads never asks;
 * anything else (a command, a step outside the folder, any other MCP tool)
 * goes to the member.
 *
 * A path whose folder is unknown is one stella cannot follow.
 */
export const permissionDisposition = ({
  call,
  touched,
  policy,
  workspaceDir,
  unreadablePaths,
  mcpNames,
  stellaTools,
}: {
  call: AcpToolCallState;
  /** Where the paths the call names lead (`touchedPaths`). */
  touched: readonly TouchedPath[];
  policy: HarnessRunPolicy;
  workspaceDir: string;
  unreadablePaths: readonly string[];
  mcpNames: AcpMcpNames;
  stellaTools: StellaTools;
}): PermissionDisposition => {
  // Where each path really is, through any link on the way, so a link in
  // the folder to somewhere else is judged by where it leads.
  const workspace = followedPath(workspaceDir) ?? workspaceDir;
  const unreadable = unreadablePaths.map((root) => followedPath(root) ?? root);
  const files = touched.flatMap((entry) =>
    entry.type === "located" ? [entry.path] : [],
  );
  if (
    files.some((file) =>
      unreadable.some(
        (root) => isPathInside(root, file) && !isPathInside(workspace, file),
      ),
    )
  ) {
    return "deny";
  }
  // A path stella cannot follow is never allowed without asking.
  if (touched.some(({ type }) => type === "unplaced")) {
    return "ask";
  }
  // An MCP tool's own kind is the agent's guess: only what the stella server
  // says of its tool lets it run, and the member decides on the rest. A title
  // that names a registered server at all is taken as one, but a step of a
  // kind the agent has a word for, such as a command, is never let through as
  // an MCP call.
  const mcpTool = mcpToolOfTitle(call.title, mcpNames);
  const kind = call.kind ?? MCP_CALL_KIND;
  if (
    mcpTool?.server === mcpNames.stella &&
    stellaTools.reads.has(mcpTool.tool) &&
    kind === MCP_CALL_KIND
  ) {
    return "allow";
  }
  if (
    isStellaToolName(call.title, stellaTools) ||
    [mcpNames.stella, ...mcpNames.others].some((server) =>
      namesServer(call.title, server),
    )
  ) {
    return "ask";
  }
  const inside =
    files.length > 0 && files.every((file) => isPathInside(workspace, file));
  // A move that names one place leaves the other unknown: it may lead out of
  // the folder.
  if (kind === "move" && new Set(files).size < 2) {
    return "ask";
  }
  if (READ_KINDS.has(kind) && inside) {
    return "allow";
  }
  if (WRITE_KINDS.has(kind) && inside) {
    return policy.approvals === "auto" ? "allow" : "ask";
  }
  if (kind === "fetch" && files.length === 0) {
    return policy.approvals === "auto" ? "allow" : "ask";
  }
  return "ask";
};

/**
 * Whether a call may be one of stella's tools: its title names the server or
 * is a stella tool's name, or names no server at all for a call the agent has
 * no other word for.
 */
const mayBeStellaTool = (
  { kind, title }: AcpToolCallState,
  { stella, others }: AcpMcpNames,
  stellaTools: StellaTools,
) =>
  namesServer(title, stella) ||
  isStellaToolName(title, stellaTools) ||
  ((kind ?? MCP_CALL_KIND) === MCP_CALL_KIND &&
    !others.some((server) => namesServer(title, server)));

const approvalKindOf = (
  call: AcpToolCallState,
  shown: HarnessToolCall,
): HarnessApprovalRequest["kind"] => {
  if (shown.name === HARNESS_TOOL_NAMES.commandExecution) {
    return "command";
  }
  if (shown.name === HARNESS_TOOL_NAMES.fileChange) {
    return "file_change";
  }
  return call.kind === null ||
    Object.values(HARNESS_TOOL_NAMES).some((name) => name === shown.name)
    ? "tool"
    : "mcp_tool";
};

type PendingPermission = {
  jsonRpcId: AcpRequestId;
  call: TrackedCall;
  options: readonly HarnessApprovalOption[];
  /** What `approve_for_session` allows in the rest of the run, if stella says. */
  lasting: ChatAgentPermissionSubjectType | null;
  /** The option that refuses this once, or null where the agent has none. */
  rejectOnce: string | null;
  about: AskedAbout;
};

/** How a pending permission request closes. */
type PermissionClose = {
  outcome: AcpPermissionOutcome;
  /**
   * `withdrawn`: the member's answer was not given to a changed call.
   * `allowed`: the member's answer to another request let it go on.
   */
  closed?: "withdrawn" | "allowed";
  /** Whether the call ends with it: the agent may say no more of it. */
  declinesCall: boolean;
};

/** How chat reads a request that closed without an answer of its own. */
const CLOSED_AS = {
  withdrawn: { closed: "withdrawn" },
  allowed: { closed: "answered", decision: "approve" },
} as const satisfies Record<
  NonNullable<PermissionClose["closed"]>,
  Pick<
    Extract<HarnessEvent, { type: "interaction.resolved" }>,
    "closed" | "decision"
  >
>;

type TrackedCall = {
  /** The session that made the call. */
  session: string;
  /** `state.id` is the call's id in the turn, which `TurnStepIds` gave it. */
  state: AcpToolCallState;
  /** The call as chat shows it, fixed once it was opened. */
  shown: HarnessToolCall | null;
  done: boolean;
  /** The subagent step the call was made in; `null` on the main thread. */
  parentCallId: string | null;
};

/**
 * One stretch of a subagent's work, shown as a step that its own steps sit
 * under. It opens with the first sign of work and ends when the agent
 * reports the subagent idle, or with the turn.
 */
/** A message between sessions: who sent it (`null` until named) and its text. */
type SubagentMessage = { sender: string | null; text: string };

type SubagentStep = {
  call: HarnessToolCall;
  /** Each message the subagent finished writing. */
  written: SubagentConversation;
  /** The message it is writing now. */
  writing: string;
  /** Messages between sessions in the child's transcript, by id. */
  messages: Map<string, SubagentMessage>;
  /**
   * Opened only to show messages the child changed after the step they
   * first showed in ended, while it did no other work: it ends completed
   * with the turn, since nothing in it was cut short.
   */
  revisionOnly: boolean;
};

/**
 * The ids a turn shows its steps under, unique in the turn. Each session
 * names its calls itself and stella names plans and subagent steps, so any
 * two could pick the same text: every id is claimed here, and one already
 * taken gets the first free `~n` suffix.
 */
class TurnStepIds {
  private readonly taken = new Set<string>();

  claim(preferred: string): string {
    let id = preferred;
    for (let suffix = 2; this.taken.has(id); suffix += 1) {
      id = `${preferred}~${String(suffix)}`;
    }
    this.taken.add(id);
    return id;
  }
}

type SubagentUpdate = Extract<
  AcpSessionUpdate,
  { sessionUpdate: "subagent_update" }
>;

/** A call's key in the turn: the session that made it and the id it gave. */
const callKey = (session: string, toolCallId: string) =>
  JSON.stringify([session, toolCallId]);

/**
 * A child session the agent announced (`subagent_update`) in this turn or
 * in the history a load replayed: the only sessions besides the turn's own
 * whose updates the turn reads.
 */
type ChildSession = {
  id: string;
  /** The session that announced it: the turn's own, or another child. */
  parent: string;
  title: string | null;
  description: string | null;
  /**
   * The folder the child works in, as its announcing session said; `null`
   * while it reported none or cleared it, and then it works in its
   * parent's (`AcpTurnSession.cwdOf`).
   */
  cwd: string | null;
  /**
   * The call of the announcing session that first named this child in its
   * content (`session`): the call that started it, which its steps sit in.
   */
  startedBy: TrackedCall | null;
  /**
   * The child's updates held until the call that names it arrives, so its
   * first step opens inside that call; `null` once the step's place is
   * settled (`AcpTurnSession.release`). The child asking a question, going
   * idle, or the prompt's end settles it where it stands.
   */
  pending: AcpSessionUpdate[] | null;
  step: SubagentStep | null;
  /**
   * The agent last said the child works (`running`, `requires_action`).
   * The prompt's answer does not mean its children finished, so the turn
   * waits on such a child as on a command that outlives the prompt.
   */
  working: boolean;
  /** Each message of the child's transcript as it now reads, by id. */
  messages: Map<string, SubagentMessage>;
  /**
   * The step each message of the child's transcript last showed in: a
   * change to the message shows there while that step is open
   * (`AcpTurnSession.messageChanged`).
   */
  messageSteps: Map<string, SubagentStep>;
};

/**
 * How a subagent's work ended, by the stop reason its idle state gives. No
 * reason is a finish; an error, a limit or a reason stella does not know is
 * a failure.
 */
const subagentEnding = (stopReason: string | null): AcpToolEnding => {
  if (stopReason === null) {
    return "completed";
  }
  if (!isAcpStopReason(stopReason)) {
    return "failed";
  }
  switch (stopReason) {
    case "end_turn":
      return "completed";
    case "cancelled":
      return "interrupted";
    case "max_tokens":
    case "max_turn_requests":
    case "refusal":
      return "failed";
    default:
      stopReason satisfies never;
      return panic("Unhandled ACP subagent stop reason");
  }
};

/** How a prompt's stop reason ends the turn. */
type AcpStopOutcome =
  | { type: "completed" }
  | { type: "interrupted" }
  | { type: "failed"; code: string; message: string };

/**
 * Every stop reason the protocol names, and any other as a failure: a reason
 * stella does not know never reads as a finished answer.
 */
const outcomeOfStop = (stopReason: string): AcpStopOutcome => {
  if (!isAcpStopReason(stopReason)) {
    return {
      type: "failed",
      code: "unknown_stop_reason",
      message:
        "The agent stopped for a reason stella does not recognize. Send the message again, and update the agent if this keeps happening.",
    };
  }
  switch (stopReason) {
    case "end_turn":
      return { type: "completed" };
    case "cancelled":
      return { type: "interrupted" };
    case "max_tokens":
      return {
        type: "failed",
        code: "max_tokens",
        message: "The agent stopped: the model reached its output limit.",
      };
    case "max_turn_requests":
      return {
        type: "failed",
        code: "max_turn_requests",
        message:
          "The agent stopped: the turn reached its limit of model requests.",
      };
    case "refusal":
      return {
        type: "failed",
        code: "refusal",
        message: "The agent refused to continue this request.",
      };
    default:
      stopReason satisfies never;
      return panic("Unhandled ACP stop reason");
  }
};

/**
 * What an agent's notice tells the member: its severity only, never its
 * text. An informational notice is dropped; a severity a later protocol adds
 * is shown like a warning.
 */
const noticeOfSeverity = (severity: string): HarnessNotice | null => {
  if (!isAcpNoticeSeverity(severity)) {
    return { kind: "agent_notice" };
  }
  switch (severity) {
    case "info":
      return null;
    case "warning":
    case "error":
      return { kind: "agent_notice" };
    default:
      severity satisfies never;
      return panic("Unhandled ACP notice severity");
  }
};

type ClassifyAcpRpcErrorOptions = {
  code: number | null;
  message: string;
  displayName: string;
};

/** Maps standard ACP JSON-RPC error codes to typed harness failures. */
const classifyAcpRpcError = ({
  code,
  message,
  displayName,
}: ClassifyAcpRpcErrorOptions): HarnessFailure => {
  if (code === null) {
    return { type: "provider_error", message, code: "error" };
  }
  switch (code) {
    case ACP_ERROR.authRequired:
      return {
        type: "auth_required",
        message: `${displayName} is not signed in.`,
      };
    case ACP_ERROR.quotaExceeded:
      return {
        type: "usage_limit",
        message: message || `You have reached your ${displayName} usage limit.`,
        resetsAt: null,
      };
    case ACP_ERROR.overloaded:
      return {
        type: "model_at_capacity",
        message:
          message ||
          `${displayName} is temporarily overloaded. Please try again.`,
      };
    default:
      return {
        type: "provider_error",
        message,
        code: String(code),
      };
  }
};

/** Milliseconds as `performance.now()` counts them, and a wait. */
type AcpStderrClock = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

const SYSTEM_STDERR_CLOCK: AcpStderrClock = {
  now: () => performance.now(),
  sleep: async (ms) => {
    await Bun.sleep(ms);
  },
};

/** Quiet that counts as drained, the most a turn start waits, and the step. */
const STDERR_QUIET_MS = 100;
const STDERR_QUIET_CAP_MS = 250;
const STDERR_QUIET_POLL_MS = 20;

/**
 * Settles once stderr has read nothing new for `STDERR_QUIET_MS`, or after
 * `STDERR_QUIET_CAP_MS` however busy it stays.
 */
const awaitStderrQuiet = async (
  client: AcpClient,
  clock: AcpStderrClock,
): Promise<void> => {
  const started = clock.now();
  const step = async (seen: number, quietSince: number): Promise<void> => {
    const now = clock.now();
    if (
      now - quietSince >= STDERR_QUIET_MS ||
      now - started >= STDERR_QUIET_CAP_MS
    ) {
      return;
    }
    await clock.sleep(
      Math.min(STDERR_QUIET_POLL_MS, STDERR_QUIET_CAP_MS - (now - started)),
    );
    const latest = client.stderrBytesSeen();
    await (latest === seen
      ? step(seen, quietSince)
      : step(latest, clock.now()));
  };
  await step(client.stderrBytesSeen(), started);
};

export type AcpTurnOptions = {
  gracePeriodMs: number;
  detached: Detached;
  /** The agent's name in failures stella reports. */
  displayName: string;
  mcpNames: AcpMcpNames;
  /** Absent where stella cannot tell the agent's web search from another tool. */
  webSearch?: AcpTurnWebSearch | null;
  policy: HarnessRunPolicy;
  workspaceDir: string;
  unreadablePaths: readonly string[];
  /** Called with a failed prompt's error text, for the adapter to read. */
  onPromptError: (message: string) => void;
  /** Called when a classified failure marks the agent's saved session broken. */
  onBrokenSession?: () => void;
  /** Whether a running tool outlives `session/prompt` and keeps the turn open. */
  toolOutlivesPrompt?: AcpAgentDefinition["toolOutlivesPrompt"];
  /** Classifies failures from captured stderr or error output. */
  classifyErrorOutput?: AcpAgentDefinition["classifyErrorOutput"];
  /** Debounce before settling a turn held for background work once tools finish. */
  backgroundSettleMs?: number;
  /** Time for the wait before the turn's stderr mark; the system clock by default. */
  stderrClock?: AcpStderrClock;
  /** Tool-free completion runs deny every permission request without prompting. */
  denyAllPermissions?: boolean;
};

type PromptUsage = NonNullable<
  v.InferOutput<typeof AcpPromptResponseSchema>["usage"]
>;

/** Status traffic and live notices cannot keep a stalled replay alive. */
const isHistory = (update: AcpSessionUpdate) => {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk":
    case "user_message_chunk":
    case "session_message_chunk":
    case "compaction_summary_chunk":
      return Boolean(acpBlockText(update.content));
    case "tool_call":
    case "tool_call_update":
    case "plan":
    case "subagent_update":
    case "session_message":
    case "compaction_update":
      return true;
    case "usage_update":
    case "token_usage":
    case "current_mode_update":
    case "notice":
      return false;
    default:
      update satisfies never;
      return panic("Unknown ACP session update.");
  }
};

/**
 * One ACP turn: a `session/prompt` and the `session/update` notifications
 * of its session, as harness events. The prompt's answer ends the turn; the
 * shared lifecycle stops and ends the process.
 */
export class AcpTurnSession {
  private readonly lifecycle: HarnessTurnLifecycle<AcpClient>;
  private readonly options: AcpTurnOptions;
  private sessionId: string | null = null;
  /** While a session loads, every update replays history: not this turn's. */
  private replaying: {
    sessionId: string;
    progress: HarnessRequestProgress;
  } | null = null;
  /** Calls by `callKey`: each session's call ids are its own. */
  private readonly calls = new Map<string, TrackedCall>();
  private readonly stepIds = new TurnStepIds();
  /** Child sessions announced in this turn or its replay, by session id. */
  private readonly children = new Map<string, ChildSession>();
  private subagentStepCount = 0;
  private readonly permissions = new Map<string, PendingPermission>();
  /** What the member's answers in this chat let the turn do without asking. */
  private readonly allowedInChat = new Set<ChatAgentPermissionSubjectType>();
  private chatAnswers: AcpChatAnswers | null = null;
  private nextPermission = 1;
  private stellaTools: StellaTools = { all: null, reads: new Set() };
  private messageCount = 0;
  private thought = "";
  private planCount = 0;
  private context: { used: number; size: number } | null = null;
  /** True once the model has emitted any message, thought, or tool call. */
  private reachedModel = false;
  /** True while the turn stays open waiting for outliving background tools. */
  private heldForBackground = false;
  private backgroundSettleTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The agent takes a prompt sent while one runs into the running turn: the
   * earlier prompt then ends and the turn goes on under the new one. Known
   * once the agent said its version.
   */
  private steering = false;
  /** The answer of the last prompt sent; settled before any was sent. */
  private promptAnswer: Promise<unknown> = Promise.resolve();
  /** Steering messages not settled yet, by the prompt that carries them. */
  private readonly steeringInputs = new Map<
    number,
    { inputId: string; during: number; heldBefore: boolean }
  >();
  /** The prompt whose answer ends the turn: the last one sent. */
  private latestPrompt = 0;
  /** The highest prompt index whose answer has arrived. */
  private answeredPrompt = 0;
  /** Length of client stderr when this turn attached, for turn-scoped classification. */
  private stderrStartByte = 0;
  /** What every answered prompt of the turn used, steered ones included. */
  private readonly promptUsage: PromptUsage[] = [];
  private readonly tokenUsageUpdates: PromptUsage[] = [];
  private cumulativeUsage: PromptUsage | null = null;

  constructor(options: AcpTurnOptions) {
    this.options = options;
    this.lifecycle = new HarnessTurnLifecycle<AcpClient>({
      gracePeriodMs: options.gracePeriodMs,
      detached: options.detached,
      name: "acp-turn",
    });
  }

  readonly handlers: AcpHandlers = {
    notification: (method, params) => {
      this.notification(method, params);
    },
    request: (id, method, params) => {
      this.request(id, method, params);
    },
    violation: (message) => {
      this.closeCalls("interrupted");
      this.lifecycle.violation(message);
    },
    exit: (exit: HarnessExit) => {
      this.clearBackgroundSettle();
      const wasHeld = this.heldForBackground;
      this.heldForBackground = false;
      const classified = this.classifyStderr(null, null);
      if (
        classified !== null &&
        !this.lifecycle.ended &&
        !this.lifecycle.interrupting
      ) {
        if (classified.brokenSession) {
          this.options.onBrokenSession?.();
        }
        this.fail(classified.failure);
        this.lifecycle.exited(exit);
        return;
      }
      this.closeCalls(wasHeld ? "failed" : "interrupted");
      this.lifecycle.exited(exit);
    },
  };

  attach(client: AcpClient) {
    this.stderrStartByte = client.stderrBytesSeen();
    this.lifecycle.attach(client);
  }

  /**
   * The turn's stderr mark, taken once stderr is quiet: the mark counts bytes
   * read, so output an earlier turn wrote but not yet read is credited to
   * that turn rather than classified as this one's.
   */
  async settleStderrMark() {
    const client = this.lifecycle.client;
    if (client === null) {
      return;
    }
    await awaitStderrQuiet(
      client,
      this.options.stderrClock ?? SYSTEM_STDERR_CLOCK,
    );
    this.stderrStartByte = client.stderrBytesSeen();
  }

  abandon() {
    this.clearBackgroundSettle();
    this.heldForBackground = false;
    this.lifecycle.abandon();
  }

  /** Updates for `sessionId` are replayed history until `loaded`. */
  loading(sessionId: string) {
    this.replaying = { sessionId, progress: { refresh: null } };
    return this.replaying.progress;
  }

  loaded() {
    this.replaying = null;
  }

  steers(steering: boolean) {
    this.steering = steering;
  }

  /** The session the prompt runs in; announced before any of its output. */
  begin(sessionId: string, continuation: HarnessContinuation) {
    this.sessionId = sessionId;
    this.emit({
      type: "session.started",
      sessionId: harnessSessionId(sessionId),
      continuation,
    });
  }

  /** The stella tools the turn goes by (`knownStellaTools`). */
  knowsStellaTools(tools: StellaTools) {
    this.stellaTools = tools;
  }

  /** What earlier turns of the chat were allowed, and where answers go. */
  remembers(answers: AcpChatAnswers) {
    this.chatAnswers = answers;
    for (const subject of answers.allowed) {
      this.allowedInChat.add(subject);
    }
  }

  /** A prompt was sent; the last one's answer ends the turn. */
  prompted(answer: Promise<AcpAnswer>) {
    this.clearBackgroundSettle();
    this.heldForBackground = false;
    this.promptAnswer = answer;
    this.latestPrompt += 1;
    const prompt = this.latestPrompt;
    this.options.detached(
      (async () => {
        this.answered(prompt, await answer);
      })(),
      "acp-turn.prompt",
    );
  }

  /**
   * A steered prompt's predecessor ends as the agent hands the turn over;
   * only its usage counts.
   */
  private answered(prompt: number, answer: AcpAnswer) {
    if (Result.isOk(answer)) {
      const parsed = v.safeParse(AcpPromptResponseSchema, answer.value);
      if (
        parsed.success &&
        parsed.output.usage !== null &&
        parsed.output.usage !== undefined
      ) {
        this.promptUsage.push(parsed.output.usage);
      }
    }
    // The prompt a steering message was sent during has ended: the agent
    // took the message into the turn.
    for (const [steered, steer] of this.steeringInputs) {
      if (steer.during === prompt) {
        this.steeringInputs.delete(steered);
        this.lifecycle.settleInput(steer.inputId, "accepted");
      }
    }
    const steer = this.steeringInputs.get(prompt);
    if (steer !== undefined && Result.isError(answer)) {
      // Refused while the earlier prompt runs on: the message is not this
      // turn's, and the earlier prompt still ends the turn.
      this.steeringInputs.delete(prompt);
      this.lifecycle.settleInput(steer.inputId, "rejected");
      if (this.latestPrompt === prompt) {
        this.latestPrompt = steer.during;
        // The earlier prompt had already ended into background work: the
        // turn waits on that work again, as it did before the steer.
        if (steer.heldBefore && !this.lifecycle.ended) {
          this.releaseAll();
          this.heldForBackground = true;
          this.maybeSettleBackground(false);
        }
      }
      return;
    }
    if (prompt > this.answeredPrompt) {
      this.answeredPrompt = prompt;
    }
    if (prompt === this.latestPrompt) {
      this.finish(answer);
    }
  }

  private steerWith(input: HarnessSteerInput) {
    const client = this.lifecycle.client;
    if (
      !this.steering ||
      // One handover at a time: a message sent while another is still being
      // handed over waits for the next turn.
      this.steeringInputs.size > 0 ||
      client === null ||
      this.sessionId === null ||
      this.lifecycle.interrupting
    ) {
      this.lifecycle.settleInput(input.inputId, "rejected");
      return;
    }
    this.flushText();
    const during = this.latestPrompt;
    const heldBefore = this.heldForBackground;
    this.prompted(
      client.request("session/prompt", {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text: input.text }],
      }),
    );
    // Settled once the agent hands the turn over (the earlier prompt ends)
    // or refuses the message.
    this.steeringInputs.set(this.latestPrompt, {
      inputId: input.inputId,
      during,
      heldBefore,
    });
  }

  turn(): HarnessTurn {
    return this.lifecycle.turn({
      respond: (response) => this.respond(response),
      steer: (input: HarnessSteerInput) => {
        this.steerWith(input);
      },
      interrupt: async () => {
        await this.lifecycle.interrupt(async (client) => {
          this.clearBackgroundSettle();
          // ACP's order: the cancel goes first, then every pending
          // permission request is answered `cancelled`.
          if (this.sessionId !== null) {
            client.notify("session/cancel", { sessionId: this.sessionId });
          }
          this.cancelPermissions();
          if (this.heldForBackground) {
            this.heldForBackground = false;
            this.flushText();
            this.closeCalls("interrupted");
            this.emit({ type: "turn.interrupted" });
            return true;
          }
          // ACP's cancel is a notification: the prompt's answer confirms it.
          await settlesWithin(this.promptAnswer, this.lifecycle.gracePeriodMs);
          return true;
        });
      },
    });
  }

  private emit(event: HarnessEvent) {
    this.lifecycle.emit(event);
  }

  private notification(method: string, params: unknown) {
    if (this.lifecycle.ended) {
      // The turn is over and its message is final. ACP sends a prompt's
      // updates before its answer, and work the answer does not end holds
      // the turn open (`hasOutlivingWork`), so an update now is outside the
      // protocol and has no turn to show in. The protocol log, when on,
      // keeps its line.
      return;
    }
    if (method === ACP_AGENT_NOTIFICATIONS.cancelRequest) {
      this.withdrawn(params);
      return;
    }
    if (method === ACP_AGENT_NOTIFICATIONS.authStatusUpdate) {
      // Connection-wide auth status updates are not turn events.
      return;
    }
    if (method !== ACP_AGENT_NOTIFICATIONS.update) {
      return;
    }
    const parsed = v.safeParse(AcpSessionNotificationSchema, params);
    if (!parsed.success) {
      this.handlers.violation(
        "The agent sent a session update without a session.",
      );
      return;
    }
    const { sessionId, update } = parsed.output;
    // A kind stella does not read, or one a newer protocol shaped
    // differently, is dropped: it never ends the turn.
    const known = v.safeParse(AcpSessionUpdateSchema, update);
    if (this.replaying !== null) {
      if (known.success) {
        if (sessionId === this.replaying.sessionId && isHistory(known.output)) {
          this.replaying.progress.refresh?.();
        }
        this.replayed(this.replaying.sessionId, sessionId, known.output);
      }
      return;
    }
    // Updates of a session neither the turn's nor announced to it are not
    // this turn's.
    const child = this.sessionOf(sessionId);
    if (child === undefined) {
      return;
    }
    // Not every update becomes an event: a thought is told once it ends.
    this.lifecycle.heard();
    if (!known.success) {
      return;
    }
    if (child === null) {
      this.update(sessionId, known.output);
    } else if (
      child.pending !== null &&
      known.output.sessionUpdate !== "subagent_update"
    ) {
      // Its own announcements are read at once: they open no step.
      child.pending.push(known.output);
    } else {
      this.childUpdate(child, known.output);
    }
  }

  /**
   * An update of the history `session/load` replays: none of it is this
   * turn's work, but a child announced there is announced on the
   * connection (the agent need not announce it again), so who owns it and
   * the folder it works in are kept for its live updates and questions.
   * Its replayed state is history: it ends no step and opens none.
   */
  private replayed(
    replaying: string,
    sessionId: string,
    update: AcpSessionUpdate,
  ) {
    if (
      update.sessionUpdate !== "subagent_update" ||
      (sessionId !== replaying && !this.children.has(sessionId))
    ) {
      return;
    }
    // Its starting call is in the history: no call will name it live.
    this.announce(sessionId, update, { held: false });
  }

  private update(sessionId: string, update: AcpSessionUpdate) {
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = acpBlockText(update.content);
        if (text === null || text === "") {
          return;
        }
        this.reachedModel = true;
        this.flushThought();
        this.emit({
          type: "text.delta",
          messageId: this.lifecycle.openMessage ?? this.nextMessageId(),
          delta: text,
        });
        this.maybeSettleBackground(false);
        return;
      }
      case "agent_thought_chunk": {
        const text = acpBlockText(update.content);
        if (text !== null) {
          this.reachedModel = true;
          this.thought += text;
          // A thought without a word is not shown, so it ends nothing.
          if (this.lifecycle.openMessage !== null && text.trim() !== "") {
            this.lifecycle.endMessage();
          }
        }
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        this.reachedModel = true;
        const { sessionUpdate: _kind, ...fields } = update;
        this.toolCall(fields, sessionId, null);
        this.maybeSettleBackground(false);
        return;
      }
      case "plan":
        this.plan(update.entries.map((entry) => entry.content));
        return;
      case "usage_update":
        this.context = { used: update.used, size: update.size };
        if (
          update.cumulativeUsage !== null &&
          update.cumulativeUsage !== undefined
        ) {
          this.cumulativeUsage = update.cumulativeUsage;
        }
        this.maybeSettleBackground(true);
        return;
      case "token_usage":
        this.tokenUsageUpdates.push(update.usage);
        return;
      case "user_message_chunk":
      case "current_mode_update":
        return;
      case "compaction_update":
      case "compaction_summary_chunk":
        // History compaction is the agent's bookkeeping, not answer text.
        return;
      case "notice": {
        const notice = noticeOfSeverity(update.severity);
        if (notice !== null) {
          this.emit({ type: "notice", notice });
        }
        return;
      }
      case "subagent_update":
        this.subagentUpdate(sessionId, update);
        return;
      case "session_message":
      case "session_message_chunk":
        // A message between sessions is never answer text.
        return;
      default:
        update satisfies never;
        panic("Unhandled ACP session update");
    }
  }

  /**
   * An update of a child session: its steps show under the subagent's step,
   * and what it writes is that step's content, never answer text.
   */
  private childUpdate(child: ChildSession, update: AcpSessionUpdate) {
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = acpBlockText(update.content);
        if (text !== null && text !== "") {
          this.reachedModel = true;
          this.subagentStep(child).writing += text;
        }
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        this.reachedModel = true;
        if (child.step !== null) {
          this.finishWriting(child.step);
        }
        const { sessionUpdate: _kind, ...fields } = update;
        this.toolCall(fields, child.id, child);
        this.maybeSettleBackground(false);
        return;
      }
      case "plan":
        this.plan(
          update.entries.map((entry) => entry.content),
          this.subagentStep(child).call.id,
        );
        return;
      case "subagent_update":
        this.subagentUpdate(child.id, update);
        return;
      case "session_message": {
        const text =
          update.content === undefined
            ? null
            : acpEntriesText(update.content ?? []);
        this.messageChanged(child, update.messageId, (message) => ({
          sender:
            update.senderSessionId === undefined
              ? message.sender
              : update.senderSessionId,
          text: text ?? message.text,
        }));
        return;
      }
      case "session_message_chunk": {
        const text = acpBlockText(update.content);
        if (text === null) {
          return;
        }
        this.messageChanged(child, update.messageId, (message) => ({
          sender: message.sender,
          text: message.text + text,
        }));
        return;
      }
      // The subagent's thinking, its context window, its mode and its
      // bookkeeping are its own; the main session reports the agent's.
      case "agent_thought_chunk":
      case "user_message_chunk":
      case "usage_update":
      case "token_usage":
      case "current_mode_update":
      case "compaction_update":
      case "compaction_summary_chunk":
      case "notice":
        return;
      default:
        update satisfies never;
        panic("Unhandled ACP child session update");
    }
  }

  /**
   * `outer` (the turn's session or a child announced to it) announces the
   * child `update.sessionId`, or patches what it said about it: the child,
   * or `null` when the update changes nothing. A child keeps the session
   * that announced it first: an update from another session, or one naming
   * the turn's session or `outer` itself, changes nothing. A field left out
   * stays as it was; `null` clears it.
   */
  private announce(
    outer: string,
    update: SubagentUpdate,
    { held }: { held: boolean },
  ): ChildSession | null {
    const own = this.sessionId ?? this.replaying?.sessionId;
    if (update.sessionId === own || update.sessionId === outer) {
      return null;
    }
    const known = this.children.get(update.sessionId);
    if (known !== undefined && known.parent !== outer) {
      return null;
    }
    const child: ChildSession = known ?? {
      id: update.sessionId,
      parent: outer,
      title: null,
      description: null,
      cwd: null,
      startedBy: null,
      pending: held ? [] : null,
      step: null,
      working: false,
      messages: new Map(),
      messageSteps: new Map(),
    };
    if (update.title !== undefined) {
      child.title = update.title;
    }
    if (update.description !== undefined) {
      child.description = update.description;
    }
    if (update.cwd !== undefined) {
      child.cwd = update.cwd;
    }
    this.children.set(child.id, child);
    return child;
  }

  /** `outer` announces or patches a child; its state ends its step. */
  private subagentUpdate(outer: string, update: SubagentUpdate) {
    // While the prompt runs, a new child's updates wait for the call that
    // names it; once the prompt answered, nothing is left to name it.
    const child = this.announce(outer, update, {
      held: !this.heldForBackground,
    });
    if (child === null) {
      return;
    }
    if (update.state === undefined) {
      // The state is left as it was.
      return;
    }
    const state = update.state?.state;
    if (state === undefined || !isAcpSubagentState(state)) {
      // A cleared state, or one stella does not know: whether the subagent
      // works is not confirmed either way, so the turn does not wait on it.
      child.working = false;
      this.maybeSettleBackground(false);
      return;
    }
    switch (state) {
      // The step opens with the child's work, not its state: the call that
      // starts it may name it later still.
      case "running":
      case "requires_action":
        child.working = true;
        this.maybeSettleBackground(false);
        return;
      case "idle":
        child.working = false;
        this.childIdle(child, subagentEnding(update.state?.stopReason ?? null));
        return;
      case "unknown":
        child.working = false;
        this.maybeSettleBackground(false);
        return;
      default:
        state satisfies never;
        panic("Unhandled ACP subagent state");
    }
  }

  /**
   * The child sessions `call` names in its content that the call's own
   * session announced: the first call to name one started it. A call of
   * another session, or a later one, says nothing about where it started.
   */
  private linkStartedChildren(call: TrackedCall) {
    for (const entry of call.state.content) {
      if (entry.type !== "session") {
        continue;
      }
      const child = this.children.get(entry.sessionId);
      if (child?.parent === call.session && child.startedBy === null) {
        child.startedBy = call;
        this.release(child);
      }
    }
  }

  /**
   * The child's held updates are read, its first step opening where it
   * stands now: in the call that names it if one did, else as
   * `subagentStep` falls back. Every update after reads at once.
   */
  private release(child: ChildSession) {
    const held = child.pending;
    if (held === null) {
      return;
    }
    child.pending = null;
    for (const update of held) {
      this.childUpdate(child, update);
    }
  }

  /** Every child still held is placed: nothing is left to name it. */
  private releaseAll() {
    for (const child of this.children.values()) {
      this.release(child);
    }
  }

  /** Where a new step of `child` sits, as `subagentStep` says. */
  private stepParentOf(child: ChildSession): string | null {
    if (child.startedBy !== null) {
      // A step never sits in a call chat has not been shown.
      return this.open(child.startedBy).id;
    }
    const parent = this.children.get(child.parent);
    return parent === undefined ? null : this.subagentStep(parent).call.id;
  }

  /**
   * The child's open step, opened if it has none: inside the call that
   * started it, else inside the step of the session that announced it
   * (opened first), else on the main thread. `revision`: asked for only to
   * show a message changed after its step ended, which is no new work.
   */
  private subagentStep(child: ChildSession, revision = false): SubagentStep {
    // A step that opens now stands where it is: what the child held goes
    // before it (and opens it first).
    this.release(child);
    if (child.step !== null) {
      if (!revision) {
        child.step.revisionOnly = false;
      }
      return child.step;
    }
    const parentCallId = this.stepParentOf(child);
    this.flushText();
    this.subagentStepCount += 1;
    const call = stepOfSubagent(
      nativeToolCall(
        this.stepIds.claim(
          `${child.id}:subagent:${String(this.subagentStepCount)}`,
        ),
        {
          name: HARNESS_TOOL_NAMES.nativeTool,
          input: {
            tool: SUBAGENT_TOOL,
            detail: {
              kind: "subagent",
              description: child.description ?? child.title ?? "",
            },
          },
        },
      ),
      parentCallId,
    );
    const step: SubagentStep = {
      call,
      written: new SubagentConversation(),
      writing: "",
      messages: new Map(),
      revisionOnly: revision,
    };
    child.step = step;
    this.emit({ type: "tool.started", toolCall: call });
    return step;
  }

  /**
   * A message of `child`'s transcript changes as `change` says, and shows as
   * it now reads.
   *
   * A step's result is given once, at its end, and every reader of the turn
   * keeps one result per step. So the message shows in the step it last
   * showed in while that step is open; once that step ended, a change to
   * its text shows in the child's open step (or a new one, `revisionOnly`
   * while the child does nothing else), live and after a reload alike, and
   * the ended step keeps what it showed. A change that leaves the text as
   * it was (naming the sender, an empty chunk) is no new work and opens
   * nothing: the transcript keeps it, and it shows with the text's next
   * change.
   */
  private messageChanged(
    child: ChildSession,
    messageId: string,
    change: (message: SubagentMessage) => SubagentMessage,
  ) {
    const before = child.messages.get(messageId) ?? { sender: null, text: "" };
    const message = change(before);
    child.messages.set(messageId, message);
    const owner = child.messageSteps.get(messageId);
    if (owner !== undefined && owner === child.step) {
      owner.messages.set(messageId, message);
      return;
    }
    if (message.text === before.text) {
      return;
    }
    const step = this.subagentStep(child, owner !== undefined);
    step.messages.set(messageId, message);
    child.messageSteps.set(messageId, step);
  }

  /**
   * `child` reports itself idle: it waits on nothing any more. Its open
   * questions are answered `cancelled`, the calls it left without a result
   * end, and then its step.
   */
  private childIdle(child: ChildSession, ending: AcpToolEnding) {
    // Its step ends now, so it shows now, named or not.
    this.release(child);
    this.cancelPermissions((pending) => pending.call.session === child.id);
    this.closeCallsWhere(
      (call) => call.session === child.id,
      ending === "failed" ? "failed" : "interrupted",
    );
    this.endSubagentStep(child, ending);
    this.maybeSettleBackground(false);
  }

  private finishWriting(step: SubagentStep) {
    step.written.add(step.writing);
    step.writing = "";
  }

  /**
   * The child's open step ends. Messages it received are what it was told;
   * messages it sent are its report.
   */
  private endSubagentStep(child: ChildSession, ending: AcpToolEnding) {
    const { step } = child;
    if (step === null) {
      return;
    }
    child.step = null;
    this.finishWriting(step);
    const texts = (sent: boolean) => {
      const found = [...step.messages.values()]
        .filter(
          ({ sender, text }) => (sender === child.id) === sent && text !== "",
        )
        .map(({ text }) => text);
      return found.length === 0 ? null : found.join("\n\n");
    };
    this.emit({
      type: "tool.completed",
      toolCall: step.call,
      result: subagentStepResult(
        ending,
        step.written.ended({ prompt: texts(false), report: texts(true) }),
      ),
    });
  }

  private nextMessageId() {
    this.messageCount += 1;
    return `${this.sessionId ?? "acp"}:message:${String(this.messageCount)}`;
  }

  private flushThought() {
    const text = this.thought.trim();
    this.thought = "";
    if (text !== "") {
      this.messageCount += 1;
      this.emit({
        type: "reasoning.completed",
        messageId: `${this.sessionId ?? "acp"}:thought:${String(this.messageCount)}`,
        text,
      });
    }
  }

  private flushText() {
    this.lifecycle.endMessage();
    this.flushThought();
  }

  /**
   * The session `sessionId` names, as the turn reads it: `null` for the
   * turn's own, the child for one announced in this turn, and `undefined`
   * for any other.
   */
  private sessionOf(sessionId: string): ChildSession | null | undefined {
    return sessionId === this.sessionId ? null : this.children.get(sessionId);
  }

  /**
   * The folder `session` works in: the run's folder for the turn's own
   * session; for a child, the one it reported, else (none reported, or
   * cleared) its parent's, up the announcing sessions. `null` when the
   * chain leaves the sessions the turn knows.
   */
  private cwdOf(session: string): string | null {
    let current = session;
    // Each child's parent was known before it: the chain is a tree, and
    // walking it never takes more steps than there are children.
    for (let depth = 0; depth <= this.children.size; depth += 1) {
      if (current === this.sessionId) {
        return this.options.workspaceDir;
      }
      const child = this.children.get(current);
      if (child === undefined) {
        return null;
      }
      if (child.cwd !== null) {
        return child.cwd;
      }
      current = child.parent;
    }
    return null;
  }

  /** The subagent step a new call of `child` is made in. */
  private parentCallOf(child: ChildSession | null): string | null {
    return child === null ? null : this.subagentStep(child).call.id;
  }

  /**
   * `fields` merged into the call `session` gave their id, tracked from now
   * on if it is new. A new call takes its id in the turn here: the agent's
   * own for the turn's session, prefixed with the child's for a child's,
   * either way claimed so that no two steps of the turn share one.
   */
  private trackCall(
    fields: AcpToolCallFields,
    session: string,
    child: ChildSession | null,
  ): { call: TrackedCall; changed: boolean } {
    if (child !== null) {
      // A question of a held child shows now: what it held goes first, so
      // a call it already reported keeps its id.
      this.release(child);
    }
    const key = callKey(session, fields.toolCallId);
    const tracked = this.calls.get(key);
    const id =
      tracked?.state.id ??
      this.stepIds.claim(
        child === null ? fields.toolCallId : `${child.id}:${fields.toolCallId}`,
      );
    const state = mergeToolCall(tracked?.state ?? null, {
      ...fields,
      toolCallId: id,
    });
    if (tracked !== undefined) {
      const changed = toolCallChanged(tracked.state, state);
      tracked.state = state;
      return { call: tracked, changed };
    }
    const call: TrackedCall = {
      session,
      state,
      shown: null,
      done: false,
      parentCallId: this.parentCallOf(child),
    };
    this.calls.set(key, call);
    return { call, changed: true };
  }

  private toolCall(
    fields: AcpToolCallFields,
    session: string,
    child: ChildSession | null,
  ) {
    if (this.calls.get(callKey(session, fields.toolCallId))?.done === true) {
      // Output arriving after the call ended does not reopen it.
      return;
    }
    const { call, changed } = this.trackCall(fields, session, child);
    if (!changed) {
      return;
    }
    const { state } = call;
    this.linkStartedChildren(call);
    // A call opens once it runs: the input an agent streams in while the
    // call is pending is then complete.
    if (state.status !== "pending") {
      this.open(call);
    }
    if (isFinished(state)) {
      this.complete(call, state.status === "failed" ? "failed" : "completed");
    }
  }

  /** What the call searches the web for, if it is the agent's own search. */
  private webSearchQuery(state: AcpToolCallState): string | null {
    const { mcpNames, webSearch } = this.options;
    return webSearchQueryOf(state, webSearch?.tool ?? null, mcpNames);
  }

  /** The call as its latest update has it, as chat names it. */
  private named(call: TrackedCall): HarnessToolCall {
    const query = this.webSearchQuery(call.state);
    return stepOfSubagent(
      query === null
        ? harnessToolCall(this.placed(call), this.options.mcpNames)
        : nativeToolCall(call.state.id, {
            name: HARNESS_TOOL_NAMES.webSearch,
            input: { query },
          }),
      call.parentCallId,
    );
  }

  /**
   * What stella answers the agent's own web search, before the member is
   * asked: it runs where the turn's web search does, or once the member
   * allowed it in the chat.
   */
  private webSearchDisposition(): PermissionDisposition {
    return this.options.webSearch?.runs === CHAT_LOCAL_RUN_WEB_SEARCH.unasked ||
      this.allowedInChat.has("web_search")
      ? "allow"
      : "ask";
  }

  /** `call.state` with its paths read against its own session's folder. */
  private placed(call: TrackedCall): AcpToolCallState {
    const cwd = this.cwdOf(call.session);
    return cwd === null || cwd === this.options.workspaceDir
      ? call.state
      : withPathsIn(call.state, cwd, this.options.mcpNames);
  }

  private open(call: TrackedCall): HarnessToolCall {
    if (call.shown !== null) {
      return call.shown;
    }
    this.flushText();
    const shown = this.named(call);
    call.shown = shown;
    this.emit({ type: "tool.started", toolCall: shown });
    return shown;
  }

  private complete(
    call: TrackedCall,
    ending: Parameters<typeof harnessToolResult>[2],
  ) {
    if (call.done) {
      return;
    }
    const shown = this.open(call);
    call.done = true;
    // A step shown in it only for a changed message has nothing more to
    // wait for: it ends first, as a step inside a call does.
    for (const child of this.children.values()) {
      if (
        child.step?.revisionOnly === true &&
        child.step.call.parentCallId === shown.id
      ) {
        this.endSubagentStep(child, "completed");
      }
    }
    this.emit({
      type: "tool.completed",
      toolCall: shown,
      result: harnessToolResult(this.placed(call), shown, ending),
    });
  }

  /** Each call `which` picks that has no result yet ends with `ending`. */
  private closeCallsWhere(
    which: (call: TrackedCall) => boolean,
    ending: "interrupted" | "failed",
  ) {
    for (const call of this.calls.values()) {
      if (
        which(call) &&
        !call.done &&
        (call.shown !== null || call.state.title !== "")
      ) {
        this.complete(call, ending);
      }
    }
  }

  /**
   * Every child still held shows, every call the turn left open ends with
   * it, then every subagent step, a nested one before the step it sits
   * under.
   */
  private closeCalls(ending: "interrupted" | "failed") {
    this.releaseAll();
    this.closeCallsWhere(() => true, ending);
    for (const child of [...this.children.values()].toReversed()) {
      this.endSubagentStep(
        child,
        child.step?.revisionOnly === true ? "completed" : ending,
      );
    }
  }

  /**
   * Each plan the agent reports is its own completed step, under the
   * subagent step of the child that reported it.
   */
  private plan(items: readonly string[], parentCallId: string | null = null) {
    this.flushText();
    this.planCount += 1;
    const toolCall = stepOfSubagent(
      nativeToolCall(
        this.stepIds.claim(
          `${this.sessionId ?? "acp"}:plan:${String(this.planCount)}`,
        ),
        {
          name: HARNESS_TOOL_NAMES.nativeTool,
          input: {
            tool: PLAN_TOOL,
            detail: { kind: "plan", items: [...items] },
          },
        },
      ),
      parentCallId,
    );
    this.emit({ type: "tool.started", toolCall });
    this.emit({
      type: "tool.completed",
      toolCall,
      result: {
        content: chatLocalRunToolResultContent({
          name: HARNESS_TOOL_NAMES.nativeTool,
          result: { status: "completed" },
        }),
        status: "succeeded",
      },
    });
  }

  /**
   * What the agent wrote about a call for its member: its title, unless that
   * names the connected tool the approval names or repeats a web search's
   * query, and its content but for the diffs, which show as changes, and the
   * ids of a terminal or a session.
   */
  private saidOf(state: AcpToolCallState) {
    const { title, content } = state;
    const named =
      mcpToolOfTitle(title, this.options.mcpNames) !== null ||
      this.webSearchQuery(state) !== null;
    return [
      ...(named ? [] : [{ name: "title", value: unquoted(title) }]),
      ...content.flatMap((entry) => {
        switch (entry.type) {
          case "content":
            return [
              {
                name: "content",
                value: acpBlockText(entry.content) ?? entry.content,
              },
            ];
          case "unread":
            return [{ name: "content", value: entry.entry }];
          case "diff":
          case "terminal":
          case "session":
            return [];
          default:
            entry satisfies never;
            return panic("Unhandled ACP tool call content");
        }
      }),
    ];
  }

  /** What `state`, asked about as `asked`, was given beside its paths. */
  private givenFields(
    asked: HarnessToolCall,
    state: AcpToolCallState,
    paths: readonly TouchedPath[],
    sessionId: string,
  ): ApprovalField[] {
    const { workspaceDir } = this.options;
    const changes = givenChanges(state) ?? [];
    const place = { cwd: this.cwdOf(sessionId), workspaceDir };
    if (asked.name !== HARNESS_TOOL_NAMES.fileChange) {
      return [
        ...changeFields({ changes, given: undefined, ...place }),
        ...unshownFields({
          toolCall: asked,
          given: state.rawInput,
          paths,
          workspaceDir,
        }),
      ];
    }
    const { kind, rawInput, title } = state;
    return changeFields({
      changes,
      // One that names no file has only the agent's words for what it is.
      given: changes.length === 0 ? { kind, title, input: rawInput } : rawInput,
      ...place,
    });
  }

  private request(id: AcpRequestId, method: string, params: unknown) {
    const client = this.lifecycle.client;
    if (client === null) {
      return;
    }
    if (method !== ACP_AGENT_REQUESTS.requestPermission) {
      client.respondError(
        id,
        ACP_ERROR.methodNotFound,
        `stella does not answer ${method}.`,
      );
      return;
    }
    const parsed = v.safeParse(AcpRequestPermissionSchema, params);
    // The turn's own session asks, or a child announced in it.
    const child = parsed.success
      ? this.sessionOf(parsed.output.sessionId)
      : undefined;
    if (!parsed.success || child === undefined) {
      client.respondError(
        id,
        ACP_ERROR.invalidParams,
        "stella cannot read this permission request.",
      );
      return;
    }
    const request = parsed.output;
    const { call } = this.trackCall(request.toolCall, request.sessionId, child);
    const { state } = call;
    this.linkStartedChildren(call);
    const optionOf = (kind: string) =>
      request.options.find((option) => option.kind === kind)?.optionId ?? null;
    const answer = (outcome: AcpPermissionOutcome) => {
      client.respond(id, { outcome });
    };
    if (this.lifecycle.ended || this.lifecycle.interrupting) {
      answer({ outcome: "cancelled" });
      return;
    }
    // A relative path is read against the folder the asking session works in
    // (the run's folder for the turn's own session).
    const touched = touchedPaths(
      toolCallPaths(state),
      this.cwdOf(request.sessionId),
    );
    const searchesWeb = this.webSearchQuery(state) !== null;
    const dispositionOf = (): PermissionDisposition => {
      if (this.options.denyAllPermissions) {
        return "deny";
      }
      return searchesWeb
        ? this.webSearchDisposition()
        : permissionDisposition({
            call: state,
            touched,
            policy: this.options.policy,
            workspaceDir: this.options.workspaceDir,
            unreadablePaths: this.options.unreadablePaths,
            mcpNames: this.options.mcpNames,
            stellaTools: this.stellaTools,
          });
    };
    const decided = dispositionOf();
    const asked = this.named(call);
    const given = this.givenFields(asked, state, touched, request.sessionId);
    const fields = [
      ...given,
      ...saidFields({
        toolCall: asked,
        said: this.saidOf(state),
        fields: given,
      }),
    ];
    // The member approves each stella write: no answer outlives the call.
    // What a lasting answer to a web search covers is stella's to say, never
    // the agent's.
    const offered =
      searchesWeb ||
      mayBeStellaTool(state, this.options.mcpNames, this.stellaTools)
        ? request.options.filter(
            ({ kind }) => DECISION_OF_OPTION[kind] !== "approve_for_session",
          )
        : request.options;
    const always = offered.find(
      (option) => DECISION_OF_OPTION[option.kind] === "approve_for_session",
    );
    // ACP lets the agent decide what "always" covers.
    const lasting =
      always === undefined ? null : { option: always.name ?? null };
    const once = optionOf("allow_once");
    const { runWide, showable } = showableAnswer(
      searchesWeb
        ? runWideSearch(state, once, this.options.policy)
        : NOTHING_RUN_WIDE,
      ({ grants }) =>
        canShowAll(
          { toolCall: asked, paths: touched, fields, grants, lasting },
          this.options.workspaceDir,
        ),
    );
    // stella allows one step at a time: what only a lasting answer allows is
    // the member's to give.
    const wanted = decided === "allow" && once === null ? "ask" : decided;
    if (wanted === "ask" && !showable) {
      this.emit({ type: "notice", notice: { kind: "approval_not_shown" } });
    }
    const disposition = wanted === "ask" && !showable ? "deny" : wanted;
    if (disposition !== "ask") {
      const optionId = disposition === "allow" ? once : optionOf("reject_once");
      answer(
        optionId === null
          ? { outcome: "cancelled" }
          : { outcome: "selected", optionId },
      );
      if (disposition === "deny") {
        this.declined(call);
      }
      return;
    }
    const agentOptions = approvalOptionsOf(offered);
    if (agentOptions.length === 0) {
      answer({ outcome: "cancelled" });
      this.declined(call);
      return;
    }
    // stella keeps the lasting answer itself: the agent is only ever told to
    // go on once, so nothing it holds outlives what the member may take back.
    const options = [...agentOptions, ...runWide.options];
    this.open(call);
    const requestId = `acp-permission-${String(this.nextPermission)}`;
    this.nextPermission += 1;
    this.clearBackgroundSettle();
    const about = askedAbout(() => ({
      name: call.state.name,
      title: call.state.title,
      kind: call.state.kind,
      changes: call.state.content.filter(({ type }) => type === "diff"),
      said: this.saidOf(call.state),
      locations: call.state.locations,
      input: call.state.rawInput,
      paths: touchedPaths(
        toolCallPaths(call.state),
        this.cwdOf(request.sessionId),
      ),
    }));
    this.permissions.set(requestId, {
      jsonRpcId: id,
      call,
      options,
      lasting: runWide.covers,
      rejectOnce: optionOf("reject_once"),
      about,
    });
    this.emit({
      type: "approval.requested",
      request: {
        requestId,
        kind: approvalKindOf(state, asked),
        toolCall: asked,
        toolNamedBy: searchesWeb ? "harness" : "agent",
        ...runWide.stored,
        paths: touched,
        fields,
        grants: runWide.grants,
        lasting,
        reason: null,
        options,
      },
    });
  }

  private respond(
    response: HarnessInteractionResponse,
  ): Result<void, HarnessRespondError> {
    if (this.lifecycle.ended) {
      return respondError("turn_ended", "The turn has already ended.");
    }
    const pending = this.permissions.get(response.requestId);
    if (pending === undefined) {
      return respondError("unknown_request", "No such request is pending.");
    }
    if (response.type !== "approval") {
      return respondError(
        "invalid_response",
        "A permission request takes an approval.",
      );
    }
    const option = pending.options.find(
      (offered) => offered.decision === response.decision,
    );
    if (option === undefined && response.decision !== "deny") {
      return respondError(
        "invalid_response",
        "The request did not offer this decision.",
      );
    }
    if (option === undefined) {
      // An agent that names no way to refuse is still refused.
      this.closePermission(response.requestId, pending, {
        outcome: { outcome: "cancelled" },
        declinesCall: true,
      });
      return Result.ok();
    }
    if (response.decision !== "deny" && !isStillAsked(pending.about)) {
      // stella refuses here, not the member, so never for longer than once.
      const { rejectOnce } = pending;
      this.emit({ type: "notice", notice: { kind: "approval_changed" } });
      this.closePermission(response.requestId, pending, {
        outcome:
          rejectOnce === null
            ? { outcome: "cancelled" }
            : { outcome: "selected", optionId: rejectOnce },
        closed: "withdrawn",
        declinesCall: true,
      });
      return Result.ok();
    }
    this.closePermission(response.requestId, pending, {
      outcome: { outcome: "selected", optionId: option.id },
      declinesCall: response.decision === "deny",
    });
    if (
      response.decision === "approve_for_session" &&
      pending.lasting !== null
    ) {
      this.allowedInChat.add(pending.lasting);
      this.chatAnswers?.allow(pending.lasting);
      this.settleWebSearches();
    }
    return Result.ok();
  }

  /**
   * The other web searches still waiting go on once the member let the run
   * search. Each is read again as it stands, as a direct answer reads it: a
   * call that is no longer what the member was shown keeps waiting, so none
   * is recorded as approved with an earlier query.
   */
  private settleWebSearches() {
    for (const [requestId, waiting] of this.permissions) {
      const once = waiting.options.find(
        ({ decision }) => decision === "approve",
      );
      if (
        once !== undefined &&
        isStillAsked(waiting.about) &&
        this.webSearchQuery(waiting.call.state) !== null &&
        this.webSearchDisposition() === "allow"
      ) {
        this.closePermission(requestId, waiting, {
          outcome: { outcome: "selected", optionId: once.id },
          closed: "allowed",
          declinesCall: false,
        });
      }
    }
  }

  /**
   * A call refused without asking ends here: the agent may say no more of
   * it, and a turn held for background work would wait on it for good.
   */
  private declined(call: TrackedCall) {
    this.complete(call, "declined");
    this.maybeSettleBackground(false);
  }

  /**
   * The agent stopped waiting for one of its permission requests (a
   * subagent that settled, a call it gave up on): the question is closed
   * while the turn goes on, never answered later. A request it never sent,
   * or one already answered, changes nothing.
   */
  private withdrawn(params: unknown) {
    const parsed = v.safeParse(AcpCancelRequestSchema, params);
    if (!parsed.success) {
      return;
    }
    for (const [requestId, pending] of this.permissions) {
      if (pending.jsonRpcId !== parsed.output.requestId) {
        continue;
      }
      this.closePermission(requestId, pending, {
        outcome: { outcome: "cancelled" },
        declinesCall: false,
      });
      return;
    }
  }

  /**
   * Every pending permission request `which` picks (all by default) is
   * withdrawn, as ACP asks on cancel.
   */
  private cancelPermissions(
    which: (pending: PendingPermission) => boolean = () => true,
  ) {
    for (const [requestId, pending] of this.permissions) {
      if (which(pending)) {
        this.closePermission(requestId, pending, {
          outcome: { outcome: "cancelled" },
          declinesCall: false,
        });
      }
    }
  }

  /**
   * The one way a pending question closes: the agent gets `outcome`, chat
   * sees it resolved, a declined call ends, and only then a turn held for background work checks again
   * whether anything still holds it, since the question may have been the
   * last thing that did.
   */
  private closePermission(
    requestId: string,
    pending: PendingPermission,
    { outcome, closed, declinesCall }: PermissionClose,
  ) {
    this.permissions.delete(requestId);
    this.lifecycle.client?.respond(pending.jsonRpcId, { outcome });
    this.emit({
      type: "interaction.resolved",
      requestId,
      ...(closed === undefined ? {} : CLOSED_AS[closed]),
    });
    if (declinesCall) {
      this.complete(pending.call, "declined");
    }
    this.maybeSettleBackground(false);
  }

  private usageRecords(): readonly PromptUsage[] {
    if (this.tokenUsageUpdates.length > 0) {
      return this.tokenUsageUpdates;
    }
    if (this.promptUsage.length > 0) {
      return this.promptUsage;
    }
    if (this.cumulativeUsage !== null) {
      return [this.cumulativeUsage];
    }
    return [];
  }

  /**
   * The turn's usage: per-call `token_usage` updates when sent, otherwise
   * `session/prompt` usage, otherwise the last `usage_update.cumulativeUsage`,
   * plus the last context window reported.
   */
  private usage(): HarnessUsage | null {
    const context =
      this.context === null
        ? null
        : harnessContextUsage(this.context.used, this.context.size);
    const records = this.usageRecords();
    if (records.length === 0 && context === null) {
      return null;
    }
    const sum = (field: keyof PromptUsage) =>
      records.reduce((total, usage) => total + (usage[field] ?? 0), 0);
    return {
      inputTokens: sum("inputTokens"),
      cachedInputTokens: sum("cachedReadTokens"),
      outputTokens: sum("outputTokens"),
      reasoningOutputTokens: sum("thoughtTokens"),
      context,
    };
  }

  private clearBackgroundSettle() {
    if (this.backgroundSettleTimer !== null) {
      clearTimeout(this.backgroundSettleTimer);
      this.backgroundSettleTimer = null;
    }
  }

  private hasOutlivingTools(): boolean {
    const check = this.options.toolOutlivesPrompt;
    if (check === undefined) {
      return false;
    }
    for (const call of this.calls.values()) {
      if (
        !call.done &&
        call.state.status === "in_progress" &&
        check(call.state)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Work the prompt's answer does not end: a command the agent says outlives
   * the prompt, or a subagent it last said works. Its child sessions report
   * after the parent's answer (ACP subagents: neither the answer nor the
   * parent's idle state means every child finished), so the turn stays open
   * for what they still show; ending it would close the agent's input,
   * which cancels them.
   */
  private hasOutlivingWork(): boolean {
    if (this.hasOutlivingTools()) {
      return true;
    }
    for (const child of this.children.values()) {
      if (child.working) {
        return true;
      }
    }
    return false;
  }

  private hasHeldCompletionBlocker() {
    return (
      this.hasOutlivingWork() ||
      this.permissions.size > 0 ||
      this.answeredPrompt < this.latestPrompt
    );
  }

  private maybeSettleBackground(usageUpdated: boolean) {
    // A stop ends the turn interrupted, never settled.
    if (
      !this.heldForBackground ||
      this.lifecycle.ended ||
      this.lifecycle.interrupting
    ) {
      return;
    }
    if (this.hasHeldCompletionBlocker()) {
      this.clearBackgroundSettle();
      return;
    }
    if (usageUpdated) {
      this.completeHeldTurn();
      return;
    }
    this.clearBackgroundSettle();
    const settleMs = this.options.backgroundSettleMs ?? 1500;
    this.backgroundSettleTimer = setTimeout(() => {
      this.backgroundSettleTimer = null;
      this.completeHeldTurn();
    }, settleMs);
  }

  private completeHeldTurn() {
    if (
      !this.heldForBackground ||
      this.lifecycle.ended ||
      this.hasHeldCompletionBlocker()
    ) {
      return;
    }
    // The agent can report a quota or a broken session on stderr while the
    // background work runs, after the prompt's answer was already clean.
    const classified = this.classifyStderr(null, null);
    if (classified !== null) {
      if (classified.brokenSession) {
        this.options.onBrokenSession?.();
      }
      this.fail(classified.failure);
      return;
    }
    this.clearBackgroundSettle();
    this.heldForBackground = false;
    this.flushText();
    this.closeCalls("interrupted");
    this.emit({
      type: "turn.completed",
      usage: this.usage(),
      boundary: null,
    });
  }

  private classifyStderr(
    errorMessage: string | null,
    stopReason: string | null,
  ) {
    const classify = this.options.classifyErrorOutput;
    if (classify === undefined) {
      return null;
    }
    // Only what the agent wrote during this turn. A length taken from the
    // bounded tail stops growing once it is full, so the mark counts bytes.
    const stderr =
      this.lifecycle.client?.stderrSince(this.stderrStartByte) ?? "";
    return classify({
      stderr,
      errorMessage,
      stopReason,
      reachedModel: this.reachedModel,
      now: Temporal.Now.instant(),
    });
  }

  private fail(failure: HarnessFailure) {
    this.clearBackgroundSettle();
    this.heldForBackground = false;
    this.flushText();
    this.closeCalls("failed");
    this.emit({ type: "turn.failed", failure });
  }

  private finish(answer: AcpAnswer) {
    if (this.lifecycle.ended) {
      return;
    }
    // The prompt answered: no call is left to name a held child. Its work
    // is the turn's, for how the turn ends and what it waits on.
    this.releaseAll();
    this.cancelPermissions();
    if (Result.isError(answer)) {
      const { error } = answer;
      if (error.reason !== "rejected") {
        // The process ended or stopped answering: its exit ends the turn.
        return;
      }
      if (this.lifecycle.interrupting) {
        this.flushText();
        this.closeCalls("interrupted");
        this.emit({ type: "turn.interrupted" });
        return;
      }
      this.options.onPromptError(error.message);
      const classified = this.classifyStderr(error.message, null);
      if (classified !== null) {
        if (classified.brokenSession) {
          this.options.onBrokenSession?.();
        }
        this.fail(classified.failure);
        return;
      }
      this.fail(
        classifyAcpRpcError({
          code: error.code,
          message: error.message,
          displayName: this.options.displayName,
        }),
      );
      return;
    }
    const parsed = v.safeParse(AcpPromptResponseSchema, answer.value);
    if (!parsed.success) {
      this.fail({
        type: "protocol_violation",
        message: "The agent answered the prompt with an unexpected shape.",
      });
      return;
    }
    const { stopReason } = parsed.output;
    const stop = outcomeOfStop(stopReason);
    if (stop.type === "interrupted" || this.lifecycle.interrupting) {
      this.flushText();
      this.closeCalls("interrupted");
      this.emit({ type: "turn.interrupted" });
      return;
    }
    const classifiedStop = this.classifyStderr(null, stopReason);
    if (classifiedStop !== null) {
      if (classifiedStop.brokenSession) {
        this.options.onBrokenSession?.();
      }
      this.fail(classifiedStop.failure);
      return;
    }
    if (stop.type === "failed") {
      this.fail({
        type: "provider_error",
        code: stop.code,
        message: stop.message,
      });
      return;
    }
    if (this.hasOutlivingWork()) {
      this.heldForBackground = true;
      return;
    }
    this.flushText();
    this.closeCalls("interrupted");
    this.emit({
      type: "turn.completed",
      usage: this.usage(),
      boundary: null,
    });
  }
}
