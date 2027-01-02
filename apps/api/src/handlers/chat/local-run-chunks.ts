import { EventSchema } from "@ag-ui/core/schemas";
import {
  type AdapterYieldChunk,
  EventType,
  type ModelMessage,
  normalizeStreamChunk,
  type RunAgentResumeItem,
  type StreamChunk,
} from "@tanstack/ai";
import { panic, Result, TaggedError } from "better-result";
import * as v from "valibot";

import {
  boundHarnessTranscript,
  HARNESS_CONTINUATION_EVENT,
} from "@stll/agent-engine";
import { AI_FAILURE_CODES, HARNESS_FAILURE_KINDS } from "@stll/api-contract";
import type { AIFailureCode } from "@stll/api-contract";
import {
  AGENT_HARNESSES,
  harnessSessionIdEvent,
} from "@stll/api-contract/agent-harness";
import {
  CHAT_TOOL_EXECUTOR,
  CHAT_TOOL_EXECUTOR_METADATA_KEY,
} from "@stll/api-contract/chat";
import {
  type ChatAgentPermissionSubject,
  chatAgentPermissionSubjectSchema,
} from "@stll/api-contract/chat-agent-permission-subject";
import {
  type ChatAgentPermissionLimit,
  runAgentPermissionsOf,
} from "@stll/api-contract/chat-agent-permissions";
import {
  CHAT_LOCAL_RUN_DOCUMENT_CALL_EVENT,
  type ChatLocalRunDocument,
  type ChatLocalRunDocumentCallEvent,
} from "@stll/api-contract/chat-local-run-document-call";
import {
  CHAT_LOCAL_RUN_NOTICES_METADATA_KEY,
  CHAT_LOCAL_RUN_SILENCE_METADATA_KEY,
  CHAT_LOCAL_RUN_SILENT,
  type ChatLocalRunNotice,
  type ChatLocalRunSilence,
  DESKTOP_RUNNER_NOTICE_EVENT,
  desktopRunnerNoticeSchema,
  endedChatLocalRunNotices,
  withChatLocalRunNotice,
} from "@stll/api-contract/chat-local-run-notice";
import {
  CHAT_LOCAL_RUN_MAX_REQUESTS,
  CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY,
  CHAT_LOCAL_RUN_TOOL_NAMED_BY,
  type ChatLocalRunRequest,
  type ChatLocalRunRequestEnd,
  chatLocalRunRequestSchema,
  closedLocalRunRequest,
  DESKTOP_RUNNER_REQUEST_EVENT,
  type DesktopRunnerRequestEvent,
  desktopRunnerRequestEventSchema,
} from "@stll/api-contract/chat-local-run-request";
import { chatLocalRunCallId } from "@stll/api-contract/chat-local-run-step-output";
import {
  CHAT_LOCAL_RUN_INTERRUPT_REASONS,
  CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY,
  CHAT_LOCAL_RUN_TOOL_LIMITS,
  chatLocalRunApprovalMessage,
  chatLocalRunApprovalReason,
  chatLocalRunParentCallId,
  chatLocalRunShownText,
  type ChatLocalRunToolName,
  chatLocalRunToolStatusContent,
  isChatLocalRunToolName,
  parseChatLocalRunToolCall,
  shownChatLocalRunToolResult,
} from "@stll/api-contract/chat-local-run-tool";
import {
  CHAT_LOCAL_RUN_COMPUTER_EVENT,
  CHAT_LOCAL_RUN_CONTEXT_METADATA_KEY,
  CHAT_LOCAL_RUN_FAILED_HARNESS_METADATA_KEY,
  CHAT_LOCAL_RUN_FILES_METADATA_KEY,
  CHAT_LOCAL_RUN_FILES_NOT_SHARED_METADATA_KEY,
  CHAT_LOCAL_RUN_LIMIT_METADATA_KEY,
  CHAT_LOCAL_RUN_MODEL_METADATA_KEY,
  CHAT_LOCAL_RUN_QUESTION_TOOL,
  CHAT_LOCAL_RUN_STEER_EVENT,
  CHAT_LOCAL_RUN_STEER_TOOL,
  type ChatLocalRunComputerEvent,
  chatLocalRunContextSchema,
  type ChatLocalRunFile,
  type ChatLocalRunHarness,
  type ChatLocalRunLimit,
  chatLocalRunLimitSchema,
  chatLocalRunModelSchema,
  chatLocalRunSteerCallId,
  type ChatLocalRunSteerEvent,
  type ChatLocalRunSteerInput,
  localRunWebSearch,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_TURN_STEERING,
  CHAT_TURN_STEERING_EVENT,
  type ChatTurnSteering,
  type ChatTurnSteeringEvent,
} from "@stll/api-contract/chat-send-intent";
import {
  DESKTOP_RUNNER_APPROVAL_DECISIONS,
  DESKTOP_RUNNER_APPROVAL_KINDS,
  DESKTOP_RUNNER_DESKTOP_MESSAGE,
  DESKTOP_RUNNER_INPUT_EVENT,
  DESKTOP_RUNNER_OUTPUT_EVENT,
  type DesktopRunnerDesktopMessage,
  desktopRunnerDesktopMessageSchema,
  type DesktopRunnerHarnessReport,
  desktopRunnerInputEventSchema,
  desktopRunnerOutputEventSchema,
  harnessKeepsNetwork,
  MAX_RUN_MESSAGES,
  networkAllowsApprovals,
} from "@stll/api-contract/desktop-runner";
import { unscannedContentReasons } from "@stll/api-contract/file-scan-warnings";
import type { LocalRunNetworkPolicy } from "@stll/api-contract/local-run-network";
import { STELLA_MCP_TOOL_NAMES } from "@stll/api-contract/mcp-tool-names";
import type {
  StellaMcpAppCall,
  StellaMcpAppPart,
} from "@stll/api-contract/stella-mcp-app";
import { sha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import type { SafeDbError } from "@/api/db/safe-db-types";
import {
  type ChatTurnRunCut,
  chatTurnRunCutOf,
} from "@/api/handlers/chat/chat-turn-run-cut";
import {
  createRunParagraphs,
  inParagraphs,
} from "@/api/handlers/chat/local-run-paragraphs";
import {
  type LocalRunRouteRefusal,
  type LocalRunTarget,
  routeLocalRun,
} from "@/api/handlers/chat/local-run-route";
import { instructionsWithWebSearch } from "@/api/handlers/chat/local-run-web-search-prompt";
import { detached } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { chatMcpAppForTool } from "@/api/lib/chat/mcp-app-catalog";
import { getCompleteRefTextPrefixLength } from "@/api/lib/chat/ref-registry";
import type {
  PublicChunkOfType,
  PublicStreamChunk,
} from "@/api/lib/chat/tanstack-chat-runtime";
import { appCallArgumentsHash } from "@/api/lib/desktop-runner/app-calls";
import {
  type AskedHashes,
  storedAskedHashes,
} from "@/api/lib/desktop-runner/asked-calls";
import { questionInterruptOf } from "@/api/lib/desktop-runner/chunk";
import {
  type DesktopRunnerControl,
  fitsRunStartWireFrame,
  type LocalRunAttachment,
  type StartLocalRunInput,
  type StartLocalRunOutcome,
} from "@/api/lib/desktop-runner/control";
import type { DesktopRunnerRunBell } from "@/api/lib/desktop-runner/doorbell";
import type { SequencedRunMessage } from "@/api/lib/desktop-runner/run-output-mask";
import { announcedAwaitedSteps } from "@/api/lib/desktop-runner/step-contents";
import type {
  DesktopRunnerRunView,
  RunOwner,
} from "@/api/lib/desktop-runner/store";
import type { ShownCall } from "@/api/lib/desktop-runner/tool-grants";
import type { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { toolNameOnMcpServer } from "@/api/lib/mcp-upstream/namespace";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { brandPersistedUserFileId } from "@/api/lib/safe-id-boundaries";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { isRecord } from "@/api/lib/type-guards";
import { toUserFileUrl } from "@/api/lib/user-files/types";

/**
 * A chat turn run by a coding-agent harness on the member's computer, as a
 * source of the same stream chunks a cloud turn yields. The desktop maps its
 * harness's events to TanStack chunks (`harnessEventsToChunks`) and the
 * gateway stores them in order; this reads them back after the last position
 * the turn consumed and hands them to the shared turn pipeline, so storing,
 * the run log, rejoining, stopping and approvals work as for a cloud turn.
 */

/** What the chunk source reads and commands through. */
type LocalRunControl = Pick<
  DesktopRunnerControl,
  | "answerApproval"
  | "interruptRun"
  | "listOpenDocumentCalls"
  | "pairAppCall"
  | "pickDesktop"
  | "readChatRunSession"
  | "readEvents"
  | "readHandedOverChatRun"
  | "readRun"
  | "readRunDocument"
  | "readRunInputText"
  | "readRunOutputFile"
  | "readChatTurnSteering"
  | "recordAskedCall"
  | "recordChatReadSeq"
  | "startRun"
>;

/**
 * What a turn's resource origin offers a local run: minting the part of a
 * stella app, which the same origin then accepts when the turn is stored.
 */
export type LocalRunAppIssuer = {
  issueMcpApp: (options: {
    call: StellaMcpAppCall;
    toolCallId: string;
    toolName: string;
  }) => Result<StellaMcpAppPart, string>;
};

/**
 * What a run's report on a steer does to the queued message the steer named
 * (`createSteeredQueue`): `taken`, it leaves the queue; `refused`, it waits
 * for the turn's end. A steer written in the composer named none, and its
 * report changes nothing.
 */
export type LocalRunSteeredQueue = {
  settle: (
    inputId: string,
    report: "taken" | "refused",
  ) => Promise<Result<void, SafeDbError>>;
};

export type LocalRunContext = {
  control: LocalRunControl;
  steeredQueue: LocalRunSteeredQueue;
  runBell: DesktopRunnerRunBell;
  owner: RunOwner;
  chatThreadId: SafeId<"chatThread">;
  /** Workspaces the run's MCP token may reach. */
  workspaceIds: readonly SafeId<"workspace">[];
  mcp: { serverName: string; url: string };
  /** The document the turn's run may suggest changes to, if any. */
  openDocument?: ChatLocalRunDocument | null;
  /** How long a reader waits for a ring before it reads again. */
  pollMs?: number;
  /**
   * The turn's ledger of server resources. With it, a call to a tool a chat
   * app presents shows the app, minted from what the server answered the
   * run; without it the call shows only its result.
   */
  resourceOrigin?: LocalRunAppIssuer | undefined;
};

/** Chosen for this turn, even when another task continues the read after
 * the thread's settings have changed. Never supplied by an approval event. */
type TurnRunContext = LocalRunContext & {
  readonly harness: ChatLocalRunHarness;
};

type LocalRunStreamInput = {
  /** The server-issued runner identity stays private to the usage ledger. */
  onAnswer?: (
    runnerRunId: string,
    chunk:
      Extract<PublicStreamChunk, { type: EventType.RUN_FINISHED }> | undefined,
  ) => void;
  /** The chat run this attempt answers; every run event carries it. */
  chatRunId: string;
  /**
   * The chat turn that reads the run. The run lives as long as the turn holds
   * it; a resumed turn answers only the run it started.
   */
  chatTurnId: SafeId<"chatTurn">;
  /** The thread history, as the cloud model would receive it. */
  messages: readonly ModelMessage[];
  /** The system prompt the cloud model would receive. */
  instructions: string;
  /**
   * An AG-UI resume the turn was sent with. A local turn never pauses (its
   * run's requests are answered beside it, `chat/turns/answer-request.ts`),
   * so a local turn is never handed one.
   */
  resume: readonly RunAgentResumeItem[] | undefined;
  /**
   * The turn's own cut: a stop on any API task, a lost owner or admission,
   * or a failed production, told apart by its reason (`chatTurnRunCutOf`).
   * Its kind decides whether it interrupts the run on the computer
   * (`LOCAL_RUN_CUT_STOPS_COMPUTER`). No deadline is among them
   * (`ChatTurnRunBound`).
   */
  abortSignal: AbortSignal;
  /**
   * The turn's release to another task (`ChatTurnRun.handOver`): the read
   * stops after the event it is on, records where, and ends with
   * `CHAT_TURN_RELEASED_EVENT`; the run on the computer goes on.
   */
  handOverSignal: AbortSignal;
  /** Whether the send already left earlier history out of `messages`. */
  historyTrimmed: boolean;
  /**
   * Called when the answer's session starts from `messages` (`fresh` or
   * `lost`) and they leave earlier history out: the send's own cut, or the
   * one that fits them into the desktop wire envelope.
   */
  onHistoryTrimmed?: () => void;
};

/**
 * The server-only end of a read released to another task: the processor
 * stores the answer so far for the adopter instead of settling the turn, and
 * the chunk reaches no log and no viewer.
 */
const CHAT_TURN_RELEASED_EVENT = "stella.chat-turn.released";

/** Whether `chunk` ends a read released to another task. */
export const isChatTurnReleasedChunk = (chunk: StreamChunk): boolean =>
  chunk.type === EventType.CUSTOM && chunk.name === CHAT_TURN_RELEASED_EVENT;

/** A chat turn bound to a computer: started on a new turn, continued on a resume. */
export type LocalChatRun = {
  readonly requestedModel?: string | undefined;
  readonly harness: ChatLocalRunHarness;
  /** The same run, copying these files into its folder before it starts. */
  readonly withAttachments: (
    attachments: readonly LocalRunAttachment[],
  ) => LocalChatRun;
  /** The same run, able to suggest changes to this document. */
  readonly withOpenDocument: (
    document: ChatLocalRunDocument | null,
  ) => LocalChatRun;
  /** The same run, showing apps the turn's origin mints and accepts. */
  readonly withResourceOrigin: (origin: LocalRunAppIssuer) => LocalChatRun;
  readonly stream: (
    input: LocalRunStreamInput,
  ) => AsyncIterable<PublicStreamChunk>;
};

const DEFAULT_POLL_MS = 1000;

const nowMs = () => Temporal.Now.instant().epochMilliseconds;
const EVENT_PAGE = 200;

/** Why a local turn could not go on, as the code its run error carries. */
type LocalRunFailure =
  | typeof AI_FAILURE_CODES.local_runner_needs_login
  | typeof AI_FAILURE_CODES.local_runner_limit_reached
  | typeof AI_FAILURE_CODES.local_runner_unavailable
  | typeof AI_FAILURE_CODES.local_runner_disk_full
  | typeof AI_FAILURE_CODES.local_runner_lost
  | typeof AI_FAILURE_CODES.local_runner_failed
  | typeof AI_FAILURE_CODES.local_runner_turn_too_large
  | typeof AI_FAILURE_CODES.local_runner_not_reached
  | typeof AI_FAILURE_CODES.local_runner_relinked
  | typeof AI_FAILURE_CODES.local_runner_turned_off
  | typeof AI_FAILURE_CODES.local_runner_unlinked
  | typeof AI_FAILURE_CODES.local_runner_access_ended
  | typeof AI_FAILURE_CODES.local_runner_restoring
  | typeof AI_FAILURE_CODES.local_runner_folder_unavailable
  | typeof AI_FAILURE_CODES.local_runner_no_computer
  | typeof AI_FAILURE_CODES.local_runner_harness_unavailable
  | typeof AI_FAILURE_CODES.local_runner_model_unavailable
  | typeof AI_FAILURE_CODES.local_runner_reasoning_effort_unavailable
  | typeof AI_FAILURE_CODES.local_runner_approvals_unavailable
  | typeof AI_FAILURE_CODES.local_runner_network_policy_unavailable
  | typeof AI_FAILURE_CODES.local_runner_folder_not_approved;

const FAILURE_MESSAGE = {
  [AI_FAILURE_CODES.local_runner_needs_login]:
    "The harness on the computer needs a sign-in.",
  [AI_FAILURE_CODES.local_runner_limit_reached]:
    "The harness on the computer reached its usage limit.",
  [AI_FAILURE_CODES.local_runner_unavailable]:
    "The computer stopped running the turn.",
  [AI_FAILURE_CODES.local_runner_disk_full]:
    "The computer is almost out of disk space, so the turn could not start.",
  [AI_FAILURE_CODES.local_runner_lost]:
    "The computer took the turn and then stopped answering, so the turn ended.",
  [AI_FAILURE_CODES.local_runner_failed]:
    "The harness on the computer ended the turn without saying why.",
  [AI_FAILURE_CODES.local_runner_turn_too_large]:
    "The conversation is too long to hand to the computer.",
  [AI_FAILURE_CODES.local_runner_not_reached]:
    "The computer did not pick up the turn; it is not connected.",
  [AI_FAILURE_CODES.local_runner_relinked]:
    "The computer was linked again, so the run of its previous link stopped.",
  [AI_FAILURE_CODES.local_runner_turned_off]:
    "Agents on the member's computer were turned off, so the run stopped.",
  [AI_FAILURE_CODES.local_runner_unlinked]:
    "The computer was unlinked, so the run on it stopped.",
  [AI_FAILURE_CODES.local_runner_access_ended]:
    "The member's access to a matter of the run or to agents on their computer ended, so the run stopped.",
  [AI_FAILURE_CODES.local_runner_restoring]:
    "The computer is still undoing an earlier turn's file changes.",
  [AI_FAILURE_CODES.local_runner_folder_unavailable]:
    "The folder linked to the chat is not available on the computer.",
  [AI_FAILURE_CODES.local_runner_no_computer]:
    "None of the member's computers is connected.",
  [AI_FAILURE_CODES.local_runner_harness_unavailable]:
    "The harness on the computer cannot take a turn right now.",
  [AI_FAILURE_CODES.local_runner_model_unavailable]:
    "The harness on the computer does not offer that model.",
  [AI_FAILURE_CODES.local_runner_reasoning_effort_unavailable]:
    "The harness on the computer does not offer that reasoning effort for the model.",
  [AI_FAILURE_CODES.local_runner_approvals_unavailable]:
    "The computer cannot run the harness with those permissions.",
  [AI_FAILURE_CODES.local_runner_network_policy_unavailable]:
    "The harness on the computer cannot keep to the organization's network limit.",
  [AI_FAILURE_CODES.local_runner_folder_not_approved]:
    "The member has not yet let the agent work in the chat's folder.",
} as const satisfies Record<LocalRunFailure, string>;

type StoredOutcome = Extract<
  DesktopRunnerDesktopMessage,
  { type: typeof DESKTOP_RUNNER_DESKTOP_MESSAGE.runFinished }
>["outcome"];

/**
 * How a finished run ends the chat turn. A failure the member can act on
 * keeps its own code; an interruption ends the turn as stopped.
 */
const LOCAL_RUN_OUTCOME = {
  completed: { type: "completed" },
  interrupted: { type: "stopped" },
  cancelled: { type: "stopped" },
  failed: { type: "failed", code: null },
  limit_reached: {
    type: "failed",
    code: AI_FAILURE_CODES.local_runner_limit_reached,
  },
  needs_login: {
    type: "failed",
    code: AI_FAILURE_CODES.local_runner_needs_login,
  },
} as const satisfies Record<
  StoredOutcome,
  | { type: "completed" }
  | { type: "stopped" }
  | { type: "failed"; code: LocalRunFailure | null }
>;

type RejectReason = Extract<
  DesktopRunnerDesktopMessage,
  { type: typeof DESKTOP_RUNNER_DESKTOP_MESSAGE.runRejected }
>["reason"];

/** Why the computer refused the run, as the turn's failure. */
const LOCAL_RUN_REJECTION = {
  harness_needs_login: AI_FAILURE_CODES.local_runner_needs_login,
  harness_limited: AI_FAILURE_CODES.local_runner_limit_reached,
  // The same causes the pick and the run's insert find read the same.
  harness_not_installed: AI_FAILURE_CODES.local_runner_harness_unavailable,
  harness_unsupported: AI_FAILURE_CODES.local_runner_harness_unavailable,
  harness_unavailable: AI_FAILURE_CODES.local_runner_harness_unavailable,
  harness_version_unavailable:
    AI_FAILURE_CODES.local_runner_harness_unavailable,
  model_unavailable: AI_FAILURE_CODES.local_runner_model_unavailable,
  // The harness cannot run in the turn's approval mode on this computer.
  policy_unsupported: AI_FAILURE_CODES.local_runner_approvals_unavailable,
  // The harness cannot keep the organization's network limit.
  network_policy_unsupported:
    AI_FAILURE_CODES.local_runner_network_policy_unavailable,
  at_capacity: AI_FAILURE_CODES.local_runner_unavailable,
  disk_full: AI_FAILURE_CODES.local_runner_disk_full,
  run_too_large: AI_FAILURE_CODES.local_runner_turn_too_large,
  unknown_run: AI_FAILURE_CODES.local_runner_unavailable,
  // The computer is still undoing an earlier turn's file changes.
  folder_busy: AI_FAILURE_CODES.local_runner_restoring,
  // The linked folder is gone from the computer's list, on a volume that is
  // not mounted, moved, holds what runs rely on, or cannot be read.
  folder_unlinked: AI_FAILURE_CODES.local_runner_folder_unavailable,
  folder_offline: AI_FAILURE_CODES.local_runner_folder_unavailable,
  folder_moved: AI_FAILURE_CODES.local_runner_folder_unavailable,
  folder_protected: AI_FAILURE_CODES.local_runner_folder_unavailable,
  folder_unreadable: AI_FAILURE_CODES.local_runner_folder_unavailable,
} as const satisfies Record<RejectReason, LocalRunFailure>;

/** A stored chunk as the turn pipeline folds it. */
const isPublicStreamChunk = (value: unknown): value is PublicStreamChunk =>
  isRecord(value) && EventSchema.safeParse(value).success;

type RewriteContext = {
  harness: ChatLocalRunHarness;
  runnerRunId: string;
  chatRunId: string;
  threadId: string;
};

const rewriteOf = (
  context: TurnRunContext,
  runnerRunId: string,
  chatRunId: string,
): RewriteContext => ({
  harness: context.harness,
  runnerRunId,
  chatRunId,
  threadId: context.chatThreadId,
});

/**
 * Which stored events a local turn carries. A harness turn is text, reasoning,
 * tool calls and their results, and its run's start, end and custom events,
 * as `harnessEventsToChunks` maps them. Every other event is dropped: a
 * snapshot or a chunked tool call would write message state or call ownership
 * past the stamping below, and nothing a harness reports needs one.
 */
const LOCAL_RUN_EVENT_DISPOSITION = {
  [EventType.TEXT_MESSAGE_START]: "carry",
  [EventType.TEXT_MESSAGE_CONTENT]: "carry",
  [EventType.TEXT_MESSAGE_END]: "carry",
  [EventType.TEXT_MESSAGE_CHUNK]: "drop",
  [EventType.TOOL_CALL_START]: "carry",
  [EventType.TOOL_CALL_ARGS]: "carry",
  [EventType.TOOL_CALL_END]: "carry",
  [EventType.TOOL_CALL_CHUNK]: "drop",
  [EventType.TOOL_CALL_RESULT]: "carry",
  [EventType.STATE_SNAPSHOT]: "drop",
  [EventType.STATE_DELTA]: "drop",
  [EventType.MESSAGES_SNAPSHOT]: "drop",
  [EventType.ACTIVITY_SNAPSHOT]: "drop",
  [EventType.ACTIVITY_DELTA]: "drop",
  [EventType.RAW]: "drop",
  [EventType.CUSTOM]: "carry",
  [EventType.RUN_STARTED]: "carry",
  [EventType.RUN_FINISHED]: "carry",
  [EventType.RUN_ERROR]: "carry",
  [EventType.STEP_STARTED]: "drop",
  [EventType.STEP_FINISHED]: "drop",
  [EventType.REASONING_START]: "carry",
  [EventType.REASONING_MESSAGE_START]: "carry",
  [EventType.REASONING_MESSAGE_CONTENT]: "carry",
  [EventType.REASONING_MESSAGE_END]: "carry",
  [EventType.REASONING_MESSAGE_CHUNK]: "drop",
  [EventType.REASONING_END]: "carry",
  [EventType.REASONING_ENCRYPTED_VALUE]: "drop",
  [EventType.SUBAGENT_STARTED]: "drop",
  [EventType.SUBAGENT_FINISHED]: "drop",
  [EventType.SUBAGENT_ERROR]: "drop",
} as const satisfies Record<EventType, "carry" | "drop">;

/**
 * The named events a harness turn reports (`harnessEventsToChunks`). The name
 * decides what a stream processor does with a CUSTOM event, and some write to
 * the message (`ui-resource`, `approval-requested`, `structured-output.*`), so
 * only these pass; the rest of what a desktop sends goes no further.
 */
const LOCAL_RUN_CUSTOM_EVENTS: ReadonlySet<string> = new Set([
  ...AGENT_HARNESSES.map(harnessSessionIdEvent),
  HARNESS_CONTINUATION_EVENT,
]);

/** The part of a turn's continuation the chat tells the member about. */
const SessionNotResumedSchema = v.object({
  type: v.literal("resume_unavailable"),
});

/**
 * The harness could not resume the session it ran the chat's earlier turns
 * in, so this turn started from the chat's messages instead.
 */
export const reportsSessionNotResumed = (
  chunk: PublicStreamChunk | StreamChunk,
) =>
  chunk.type === EventType.CUSTOM &&
  chunk.name === HARNESS_CONTINUATION_EVENT &&
  v.is(SessionNotResumedSchema, chunk.value);

/** The chunks a stream processor merges metadata from into the message. */
const MESSAGE_METADATA_EVENTS: ReadonlySet<string> = new Set([
  EventType.TEXT_MESSAGE_START,
  EventType.TEXT_MESSAGE_CONTENT,
  EventType.TEXT_MESSAGE_END,
  EventType.REASONING_MESSAGE_START,
  EventType.REASONING_MESSAGE_CONTENT,
  EventType.REASONING_MESSAGE_END,
]);

/**
 * A finished run's reports (its context, the models it asked for and ran on)
 * as the chat reads them: each under its key only when it is valid. A desktop
 * is not trusted, so anything else under those keys is dropped.
 */
const withCheckedReports = (
  chunk: Extract<PublicStreamChunk, { type: EventType.RUN_FINISHED }>,
) => {
  if (chunk.metadata === undefined) {
    return chunk;
  }
  const {
    [CHAT_LOCAL_RUN_CONTEXT_METADATA_KEY]: reportedContext,
    [CHAT_LOCAL_RUN_MODEL_METADATA_KEY]: reportedModel,
    ...metadata
  } = chunk.metadata;
  const context = v.safeParse(chatLocalRunContextSchema, reportedContext);
  const model = v.safeParse(chatLocalRunModelSchema, reportedModel);
  return {
    ...chunk,
    metadata: {
      ...metadata,
      ...(context.success
        ? { [CHAT_LOCAL_RUN_CONTEXT_METADATA_KEY]: context.output }
        : {}),
      ...(model.success
        ? { [CHAT_LOCAL_RUN_MODEL_METADATA_KEY]: model.output }
        : {}),
    },
  };
};

/**
 * Each call one read saw open: the tool name its first start gave it, and
 * whether its arguments and its end have been carried. A harness-native
 * step's input is the
 * contract's (`@stll/api-contract/chat-local-run-tool`): a command line, file
 * names, a search or a plan's titles, bounded. Whatever else a desktop puts on
 * it, a command's output or a file's contents included, is not carried.
 */
type LocalRunToolCalls = Map<
  string,
  { name: string; argsCarried: boolean; endCarried: boolean }
>;

type CallId = (id: string) => string;

/** The input chat keeps for a native step, from what the desktop sent. */
const nativeInput = (name: ChatLocalRunToolName, input: unknown) =>
  parseChatLocalRunToolCall(name, input)?.input ?? {};

/**
 * The subagent step a call's start names, kept in the call's metadata under
 * that step's chat call id, as the step itself is kept, so the link holds in
 * the stored turn. Nothing for a start that names none.
 */
const subagentLink = (metadata: unknown, callId: CallId) => {
  const parent = chatLocalRunParentCallId(metadata);
  return parent === null
    ? {}
    : { [CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY]: callId(parent) };
};

/**
 * What TanStack's normaliser keeps of a chunk beyond the AG-UI spec, under
 * `metadata.tanstack`: a tool call's end carries its input there.
 */
const tanstackOf = (metadata: unknown): Record<string, unknown> => {
  const tanstack = isRecord(metadata) ? metadata["tanstack"] : undefined;
  return isRecord(tanstack) ? tanstack : {};
};

/** The model a harness names on a chunk, the one field it reports there. */
const reportedModel = (metadata: unknown) => {
  const model = tanstackOf(metadata)["model"];
  return typeof model === "string" ? { model } : {};
};

/** A native step's streamed arguments, as the JSON they spell. */
const parsedArguments = (delta: string): unknown => {
  const parsed = Result.try((): unknown => JSON.parse(delta));
  return parsed.isOk() ? parsed.value : undefined;
};

/**
 * A call's arguments or end. A native step's input is rebuilt from the
 * contract's fields; any other call's passes under its chat id.
 */
type ToolInputChunk =
  PublicChunkOfType<"TOOL_CALL_ARGS"> | PublicChunkOfType<"TOOL_CALL_END">;

const asToolInputChunk = (
  chunk: ToolInputChunk,
  calls: LocalRunToolCalls,
  callId: CallId,
): PublicStreamChunk | null => {
  const call = calls.get(chunk.toolCallId);
  if (call === undefined) {
    // A call this read never saw start has no name to check it by.
    return null;
  }
  const { name } = call;
  if (!isChatLocalRunToolName(name)) {
    return { ...chunk, toolCallId: callId(chunk.toolCallId) };
  }
  const stamp =
    chunk.timestamp === undefined ? {} : { timestamp: chunk.timestamp };
  if (chunk.type === EventType.TOOL_CALL_END) {
    // A harness ends a native step once; a second end would rewrite the
    // input the first one wrote.
    if (call.endCarried) {
      return null;
    }
    // The end writes the whole input, so later arguments are not carried.
    call.endCarried = true;
    call.argsCarried = true;
    // The normalised end the harness sends, its input rebuilt; anything
    // else on the chunk, a top-level input included, is not carried.
    const reported = tanstackOf(chunk.metadata);
    return {
      type: EventType.TOOL_CALL_END,
      toolCallId: callId(chunk.toolCallId),
      ...stamp,
      metadata: {
        tanstack: {
          toolCallName: name,
          input: nativeInput(name, reported["input"]),
          ...reportedModel(chunk.metadata),
        },
      },
    };
  }
  // A harness sends a native step's arguments whole, in one chunk; a
  // second would append to the first.
  if (call.argsCarried) {
    return null;
  }
  call.argsCarried = true;
  const args = JSON.stringify(nativeInput(name, parsedArguments(chunk.delta)));
  return {
    type: EventType.TOOL_CALL_ARGS,
    toolCallId: callId(chunk.toolCallId),
    delta: args,
    ...stamp,
  };
};

/**
 * A call's result. A native step's result says how it ended, never what it
 * produced; a result for a call this run never opened keeps no more than
 * that. Of the normalised result's metadata, only how it ended is carried.
 */
const asToolResultChunk = (
  chunk: Extract<PublicStreamChunk, { type: EventType.TOOL_CALL_RESULT }>,
  calls: LocalRunToolCalls,
  callId: CallId,
): PublicStreamChunk => {
  const name = calls.get(chunk.toolCallId)?.name;
  if (name !== undefined && !isChatLocalRunToolName(name)) {
    return { ...chunk, toolCallId: callId(chunk.toolCallId) };
  }
  // A native step's result says how it ended, never what it produced; a
  // result for a call this run never opened keeps no more than that. Of
  // the normalised result's metadata, only how it ended is carried.
  const reported = tanstackOf(chunk.metadata);
  const state = reported["state"] === "output-error" ? "output-error" : null;
  const reportedOutcome = reported["toolResultOutcome"];
  const outcome =
    reportedOutcome === "cancelled" || reportedOutcome === "denied"
      ? reportedOutcome
      : null;
  const failed = state !== null || outcome !== null;
  const tanstack = {
    ...(state === null ? {} : { state }),
    ...(outcome === null ? {} : { toolResultOutcome: outcome }),
    ...reportedModel(chunk.metadata),
  };
  return {
    type: EventType.TOOL_CALL_RESULT,
    toolCallId: callId(chunk.toolCallId),
    messageId: chunk.messageId,
    content:
      name === undefined || typeof chunk.content !== "string"
        ? chatLocalRunToolStatusContent(failed)
        : shownChatLocalRunToolResult(name, chunk.content, failed),
    ...(chunk.timestamp === undefined ? {} : { timestamp: chunk.timestamp }),
    ...(Object.keys(tanstack).length === 0 ? {} : { metadata: { tanstack } }),
  };
};

type ChatInterrupt = Extract<
  NonNullable<
    Extract<PublicStreamChunk, { type: EventType.RUN_FINISHED }>["outcome"]
  >,
  { type: "interrupt" }
>["interrupts"][number];

/**
 * The input an approval names: a native step's shown input, a connector
 * call's arguments, nothing for a call this run never opened.
 */
const approvalInput = (name: string | null, input: unknown): unknown => {
  if (name === null) {
    return {};
  }
  return isChatLocalRunToolName(name) ? nativeInput(name, input) : input;
};

const APPROVAL_KINDS: ReadonlySet<unknown> = new Set(
  DESKTOP_RUNNER_APPROVAL_KINDS,
);
const APPROVAL_DECISIONS: ReadonlySet<unknown> = new Set(
  DESKTOP_RUNNER_APPROVAL_DECISIONS,
);

const TOOL_NAMED_BY: ReadonlySet<unknown> = new Set(
  CHAT_LOCAL_RUN_TOOL_NAMED_BY,
);

const approvalInterrupt = (
  { id, toolCallId }: { id: string; toolCallId: string },
  metadata: Readonly<Record<string, unknown>>,
  calls: LocalRunToolCalls,
  callId: CallId,
): ChatInterrupt => {
  // The step keeps the name it opened with; an approval names the call as it
  // was when the harness asked, which its input belongs to.
  const opened = calls.get(toolCallId)?.name ?? null;
  const asked = metadata["toolName"];
  const name = opened !== null && typeof asked === "string" ? asked : opened;
  const input = approvalInput(name, metadata["input"]);
  const reason = chatLocalRunApprovalReason(metadata["reason"]);
  const approvalKind = metadata["approvalKind"];
  const decisions = metadata["decisions"];
  const standingPermission = metadata["standingPermission"];
  return {
    id,
    reason: CHAT_LOCAL_RUN_INTERRUPT_REASONS.approval,
    toolCallId: callId(toolCallId),
    message: chatLocalRunApprovalMessage({ toolName: name, input, reason }),
    metadata: {
      kind: "approval",
      reason,
      ...(name === null ? {} : { toolName: name }),
      ...(TOOL_NAMED_BY.has(metadata["toolNamedBy"])
        ? { toolNamedBy: metadata["toolNamedBy"] }
        : {}),
      ...(v.is(chatAgentPermissionSubjectSchema, standingPermission)
        ? { standingPermission }
        : {}),
      input,
      scope: metadata["scope"],
      ...(APPROVAL_KINDS.has(approvalKind) ? { approvalKind } : {}),
      decisions: Array.isArray(decisions)
        ? decisions.filter((decision) => APPROVAL_DECISIONS.has(decision))
        : [],
    },
  };
};

/**
 * A pause under its chat call id, rebuilt from what the runner protocol
 * names: a pause is kept in the turn's resume snapshot, so nothing else a
 * desktop puts on it is carried. An approval keeps its kind, decisions, the
 * harness's shown reason and what chat keeps of its call, with its message
 * built from those; a question keeps the questions `questionPauseOf`
 * answers by; any other pause names only itself.
 */
const asChatInterrupt = (
  interrupt: ChatInterrupt,
  calls: LocalRunToolCalls,
  callId: CallId,
): ChatInterrupt => {
  const metadata = isRecord(interrupt.metadata) ? interrupt.metadata : {};
  if (metadata["kind"] === "approval" && interrupt.toolCallId !== undefined) {
    return approvalInterrupt(
      { id: interrupt.id, toolCallId: interrupt.toolCallId },
      metadata,
      calls,
      callId,
    );
  }
  const question = questionInterruptOf([interrupt]);
  if (question.type === "question") {
    return {
      id: question.requestId,
      reason: CHAT_LOCAL_RUN_INTERRUPT_REASONS.question,
      message: question.questions.map(({ prompt }) => prompt).join("\n"),
      toolCallId: callId(question.toolCallId),
      metadata: {
        kind: "question",
        toolName:
          calls.get(question.toolCallId)?.name ?? CHAT_LOCAL_RUN_QUESTION_TOOL,
        questions: question.questions,
      },
    };
  }
  return {
    id: interrupt.id,
    reason: chatLocalRunShownText(
      interrupt.reason,
      CHAT_LOCAL_RUN_TOOL_LIMITS.name,
    ),
    ...(interrupt.toolCallId === undefined
      ? {}
      : { toolCallId: callId(interrupt.toolCallId) }),
  };
};

/**
 * The chunk as this chat run carries it: its run, thread and call ids, and
 * every call owned by the harness that ran it, whatever the desktop said, so
 * no call of a local turn ever reads as one the API or the browser runs.
 * `null` for an event a local turn does not carry.
 */
const asChatChunk = (
  chunk: PublicStreamChunk,
  { runnerRunId, chatRunId, threadId }: RewriteContext,
  calls: LocalRunToolCalls,
): PublicStreamChunk | null => {
  if (LOCAL_RUN_EVENT_DISPOSITION[chunk.type] === "drop") {
    return null;
  }
  const callId = (id: string) => chatLocalRunCallId(runnerRunId, id, sha256Hex);
  if (chunk.type === EventType.TOOL_CALL_START) {
    // A call's first start names it for good: the chat keeps the first part
    // of an id, so a start naming another tool is not carried.
    const opened = calls.get(chunk.toolCallId);
    if (opened !== undefined && opened.name !== chunk.toolCallName) {
      return null;
    }
    if (opened === undefined) {
      calls.set(chunk.toolCallId, {
        name: chunk.toolCallName,
        argsCarried: false,
        endCarried: false,
      });
    }
    // A start is rebuilt from the fields it names: its metadata becomes the
    // call's, so only the model a harness names, the subagent step it names
    // and the owner the API names are carried, and nothing else a desktop
    // adds (an input, an output).
    const model = reportedModel(chunk.metadata);
    return {
      type: EventType.TOOL_CALL_START,
      toolCallId: callId(chunk.toolCallId),
      toolCallName: chunk.toolCallName,
      ...(chunk.parentMessageId === undefined
        ? {}
        : { parentMessageId: chunk.parentMessageId }),
      ...(chunk.timestamp === undefined ? {} : { timestamp: chunk.timestamp }),
      metadata: {
        ...(model.model === undefined ? {} : { tanstack: model }),
        ...subagentLink(chunk.metadata, callId),
        [CHAT_TOOL_EXECUTOR_METADATA_KEY]: CHAT_TOOL_EXECUTOR.harness,
      },
    };
  }
  if (
    chunk.type === EventType.TOOL_CALL_ARGS ||
    chunk.type === EventType.TOOL_CALL_END
  ) {
    return asToolInputChunk(chunk, calls, callId);
  }
  // Only these name a run, a thread or a call; every other chunk passes as is.
  if (chunk.type === EventType.RUN_STARTED) {
    return { ...chunk, runId: chatRunId, threadId };
  }
  if (chunk.type === EventType.RUN_FINISHED) {
    return {
      ...withCheckedReports(chunk),
      runId: chatRunId,
      threadId,
      ...(chunk.outcome?.type === "interrupt"
        ? {
            outcome: {
              ...chunk.outcome,
              interrupts: chunk.outcome.interrupts.map((interrupt) =>
                asChatInterrupt(interrupt, calls, callId),
              ),
            },
          }
        : {}),
    };
  }
  if (chunk.type === EventType.TOOL_CALL_RESULT) {
    return asToolResultChunk(chunk, calls, callId);
  }
  if (chunk.type === EventType.CUSTOM) {
    return LOCAL_RUN_CUSTOM_EVENTS.has(chunk.name) ? chunk : null;
  }
  // Metadata on these merges into the answer, where the server's own notices
  // and files live. A harness reports only its adapter's own `tanstack` block,
  // so nothing else a desktop sends is carried.
  if (MESSAGE_METADATA_EVENTS.has(chunk.type) && "metadata" in chunk) {
    const { metadata, ...carried } = chunk;
    const kept = Object.entries(isRecord(metadata) ? metadata : {}).filter(
      ([key]) => key === "tanstack",
    );
    return kept.length === 0
      ? carried
      : { ...carried, metadata: Object.fromEntries(kept) };
  }
  return chunk;
};

/** A chunk this source makes itself, in the public form the pipeline reads. */
const publicChunks = (chunk: AdapterYieldChunk): PublicStreamChunk[] =>
  normalizeStreamChunk(chunk);

type LocalRunFailureDetails = {
  code: string;
  message: string;
  /** When the harness's usage limit resets; only on a limit failure. */
  limit?: ChatLocalRunLimit | undefined;
  /** The harness that ran the turn; only on a failure that names it. */
  harness?: ChatLocalRunHarness | undefined;
};

/** The run error that ends the turn; `code` names why for the member. */
const runErrorChunks = (
  { code, message, limit, harness }: LocalRunFailureDetails,
  { chatRunId, threadId }: Pick<RewriteContext, "chatRunId" | "threadId">,
): PublicStreamChunk[] =>
  publicChunks({
    type: EventType.RUN_ERROR,
    runId: chatRunId,
    threadId,
    message,
    code,
    error: { message, code },
    ...(limit === undefined && harness === undefined
      ? {}
      : {
          metadata: {
            ...(limit === undefined
              ? {}
              : { [CHAT_LOCAL_RUN_LIMIT_METADATA_KEY]: limit }),
            ...(harness === undefined
              ? {}
              : { [CHAT_LOCAL_RUN_FAILED_HARNESS_METADATA_KEY]: harness }),
          },
        }),
    timestamp: nowMs(),
  });

const failureOf = (code: LocalRunFailure, message?: string) => ({
  code,
  message: message ?? FAILURE_MESSAGE[code],
});

/**
 * When the limit a harness's run error names resets. The desktop is not
 * trusted: anything but a valid instant under the one key carries no time.
 */
const limitOfRunError = (
  chunk: Extract<PublicStreamChunk, { type: EventType.RUN_ERROR }>,
): ChatLocalRunLimit | undefined => {
  const parsed = v.safeParse(
    chatLocalRunLimitSchema,
    chunk.metadata?.[CHAT_LOCAL_RUN_LIMIT_METADATA_KEY],
  );
  return parsed.success ? parsed.output : undefined;
};

/** The finish that ends the turn without an error. */
const runFinishedChunks = (
  { chatRunId, threadId }: Pick<RewriteContext, "chatRunId" | "threadId">,
  stopped: boolean,
): PublicStreamChunk[] =>
  publicChunks({
    type: EventType.RUN_FINISHED,
    runId: chatRunId,
    threadId,
    finishReason: "stop",
    ...(stopped ? { outcome: { type: "cancelled" as const } } : {}),
    timestamp: nowMs(),
  });

type HarnessError = {
  code: AIFailureCode;
  message: string;
  limit: ChatLocalRunLimit | undefined;
};

/** How a request's end reads, beside its id. */
/**
 * How a finished run closes a request its computer left open: the computer
 * closes every request at its run's end (`harnessEventsToChunks`), so this
 * holds only for a run that ended without saying so.
 */
const REQUEST_CLOSED_BY_OUTCOME = {
  completed: { status: "expired", expiry: "run_finished" },
  interrupted: { status: "cancelled" },
  cancelled: { status: "cancelled" },
  failed: { status: "expired", expiry: "run_failed" },
  limit_reached: { status: "expired", expiry: "run_failed" },
  needs_login: { status: "expired", expiry: "run_failed" },
} as const satisfies Record<StoredOutcome, ChatLocalRunRequestEnd>;

/** A request still open when the API ends the read on its own. */
const REQUEST_LOST: ChatLocalRunRequestEnd = {
  status: "expired",
  expiry: "run_lost",
};

/** How a reported request ended, without the request's own id. */
const endOf = ({
  requestId: _requestId,
  ...end
}: DesktopRunnerRequestEvent): ChatLocalRunRequestEnd => end;

/** The end of a request a stored chunk reports, if that is what it is. */
const requestEventOf = (
  chunk: PublicStreamChunk,
): DesktopRunnerRequestEvent | "malformed" | null => {
  if (
    chunk.type !== EventType.CUSTOM ||
    chunk.name !== DESKTOP_RUNNER_REQUEST_EVENT
  ) {
    return null;
  }
  const parsed = v.safeParse(desktopRunnerRequestEventSchema, chunk.value);
  return parsed.success ? parsed.output : "malformed";
};

const STELLA_TOOLS: ReadonlySet<string> = new Set(STELLA_MCP_TOOL_NAMES);

/**
 * The stella call a request's card shows, read from the request the card is
 * drawn from, so the member's approval stands for what they saw. `null` when
 * the card names no tool of the run's own stella server.
 */
const shownStellaCall = (
  { ask }: ChatLocalRunRequest,
  serverName: string,
): ShownCall | null => {
  if (
    ask.kind !== "approval" ||
    !("toolName" in ask) ||
    ask.approvalKind !== "mcp_tool" ||
    ask.toolName === null
  ) {
    return null;
  }
  const toolName = toolNameOnMcpServer(ask.toolName, { serverName });
  return STELLA_TOOLS.has(toolName)
    ? { toolName, shownArguments: ask.input }
    : null;
};

/**
 * `request` with the answers its card may offer: a stella call is approved
 * one at a time, whatever the harness would take.
 */
const withStellaAnswers = (
  request: ChatLocalRunRequest,
  serverName: string,
): ChatLocalRunRequest =>
  request.status === "pending" &&
  request.ask.kind === "approval" &&
  shownStellaCall(request, serverName) !== null
    ? {
        ...request,
        ask: {
          ...request.ask,
          decisions: request.ask.decisions.filter(
            (decision) => decision !== "approve_for_session",
          ),
        },
      }
    : request;

const ASKED_CALL_SINK = failureSink({
  event: "chat.local_run_asked_call_failed",
  expected: [],
});

/**
 * Record the stella calls that cards are about to show. A call that could not
 * be recorded is still asked about; the MCP server then refuses it.
 */
const recordAskedCalls = async (
  { control, mcp, owner }: LocalRunContext,
  runId: string,
  requests: readonly ChatLocalRunRequest[],
  askedHashes: AskedHashes,
) => {
  for (const request of requests) {
    const call = shownStellaCall(request, mcp.serverName);
    if (call === null) {
      continue;
    }
    const recorded = await control.recordAskedCall({
      organizationId: owner.organizationId,
      runId,
      requestId: request.requestId,
      call,
      askedHash: askedHashes[request.requestId] ?? null,
    });
    if (Result.isError(recorded)) {
      observeFailure(recorded.error, { sink: ASKED_CALL_SINK });
    }
  }
};

/**
 * What the run asks the member, as one read of it knows: each approval and
 * blocking question its interrupts announced, in their latest state. A
 * request lives beside the running turn: the read goes on while it waits,
 * so whatever the run does meanwhile (other steps, its final answer) reaches
 * the member. Each change restates the whole list on the answer's metadata
 * (`CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY`), which the stored answer keeps.
 */
const createRunRequests = (
  context: TurnRunContext,
  rewrite: RewriteContext,
) => {
  const requests = new Map<string, ChatLocalRunRequest>();
  /** The approvals the run asked that the answer cannot show. */
  const unshown = new Set<string>();
  const restated = (): PublicStreamChunk[] => [
    {
      type: EventType.TEXT_MESSAGE_START,
      messageId: rewrite.runnerRunId,
      role: "assistant",
      timestamp: nowMs(),
      metadata: {
        [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: [...requests.values()],
      },
    },
  ];
  /** The request an interrupt announces, as chat keeps it; `null` for none. */
  const requestOf = (interrupt: ChatInterrupt): ChatLocalRunRequest | null => {
    const metadata = isRecord(interrupt.metadata) ? interrupt.metadata : {};
    const ask =
      metadata["kind"] === "approval"
        ? {
            kind: "approval",
            message: interrupt.message ?? "",
            reason: metadata["reason"] ?? null,
            toolName: metadata["toolName"] ?? null,
            toolNamedBy: metadata["toolNamedBy"],
            ...("standingPermission" in metadata
              ? {
                  standingPermission: {
                    harness: context.harness,
                    subject: metadata["standingPermission"],
                  },
                }
              : {}),
            input: metadata["input"],
            scope: metadata["scope"],
            approvalKind: metadata["approvalKind"] ?? null,
            decisions: metadata["decisions"],
          }
        : { kind: "question", questions: metadata["questions"] };
    const parsed = v.safeParse(chatLocalRunRequestSchema, {
      requestId: interrupt.id,
      toolCallId: interrupt.toolCallId,
      status: "pending",
      ask,
    });
    if (!parsed.success) {
      logger.warn("chat.local_run.request_unreadable", {
        runId: rewrite.runnerRunId,
        requestId: interrupt.id,
      });
      return null;
    }
    return withStellaAnswers(parsed.output, context.mcp.serverName);
  };
  /** A question is checked when its event is stored: only an approval can fail. */
  const leaveUnshown = (interrupt: ChatInterrupt) => {
    if (
      isRecord(interrupt.metadata) &&
      interrupt.metadata["kind"] === "approval"
    ) {
      unshown.add(interrupt.id);
    }
  };
  const tracker = {
    /** Whether the run asked `requestId` and no card can show it. */
    isUnshown: (requestId: string): boolean => unshown.has(requestId),
    /**
     * Open what a pause's interrupts ask, with the stella calls their cards
     * show recorded; whether any is new.
     */
    open: async (
      interrupts: readonly ChatInterrupt[],
      askedHashes: AskedHashes,
    ): Promise<boolean> => {
      const opened: ChatLocalRunRequest[] = [];
      for (const interrupt of interrupts) {
        const request = requestOf(interrupt);
        if (request === null) {
          leaveUnshown(interrupt);
          continue;
        }
        if (requests.has(request.requestId)) {
          continue;
        }
        // The list stays within its bound by retiring the oldest closed
        // request: an open one is never dropped from the member's view.
        if (requests.size >= CHAT_LOCAL_RUN_MAX_REQUESTS) {
          const retired = [...requests.values()].find(
            ({ status }) => status !== "pending",
          );
          if (retired === undefined) {
            // Every one still waits on the member: the run asked more at
            // once than one answer shows.
            logger.warn("chat.local_run.requests_full", {
              runId: rewrite.runnerRunId,
            });
            leaveUnshown(interrupt);
            continue;
          }
          requests.delete(retired.requestId);
        }
        requests.set(request.requestId, request);
        opened.push(request);
      }
      await recordAskedCalls(context, rewrite.runnerRunId, opened, askedHashes);
      return opened.length > 0;
    },
    /**
     * Open what a pause's interrupts ask and show it.
     *
     * @yields The restated list when a request is new.
     */
    async *show(
      interrupts: readonly ChatInterrupt[],
      askedHashes: AskedHashes,
    ): AsyncGenerator<PublicStreamChunk> {
      if (await tracker.open(interrupts, askedHashes)) {
        yield* restated();
      }
    },
    /** Close one request as its run reported; chunks only when it was open. */
    close: (
      requestId: string,
      closed: ChatLocalRunRequestEnd,
    ): PublicStreamChunk[] => {
      const request = requests.get(requestId);
      if (request?.status !== "pending") {
        return [];
      }
      requests.set(requestId, closedLocalRunRequest(request, closed));
      return restated();
    },
    /**
     * What the run reported about a request's end, if `chunk` is that: the
     * restated list (empty when nothing changed), else `null`.
     */
    report: (chunk: PublicStreamChunk): PublicStreamChunk[] | null => {
      const closed = requestEventOf(chunk);
      if (closed === null) {
        return null;
      }
      return closed === "malformed"
        ? []
        : tracker.close(closed.requestId, endOf(closed));
    },
    /** Close every request still open, the run's end being `closed`. */
    closeAll: (closed: ChatLocalRunRequestEnd): PublicStreamChunk[] => {
      const open = [...requests.values()].filter(
        (request) => request.status === "pending",
      );
      for (const request of open) {
        requests.set(request.requestId, closedLocalRunRequest(request, closed));
      }
      return open.length === 0 ? [] : restated();
    },
  };
  return tracker;
};

type RunRequests = ReturnType<typeof createRunRequests>;

const isNoticeEvent = (
  chunk: PublicStreamChunk,
): chunk is Extract<PublicStreamChunk, { type: "CUSTOM" }> =>
  chunk.type === EventType.CUSTOM && chunk.name === DESKTOP_RUNNER_NOTICE_EVENT;

/**
 * What the run said about itself, as one read of it knows: each notice in
 * its latest state, one per condition (`withChatLocalRunNotice`), so a
 * repeat or a desktop sending more shows nothing new. Each change restates
 * the whole list on the answer's metadata
 * (`CHAT_LOCAL_RUN_NOTICES_METADATA_KEY`), which the stored answer keeps.
 */
const createRunNotices = (rewrite: RewriteContext) => {
  let notices: readonly ChatLocalRunNotice[] = [];
  let silence: ChatLocalRunSilence = null;
  /**
   * The one writer of both keys, so neither goes out without the other
   * (`CHAT_LOCAL_RUN_SILENCE_METADATA_KEY`). `null` notices are unchanged.
   */
  const restated = (
    nextNotices: readonly ChatLocalRunNotice[] | null,
    nextSilence: ChatLocalRunSilence,
  ): PublicStreamChunk[] => {
    if (nextNotices === null && nextSilence === silence) {
      return [];
    }
    notices = nextNotices ?? notices;
    silence = nextSilence;
    return [
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: rewrite.runnerRunId,
        role: "assistant",
        timestamp: nowMs(),
        metadata: {
          [CHAT_LOCAL_RUN_NOTICES_METADATA_KEY]: [...notices],
          [CHAT_LOCAL_RUN_SILENCE_METADATA_KEY]: silence,
        },
      },
    ];
  };
  return {
    /** Say `notice` for the run. */
    add: (notice: ChatLocalRunNotice): PublicStreamChunk[] =>
      restated(withChatLocalRunNotice(notices, notice), silence),
    /**
     * The silence is over, whether or not the run says so itself: its
     * computer went away, or stored something newer (`newer`).
     */
    endSilence: (): PublicStreamChunk[] => restated(null, null),
    /** The run stored `chunk`; `report` takes a notice. */
    newer: (chunk: PublicStreamChunk): PublicStreamChunk[] =>
      isNoticeEvent(chunk) ? [] : restated(null, null),
    /**
     * What the run reported, if `chunk` is a notice: the restated list
     * (empty when nothing changed or the notice does not read), else `null`.
     */
    report: (chunk: PublicStreamChunk): PublicStreamChunk[] | null => {
      if (!isNoticeEvent(chunk)) {
        return null;
      }
      const reported = v.safeParse(desktopRunnerNoticeSchema, chunk.value);
      if (!reported.success) {
        return restated(null, null);
      }
      const notice = reported.output;
      return notice.kind === "silent"
        ? restated(
            null,
            notice.status === "silent" ? CHAT_LOCAL_RUN_SILENT : null,
          )
        : restated(withChatLocalRunNotice(notices, notice), null);
    },
    /**
     * The run ended: a retry still under way and a silence end with it. Its
     * computer settles both itself, so this holds only for a run that ended
     * without saying so.
     */
    end: (): PublicStreamChunk[] =>
      restated(endedChatLocalRunNotices(notices), null),
  };
};

type RunNotices = ReturnType<typeof createRunNotices>;

const HARNESS_FAILURE_CODES = HARNESS_FAILURE_KINDS.map(
  (kind) => AI_FAILURE_CODES[kind],
);

/** The failure a computer names. Any code but a harness's own is not a reason
 *  the chat can act on. */
const harnessFailureCode = (code: string | undefined): AIFailureCode =>
  HARNESS_FAILURE_CODES.find((known) => known === code) ??
  AI_FAILURE_CODES.local_runner_failed;

/**
 * Why a failed run ended the turn: the outcome's own failure, else the
 * harness's error. Only a limit failure says when the limit resets, and only
 * one that did not start over its permissions which harness it was.
 */
const failedRunDetails = (
  code: LocalRunFailure | null,
  harnessError: HarnessError | null,
  harness: ChatLocalRunHarness,
): LocalRunFailureDetails => {
  if (code !== null) {
    return {
      ...failureOf(code, harnessError?.message),
      ...(code === AI_FAILURE_CODES.local_runner_limit_reached
        ? { limit: harnessError?.limit }
        : {}),
    };
  }
  return harnessError === null
    ? failureOf(AI_FAILURE_CODES.local_runner_failed)
    : {
        code: harnessError.code,
        message: harnessError.message,
        ...(harnessError.code ===
        AI_FAILURE_CODES.local_runner_permissions_not_kept
          ? { harness }
          : {}),
      };
};

/** The chunks that end the turn once the run said how it finished. */
const finishedRunChunks = ({
  outcome,
  finishSent,
  harnessError,
  rewrite,
}: {
  outcome: StoredOutcome;
  /** Whether the harness's own finish already went out. */
  finishSent: boolean;
  harnessError: HarnessError | null;
  rewrite: Pick<RewriteContext, "chatRunId" | "harness" | "threadId">;
}): PublicStreamChunk[] => {
  const ending = LOCAL_RUN_OUTCOME[outcome];
  switch (ending.type) {
    case "completed":
    case "stopped":
      return finishSent
        ? []
        : runFinishedChunks(rewrite, ending.type === "stopped");
    case "failed":
      return runErrorChunks(
        failedRunDetails(ending.code, harnessError, rewrite.harness),
        rewrite,
      );
    default:
      ending satisfies never;
      return panic("Unknown local run outcome");
  }
};

/**
 * Why a lost run ended the turn: its computer was linked again under a new
 * key, which can never continue it; the member turned their agents off, or
 * the computer was unlinked; it never reached a computer (or the relink ended
 * it before one accepted it); or its computer took it and never came back
 * (`local_runner_lost`). A member who lost access to a matter the run held, or
 * to agents in the organization, reads that: no setting of theirs brings it
 * back.
 */
const lostRunFailure = (run: DesktopRunnerRunView): LocalRunFailure => {
  switch (run.lostReason) {
    case "computer_relinked":
      return AI_FAILURE_CODES.local_runner_relinked;
    case "turned_off_by_member":
      return AI_FAILURE_CODES.local_runner_turned_off;
    case "computer_unlinked":
      return AI_FAILURE_CODES.local_runner_unlinked;
    case "access_removed":
      return AI_FAILURE_CODES.local_runner_access_ended;
    case "not_reached":
      return AI_FAILURE_CODES.local_runner_not_reached;
    case null:
      return run.deliveredAt === null
        ? AI_FAILURE_CODES.local_runner_not_reached
        : AI_FAILURE_CODES.local_runner_lost;
    default:
      run.lostReason satisfies never;
      return panic("Unknown lost reason");
  }
};

/**
 * What an open read does once it has caught up: wait for more (with the
 * computer there or away), read the final message the run stored with its
 * transition, or end the turn with why the gateway gave the run up.
 */
const caughtUpStep = (
  run: DesktopRunnerRunView | null,
):
  | { type: "wait"; computer: ChatLocalRunComputerEvent }
  | { type: "read" }
  | { type: "fail"; code: LocalRunFailure } => {
  if (run === null) {
    return { type: "fail", code: AI_FAILURE_CODES.local_runner_unavailable };
  }
  switch (run.state) {
    case "rejected":
      return {
        type: "fail",
        code:
          run.rejectReason === null
            ? AI_FAILURE_CODES.local_runner_unavailable
            : LOCAL_RUN_REJECTION[run.rejectReason],
      };
    case "lost":
      return { type: "fail", code: lostRunFailure(run) };
    case "finished":
      return { type: "read" };
    case "assigned":
    case "waiting_for_computer":
      // Until a computer accepts the run (an assigned one never was), the
      // turn waits for one to pick it up, counted from the run's creation;
      // the gateway ends it as lost once it reached no socket in time
      // (`unacceptedRunMs`). A computer that took it and is away resumes it
      // when it reconnects.
      return run.acceptedAt === null
        ? {
            type: "wait",
            computer: {
              status: "delivering",
              since: run.createdAt.toISOString(),
            },
          }
        : { type: "wait", computer: { status: "waiting" } };
    case "running":
      return { type: "wait", computer: { status: "connected" } };
    default:
      run.state satisfies never;
      return panic("Unknown desktop runner run state");
  }
};

/**
 * A run store that cannot be read ends the turn as a computer that stopped
 * running it: the member retries, and nothing the run produced is lost.
 */
const LOCAL_RUN_STORE_SINK = failureSink({
  event: "chat.local_run_store_failed",
  expected: [],
});

const storeUnavailable = (
  error: DatabaseError,
  rewrite: Pick<RewriteContext, "chatRunId" | "threadId">,
): PublicStreamChunk[] => {
  observeFailure(error, { sink: LOCAL_RUN_STORE_SINK });
  return runErrorChunks(
    failureOf(AI_FAILURE_CODES.local_runner_unavailable),
    rewrite,
  );
};

class LocalRunOutputRefused extends TaggedError("LocalRunOutputRefused")<{
  message: string;
}> {}

const LOCAL_RUN_OUTPUT_REFUSED_SINK = failureSink({
  event: "chat.local_run_output_refused",
  expected: [],
});

/** What a stored chunk reports about one output file, if that is what it is. */
const runOutputReportOf = (
  chunk: PublicStreamChunk,
): { value: unknown } | null =>
  chunk.type === EventType.CUSTOM && chunk.name === DESKTOP_RUNNER_OUTPUT_EVENT
    ? { value: chunk.value }
    : null;

/**
 * How many files one answer names. A computer's sidecar holds itself to less;
 * this bounds what any desktop can make the stored answer carry.
 */
const MAX_ANSWER_RUN_FILES = 50;

/**
 * What one read of a run has told the chat about the files it handed back. Each
 * report restates all of it: a stream processor merges metadata key by key.
 */
const createRunOutputs = (
  context: LocalRunContext,
  rewrite: RewriteContext,
) => {
  const files: ChatLocalRunFile[] = [];
  const notShared: string[] = [];
  /** The answer's own id, so the chunk opens it when nothing else has yet. */
  const messageId = rewrite.runnerRunId;
  const read = async (fileId: SafeId<"userFile">) => {
    const row = await context.control.readRunOutputFile({
      owner: context.owner,
      chatThreadId: context.chatThreadId,
      fileId,
    });
    if (row.isErr()) {
      observeFailure(row.error, { sink: LOCAL_RUN_STORE_SINK });
      return "unavailable" as const;
    }
    return row.value;
  };
  return async (value: unknown): Promise<PublicStreamChunk[]> => {
    const report = v.safeParse(desktopRunnerOutputEventSchema, value);
    if (
      !report.success ||
      files.length + notShared.length >= MAX_ANSWER_RUN_FILES
    ) {
      return [];
    }
    if (report.output.status === "failed") {
      notShared.push(sanitizeFilename(report.output.fileName));
    } else {
      const row = await read(brandPersistedUserFileId(report.output.fileId));
      if (row === "unavailable") {
        notShared.push(sanitizeFilename(report.output.fileName));
      } else if (row === null) {
        // Not this member's file in this thread: a report like this names
        // nothing the chat may show, and tells the member nothing true.
        observeFailure(
          new LocalRunOutputRefused({
            message: "A computer reported a file its run may not show",
          }),
          { sink: LOCAL_RUN_OUTPUT_REFUSED_SINK },
        );
        return [];
      } else {
        const url = toUserFileUrl(row.id);
        const unscannedContent = unscannedContentReasons(row.scanWarnings);
        if (!files.some((file) => file.url === url)) {
          files.push({
            url,
            filename: row.fileName,
            mimeType: row.mimeType,
            sizeBytes: row.sizeBytes,
            ...(row.placeholder === null
              ? {}
              : { placeholder: row.placeholder }),
            ...(unscannedContent.length === 0 ? {} : { unscannedContent }),
          });
        }
      }
    }
    return [
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: "assistant",
        timestamp: nowMs(),
        metadata: {
          ...(files.length === 0
            ? {}
            : { [CHAT_LOCAL_RUN_FILES_METADATA_KEY]: [...files] }),
          ...(notShared.length === 0
            ? {}
            : {
                [CHAT_LOCAL_RUN_FILES_NOT_SHARED_METADATA_KEY]: [...notShared],
              }),
        },
      },
    ];
  };
};

/** What a stored chunk reports about one steering message, if that is what it is. */
const runInputReportOf = (
  chunk: PublicStreamChunk,
): { value: unknown } | null =>
  chunk.type === EventType.CUSTOM && chunk.name === DESKTOP_RUNNER_INPUT_EVENT
    ? { value: chunk.value }
    : null;

class LocalRunSteerUnknown extends TaggedError("LocalRunSteerUnknown")<{
  message: string;
}> {}

const LOCAL_RUN_STEER_SINK = failureSink({
  event: "chat.local_run_steer_unknown",
  expected: [],
});

/** The live event that tells the chat what became of its steer. */
const steerEvent = (event: ChatLocalRunSteerEvent): PublicStreamChunk => ({
  type: EventType.CUSTOM,
  name: CHAT_LOCAL_RUN_STEER_EVENT,
  value: event,
  timestamp: nowMs(),
});

/**
 * What one read of a run makes of the computer's reports on steering
 * messages. A message the harness took becomes a call in the answer, where
 * it was taken: a harness call whose input is the text the API itself queued
 * (`run.input`), never what a desktop says it was. A report for an input
 * this run was never sent, or a second report for one, shows nothing.
 */
const createRunSteers = (context: LocalRunContext, runnerRunId: string) => {
  const settled = new Set<string>();
  /**
   * The queued message a steer named leaves the queue, or waits for the
   * turn's end, before the report is shown and before the run's end is read:
   * the turn ends only after that, and the queue sends nothing before, so a
   * message the turn took is never sent again. A write that fails leaves it
   * queued for the turn's end, as a report never read would.
   */
  const settleQueued = async (inputId: string, report: "taken" | "refused") => {
    const written = await context.steeredQueue.settle(inputId, report);
    if (written.isErr()) {
      observeFailure(written.error, { sink: LOCAL_RUN_STORE_SINK });
    }
  };
  return async (value: unknown): Promise<PublicStreamChunk[]> => {
    const report = v.safeParse(desktopRunnerInputEventSchema, value);
    if (!report.success || settled.has(report.output.inputId)) {
      return [];
    }
    const { inputId, status } = report.output;
    settled.add(inputId);
    const text = await context.control.readRunInputText({
      owner: context.owner,
      runId: runnerRunId,
      inputId,
    });
    if (text.isErr()) {
      observeFailure(text.error, { sink: LOCAL_RUN_STORE_SINK });
      // A message the harness refused needs no text. One it took cannot be
      // shown in the answer, but saying it was refused would have the chat
      // stop the turn that holds it and send it again; the steer stays open
      // and the turn's end leaves the message queued, as for an input the
      // turn never answered.
      if (status === "accepted") {
        return [];
      }
      await settleQueued(inputId, "refused");
      return [steerEvent({ inputId, status: "refused" })];
    }
    if (text.value === null) {
      observeFailure(
        new LocalRunSteerUnknown({
          message: "A computer reported an input its run was never sent",
        }),
        { sink: LOCAL_RUN_STEER_SINK },
      );
      return [];
    }
    if (status === "rejected") {
      await settleQueued(inputId, "refused");
      return [steerEvent({ inputId, status: "refused" })];
    }
    await settleQueued(inputId, "taken");
    const toolCallId = chatLocalRunSteerCallId(inputId);
    const input = { text: text.value } satisfies ChatLocalRunSteerInput;
    const args = JSON.stringify(input);
    return [
      ...publicChunks({
        type: EventType.TOOL_CALL_START,
        toolCallId,
        toolCallName: CHAT_LOCAL_RUN_STEER_TOOL,
        metadata: {
          [CHAT_TOOL_EXECUTOR_METADATA_KEY]: CHAT_TOOL_EXECUTOR.harness,
        },
        timestamp: nowMs(),
      }),
      ...publicChunks({
        type: EventType.TOOL_CALL_ARGS,
        toolCallId,
        delta: args,
        args,
        timestamp: nowMs(),
      }),
      ...publicChunks({
        type: EventType.TOOL_CALL_END,
        toolCallId,
        toolCallName: CHAT_LOCAL_RUN_STEER_TOOL,
        input,
        timestamp: nowMs(),
      }),
      ...publicChunks({
        type: EventType.TOOL_CALL_RESULT,
        toolCallId,
        messageId: `${toolCallId}_result`,
        content: JSON.stringify({ status: "delivered" }),
        timestamp: nowMs(),
      }),
      steerEvent({ inputId, status: "steered" }),
    ];
  };
};

/**
 * What the chat makes of a chunk that reports on the run rather than being
 * part of its answer: an output file or a steering message. `null` for any
 * other chunk.
 */
const createRunReports = (
  context: LocalRunContext,
  rewrite: RewriteContext,
) => {
  const outputs = createRunOutputs(context, rewrite);
  const steers = createRunSteers(context, rewrite.runnerRunId);
  return async (
    chunk: PublicStreamChunk,
  ): Promise<PublicStreamChunk[] | null> => {
    const output = runOutputReportOf(chunk);
    if (output !== null) {
      return await outputs(output.value);
    }
    const steer = runInputReportOf(chunk);
    return steer === null ? null : await steers(steer.value);
  };
};

type ReadRunOptions = {
  onAnswer: LocalRunStreamInput["onAnswer"];
  context: TurnRunContext;
  runnerRunId: string;
  /** The chat turn reading the run, whose steering the read tells. */
  chatTurnId: SafeId<"chatTurn">;
  afterSeq: number;
  /**
   * The calls the run opened through `afterSeq`, as an adopted read folded
   * them (`foldAdoptedRead`); the read adds the ones it sees open.
   */
  toolCalls: LocalRunToolCalls;
  chatRunId: string;
  abortSignal: AbortSignal;
  handOverSignal: AbortSignal;
  /**
   * When the turn was sent, for a run just started: the chat shows it waits
   * for the computer to pick the run up until it did. `null` when reading on
   * a run the computer already took.
   */
  deliveringSince: string | null;
  /** For a turn another task released: what its read had built (`foldAdoptedRead`). */
  adopted?: AdoptedRead | undefined;
};

/**
 * Stop the computer's turn: what a read that cannot go on, or a cut of the
 * turn (`LOCAL_RUN_CUT_STOPS_COMPUTER`), means for a run nobody reads any
 * more. The gateway keeps one interrupt per run, so a repeat is a no-op.
 */
const interruptRun = async (context: LocalRunContext, runnerRunId: string) => {
  const stopped = await context.control.interruptRun({
    owner: context.owner,
    runId: runnerRunId,
  });
  // The turn ends either way; a stop that could not be queued is observed,
  // and the gateway ends a run nobody reads once it is abandoned.
  if (stopped.isErr()) {
    observeFailure(stopped.error, { sink: LOCAL_RUN_STORE_SINK });
  }
};

/**
 * Whether a cut of the turn, by its kind, stops the computer's turn. After
 * each of them but a lost owner nobody reads the run any more. A lost owner
 * is a task whose turn another task adopted, or the reaper ended: the
 * adopter reads the run on, and the run of a turn that ended is cancelled
 * from the rows (`readRunsOfEndedChatTurns`).
 */
const LOCAL_RUN_CUT_STOPS_COMPUTER: Readonly<Record<ChatTurnRunCut, boolean>> =
  {
    "member-stop": true,
    "owner-lost": false,
    "production-failed": true,
    "admission-lost": true,
    other: true,
  };

/**
 * Tells the chat while its run waits for the computer to pick it up, once it
 * did, and when the computer went away or came back. Only a change is sent,
 * so a long wait adds one event to the run log, not one per poll; the run's
 * start goes first when none went out yet.
 */
const computerStatusChunks = (
  start: () => Generator<PublicStreamChunk>,
  /**
   * What the chat was last told; `connected` for a new read, which has
   * nothing to show, and `null` for an adopted one, which tells the first
   * status it learns at once (`AdoptedRead`).
   */
  initial: ChatLocalRunComputerEvent["status"] | null,
) => {
  let told = initial;
  return function* (
    event: ChatLocalRunComputerEvent,
  ): Generator<PublicStreamChunk> {
    if (event.status === told) {
      return;
    }
    told = event.status;
    yield* start();
    yield {
      type: EventType.CUSTOM,
      name: CHAT_LOCAL_RUN_COMPUTER_EVENT,
      value: event,
      timestamp: nowMs(),
    };
  };
};

const DOCUMENT_CALLS_SINK = failureSink({
  event: "chat.local_run_document_calls_failed",
  expected: [],
});

/**
 * Tells the chat's pages of each change the run asks for in its open document,
 * once per read of the run. The event names the call; what it asks for is
 * given only to the page that claims it.
 */
const documentCallChunks = (
  { control, owner }: LocalRunContext,
  runId: string,
  start: () => Generator<PublicStreamChunk>,
) => {
  const told = new Set<string>();
  let document: ChatLocalRunDocument | null | undefined;
  return async function* (): AsyncGenerator<PublicStreamChunk> {
    if (document === undefined) {
      const read = await control.readRunDocument({ owner, runId });
      if (read.isErr()) {
        // The next wait of this read asks again.
        observeFailure(read.error, { sink: DOCUMENT_CALLS_SINK });
        return;
      }
      document = read.value;
    }
    if (document === null) {
      return;
    }
    const open = await control.listOpenDocumentCalls(runId);
    if (open.isErr()) {
      observeFailure(open.error, { sink: DOCUMENT_CALLS_SINK });
      return;
    }
    for (const callId of open.value) {
      if (told.has(callId)) {
        continue;
      }
      told.add(callId);
      yield* start();
      yield {
        type: EventType.CUSTOM,
        name: CHAT_LOCAL_RUN_DOCUMENT_CALL_EVENT,
        value: { callId, document } satisfies ChatLocalRunDocumentCallEvent,
        timestamp: nowMs(),
      };
    }
  };
};

/** A turn shows at most this many apps from one read of its run. */
const MAX_APPS_PER_READ = 8;

const APP_PAIR_SINK = failureSink({
  event: "chat.local_run_app_pair_failed",
  expected: [],
});

type ReportedAppCall = { toolName: string; args: string };

/**
 * A result the harness reported as failed: the chunk normalizer moves the
 * result's state into its `tanstack` metadata.
 */
const failedResult = (chunk: PublicStreamChunk) => {
  const metadata: unknown = "metadata" in chunk ? chunk.metadata : undefined;
  const tanstack = isRecord(metadata) ? metadata["tanstack"] : undefined;
  return isRecord(tanstack) && tanstack["state"] === "output-error";
};

const isPlainArgs = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) && !Array.isArray(value);

/**
 * The stella tool a reported call names, when a chat app presents it: the
 * registry name the harness reports, or the prefixed name of the run's own
 * stella server.
 */
const presentedTool = (name: string, serverName: string): string | null => {
  const tool = toolNameOnMcpServer(name, { serverName });
  return chatMcpAppForTool(tool) === undefined ? null : tool;
};

/**
 * Show a chat app for each call the run reported to a tool an app presents,
 * from what stella's MCP server answered this run (`app-calls.ts`). The
 * report only selects among the server's answers: a call the server never
 * answered for this run, these arguments and this tool mints nothing, and
 * neither does any part a desktop sends itself (`LOCAL_RUN_CUSTOM_EVENTS`).
 */
const createRunApps = (context: LocalRunContext, runnerRunId: string) => {
  const reported = new Map<string, ReportedAppCall>();
  let minted = 0;
  const apps = {
    observe: (chunk: PublicStreamChunk) => {
      if (chunk.type === EventType.TOOL_CALL_START) {
        const toolName = presentedTool(
          chunk.toolCallName,
          context.mcp.serverName,
        );
        if (toolName !== null) {
          reported.set(chunk.toolCallId, { toolName, args: "" });
        }
        return;
      }
      if (chunk.type === EventType.TOOL_CALL_ARGS) {
        const call = reported.get(chunk.toolCallId);
        if (call !== undefined) {
          call.args += chunk.delta;
        }
      }
    },
    async *after(chunk: PublicStreamChunk): AsyncGenerator<PublicStreamChunk> {
      const origin = context.resourceOrigin;
      if (chunk.type !== EventType.TOOL_CALL_RESULT || origin === undefined) {
        return;
      }
      const call = reported.get(chunk.toolCallId);
      reported.delete(chunk.toolCallId);
      // A failed call was answered nothing to show, and must not claim the
      // row of a retry with the same arguments.
      if (
        call === undefined ||
        failedResult(chunk) ||
        minted >= MAX_APPS_PER_READ
      ) {
        return;
      }
      const decoded = Result.try((): unknown =>
        JSON.parse(call.args === "" ? "{}" : call.args),
      );
      if (Result.isError(decoded) || !isPlainArgs(decoded.value)) {
        return;
      }
      const input = decoded.value;
      const paired = await context.control.pairAppCall({
        owner: context.owner,
        runId: runnerRunId,
        toolName: call.toolName,
        argumentsHash: appCallArgumentsHash(input),
        toolCallId: chunk.toolCallId,
      });
      if (Result.isError(paired)) {
        observeFailure(paired.error, { sink: APP_PAIR_SINK });
        return;
      }
      if (paired.value === null) {
        return;
      }
      const part = origin.issueMcpApp({
        call: { input, result: { structuredContent: paired.value.result } },
        toolCallId: chunk.toolCallId,
        toolName: call.toolName,
      });
      if (
        Result.isError(part) ||
        part.value.resource.uri !== paired.value.resourceUri
      ) {
        return;
      }
      minted += 1;
      yield {
        type: EventType.CUSTOM,
        name: "ui-resource",
        value: part.value,
        timestamp: nowMs(),
      };
    },
  };
  return {
    /**
     * The chunk as read, followed by the app its call shows, if any.
     *
     * @yields The chunk, then the app part minted for its call.
     */
    async *carry(chunk: PublicStreamChunk): AsyncGenerator<PublicStreamChunk> {
      apps.observe(chunk);
      yield chunk;
      yield* apps.after(chunk);
    },
    /**
     * What a chunk an earlier read carried did to the calls still waiting
     * for their result. Nothing is paired or minted again: the app that read
     * showed is in the answer it stored.
     */
    replay(chunk: PublicStreamChunk): void {
      apps.observe(chunk);
      if (chunk.type === EventType.TOOL_CALL_RESULT) {
        reported.delete(chunk.toolCallId);
      }
    },
  };
};

/** The notice of an approval declined because no card can show it. */
const APPROVAL_NOT_SHOWN = {
  kind: "approval_not_shown",
} as const satisfies ChatLocalRunNotice;

/** The ids of the asks in `interrupts` that no card can show. */
const unshownOf = (
  runRequests: RunRequests,
  interrupts: readonly ChatInterrupt[],
): string[] =>
  interrupts.flatMap(({ id }) => (runRequests.isUnshown(id) ? [id] : []));

/**
 * What a read of a run had built when it stopped at a position: the calls it
 * saw open, whether the harness finished and with which error, the files and
 * steers it reported, the app calls still waiting for a result, where its
 * messages stand in the answer's text, what the run asked the member and what
 * it said about itself.
 *
 * An adopted read also starts as one whose run start went out: the task that
 * released the turn sent it before it handed the turn over.
 */
type AdoptedRead = {
  toolCalls: LocalRunToolCalls;
  terminal:
    Extract<PublicStreamChunk, { type: EventType.RUN_FINISHED }> | undefined;
  harnessError: HarnessError | null;
  runReports: ReturnType<typeof createRunReports>;
  runApps: ReturnType<typeof createRunApps>;
  paragraphs: ReturnType<typeof createRunParagraphs>;
  runRequests: RunRequests;
  runNotices: RunNotices;
};

/**
 * Fold the run's stored events through `throughSeq` into the state the read
 * that stopped there held (`AdoptedRead`), the way that read built it, so the
 * read that continues shows and stores the same answer an uninterrupted one
 * would. Nothing is sent to the computer or paired; the reports a read
 * restates (output files, steers) are read again from the store.
 */
const foldAdoptedRead = async ({
  chatRunId,
  context,
  runnerRunId,
  throughSeq,
}: {
  chatRunId: string;
  context: TurnRunContext;
  runnerRunId: string;
  throughSeq: number;
}): Promise<Result<AdoptedRead, DatabaseError>> => {
  const rewrite = rewriteOf(context, runnerRunId, chatRunId);
  const read: AdoptedRead = {
    toolCalls: new Map(),
    terminal: undefined,
    harnessError: null,
    runReports: createRunReports(context, rewrite),
    runApps: createRunApps(context, runnerRunId),
    paragraphs: createRunParagraphs(),
    runRequests: createRunRequests(context, rewrite),
    runNotices: createRunNotices(rewrite),
  };
  let after = 0;
  while (after < throughSeq) {
    const page = await context.control.readEvents({
      owner: context.owner,
      runId: runnerRunId,
      afterSeq: after,
      limit: EVENT_PAGE,
    });
    if (page.isErr()) {
      return Result.err(page.error);
    }
    for (const item of page.value.items) {
      if (item.seq > throughSeq) {
        return Result.ok(read);
      }
      after = item.seq;
      const message = storedRunMessage(item.message);
      if (message.type !== DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent) {
        continue;
      }
      if (!isPublicStreamChunk(message.chunk)) {
        panic("A stored desktop runner chunk no longer folds");
      }
      if (announcedAwaitedSteps(message.chunk) !== null) {
        continue;
      }
      read.runNotices.newer(message.chunk);
      const closed = requestEventOf(message.chunk);
      if (closed !== null) {
        if (closed !== "malformed") {
          read.runRequests.close(closed.requestId, closed);
        }
        continue;
      }
      if (read.runNotices.report(message.chunk) !== null) {
        continue;
      }
      const reported = await read.runReports(message.chunk);
      if (reported !== null) {
        inParagraphs(read.paragraphs, reported);
        continue;
      }
      const chunk = asChatChunk(message.chunk, rewrite, read.toolCalls);
      if (chunk === null || chunk.type === EventType.RUN_STARTED) {
        continue;
      }
      if (chunk.type === EventType.RUN_ERROR) {
        read.harnessError = {
          code: harnessFailureCode(chunk.code),
          message: chunk.message,
          limit: limitOfRunError(chunk),
        };
        continue;
      }
      if (chunk.type !== EventType.RUN_FINISHED) {
        read.paragraphs(chunk);
        read.runApps.replay(chunk);
        continue;
      }
      if (chunk.outcome?.type === "interrupt") {
        await read.runRequests.open(
          chunk.outcome.interrupts,
          storedAskedHashes(item.message),
        );
        if (unshownOf(read.runRequests, chunk.outcome.interrupts).length > 0) {
          read.runNotices.add(APPROVAL_NOT_SHOWN);
        }
        continue;
      }
      read.terminal = chunk;
    }
    if (page.value.nextAfterSeq === null) {
      break;
    }
  }
  return Result.ok(read);
};

/**
 * The run's chunks after `afterSeq`, until the run finishes or pauses for an
 * approval or a blocking question. A pause records the position, so the
 * resumed turn continues after it. A computer that is away keeps the turn waiting; a run the gateway
 * gave up on ends it with a failure the member can read.
 *
 * @yields Chunks of the chat run, ending with its terminal one.
 */
/**
 * A message the gateway stored for a run, as the turn reads it back. It
 * stores only the sequenced ones, each validated when it arrived.
 */
const storedRunMessage = (stored: unknown): SequencedRunMessage => {
  const parsed = v.safeParse(desktopRunnerDesktopMessageSchema, stored);
  if (!parsed.success) {
    return panic("A stored desktop runner message no longer validates");
  }
  const message = parsed.output;
  switch (message.type) {
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent:
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.runApprovalRequest:
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.runFinished:
      return message;
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.hello:
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.harnessStatus:
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.linkedFoldersStatus:
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.runAccepted:
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.runRejected:
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.folderRestored:
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.folderDiffed:
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.runBackground:
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.runSessionLost:
      return panic(`A run stored an unsequenced ${message.type}`);
    default:
      message satisfies never;
      return panic("Unknown desktop runner message");
  }
};

/**
 * The run a read holds until it finishes or pauses for an answer. Any other
 * way the read ends interrupts the run, once: a consumer that stops reading,
 * a store that cannot be read, or a cut of the turn, while the read waits or
 * while its consumer is not pulling, of a kind that stops the computer's turn
 * (`LOCAL_RUN_CUT_STOPS_COMPUTER`).
 */
const holdRun = (
  context: LocalRunContext,
  runnerRunId: string,
  abortSignal: AbortSignal,
) => {
  let holds = true;
  let interrupting: Promise<void> | null = null;
  const stop = async () => {
    if (holds) {
      holds = false;
      interrupting = interruptRun(context, runnerRunId);
    }
    await interrupting;
  };
  /** The run finished, ended on the gateway's side, or paused. */
  const release = () => {
    holds = false;
  };
  return {
    stop,
    release,
    /** End the read for the turn's cut, as its kind says. */
    endForCut: async () => {
      if (LOCAL_RUN_CUT_STOPS_COMPUTER[chatTurnRunCutOf(abortSignal.reason)]) {
        await stop();
        return;
      }
      release();
    },
  };
};

/**
 * Where a read starts: afresh, or as the read another task released left it
 * (`AdoptedRead`). An adopted read continues a chat run that already
 * started: its run start is in the log, and a second one would read as a new
 * provider run to every page joining it.
 */
const readStartOf = (
  context: TurnRunContext,
  rewrite: RewriteContext,
  adopted: AdoptedRead | undefined,
): Omit<AdoptedRead, "toolCalls"> & {
  started: boolean;
  told: ChatLocalRunComputerEvent["status"] | null;
} =>
  adopted === undefined
    ? {
        started: false,
        terminal: undefined,
        harnessError: null,
        runReports: createRunReports(context, rewrite),
        runApps: createRunApps(context, rewrite.runnerRunId),
        paragraphs: createRunParagraphs(),
        runRequests: createRunRequests(context, rewrite),
        runNotices: createRunNotices(rewrite),
        told: "connected",
      }
    : {
        started: true,
        terminal: adopted.terminal,
        harnessError: adopted.harnessError,
        runReports: adopted.runReports,
        runApps: adopted.runApps,
        paragraphs: adopted.paragraphs,
        runRequests: adopted.runRequests,
        runNotices: adopted.runNotices,
        told: null,
      };

/**
 * What ends a read's wait for the computer. A hand-over asked for while the
 * read may not release yet (a call's input half read, the run's end still
 * to come) wakes nothing, or the wait would return at once on every pass:
 * the read waits at its poll pace until it may.
 */
const waitWakers = (abortSignal: AbortSignal, handOverSignal: AbortSignal) =>
  handOverSignal.aborted
    ? abortSignal
    : AbortSignal.any([abortSignal, handOverSignal]);

/**
 * When a read may release its turn to another task: asked to, with no call
 * input half read (an adopted read's processor folds a call's input only
 * from the call's start; the input's end follows its start at once), no
 * harness question between its input and what follows it, and not between
 * the harness's finish and the run's own end, which an adopted read would
 * not repeat. A question's interrupt (or, for one answered by the next
 * message, its result) follows its input at once; from its interrupt on the
 * question is a request the adopted read keeps (`AdoptedRead`), so the read
 * may release while it waits on the member.
 */
const releaseGate = (handOverSignal: AbortSignal) => {
  const holding = new Set<string>();
  const questions = new Set<string>();
  // Incomplete `#stella-` ref/marker suffix held per open text/reasoning block;
  // cleared once the block's text so far has only complete refs, or ends.
  const openText = new Map<string, string>();
  const observeText = (key: string, delta: string) => {
    const next = `${openText.get(key) ?? ""}${delta}`;
    const completePrefix = getCompleteRefTextPrefixLength(next);
    if (completePrefix === next.length) {
      openText.delete(key);
    } else {
      openText.set(key, next.slice(completePrefix));
    }
  };
  return {
    observe: (chunk: StreamChunk) => {
      if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
        observeText(`text:${chunk.messageId}`, chunk.delta);
        return;
      }
      if (chunk.type === EventType.TEXT_MESSAGE_CHUNK) {
        if (chunk.delta !== undefined) {
          observeText(`text:${chunk.messageId ?? ""}`, chunk.delta);
        }
        return;
      }
      if (chunk.type === EventType.TEXT_MESSAGE_END) {
        openText.delete(`text:${chunk.messageId}`);
        return;
      }
      if (chunk.type === EventType.REASONING_MESSAGE_CONTENT) {
        observeText(`reasoning:${chunk.messageId}`, chunk.delta);
        return;
      }
      if (chunk.type === EventType.REASONING_MESSAGE_CHUNK) {
        if (chunk.delta !== undefined) {
          observeText(`reasoning:${chunk.messageId ?? ""}`, chunk.delta);
        }
        return;
      }
      if (chunk.type === EventType.REASONING_MESSAGE_END) {
        openText.delete(`reasoning:${chunk.messageId}`);
        return;
      }
      if (chunk.type === EventType.TOOL_CALL_START) {
        openText.clear();
        holding.add(chunk.toolCallId);
        if (chunk.toolCallName === CHAT_LOCAL_RUN_QUESTION_TOOL) {
          questions.add(chunk.toolCallId);
        }
      }
      if (
        (chunk.type === EventType.TOOL_CALL_END &&
          !questions.has(chunk.toolCallId)) ||
        chunk.type === EventType.TOOL_CALL_RESULT
      ) {
        holding.delete(chunk.toolCallId);
      }
      if (chunk.type === EventType.RUN_FINISHED) {
        openText.clear();
      }
    },
    /** A question's interrupt was read: its request now holds it. */
    asked: (interrupts: readonly { toolCallId?: string | undefined }[]) => {
      openText.clear();
      for (const { toolCallId } of interrupts) {
        if (toolCallId !== undefined && questions.has(toolCallId)) {
          holding.delete(toolCallId);
        }
      }
    },
    open: (finished: boolean) =>
      handOverSignal.aborted &&
      !finished &&
      holding.size === 0 &&
      openText.size === 0,
  };
};

/**
 * End a read whose turn goes to another task, after the last event it read
 * and its run start: its position is recorded, the run goes on unheld, and
 * the read's last chunk says it was released. A position that cannot be
 * recorded fails the read as any store failure does.
 */
async function* releasedRead({
  pause,
  position,
  releaseRun,
  rewrite,
  start,
  stopRun,
}: {
  pause: () => ReturnType<LocalRunContext["control"]["recordChatReadSeq"]>;
  position: number;
  releaseRun: () => void;
  rewrite: RewriteContext;
  start: () => Generator<PublicStreamChunk>;
  stopRun: () => Promise<void>;
}): AsyncGenerator<PublicStreamChunk> {
  yield* start();
  const recorded = await pause();
  if (recorded.isErr()) {
    await stopRun();
    yield* storeUnavailable(recorded.error, rewrite);
    return;
  }
  releaseRun();
  yield {
    type: EventType.CUSTOM,
    name: CHAT_TURN_RELEASED_EVENT,
    value: { readSeq: position },
    timestamp: nowMs(),
  };
}

const TURN_STEERING_SINK = failureSink({
  event: "chat.local_run_turn_steering_read_failed",
  expected: [],
});

/**
 * Whether the turn takes a message mid-turn, from its run's harness. A failed
 * read tells `not_steerable`: a message then waits for the turn's end, and
 * nothing it shows is declined.
 */
const turnSteeringOf = async (
  context: LocalRunContext,
  chatTurnId: SafeId<"chatTurn">,
): Promise<ChatTurnSteering> => {
  const read = await context.control.readChatTurnSteering({
    owner: context.owner,
    chat: { threadId: context.chatThreadId, turnId: chatTurnId },
  });
  if (Result.isError(read)) {
    observeFailure(read.error, { sink: TURN_STEERING_SINK });
    return CHAT_TURN_STEERING.notSteerable;
  }
  return read.value;
};

/**
 * The chat run's start, told at most once by a read, and not at all by one
 * whose run start the log already holds (`readStartOf`). The turn's steering
 * is told with it, so every reader of the run (a rejoin replays the log)
 * knows where Enter sends a message.
 */
const runStartOnce = ({
  chatRunId,
  started,
  steering,
  threadId,
}: {
  chatRunId: string;
  started: boolean;
  steering: ChatTurnSteering;
  threadId: SafeId<"chatThread">;
}) => {
  let told = started;
  return function* (): Generator<PublicStreamChunk> {
    if (told) {
      return;
    }
    told = true;
    yield {
      type: EventType.RUN_STARTED,
      runId: chatRunId,
      threadId,
      timestamp: nowMs(),
    };
    yield {
      type: EventType.CUSTOM,
      name: CHAT_TURN_STEERING_EVENT,
      value: { steering } satisfies ChatTurnSteeringEvent,
      timestamp: nowMs(),
    };
  };
};

/**
 * `chunks` after the chat run's start, which goes first when none went out
 * yet; nothing at all for no chunks.
 *
 * @yields The run's start when due, then `chunks`.
 */
function* afterStart(
  start: () => Generator<PublicStreamChunk>,
  chunks: readonly PublicStreamChunk[],
): Generator<PublicStreamChunk> {
  if (chunks.length > 0) {
    yield* start();
    yield* chunks;
  }
}

/**
 * The chunks that end a read once the run's own end was read: what the run
 * left asked closes by how it ended (its computer closes every request, so
 * this holds only for one that ended without saying so), a retry still under
 * way ends, then the finish.
 */
const endedRunChunks = ({
  ending,
  finishSent,
  harnessError,
  rewrite,
  runRequests,
  runNotices,
}: {
  ending: StoredOutcome;
  finishSent: boolean;
  harnessError: HarnessError | null;
  rewrite: RewriteContext;
  runRequests: RunRequests;
  runNotices: RunNotices;
}): PublicStreamChunk[] => {
  logger.info("chat.local_run.ended", { runId: rewrite.runnerRunId, ending });
  return [
    ...runRequests.closeAll(REQUEST_CLOSED_BY_OUTCOME[ending]),
    ...runNotices.end(),
    ...finishedRunChunks({
      outcome: ending,
      finishSent,
      harnessError,
      rewrite,
    }),
  ];
};

/**
 * The chunks a read that ends without the run's own end leaves: every
 * request still open is lost, and a retry still under way ends with it.
 */
const lostRunChunks = (
  runRequests: RunRequests,
  runNotices: RunNotices,
): PublicStreamChunk[] => [
  ...runRequests.closeAll(REQUEST_LOST),
  ...runNotices.end(),
];

/**
 * Declines the approvals no card can show, so the run goes on. A run that
 * cannot be told so is stopped, since it would wait for nobody.
 */
const unshownApprovals = (
  { control, owner }: LocalRunContext,
  runnerRunId: string,
  { runNotices, runRequests }: Pick<AdoptedRead, "runNotices" | "runRequests">,
  stopRun: () => Promise<unknown>,
) => {
  const deny = async (requestId: string) => {
    const denied = await control.answerApproval({
      owner,
      runId: runnerRunId,
      requestId,
      decision: "deny",
    });
    if (denied.isErr()) {
      observeFailure(denied.error, { sink: LOCAL_RUN_STORE_SINK });
      await stopRun();
      return;
    }
    if (denied.value.type === "command_limit") {
      await stopRun();
    }
  };
  return {
    async *decline(
      interrupts: readonly ChatInterrupt[],
    ): AsyncGenerator<PublicStreamChunk> {
      for (const requestId of unshownOf(runRequests, interrupts)) {
        yield* runNotices.add(APPROVAL_NOT_SHOWN);
        await deny(requestId);
      }
    },
    /**
     * The run named the request it asked for. An answer is taken only from
     * then on, and the ask itself may have come before.
     */
    named: async (requestId: string) => {
      if (runRequests.isUnshown(requestId)) {
        await deny(requestId);
      }
    },
  };
};

/**
 * Once a page of stored events is exhausted, check the run's state: fail if
 * the gateway ended it, read again if more arrived, or wait for the next bell.
 * Returns `"done"` when the read has ended and `"continue"` to read again.
 */
async function* stepCaughtUpRun({
  abortSignal,
  computer,
  context,
  documentCalls,
  handOverSignal,
  listener,
  lost,
  releaseRun,
  rewrite,
  runNotices,
  runnerRunId,
  start,
  stopRun,
}: {
  abortSignal: AbortSignal;
  computer: ReturnType<typeof computerStatusChunks>;
  context: LocalRunContext;
  documentCalls: ReturnType<typeof documentCallChunks>;
  handOverSignal: AbortSignal;
  listener: ReturnType<LocalRunContext["runBell"]["listen"]>;
  lost: () => Generator<PublicStreamChunk>;
  releaseRun: () => void;
  rewrite: RewriteContext;
  runNotices: RunNotices;
  runnerRunId: string;
  start: () => Generator<PublicStreamChunk>;
  stopRun: () => Promise<void>;
}): AsyncGenerator<PublicStreamChunk, "continue" | "done"> {
  const run = await context.control.readRun({
    owner: context.owner,
    runId: runnerRunId,
  });
  if (run.isErr()) {
    await stopRun();
    yield* lost();
    yield* start();
    yield* storeUnavailable(run.error, rewrite);
    return "done";
  }
  const step = caughtUpStep(run.value);
  switch (step.type) {
    case "fail":
      // The gateway already ended the run: rejected, lost, or gone.
      releaseRun();
      logger.info("chat.local_run.ended", {
        runId: runnerRunId,
        ending: step.code,
      });
      yield* lost();
      yield* afterStart(start, runErrorChunks(failureOf(step.code), rewrite));
      return "done";
    case "read":
      return "continue";
    case "wait":
      if (step.computer.status !== "connected") {
        yield* afterStart(start, runNotices.endSilence());
      }
      yield* computer(step.computer);
      yield* documentCalls();
      await listener.wait({
        timeoutMs: context.pollMs ?? DEFAULT_POLL_MS,
        signal: waitWakers(abortSignal, handOverSignal),
      });
      return "continue";
    default:
      step satisfies never;
      return panic("Unknown caught-up step");
  }
}

const recordCompletedAnswer = (
  onAnswer: LocalRunStreamInput["onAnswer"],
  runnerRunId: string,
  terminal:
    Extract<PublicStreamChunk, { type: EventType.RUN_FINISHED }> | undefined,
) => {
  if (terminal?.outcome?.type !== "cancelled") {
    onAnswer?.(runnerRunId, terminal);
  }
};

async function* readRunChunks({
  onAnswer,
  context,
  runnerRunId,
  chatTurnId,
  afterSeq,
  toolCalls,
  chatRunId,
  abortSignal,
  handOverSignal,
  deliveringSince,
  adopted,
}: ReadRunOptions): AsyncGenerator<PublicStreamChunk> {
  const { control, owner } = context;
  const rewrite = rewriteOf(context, runnerRunId, chatRunId);
  let position = afterSeq;
  const initial = readStartOf(context, rewrite, adopted);
  let { terminal } = initial;
  /** The harness's own run error, held for the outcome `run.finished` names. */
  let { harnessError } = initial;
  const start = runStartOnce({
    chatRunId,
    started: initial.started,
    steering: await turnSteeringOf(context, chatTurnId),
    threadId: context.chatThreadId,
  });
  const computer = computerStatusChunks(start, initial.told);
  const documentCalls = documentCallChunks(context, runnerRunId, start);
  const { paragraphs, runApps, runReports, runRequests, runNotices } = initial;
  /**
   * The read ends without the run's own end: what the run asked can no
   * longer be answered, and the member reads it so before the failure.
   */
  const lost = () => afterStart(start, lostRunChunks(runRequests, runNotices));
  /** Record the read position; the resumed turn continues after it. */
  const pause = async () =>
    await control.recordChatReadSeq({
      owner,
      runId: runnerRunId,
      seq: position,
    });
  const held = holdRun(context, runnerRunId, abortSignal);
  const stopRun = held.stop;
  const unshown = unshownApprovals(context, runnerRunId, initial, stopRun);
  const releaseRun = held.release;
  const gate = releaseGate(handOverSignal);
  const release = () =>
    releasedRead({ pause, position, releaseRun, rewrite, start, stopRun });
  const onCut = () => {
    // loss-ok: the gateway's sweep cancels every open run whose chat turn has
    // ended
    detached(held.endForCut, "local-run-chunks.interrupt");
  };
  abortSignal.addEventListener("abort", onCut, { once: true });
  const listener = context.runBell.listen(runnerRunId);
  try {
    if (deliveringSince !== null) {
      yield* computer({ status: "delivering", since: deliveringSince });
    }
    for (;;) {
      if (abortSignal.aborted) {
        await held.endForCut();
        return;
      }
      if (gate.open(terminal !== undefined)) {
        yield* release();
        return;
      }
      const page = await control.readEvents({
        owner,
        runId: runnerRunId,
        afterSeq: position,
        limit: EVENT_PAGE,
      });
      if (page.isErr()) {
        // Nobody reads this turn any more; stop the computer before reporting.
        await stopRun();
        yield* lost();
        yield* start();
        yield* storeUnavailable(page.error, rewrite);
        return;
      }
      if (page.value.items.length > 0) {
        // Anything the computer stored means it has the run, and is back
        // when it was away.
        yield* computer({ status: "connected" });
      }
      for (const item of page.value.items) {
        if (gate.open(terminal !== undefined)) {
          yield* release();
          return;
        }
        position = item.seq;
        const message = storedRunMessage(item.message);
        switch (message.type) {
          case DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent: {
            if (!isPublicStreamChunk(message.chunk)) {
              panic("A stored desktop runner chunk no longer folds");
            }
            // The run's word on the steps it still has to send was recorded
            // when the event was stored; it is no part of the answer.
            if (announcedAwaitedSteps(message.chunk) !== null) {
              continue;
            }
            yield* afterStart(start, runNotices.newer(message.chunk));
            // What the run reports about its requests or about itself.
            const runReport =
              runRequests.report(message.chunk) ??
              runNotices.report(message.chunk);
            if (runReport !== null) {
              yield* afterStart(start, runReport);
              continue;
            }
            const reported = await runReports(message.chunk);
            if (reported !== null) {
              yield* afterStart(start, inParagraphs(paragraphs, reported));
              continue;
            }
            const read = asChatChunk(message.chunk, rewrite, toolCalls);
            const chunk = read === null ? null : paragraphs(read);
            if (chunk === null) {
              continue;
            }
            if (chunk.type === EventType.RUN_STARTED) {
              // A run resumed after a pause opens a new segment; the chat
              // run is one.
              yield* start();
              continue;
            }
            if (chunk.type === EventType.RUN_ERROR) {
              harnessError = {
                code: harnessFailureCode(chunk.code),
                message: chunk.message,
                limit: limitOfRunError(chunk),
              };
              continue;
            }
            yield* start();
            gate.observe(chunk);
            if (chunk.type !== EventType.RUN_FINISHED) {
              yield* runApps.carry(chunk);
              continue;
            }
            if (chunk.outcome?.type === "interrupt") {
              // The run asks the member and may go on meanwhile: the turn
              // keeps running and the read goes on, so its other steps and
              // its final answer reach the member while the request waits.
              // The answer comes beside the turn (`answer-request.ts`).
              gate.asked(chunk.outcome.interrupts);
              yield* runRequests.show(
                chunk.outcome.interrupts,
                storedAskedHashes(item.message),
              );
              yield* unshown.decline(chunk.outcome.interrupts);
              continue;
            }
            // The harness finished its turn: nothing is left to interrupt,
            // only the run's own end to read.
            releaseRun();
            terminal = chunk;
            yield chunk;
            continue;
          }
          case DESKTOP_RUNNER_DESKTOP_MESSAGE.runApprovalRequest:
            // The chunk stream carries the interrupt the member answers.
            await unshown.named(message.requestId);
            continue;
          case DESKTOP_RUNNER_DESKTOP_MESSAGE.runFinished:
            releaseRun();
            if (message.outcome === "completed") {
              recordCompletedAnswer(onAnswer, runnerRunId, terminal);
            }
            yield* afterStart(
              start,
              endedRunChunks({
                ending: message.outcome,
                finishSent: terminal !== undefined,
                harnessError,
                rewrite,
                runRequests,
                runNotices,
              }),
            );
            return;
          default: {
            message satisfies never;
            panic("Unknown stored desktop runner message");
          }
        }
      }
      if (gate.open(terminal !== undefined)) {
        yield* release();
        return;
      }
      if (page.value.nextAfterSeq !== null) {
        continue;
      }
      if (
        (yield* stepCaughtUpRun({
          abortSignal,
          computer,
          context,
          documentCalls,
          handOverSignal,
          listener,
          lost,
          releaseRun,
          rewrite,
          runNotices,
          runnerRunId,
          start,
          stopRun,
        })) === "done"
      ) {
        return;
      }
    }
  } finally {
    abortSignal.removeEventListener("abort", onCut);
    listener.close();
    // A read the turn's cut ended, or a consumer that closed the read early,
    // or a read that threw.
    await (abortSignal.aborted ? held.endForCut() : stopRun());
  }
}

/** Why a harness the computer reported cannot take the turn, for the member. */
const unavailableHarnessFailure = (
  state: DesktopRunnerHarnessReport["state"] | undefined,
): LocalRunFailure => {
  switch (state) {
    case "needs_login":
      return AI_FAILURE_CODES.local_runner_needs_login;
    case "limit_until":
      return AI_FAILURE_CODES.local_runner_limit_reached;
    case "ready":
    case "not_installed":
    case "unsupported":
    case "unavailable":
    case undefined:
      return AI_FAILURE_CODES.local_runner_harness_unavailable;
    default:
      state satisfies never;
      return panic("Unknown harness state");
  }
};

/**
 * Why a new turn's run did not start, as the turn's failure. The pick of a
 * computer and the insert of the run both answer through this, so one cause
 * reads the same to the member whichever of the two found it.
 */
export const startRefusalFailure = (
  refusal:
    LocalRunRouteRefusal | Exclude<StartLocalRunOutcome, { type: "assigned" }>,
): LocalRunFailure => {
  switch (refusal.type) {
    case "no_computer":
      return AI_FAILURE_CODES.local_runner_no_computer;
    case "harness_not_reported":
      return AI_FAILURE_CODES.local_runner_harness_unavailable;
    case "harness_unavailable":
      return unavailableHarnessFailure(refusal.report?.state);
    case "model_unavailable":
      return AI_FAILURE_CODES.local_runner_model_unavailable;
    case "reasoning_effort_unavailable":
      return AI_FAILURE_CODES.local_runner_reasoning_effort_unavailable;
    case "approvals_unavailable":
      return AI_FAILURE_CODES.local_runner_approvals_unavailable;
    case "network_policy_unavailable":
      return AI_FAILURE_CODES.local_runner_network_policy_unavailable;
    case "folder_computer_away":
    case "folder_unavailable":
      // The linked folder is away, offline or moved; the insert also answers
      // this for a folder whose approval was withdrawn since the pick.
      return AI_FAILURE_CODES.local_runner_folder_unavailable;
    case "folder_not_approved":
      return AI_FAILURE_CODES.local_runner_folder_not_approved;
    case "folder_busy":
      // An undo of the chat's files is still running on the computer.
      return AI_FAILURE_CODES.local_runner_restoring;
    case "too_large":
      return AI_FAILURE_CODES.local_runner_turn_too_large;
    default:
      refusal satisfies never;
      return panic("Unknown local run start refusal");
  }
};

/** A standing permission of the member, for one agent on their computers. */
export type StoredAgentPermission = {
  harness: ChatLocalRunHarness;
  subject: ChatAgentPermissionSubject;
};

/** What the member stored, and whether the organization lets it apply. */
type TurnAgentPermissions = {
  limit: ChatAgentPermissionLimit;
  stored: readonly StoredAgentPermission[];
};

type StartOptions = {
  agentPermissions: TurnAgentPermissions;
  attachments: readonly LocalRunAttachment[];
  browserSiteGrants: readonly string[];
  network: LocalRunNetworkPolicy;
  context: TurnRunContext;
  target: LocalRunTarget;
  input: LocalRunStreamInput;
};

/**
 * Pick a computer for the turn and start its run there. The turn and the
 * member's message are stored by now, so a computer that cannot take the
 * turn ends it as a failed turn with the reason.
 *
 * @yields Chunks of the chat run, ending with its terminal one.
 */
async function* startLocalRun({
  agentPermissions: turnPermissions,
  attachments,
  browserSiteGrants,
  network,
  context,
  target,
  input,
}: StartOptions): AsyncGenerator<PublicStreamChunk> {
  const { control, owner } = context;
  const rewrite = {
    chatRunId: input.chatRunId,
    threadId: context.chatThreadId,
  };
  const opened = {
    type: EventType.RUN_STARTED,
    runId: input.chatRunId,
    threadId: context.chatThreadId,
    timestamp: nowMs(),
  } as const satisfies PublicStreamChunk;
  const refuse = function* (code: LocalRunFailure) {
    yield opened;
    yield* runErrorChunks(failureOf(code), rewrite);
  };
  const route = await routeLocalRun({ control, owner, target });
  if (route.isErr()) {
    yield opened;
    yield* storeUnavailable(route.error, rewrite);
    return;
  }
  const routed = route.value;
  if (routed.type !== "routed") {
    yield* refuse(startRefusalFailure(routed));
    return;
  }
  const { destination } = routed;
  // The run's insert checks these again with the computer's protocol; here
  // they decide the reason before the session is read.
  if (!networkAllowsApprovals(network.mode, destination.approvals)) {
    yield* refuse(AI_FAILURE_CODES.local_runner_approvals_unavailable);
    return;
  }
  if (!harnessKeepsNetwork(network.mode, destination.capabilities)) {
    yield* refuse(AI_FAILURE_CODES.local_runner_network_policy_unavailable);
    return;
  }
  const session = await control.readChatRunSession({
    owner,
    chat: { threadId: context.chatThreadId, turnId: input.chatTurnId },
    desktopId: destination.desktopId,
    harness: destination.harness,
    capabilities: destination.capabilities,
    linkedFolderId: destination.linkedFolderId,
  });
  if (session.isErr()) {
    yield opened;
    yield* storeUnavailable(session.error, rewrite);
    return;
  }
  const agentPermissions = runAgentPermissionsOf({
    harness: destination.harness,
    limit: turnPermissions.limit,
    permissions: turnPermissions.stored,
    understood: destination.agentPermissionTypes,
  });
  const webSearchWith = (granted: readonly ChatAgentPermissionSubject[]) =>
    localRunWebSearch({
      approvals: destination.approvals,
      granted,
      harness: destination.harness,
      network: network.mode,
    });
  const startBase: Omit<StartLocalRunInput, "messages"> = {
    owner,
    desktopId: destination.desktopId,
    harness: destination.harness,
    harnessVersion: destination.harnessVersion,
    model: destination.model,
    reasoningEffort: destination.reasoningEffort,
    approvals: destination.approvals,
    browserSiteGrants,
    agentPermissions,
    network,
    session: session.value,
    instructions: instructionsWithWebSearch({
      instructions: input.instructions,
      now: webSearchWith(agentPermissions.granted),
      written: webSearchWith([]),
    }),
    attachments,
    mcp: context.mcp,
    workspaceIds: context.workspaceIds,
    linkedFolderId: destination.linkedFolderId,
    chat: { threadId: context.chatThreadId, turnId: input.chatTurnId },
    openDocument: context.openDocument ?? null,
  };
  const toWireMessages = (messages: readonly ModelMessage[]) =>
    // Copied to plain objects: the wire schema reads them as records.
    messages.map((message) => ({ ...message }));
  const bounded = boundHarnessTranscript({
    messages: input.messages,
    maxMessages: MAX_RUN_MESSAGES,
    fits: (candidate) =>
      fitsRunStartWireFrame({
        ...startBase,
        messages: toWireMessages(candidate),
      }),
  });
  const sentAt = new Date(nowMs()).toISOString();
  const started = await control.startRun({
    ...startBase,
    messages: toWireMessages(bounded.messages),
  });
  if (started.isErr()) {
    if (started.error._tag === "DatabaseError") {
      yield opened;
      yield* storeUnavailable(started.error, rewrite);
      return;
    }
    // A command the wire contract refuses: the prompt or history is out of
    // what one run may carry.
    yield* refuse(AI_FAILURE_CODES.local_runner_unavailable);
    return;
  }
  const outcome = started.value;
  if (outcome.type !== "assigned") {
    yield* refuse(startRefusalFailure(outcome));
    return;
  }
  if (
    (bounded.trimmed || input.historyTrimmed) &&
    (session.value.type === "fresh" || session.value.type === "lost")
  ) {
    input.onHistoryTrimmed?.();
  }
  yield* readRunChunks({
    onAnswer: input.onAnswer,
    context,
    chatTurnId: input.chatTurnId,
    runnerRunId: outcome.runId,
    afterSeq: 0,
    toolCalls: new Map(),
    chatRunId: input.chatRunId,
    abortSignal: input.abortSignal,
    handOverSignal: input.handOverSignal,
    deliveringSince: sentAt,
  });
}

/**
 * Read on the run of a turn another task released, after where its reader
 * stopped, with the state that reader held. No command goes to the computer:
 * the run never stopped. The first chunk is the computer's status, so a page
 * that rejoins the run's log sees progress at once.
 *
 * @yields Chunks of the chat run, ending with its terminal one.
 */
async function* adoptLocalRun({
  context,
  input,
}: {
  context: TurnRunContext;
  input: LocalRunStreamInput;
}): AsyncGenerator<PublicStreamChunk> {
  const rewrite = {
    chatRunId: input.chatRunId,
    threadId: context.chatThreadId,
  };
  const found = await context.control.readHandedOverChatRun({
    owner: context.owner,
    chat: { threadId: context.chatThreadId, turnId: input.chatTurnId },
  });
  if (found.isErr()) {
    yield* storeUnavailable(found.error, rewrite);
    return;
  }
  const run = found.value;
  if (run === null) {
    yield* runErrorChunks(
      failureOf(AI_FAILURE_CODES.local_runner_unavailable),
      rewrite,
    );
    return;
  }
  const read = await foldAdoptedRead({
    chatRunId: input.chatRunId,
    context,
    runnerRunId: run.runId,
    throughSeq: run.chatReadSeq,
  });
  if (read.isErr()) {
    yield* storeUnavailable(read.error, rewrite);
    return;
  }
  yield* readRunChunks({
    onAnswer: input.onAnswer,
    context,
    chatTurnId: input.chatTurnId,
    runnerRunId: run.runId,
    afterSeq: run.chatReadSeq,
    toolCalls: read.value.toolCalls,
    chatRunId: input.chatRunId,
    abortSignal: input.abortSignal,
    handOverSignal: input.handOverSignal,
    deliveringSince: null,
    adopted: read.value,
  });
}

/**
 * How a turn reaches its run: a new turn starts one on a computer picked
 * as the run starts, and an adopted turn reads on the run another task
 * released. No turn resumes one: what a run asks is answered beside its
 * running turn.
 */
export type LocalRunPlan =
  | {
      type: "start";
      target: LocalRunTarget;
      /** The member's website approvals, as stored when the turn starts. */
      browserSiteGrants: readonly string[];
      /** The member's standing permissions, as stored when the turn starts. */
      agentPermissions: TurnAgentPermissions;
      /** The organization's network policy, as stored when the turn starts. */
      network: LocalRunNetworkPolicy;
      /** Audits the turn's refusal under that policy. */
      auditNetworkRefusal: () => Promise<void>;
    }
  | { type: "adopt"; harness: ChatLocalRunHarness };

/**
 * A new turn's chunks, auditing once a refusal under the organization's
 * network policy: whether stella, the computer or its harness refused, the
 * turn ends with the one failure code.
 *
 * @yields The turn's chunks, unchanged.
 */
async function* auditingNetworkRefusal(
  chunks: AsyncGenerator<PublicStreamChunk>,
  refusedFor: { network: LocalRunNetworkPolicy; target: LocalRunTarget },
  audit: () => Promise<void>,
): AsyncGenerator<PublicStreamChunk> {
  // An `ask` network refuses some permission levels, whose turns end as
  // permissions the computer cannot run with.
  const refusedCodes: ReadonlySet<string> = new Set([
    AI_FAILURE_CODES.local_runner_network_policy_unavailable,
    ...(networkAllowsApprovals(
      refusedFor.network.mode,
      refusedFor.target.approvals,
    )
      ? []
      : [AI_FAILURE_CODES.local_runner_approvals_unavailable]),
  ]);
  let audited = false;
  for await (const chunk of chunks) {
    if (
      !audited &&
      chunk.type === EventType.RUN_ERROR &&
      chunk.code !== undefined &&
      refusedCodes.has(chunk.code)
    ) {
      audited = true;
      await audit();
    }
    yield chunk;
  }
}

/** A local chat run for one turn. */
const localChatRun = (
  context: TurnRunContext,
  plan: LocalRunPlan,
  attachments: readonly LocalRunAttachment[],
): LocalChatRun => ({
  requestedModel: plan.type === "start" ? plan.target.model : undefined,
  harness: context.harness,
  withAttachments: (next) => localChatRun(context, plan, next),
  withOpenDocument: (openDocument) =>
    localChatRun({ ...context, openDocument }, plan, attachments),
  withResourceOrigin: (resourceOrigin) =>
    localChatRun({ ...context, resourceOrigin }, plan, attachments),
  stream: (input) => {
    const { resume } = input;
    switch (plan.type) {
      case "start":
        return resume === undefined || resume.length === 0
          ? auditingNetworkRefusal(
              startLocalRun({
                agentPermissions: plan.agentPermissions,
                attachments,
                browserSiteGrants: plan.browserSiteGrants,
                network: plan.network,
                context,
                target: plan.target,
                input,
              }),
              { network: plan.network, target: plan.target },
              plan.auditNetworkRefusal,
            )
          : panic("A new local turn was handed approvals to resume");
      case "adopt":
        return resume === undefined || resume.length === 0
          ? adoptLocalRun({ context, input })
          : panic("An adopted local turn was handed approvals to resume");
      default:
        plan satisfies never;
        return panic("Unknown local run plan");
    }
  },
});

export const createLocalChatRun = (
  context: LocalRunContext,
  plan: LocalRunPlan,
): LocalChatRun =>
  localChatRun(
    {
      ...context,
      harness: plan.type === "start" ? plan.target.harness : plan.harness,
    },
    plan,
    [],
  );
