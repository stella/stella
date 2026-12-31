import { panic, Result } from "better-result";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { localRunQuestionResultContent } from "@stll/api-contract/chat-local-run-question";
import {
  chatLocalRunAnswersRefusal,
  chatLocalRunQuestionsSchema,
} from "@stll/api-contract/chat-run-target";
import { Temporal } from "@stll/time";

import type {
  HarnessInteractionResponse,
  HarnessRespondError,
  HarnessSteerInput,
  HarnessTurn,
} from "../adapter";
import { changeFields, unreadFields, unshownFields } from "../approval-fields";
import {
  type AskedAbout,
  askedAbout,
  type AskedAction,
  canShowAll,
  followedPath,
  isStillAsked,
  type TouchedPath,
  touchedPaths,
  touchedPattern,
} from "../approval-paths";
import {
  type HarnessApprovalOption,
  harnessBoundary,
  harnessContextUsage,
  type HarnessContinuation,
  type HarnessEvent,
  type HarnessFailure,
  type HarnessQuestion,
  harnessSessionId,
  type HarnessSessionLoss,
  type HarnessToolCall,
  type HarnessUsage,
} from "../events";
import { isPlacedByReader, SubagentConversation } from "../step-output";
import {
  HARNESS_TOOL_NAMES,
  nativeToolCall,
  stepOfSubagent,
  unsupportedItem,
} from "../tool-parts";
import {
  type Detached,
  type HarnessTurnBackground,
  HarnessTurnLifecycle,
  respondError,
  settlesWithin,
} from "../turn-lifecycle";
import type { AppServerClient } from "./app-server-client";
import type { CodexMessageHandlers } from "./background";
import {
  classifyTurnFailure,
  isAuthFailure,
  isCapacityFailure,
  isPlanUsageLimit,
  mergeRateLimits,
  sessionLossOf,
} from "./errors";
import {
  codexItemHandling,
  givenChanges,
  isPresentationOnlyItem,
  isToolItem,
  planUpdateStep,
  reasoningText,
  subagentCall,
  subagentResult,
  toolCallForItem,
  toolResultForItem,
} from "./items";
import {
  CODEX_AGENT_STATES,
  CODEX_ENDED_AGENT_ACTIVITIES,
  CODEX_NOTIFICATIONS,
  CODEX_SERVER_REQUESTS,
  CODEX_SPAWN_AGENT_TOOL,
  type CodexAgentOutcome,
  type CodexFileSystemPermissions,
  CodexFileSystemPermissionsSchema,
  type CodexItem,
  CodexItemSchema,
  type CodexItemType,
  type CodexMcpToolApproval,
  type CodexNotificationMethod,
  type CodexRateLimits,
  type CodexRequestId,
  type CodexServerRequestMethod,
  type CodexTurnError,
  isCodexItemType,
  isCodexNotificationMethod,
  isCodexServerRequestMethod,
  METHOD_NOT_FOUND,
  summaryAnswer,
  TurnStartResponseSchema,
  TurnSteerResponseSchema,
} from "./protocol";
import { readRateLimits } from "./rate-limits";

/**
 * One Codex turn: routes the app-server's notifications and requests for the
 * turn into harness events, and carries answers back over the live JSON-RPC
 * path. The process hosts exactly this turn and is shut down when it ends.
 *
 * Protocol traps handled here, adapted from t3code (MIT,
 * `docs/internals/providers.md`): an async question arrives on a completed
 * agent message and is answered by the next user message, not by a response;
 * blocking questions and approvals keep their pending response; a queued
 * turn cannot be interrupted until it has started; approval replies use the
 * native decision ids verbatim.
 */

/** Native approval decisions, as the runner protocol's decisions. */
export const CODEX_APPROVAL_OPTIONS = [
  { id: "accept", decision: "approve" },
  { id: "acceptForSession", decision: "approve_for_session" },
  { id: "decline", decision: "deny" },
] as const satisfies readonly HarnessApprovalOption[];

/** Codex asks about an MCP tool call as an elicitation, answered as one. */
const MCP_TOOL_APPROVAL_OPTIONS = [
  { id: "accept", decision: "approve" },
  { id: "decline", decision: "deny" },
] as const satisfies readonly HarnessApprovalOption[];

/** Codex keeps what it likes for the session, and names none of it. */
const CODEX_REMEMBERS = { option: null };

/** A permissions request is answered with a grant, not a decision id. */
const PERMISSION_OPTIONS = [
  { id: "grant", decision: "approve" },
  { id: "deny", decision: "deny" },
] as const satisfies readonly HarnessApprovalOption[];

/** JSON-RPC ids `7` and `"7"` are different requests, so the type is kept. */
const requestIdFor = (jsonRpcId: CodexRequestId) =>
  `codex-request-${typeof jsonRpcId}-${String(jsonRpcId)}`;

type PendingInteraction =
  | {
      type: "approval";
      jsonRpcId: CodexRequestId;
      kind: ReadApproval["kind"];
      about: AskedAbout;
    }
  | {
      type: "permissions";
      jsonRpcId: CodexRequestId;
      toolCall: HarnessToolCall;
      requested: Record<string, unknown>;
      about: AskedAbout;
    }
  | {
      type: "question";
      jsonRpcId: CodexRequestId;
      toolCall: HarnessToolCall;
      questions: readonly HarnessQuestion[];
    };

type EarlyMessage =
  | { kind: "notification"; method: CodexNotificationMethod; params: unknown }
  | {
      kind: "request";
      id: CodexRequestId;
      method: CodexServerRequestMethod;
      params: unknown;
    }
  | { kind: "permissions-widened" };

type QuestionParams = v.InferOutput<
  (typeof CODEX_SERVER_REQUESTS)["item/tool/requestUserInput"]["params"]
>["questions"];

const questionsFromParams = (questions: QuestionParams): HarnessQuestion[] =>
  questions.map((question) => {
    const options = question.options ?? [];
    return {
      id: question.id,
      header: question.header,
      prompt: question.question,
      options,
      allowsFreeText: question.isOther || options.length === 0,
      // Codex states no multiple choice: an answer picks one option.
      multiSelect: false,
      secret: question.isSecret,
    };
  });

/** The waits before each new interrupt request Codex refused as too early. */
const INTERRUPT_RETRY_DELAYS_MS = [25, 50, 100, 200, 400] as const;
/** Codex has not registered the turn as interruptible yet, or it ended. */
const NO_ACTIVE_TURN = /no active turn to interrupt/u;
/** Codex runs another turn of this process than the one named. */
const ACTIVE_TURN_MISMATCH = /expected active turn id (\S+) but found (\S+)/u;

/**
 * The turn to ask again to interrupt after Codex refused `turnId` with
 * `message`, or `null` when the refusal is not one asking again can fix.
 */
export const interruptRetryTarget = (
  message: string,
  turnId: string,
): string | null => {
  const mismatch = ACTIVE_TURN_MISMATCH.exec(message);
  if (mismatch !== null) {
    return mismatch[1] === turnId ? (mismatch[2] ?? null) : null;
  }
  return NO_ACTIVE_TURN.test(message) ? turnId : null;
};

const ZERO_USAGE: HarnessUsage = {
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningOutputTokens: 0,
  context: null,
};

const approvalOptions = (
  kind: ReadApproval["kind"],
): readonly HarnessApprovalOption[] =>
  kind === "mcp_tool" ? MCP_TOOL_APPROVAL_OPTIONS : CODEX_APPROVAL_OPTIONS;

/** An approval's answer, in the shape its request takes. */
const approvalReply = (kind: ReadApproval["kind"], id: string) =>
  kind === "mcp_tool"
    ? { action: id, content: null, _meta: null }
    : { decision: id };

/**
 * The JSON-RPC result for an answer (`reply`), and the content the call ends
 * with on the turn's stream (`shown`), or why the answer does not fit.
 */
type InteractionResult = { reply: unknown; shown: string };

const sameResult = (reply: unknown): InteractionResult => ({
  reply,
  shown: JSON.stringify(reply),
});

const interactionResult = (
  pending: PendingInteraction,
  response: HarnessInteractionResponse,
): Result<InteractionResult, string> => {
  switch (pending.type) {
    case "approval": {
      if (response.type !== "approval") {
        return Result.err("This request takes an approval decision.");
      }
      const option = approvalOptions(pending.kind).find(
        ({ decision }) => decision === response.decision,
      );
      return option === undefined
        ? Result.err("The harness does not offer this decision.")
        : Result.ok(sameResult(approvalReply(pending.kind, option.id)));
    }
    case "permissions":
      if (response.type !== "approval") {
        return Result.err("This request takes an approval decision.");
      }
      switch (response.decision) {
        case "approve":
          return Result.ok({
            reply: { permissions: pending.requested, scope: "turn" },
            shown: JSON.stringify({ status: "granted" }),
          });
        case "deny":
          return Result.ok({
            reply: { permissions: {}, scope: "turn" },
            shown: JSON.stringify({ status: "declined" }),
          });
        case "approve_for_session":
          return Result.err("The harness does not offer this decision.");
        default:
          response.decision satisfies never;
          return panic("Unhandled approval decision");
      }
    case "question": {
      if (response.type !== "answers") {
        return Result.err("This request takes answers.");
      }
      const refusal = chatLocalRunAnswersRefusal(
        pending.questions,
        response.answers,
      );
      if (refusal !== null) {
        return Result.err(refusal);
      }
      return Result.ok({
        reply: {
          // Native replies are option labels; the label is the option's id.
          answers: Object.fromEntries(
            pending.questions.map(({ id }) => [
              id,
              { answers: response.answers[id] ?? [] },
            ]),
          ),
        },
        shown: localRunQuestionResultContent(
          pending.questions,
          response.answers,
        ),
      });
    }
    default:
      pending satisfies never;
      return panic("Unhandled pending interaction");
  }
};

/**
 * A turn that fails because the model is at capacity continues on the same
 * thread with empty input, after a delay that doubles from `baseDelayMs` up
 * to `maxDelayMs`, at most `maxAttempts` times. `sleep` waits out each delay,
 * so a test decides when a continuation starts.
 */
export type CodexCapacityRetry = {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  sleep: (delayMs: number) => Promise<void>;
};

/** The call an approval lets run and everything it touches. */
type AskedCall = AskedAction & {
  /** What the answer covers as it stands when read. */
  current: () => unknown;
};

/** An approval request as read; `asked` is `null` when it cannot be named. */
type ReadApproval = {
  kind: "command" | "file_change" | "mcp_tool";
  asked: AskedCall | null;
  reason: string | null;
};

const commandCall = (id: string, command: string): HarnessToolCall =>
  nativeToolCall(id, {
    name: HARNESS_TOOL_NAMES.commandExecution,
    input: { command },
  });

type CodexSpecialPlace = Extract<
  NonNullable<CodexFileSystemPermissions["entries"]>[number]["path"],
  { type: "special" }
>["value"];

const specialPlace = (place: CodexSpecialPlace, cwd: string): string => {
  switch (place.kind) {
    case "root":
      return path.parse(cwd).root;
    case "tmpdir":
      return tmpdir();
    case "slash_tmp":
      return "/tmp";
    case "project_roots":
      if (isPlacedByReader(place.subpath ?? "")) {
        return place.subpath ?? "";
      }
      // Joined as written: a `..` in it may follow a link.
      return `${cwd}${path.sep}${place.subpath ?? ""}`;
    default:
      place satisfies never;
      return panic("Unknown special folder");
  }
};

/** Every file a change writes, where it moves one to included. */
const changedPaths = (
  { changes }: Extract<CodexItem, { type: "fileChange" }>,
  workspaceDir: string,
) =>
  touchedPaths(
    changes.flatMap(({ path: file, kind }) =>
      kind.type === "update" && typeof kind.move_path === "string"
        ? [file, kind.move_path]
        : [file],
    ),
    workspaceDir,
  );

/**
 * Everywhere a permission request opens; `null` when a part of it is of a
 * kind stella cannot name.
 */
const permissionPaths = (
  fileSystem: unknown,
  cwd: string,
): TouchedPath[] | null => {
  if (fileSystem === null || fileSystem === undefined) {
    return [];
  }
  const parsed = v.safeParse(CodexFileSystemPermissionsSchema, fileSystem);
  if (!parsed.success) {
    return null;
  }
  const { read, write, entries } = parsed.output;
  const asked = (entries ?? []).map((entry) => entry.path);
  const files = asked.flatMap((place) => {
    switch (place.type) {
      case "path":
        return [place.path];
      case "glob_pattern":
        return [];
      case "special":
        return [specialPlace(place.value, cwd)];
      default:
        place satisfies never;
        return panic("Unknown permission path");
    }
  });
  const patterns = asked.flatMap((place): TouchedPath[] =>
    place.type === "glob_pattern" ? [touchedPattern(place.pattern, cwd)] : [],
  );
  return [
    ...touchedPaths([...(read ?? []), ...(write ?? []), ...files], cwd),
    ...patterns,
  ];
};

type CodexTurnSessionOptions = {
  /** The run's folder, which Codex works in. */
  workspaceDir: string;
  gracePeriodMs: number;
  detached: Detached;
  /** The server name the turn registered the stella MCP binding under. */
  stellaServer: string;
  /** The server names of the turn's browser binding; none without one. */
  browserServers: ReadonlySet<string>;
  capacityRetry: CodexCapacityRetry;
  /** The process's background work at the turn's end. */
  background: HarnessTurnBackground<AppServerClient>;
};

/** A subagent's completed message, as much of it as its conversation keeps. */
const SubagentMessageNotificationSchema = v.object({
  threadId: v.string(),
  item: v.object({ text: v.string() }),
});

/**
 * A subagent's current step and the subagent step it runs in, if any, with
 * its conversation while that step is open: what it was told, what it wrote
 * and the last message its state reported. The conversation never leaves
 * this computer: the step's result keeps it for the member to open here.
 */
type CodexSubagent = {
  step: HarnessToolCall;
  parentCallId: string | null;
} & (
  | {
      status: "working";
      prompt: string | null;
      written: SubagentConversation;
      report: string | null;
    }
  | { status: "ended" }
);

export class CodexTurnSession {
  private readonly started = Promise.withResolvers<undefined>();
  private threadId: string | null = null;
  private turnId: string | null = null;
  private usage: HarnessUsage | null = null;
  private rateLimits: CodexRateLimits | null = null;
  private lastError: CodexTurnError | null = null;
  /**
   * The turn failed and waits on a read of when the plan's limit resets;
   * whatever else ends the turn meanwhile reports this failure.
   */
  private failing: HarnessFailure | null = null;
  /** Why no later turn can resume the thread, once the turn's failure said so. */
  private lost: HarnessSessionLoss | null = null;
  private readonly early: EarlyMessage[] = [];
  private readonly toolCalls = new Map<string, HarnessToolCall>();
  /**
   * Each subagent this turn started, by the subagent's thread: its current
   * step, which an item of that thread is a step of, and whether that step
   * is still open.
   */
  private readonly subagents = new Map<string, CodexSubagent>();
  /** The tool of each stella call announced, not yet ended or asked about. */
  private readonly stellaCalls = new Map<string, string>();
  private readonly pending = new Map<string, PendingInteraction>();
  private readonly resolved = new Set<string>();
  private readonly answeredByMessage = new Set<string>();
  /** The turn's file changes by item, each with the files it last listed. */
  private readonly fileChanges = new Map<
    string,
    Extract<CodexItem, { type: "fileChange" }>
  >();
  private unsupportedItems = 0;
  /** Plan updates reported so far in this turn. */
  private planUpdates = 0;
  private capacityRetries = 0;
  /** Codex runs the session at more than was asked for. */
  private widened = false;
  /**
   * Retries Codex announced since the turn last reported anything else:
   * the attempt a retry notice names. Codex states its count only in its
   * display text, which is not read.
   */
  private reconnects = 0;
  /** Whether Codex announced a retry during this turn. */
  private retried = false;

  private readonly lifecycle: HarnessTurnLifecycle<AppServerClient>;
  private readonly workspaceDir: string;
  private readonly stellaServer: string;
  private readonly browserServers: ReadonlySet<string>;
  private readonly capacityRetry: CodexCapacityRetry;
  private readonly detached: Detached;

  constructor({
    workspaceDir,
    gracePeriodMs,
    detached,
    stellaServer,
    browserServers,
    capacityRetry,
    background,
  }: CodexTurnSessionOptions) {
    this.lifecycle = new HarnessTurnLifecycle({
      gracePeriodMs,
      detached,
      name: "codex-turn",
      background,
    });
    this.workspaceDir = workspaceDir;
    this.stellaServer = stellaServer;
    this.browserServers = browserServers;
    this.capacityRetry = capacityRetry;
    this.detached = detached;
  }

  /** Handlers for the process; messages before `begin` are held. */
  readonly handlers: CodexMessageHandlers = {
    notification: (method, params) => {
      // Whatever the app-server says, pinned or not, shows it is alive.
      this.lifecycle.heard();
      if (!isCodexNotificationMethod(method)) {
        return;
      }
      if (method === "account/rateLimits/updated" || this.turnId !== null) {
        this.notification(method, params);
        return;
      }
      this.early.push({ kind: "notification", method, params });
    },
    request: (id, method, params) => {
      if (!isCodexServerRequestMethod(method)) {
        this.client?.respondError(
          id,
          METHOD_NOT_FOUND,
          `Stella does not answer ${method}.`,
        );
        return;
      }
      if (this.turnId === null) {
        this.early.push({ kind: "request", id, method, params });
        return;
      }
      this.request(id, method, params);
    },
    violation: (message) => {
      this.violation(message);
    },
    exit: (exit) => {
      if (this.widened) {
        // Before `begin` the start's own answer decides: `begin` tells what
        // the turn did and then why it ended, or the start fails.
        if (this.threadId !== null) {
          this.failWidened();
        }
        return;
      }
      if (this.failing !== null) {
        this.emit({ type: "turn.failed", failure: this.failing });
        return;
      }
      this.lifecycle.exited(exit);
    },
    permissionsWidened: () => {
      // After its end the turn's process is not kept (`CodexProcess`).
      if (this.lifecycle.ended) {
        return;
      }
      this.widened = true;
      if (this.threadId === null) {
        // Told in its place among what the turn did before `begin`.
        this.early.push({ kind: "permissions-widened" });
      } else {
        // Also between two native turns, so none is started any more.
        this.failWidened();
      }
      // Not the usual gentle end: Codex could act unasked until it exits.
      const { client } = this;
      if (client !== null) {
        this.detached(client.kill(), "codex-turn.permissions");
      }
    },
  };

  attach(client: AppServerClient) {
    this.lifecycle.attach(client);
  }

  private get client(): AppServerClient | null {
    return this.lifecycle.client;
  }

  /** The turn was accepted: announce the session and release held messages. */
  begin(options: {
    threadId: string;
    turnId: string;
    startedAt: number | null;
    continuation: HarnessContinuation;
  }) {
    this.threadId = options.threadId;
    this.emit({
      type: "session.started",
      sessionId: harnessSessionId(options.threadId),
      continuation: options.continuation,
    });
    this.release(options.turnId, options.startedAt);
  }

  private failWidened() {
    this.emit({
      type: "turn.failed",
      failure: {
        type: "permissions_changed",
        message:
          "Codex stopped keeping to the permissions chosen for this run.",
      },
    });
  }

  /** Route the native turn's messages, including those held until now. */
  private release(turnId: string, startedAt: number | null) {
    if (this.lifecycle.ended) {
      return;
    }
    this.turnId = turnId;
    // A queued turn is acknowledged without a start time; it cannot be
    // interrupted until `turn/started` arrives.
    if (startedAt !== null) {
      this.started.resolve(undefined);
    }
    for (const message of this.early.splice(0)) {
      switch (message.kind) {
        case "notification":
          this.notification(message.method, message.params);
          break;
        case "request":
          this.request(message.id, message.method, message.params);
          break;
        case "permissions-widened":
          // Nothing Codex did from here on is the turn's.
          this.failWidened();
          return;
        default:
          message satisfies never;
          panic("Unhandled early message");
      }
    }
  }

  /** The turn never started; nothing more is emitted. */
  abandon() {
    this.lifecycle.abandon();
  }

  turn(): HarnessTurn {
    return {
      ...this.lifecycle.turn({
        respond: (response) => this.respond(response),
        steer: (input) => {
          this.steer(input);
        },
        interrupt: async () => this.interrupt(),
      }),
      sessionLost: () => this.lost,
    };
  }

  /**
   * Add the message to the running native turn. Between a capacity failure
   * and its continuation no turn runs, so nothing can take it then.
   */
  private steer({ inputId, text }: HarnessSteerInput) {
    const client = this.client;
    const { threadId, turnId } = this;
    if (client === null || threadId === null || turnId === null) {
      this.lifecycle.settleInput(inputId, "rejected");
      return;
    }
    // The server only queues the message: the turn may write on before it
    // reads it (`readMessage`), or end without. An input it never read is
    // settled `rejected` with the turn, so the member's message is kept.
    // Every release stella starts takes the id and gives it back
    // (`harness-compatibility.json`; Codex 0.164.0 on).
    const steered = client.request(
      "turn/steer",
      {
        threadId,
        expectedTurnId: turnId,
        clientUserMessageId: inputId,
        input: [{ type: "text", text, text_elements: [] }],
      },
      (answer) => {
        const queued =
          Result.isOk(answer) &&
          v.safeParse(TurnSteerResponseSchema, answer.value).success;
        if (!queued) {
          this.lifecycle.settleInput(inputId, "rejected");
        }
      },
    );
    this.detached(steered, "codex-turn.steer");
  }

  private emit(event: HarnessEvent) {
    if (event.type !== "notice") {
      this.reconnects = 0;
    }
    this.lifecycle.emit(event);
  }

  private violation(message: string) {
    this.lifecycle.violation(message);
  }

  private parse<TSchema extends v.GenericSchema>(
    schema: TSchema,
    params: unknown,
    what: string,
  ): v.InferOutput<TSchema> | null {
    const parsed = v.safeParse(schema, params);
    if (!parsed.success) {
      this.violation(`The harness sent a malformed ${what}.`);
      return null;
    }
    return parsed.output;
  }

  private notification(method: CodexNotificationMethod, params: unknown) {
    switch (method) {
      case "turn/started": {
        const parsed = this.parse(CODEX_NOTIFICATIONS[method], params, method);
        if (parsed?.turn.id === this.turnId) {
          this.started.resolve(undefined);
        }
        return;
      }
      case "turn/completed":
        this.turnCompleted(
          this.parse(CODEX_NOTIFICATIONS[method], params, method),
        );
        return;
      case "item/started":
      case "item/completed":
        this.itemNotification(method, params);
        return;
      case "item/fileChange/patchUpdated": {
        const parsed = this.parse(CODEX_NOTIFICATIONS[method], params, method);
        const item =
          parsed === null ? undefined : this.fileChanges.get(parsed.itemId);
        if (parsed !== null && item !== undefined) {
          this.fileChanges.set(item.id, { ...item, changes: parsed.changes });
        }
        return;
      }
      case "item/agentMessage/delta": {
        const parsed = this.parse(CODEX_NOTIFICATIONS[method], params, method);
        if (parsed !== null && parsed.turnId === this.turnId) {
          this.emit({
            type: "text.delta",
            messageId: parsed.itemId,
            delta: parsed.delta,
          });
        }
        return;
      }
      case "error": {
        const parsed = this.parse(CODEX_NOTIFICATIONS[method], params, method);
        if (parsed === null || parsed.turnId !== this.turnId) {
          return;
        }
        // A refused credential does not heal by retrying: Codex would replay
        // its reconnect schedule, then fail the same way.
        if (parsed.willRetry && !isAuthFailure(parsed.error)) {
          this.reconnects += 1;
          this.retried = true;
          this.emit({
            type: "notice",
            notice: {
              kind: "retrying",
              attempt: this.reconnects,
              maxAttempts: null,
            },
          });
          return;
        }
        if (parsed.willRetry) {
          this.failWith(parsed.error);
          return;
        }
        this.lastError = parsed.error;
        return;
      }
      case "thread/tokenUsage/updated":
        this.tokenUsage(
          this.parse(CODEX_NOTIFICATIONS[method], params, method),
        );
        return;
      case "serverRequest/resolved":
        this.requestResolved(
          this.parse(CODEX_NOTIFICATIONS[method], params, method),
        );
        return;
      case "account/rateLimits/updated": {
        const parsed = this.parse(CODEX_NOTIFICATIONS[method], params, method);
        if (parsed !== null) {
          this.rateLimits = mergeRateLimits(this.rateLimits, parsed.rateLimits);
        }
        return;
      }
      case "mcpServer/startupStatus/updated": {
        const parsed = this.parse(CODEX_NOTIFICATIONS[method], params, method);
        if (parsed?.status !== "failed") {
          return;
        }
        // Only stella's own server is the turn's to fail on; without the
        // browser the turn goes on, and the member is told. A member's
        // other servers are theirs.
        if (parsed.name === this.stellaServer) {
          this.emit({
            type: "turn.failed",
            failure: {
              type: "tools_unavailable",
              message:
                "The harness could not connect to the stella MCP server.",
            },
          });
        } else if (this.browserServers.has(parsed.name)) {
          this.emit({
            type: "notice",
            notice: { kind: "capability_unavailable", capability: "browser" },
          });
        }
        return;
      }
      case "thread/settings/updated":
        // The process compares it with what was asked (`CodexProcess`).
        return;
      case "configWarning":
        // The warning's own text names the member's settings and files: the
        // chat says only that there was one.
        if (this.parse(CODEX_NOTIFICATIONS[method], params, method) !== null) {
          this.emit({ type: "notice", notice: { kind: "config_warning" } });
        }
        return;
      case "model/rerouted": {
        const parsed = this.parse(CODEX_NOTIFICATIONS[method], params, method);
        if (parsed !== null && parsed.turnId === this.turnId) {
          this.emit({ type: "model.rerouted", model: parsed.toModel });
        }
        return;
      }
      case "turn/plan/updated": {
        const parsed = this.parse(CODEX_NOTIFICATIONS[method], params, method);
        if (parsed !== null && parsed.turnId === this.turnId) {
          this.planUpdates += 1;
          this.emit({
            type: "tool.completed",
            ...planUpdateStep(parsed, this.planUpdates),
          });
        }
        return;
      }
      default:
        method satisfies never;
        panic("Unhandled Codex notification");
    }
  }

  private turnCompleted(
    parsed: v.InferOutput<
      (typeof CODEX_NOTIFICATIONS)["turn/completed"]
    > | null,
  ) {
    if (
      parsed === null ||
      parsed.threadId !== this.threadId ||
      parsed.turn.id !== this.turnId
    ) {
      return;
    }
    const { turn } = parsed;
    switch (turn.status) {
      case "completed": {
        const answer = summaryAnswer(turn.items ?? [], {
          preferLatest: this.retried,
        });
        if (answer !== undefined) {
          this.emit({
            type: "text.completed",
            messageId: answer.id,
            text: answer.text,
          });
        }
        this.refusePending();
        // The thread holds every earlier continuation of this turn before
        // this one, so the turn's end is this native turn's id.
        this.emit({
          type: "turn.completed",
          usage: this.usage,
          boundary: harnessBoundary(turn.id),
        });
        return;
      }
      case "interrupted":
        this.emit({ type: "turn.interrupted" });
        return;
      case "failed": {
        const error = turn.error ?? this.lastError;
        if (this.retryAtCapacity(error)) {
          return;
        }
        this.failWith(error);
        return;
      }
      case "inProgress":
        this.violation("turn/completed for a turn still in progress");
        return;
      default:
        turn.status satisfies never;
        panic("Unhandled Codex turn status");
    }
  }

  /**
   * A subagent may go on after the turn, and nobody answers for it then: what
   * it still asks for is refused, so it does not wait on an answer for ever.
   * The turn's end closes each request in the chat.
   */
  private refusePending() {
    for (const { jsonRpcId } of this.pending.values()) {
      this.refuse(jsonRpcId);
    }
  }

  private refuse(id: CodexRequestId) {
    this.client?.respondError(
      id,
      METHOD_NOT_FOUND,
      "The turn ended before this was answered.",
    );
  }

  private failWith(error: CodexTurnError | null) {
    const failure = classifyTurnFailure({
      error,
      rateLimits: this.rateLimits,
      now: Temporal.Now.instant(),
    });
    this.lost = sessionLossOf(failure);
    const client = this.client;
    // Each turn starts a new process, so a limit the turn hits before Codex
    // sends its rate limits has no reset time yet: read them.
    if (
      failure.type === "usage_limit" &&
      failure.resetsAt === null &&
      isPlanUsageLimit(error) &&
      client !== null
    ) {
      this.failing = failure;
      this.detached(
        this.failAfterReadingLimits(client, error),
        "codex-turn.rate-limits",
      );
      return;
    }
    this.emit({ type: "turn.failed", failure });
  }

  private async failAfterReadingLimits(
    client: AppServerClient,
    error: CodexTurnError | null,
  ) {
    const read = await readRateLimits(client);
    // Without a read, the limits the turn already had stand, and with them
    // a reset that stays unknown.
    this.emit({
      type: "turn.failed",
      failure: classifyTurnFailure({
        error,
        rateLimits: read.type === "read" ? read.limits : this.rateLimits,
        now: Temporal.Now.instant(),
      }),
    });
  }

  /**
   * Continue a turn the model's capacity ended. Messages are held until the
   * continuation's turn id is known, as they are before the first turn.
   *
   * Continuing repeats nothing the chat already shows: Codex keeps every
   * completed item in the thread, and the continuation's empty input resumes
   * after them. A message that streamed in part is the exception (Codex keeps
   * no partial item, so the continuation would write it again), so such a
   * turn fails instead.
   *
   * Codex reads the messages still waiting into the thread before it reports
   * a turn's end, so one unread by now is not part of the continuation.
   */
  private retryAtCapacity(error: CodexTurnError | null): boolean {
    const { maxAttempts, baseDelayMs, maxDelayMs } = this.capacityRetry;
    if (
      !isCapacityFailure(error) ||
      this.lifecycle.interrupting ||
      this.lifecycle.openMessage !== null ||
      this.capacityRetries >= maxAttempts
    ) {
      return false;
    }
    this.capacityRetries += 1;
    const delayMs = Math.min(
      baseDelayMs * 2 ** (this.capacityRetries - 1),
      maxDelayMs,
    );
    this.turnId = null;
    this.lastError = null;
    this.lifecycle.rejectInputs();
    this.emit({
      type: "notice",
      notice: {
        kind: "retrying",
        attempt: this.capacityRetries,
        maxAttempts,
      },
    });
    this.detached(this.continueAfter(delayMs, error), "codex-turn.continue");
    return true;
  }

  private async continueAfter(delayMs: number, error: CodexTurnError | null) {
    await this.capacityRetry.sleep(delayMs);
    const client = this.client;
    const wanted = () => !this.lifecycle.ended && !this.lifecycle.interrupting;
    if (!wanted() || client === null) {
      return;
    }
    const started = await client.requestWhile(wanted, "turn/start", {
      threadId: this.threadId,
      input: [],
    });
    // An interrupt during the request ends the turn; `failWith` and `release`
    // are both no-ops on an ended turn.
    const parsed = Result.isOk(started)
      ? v.safeParse(TurnStartResponseSchema, started.value)
      : null;
    if (parsed === null || !parsed.success) {
      // An interrupt still settling ends the turn as interrupted itself.
      if (wanted()) {
        this.failWith(error);
      }
      return;
    }
    this.release(parsed.output.turn.id, parsed.output.turn.startedAt ?? null);
  }

  private tokenUsage(
    parsed: v.InferOutput<
      (typeof CODEX_NOTIFICATIONS)["thread/tokenUsage/updated"]
    > | null,
  ) {
    if (parsed === null || parsed.turnId !== this.turnId) {
      return;
    }
    // `last` is one model request; a turn makes several. The context is the
    // last request's prompt and answer, which the next request carries.
    const { last, modelContextWindow } = parsed.tokenUsage;
    const total = this.usage ?? ZERO_USAGE;
    this.usage = {
      inputTokens: total.inputTokens + last.inputTokens,
      cachedInputTokens: total.cachedInputTokens + last.cachedInputTokens,
      outputTokens: total.outputTokens + last.outputTokens,
      reasoningOutputTokens:
        total.reasoningOutputTokens + last.reasoningOutputTokens,
      context: harnessContextUsage(
        last.inputTokens + last.outputTokens,
        modelContextWindow,
      ),
    };
  }

  private itemNotification(
    method: "item/started" | "item/completed",
    params: unknown,
  ) {
    const envelope = this.parse(CODEX_NOTIFICATIONS[method], params, method);
    if (envelope === null) {
      return;
    }
    // A subagent works on a thread and in turns of its own.
    const parentCallId = this.subagents.get(envelope.threadId)?.step.id ?? null;
    if (parentCallId === null && envelope.turnId !== this.turnId) {
      return;
    }
    const { type } = envelope.item;
    const id =
      typeof envelope.item.id === "string" ? envelope.item.id : undefined;
    if (parentCallId !== null) {
      this.subagentItem(method, { type, id }, params, parentCallId);
      return;
    }
    if (!isCodexItemType(type)) {
      // A kind newer than the pinned protocol.
      this.unsupportedStep(method, { type, id }, null);
      return;
    }
    if (codexItemHandling(type) === "ignore") {
      return;
    }
    const item = this.readItem(method, { type, id }, params, null);
    if (item === null) {
      return;
    }
    if (
      item.type === "collabAgentToolCall" ||
      item.type === "subAgentActivity"
    ) {
      this.subagent(item, null);
      return;
    }
    if (method === "item/started") {
      if (item.type === "userMessage") {
        this.readMessage(item.clientId ?? null);
      }
      if (isToolItem(item)) {
        const toolCall = toolCallForItem(item, this.stellaServer);
        this.toolCalls.set(toolCall.id, toolCall);
        this.holdFileChange(item);
        this.trackStellaCall(method, item);
        this.emit({ type: "tool.started", toolCall });
      }
      return;
    }
    switch (item.type) {
      case "userMessage":
        return;
      case "agentMessage":
        this.emit({
          type: "text.completed",
          messageId: item.id,
          text: item.text,
        });
        if (item.delivery === "async" && (item.questions ?? []).length > 0) {
          this.asyncQuestions(item.id, item.questions ?? []);
        }
        return;
      case "reasoning": {
        const text = reasoningText(item);
        if (text !== "") {
          this.emit({ type: "reasoning.completed", messageId: item.id, text });
        }
        return;
      }
      case "commandExecution":
      case "fileChange":
      case "mcpToolCall":
      case "webSearch":
      case "imageView": {
        const toolCall = toolCallForItem(item, this.stellaServer);
        this.toolCalls.set(toolCall.id, toolCall);
        this.trackStellaCall(method, item);
        this.emit({
          type: "tool.completed",
          toolCall,
          result: toolResultForItem(item),
        });
        return;
      }
      default:
        item satisfies never;
        panic("Unhandled Codex item");
    }
  }

  /**
   * The turn read a member's message: the one it started with, or one it was
   * steered with, under its input id. Codex leaves the reply it was writing
   * where it stands and never completes that item, so it ends here.
   */
  private readMessage(inputId: string | null) {
    this.lifecycle.endMessage();
    if (inputId !== null) {
      this.lifecycle.settleInput(inputId, "accepted");
    }
  }

  private trackStellaCall(
    method: "item/started" | "item/completed",
    item: CodexItem,
  ) {
    if (item.type !== "mcpToolCall" || item.server !== this.stellaServer) {
      return;
    }
    if (method === "item/started") {
      this.stellaCalls.set(item.id, item.tool);
    } else {
      this.stellaCalls.delete(item.id);
    }
  }

  /**
   * Something the harness did that stella cannot show, as a failed step once
   * it completes, so the turn visibly did it: a kind newer than the pinned
   * protocol, or an item `readItem` could not read.
   */
  private unsupportedStep(
    method: "item/started" | "item/completed",
    { type, id }: { type: string; id: string | undefined },
    parentCallId: string | null,
  ) {
    if (method !== "item/completed") {
      return;
    }
    this.unsupportedItems += 1;
    const { toolCall, result } = unsupportedItem(
      id ?? `codex-unsupported-${String(this.unsupportedItems)}`,
      type,
    );
    this.emit({
      type: "tool.completed",
      toolCall: stepOfSubagent(toolCall, parentCallId),
      result,
    });
  }

  /**
   * The item of a notification, or `null` when it does not have its kind's
   * shape. An item the turn itself depends on (its answer, its own tool
   * calls) is then a protocol violation. An item that only adds to what chat
   * shows is not: a presentation-only kind, and anything a subagent did on
   * its own thread, becomes an unsupported step, and the turn goes on.
   */
  private readItem(
    method: "item/started" | "item/completed",
    { type, id }: { type: CodexItemType; id: string | undefined },
    params: unknown,
    parentCallId: string | null,
  ): CodexItem | null {
    const raw = v.parse(v.object({ item: v.unknown() }), params).item;
    if (parentCallId === null && !isPresentationOnlyItem(type)) {
      return this.parse(CodexItemSchema, raw, `${method} item`);
    }
    const parsed = v.safeParse(CodexItemSchema, raw);
    if (parsed.success) {
      return parsed.output;
    }
    this.unsupportedStep(method, { type, id }, parentCallId);
    return null;
  }

  /**
   * An item of a subagent's thread: its tool calls are steps of the call
   * that started it, and a subagent it starts itself is a step of it too.
   * What it wrote is held for its step to keep on this computer
   * (`subagentWrote`); none of it is the turn's, and what it thought is not
   * read.
   */
  private subagentItem(
    method: "item/started" | "item/completed",
    { type, id }: { type: string; id: string | undefined },
    params: unknown,
    parentCallId: string,
  ) {
    if (!isCodexItemType(type)) {
      this.unsupportedStep(method, { type, id }, parentCallId);
      return;
    }
    const handling = codexItemHandling(type);
    if (type === "agentMessage" && method === "item/completed") {
      this.subagentWrote(params);
      return;
    }
    if (handling !== "tool" && handling !== "subagent") {
      return;
    }
    const item = this.readItem(method, { type, id }, params, parentCallId);
    if (item === null) {
      return;
    }
    if (
      item.type === "collabAgentToolCall" ||
      item.type === "subAgentActivity"
    ) {
      this.subagent(item, parentCallId);
      return;
    }
    if (!isToolItem(item)) {
      return;
    }
    const toolCall = stepOfSubagent(
      toolCallForItem(item, this.stellaServer),
      parentCallId,
    );
    this.toolCalls.set(toolCall.id, toolCall);
    this.holdFileChange(item);
    this.trackStellaCall(method, item);
    this.emit(
      method === "item/started"
        ? { type: "tool.started", toolCall }
        : {
            type: "tool.completed",
            toolCall,
            result: toolResultForItem(item),
          },
    );
  }

  private holdFileChange(item: CodexItem) {
    if (item.type === "fileChange") {
      this.fileChanges.set(item.id, item);
    }
  }

  /**
   * What a subagent wrote, held for its step to keep on this computer. A
   * message that does not have its shape is left out of the kept
   * conversation: it is no step, so nothing is shown for it.
   */
  private subagentWrote(params: unknown) {
    const written = v.safeParse(SubagentMessageNotificationSchema, params);
    if (!written.success) {
      return;
    }
    const subagent = this.subagents.get(written.output.threadId);
    if (subagent?.status === "working") {
      subagent.written.add(written.output.item.text);
    }
  }

  /**
   * A subagent's step opens with the call that spawns it and stays open
   * while the subagent works: the spawn call itself completes as soon as the
   * agent exists. The step ends when an activity, or the state a later
   * subagent call reports, says the agent ended; one still open at the
   * turn's end is closed with the turn. Calls to the other subagent tools
   * (waiting on an agent, sending it input) are not steps of their own,
   * except the one that reports an ended agent at work again
   * (`subagentAtWork`).
   */
  private subagent(
    item: Extract<
      CodexItem,
      { type: "collabAgentToolCall" | "subAgentActivity" }
    >,
    parentCallId: string | null,
  ) {
    if (item.type === "subAgentActivity") {
      this.subagentEnded(
        item.agentThreadId,
        CODEX_ENDED_AGENT_ACTIVITIES.get(item.kind) ?? null,
      );
      return;
    }
    if (item.tool === CODEX_SPAWN_AGENT_TOOL) {
      const toolCall = stepOfSubagent(subagentCall(item), parentCallId);
      if (!this.toolCalls.has(toolCall.id)) {
        this.toolCalls.set(toolCall.id, toolCall);
        this.emit({ type: "tool.started", toolCall });
      }
      switch (item.status) {
        case "inProgress":
          break;
        case "completed":
          for (const threadId of item.receiverThreadIds) {
            if (!this.subagents.has(threadId)) {
              this.subagents.set(threadId, {
                step: toolCall,
                parentCallId,
                status: "working",
                prompt: item.prompt ?? null,
                written: new SubagentConversation(),
                report: null,
              });
            }
          }
          // A spawn that names no agent has nothing left to wait for.
          if (item.receiverThreadIds.length === 0) {
            this.emit({
              type: "tool.completed",
              toolCall,
              result: subagentResult("succeeded"),
            });
          }
          break;
        case "failed":
          this.emit({
            type: "tool.completed",
            toolCall,
            result: subagentResult("failed"),
          });
          break;
        case "interrupted":
          this.emit({
            type: "tool.completed",
            toolCall,
            result: subagentResult("cancelled"),
          });
          break;
        default:
          item.status satisfies never;
          panic("Unhandled Codex subagent call status");
      }
    }
    for (const [threadId, { status, message }] of Object.entries(
      item.agentsStates,
    )) {
      const standing = CODEX_AGENT_STATES.get(status);
      if (standing === "working") {
        this.subagentAtWork(threadId, item);
        continue;
      }
      const subagent = this.subagents.get(threadId);
      if (
        subagent?.status === "working" &&
        message !== undefined &&
        message !== null
      ) {
        this.subagents.set(threadId, { ...subagent, report: message });
      }
      this.subagentEnded(threadId, standing ?? null);
    }
  }

  /**
   * A subagent whose step ended and that a later subagent call reports at
   * work was given more to do. A step has one result, so the new work is a
   * step of its own, opened by the call that reported it: what the subagent
   * does next shows under it, and how that ends reaches chat.
   */
  private subagentAtWork(
    threadId: string,
    item: Extract<CodexItem, { type: "collabAgentToolCall" }>,
  ) {
    const subagent = this.subagents.get(threadId);
    if (subagent === undefined || subagent.status === "working") {
      return;
    }
    const step = stepOfSubagent(
      // One call may report several agents: the thread keeps the ids apart.
      subagentCall({ ...item, id: `${item.id}:${threadId}` }),
      subagent.parentCallId,
    );
    this.toolCalls.set(step.id, step);
    this.subagents.set(threadId, {
      step,
      parentCallId: subagent.parentCallId,
      status: "working",
      prompt: item.prompt ?? null,
      written: new SubagentConversation(),
      report: null,
    });
    this.emit({ type: "tool.started", toolCall: step });
  }

  private subagentEnded(threadId: string, outcome: CodexAgentOutcome | null) {
    const subagent = this.subagents.get(threadId);
    if (
      outcome === null ||
      subagent === undefined ||
      subagent.status === "ended"
    ) {
      return;
    }
    this.subagents.set(threadId, {
      step: subagent.step,
      parentCallId: subagent.parentCallId,
      status: "ended",
    });
    this.emit({
      type: "tool.completed",
      toolCall: subagent.step,
      result: {
        ...subagentResult(outcome),
        localOutput: subagent.written.ended({
          prompt: subagent.prompt,
          report: subagent.report,
        }),
      },
    });
  }

  /** Async questions do not block; the user answers with the next message. */
  private asyncQuestions(
    itemId: string,
    questions: readonly { title: string; options: string[] | null }[],
  ) {
    const requestId = `codex-async-${itemId}`;
    this.answeredByMessage.add(requestId);
    const asked = questions.map((question, index): HarnessQuestion => ({
      id: String(index),
      header: "Question",
      prompt: question.title,
      options: (question.options ?? []).map((label) => ({
        label,
        description: "",
      })),
      allowsFreeText: true,
      multiSelect: false,
      secret: false,
    }));
    this.emit({
      type: "question.requested",
      request: {
        requestId,
        answerWith: "next_message",
        questions: asked,
        toolCall: {
          id: `${itemId}:questions`,
          name: HARNESS_TOOL_NAMES.question,
          input: { questions: asked },
        },
      },
    });
  }

  private requestResolved(
    parsed: v.InferOutput<
      (typeof CODEX_NOTIFICATIONS)["serverRequest/resolved"]
    > | null,
  ) {
    if (parsed === null) {
      return;
    }
    const requestId = requestIdFor(parsed.requestId);
    const interaction = this.pending.get(requestId);
    if (interaction === undefined) {
      return;
    }
    // Withdrawn by the harness, typically because the turn is stopping.
    this.settle(requestId);
    if (interaction.type !== "approval") {
      this.emit({
        type: "tool.completed",
        toolCall: interaction.toolCall,
        result: {
          content: JSON.stringify({ status: "withdrawn" }),
          status: "failed",
        },
      });
    }
  }

  private settle(requestId: string, closed?: "withdrawn") {
    this.pending.delete(requestId);
    this.resolved.add(requestId);
    this.emit({
      type: "interaction.resolved",
      requestId,
      ...(closed === undefined ? {} : { closed }),
    });
  }

  private request(
    id: CodexRequestId,
    method: CodexServerRequestMethod,
    params: unknown,
  ) {
    if (this.lifecycle.ended) {
      // Read in one go with the turn's end, before the process moved on.
      this.refuse(id);
      return;
    }
    switch (method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
      case "mcpServer/elicitation/request":
        this.approval(id, method, params);
        return;
      case "item/permissions/requestApproval":
        this.permissions(id, params);
        return;
      case "item/tool/requestUserInput":
        this.blockingQuestion(id, params);
        return;
      case "item/tool/call":
      case "applyPatchApproval":
      case "execCommandApproval":
        this.client?.respond(id, CODEX_SERVER_REQUESTS[method].response);
        return;
      case "account/chatgptAuthTokens/refresh":
      case "attestation/generate":
        this.client?.respondError(
          id,
          METHOD_NOT_FOUND,
          `Stella does not answer ${method}.`,
        );
        return;
      default:
        method satisfies never;
        panic("Unhandled Codex server request");
    }
  }

  private approval(
    id: CodexRequestId,
    method:
      | "item/commandExecution/requestApproval"
      | "item/fileChange/requestApproval"
      | "mcpServer/elicitation/request",
    params: unknown,
  ) {
    const read = this.readApproval(id, method, params);
    if (read === null) {
      return;
    }
    const { kind, asked, reason } = read;
    const requestId = requestIdFor(id);
    if (asked === null || !canShowAll(asked, this.workspaceDir)) {
      this.client?.respond(id, approvalReply(kind, "decline"));
      this.emit({ type: "notice", notice: { kind: "approval_not_shown" } });
      return;
    }
    this.pending.set(requestId, {
      type: "approval",
      jsonRpcId: id,
      kind,
      about: askedAbout(asked.current),
    });
    this.emit({
      type: "approval.requested",
      request: {
        requestId,
        kind,
        toolCall: stepOfSubagent(
          asked.toolCall,
          this.toolCalls.get(asked.toolCall.id)?.parentCallId ?? null,
        ),
        toolNamedBy: "harness",
        paths: asked.paths,
        fields: asked.fields,
        grants: asked.grants,
        lasting: asked.lasting,
        reason,
        options: approvalOptions(kind),
      },
    });
  }

  /**
   * Each kind is read by its own shape: an absent field drops out of what was
   * read, so the fields cannot say which kind it is.
   */
  private readApproval(
    id: CodexRequestId,
    method: Parameters<CodexTurnSession["approval"]>[1],
    params: unknown,
  ): ReadApproval | null {
    switch (method) {
      case "item/commandExecution/requestApproval":
        return this.commandApproval(method, params);
      case "item/fileChange/requestApproval":
        return this.fileChangeApproval(method, params);
      case "mcpServer/elicitation/request": {
        const { params: schema, response } = CODEX_SERVER_REQUESTS[method];
        const parsed = v.safeParse(schema, params);
        if (parsed.success && parsed.output.serverName === this.stellaServer) {
          return this.stellaToolApproval(parsed.output);
        }
        // A server's own elicitation: stella answers none.
        this.client?.respond(id, response);
        return null;
      }
      default:
        method satisfies never;
        return panic("Unhandled Codex approval request");
    }
  }

  /**
   * A stella tool that is not read-only, on the turn's own thread or a
   * subagent's: the call Codex announced, and no call when it names none.
   */
  private stellaToolApproval({
    threadId,
    message,
    _meta: { tool_name: toolName, tool_params: toolParams },
  }: CodexMcpToolApproval): ReadApproval {
    const parentCallId = this.subagents.get(threadId)?.step.id;
    const known = parentCallId !== undefined || threadId === this.threadId;
    const toolCall = [...this.stellaCalls]
      .filter(([, tool]) =>
        toolName === undefined
          ? message.includes(`"${tool}"`)
          : toolName === tool,
      )
      .flatMap(([itemId]) => this.toolCalls.get(itemId) ?? [])
      .find(
        (call) =>
          known &&
          call.parentCallId === parentCallId &&
          Bun.deepEquals(call.input, toolParams ?? {}, true),
      );
    if (toolCall === undefined) {
      return { kind: "mcp_tool", asked: null, reason: null };
    }
    // Taken, so no other request names it.
    this.stellaCalls.delete(toolCall.id);
    return {
      kind: "mcp_tool",
      asked: {
        toolCall,
        paths: [],
        fields: unshownFields({
          toolCall,
          given: toolCall.input,
          paths: [],
          workspaceDir: this.workspaceDir,
        }),
        grants: [],
        lasting: null,
        current: () => this.toolCalls.get(toolCall.id)?.input,
      },
      reason: null,
    };
  }

  /** The command an approval runs, which may be one part of its step's. */
  private commandApproval(
    method: "item/commandExecution/requestApproval",
    params: unknown,
  ): ReadApproval | null {
    const asked = this.parse(
      CODEX_SERVER_REQUESTS[method].params,
      params,
      method,
    );
    if (asked === null) {
      return null;
    }
    const held = this.toolCalls.get(asked.itemId);
    const cwd = asked.cwd ?? this.workspaceDir;
    const network = asked.networkApprovalContext;
    const command =
      network === null || network === undefined
        ? asked.command
        : `network-access ${network.protocol}://${network.host}`;
    const paths = () =>
      touchedPaths(
        [
          // The run's own folder goes without saying.
          ...(followedPath(cwd) === followedPath(this.workspaceDir)
            ? []
            : [cwd]),
          ...(asked.commandActions ?? []).flatMap(
            (action) => action.path ?? [],
          ),
        ],
        cwd,
      );
    // A request that names no command asks about its step's.
    const named = command !== null && command !== undefined;
    const toolCall = named ? commandCall(asked.itemId, command) : held;
    return {
      kind: "command",
      asked:
        toolCall === undefined
          ? null
          : {
              toolCall,
              paths: paths(),
              fields: unreadFields(params, asked),
              grants: [],
              lasting: CODEX_REMEMBERS,
              current: () => [
                named ? null : this.toolCalls.get(asked.itemId)?.input,
                paths(),
              ],
            },
      reason: asked.reason ?? null,
    };
  }

  /**
   * The files a change writes as Codex last listed them, and the folder it
   * asks to open; no call for a change whose files it never named.
   */
  private fileChangeApproval(
    method: "item/fileChange/requestApproval",
    params: unknown,
  ): ReadApproval | null {
    const parsed = this.parse(
      CODEX_SERVER_REQUESTS[method].params,
      params,
      method,
    );
    if (parsed === null) {
      return null;
    }
    const { grantRoot, itemId } = parsed;
    const reason = parsed.reason ?? null;
    const item = this.fileChanges.get(itemId);
    if (item === undefined || item.changes.length === 0) {
      return { kind: "file_change", asked: null, reason };
    }
    // Codex opens the folder with any approval of the change.
    const grants = () =>
      touchedPaths(
        typeof grantRoot === "string" ? [grantRoot] : [],
        this.workspaceDir,
      ).map((folder) => ({ type: "folder", by: "approve", folder }) as const);
    return {
      kind: "file_change",
      asked: {
        toolCall: toolCallForItem(item, this.stellaServer),
        paths: changedPaths(item, this.workspaceDir),
        fields: [
          ...changeFields({
            changes: givenChanges(item),
            given: undefined,
            cwd: this.workspaceDir,
            workspaceDir: this.workspaceDir,
          }),
          ...unreadFields(params, parsed),
        ],
        grants: grants(),
        lasting: CODEX_REMEMBERS,
        current: () => {
          const now = this.fileChanges.get(itemId);
          return [
            now?.changes,
            now === undefined ? [] : changedPaths(now, this.workspaceDir),
            grants(),
          ];
        },
      },
      reason,
    };
  }

  private permissions(id: CodexRequestId, params: unknown) {
    const method = "item/permissions/requestApproval";
    const parsed = this.parse(
      CODEX_SERVER_REQUESTS[method].params,
      params,
      method,
    );
    if (parsed === null) {
      return;
    }
    // The grant echoes what was asked for, without the absent parts.
    const requested = Object.fromEntries(
      Object.entries(parsed.permissions).filter(
        ([, value]) => value !== null && value !== undefined,
      ),
    );
    const requestId = requestIdFor(id);
    const toolCall = {
      id: `${parsed.itemId}:permissions`,
      name: HARNESS_TOOL_NAMES.permissions,
      input: requested,
    };
    const currentPaths = () =>
      permissionPaths(
        parsed.permissions.fileSystem,
        parsed.cwd ?? this.workspaceDir,
      );
    const paths = currentPaths();
    const fields = unreadFields(params, parsed);
    if (
      paths === null ||
      !canShowAll(
        { toolCall, paths, fields, grants: [], lasting: null },
        this.workspaceDir,
      )
    ) {
      this.client?.respond(id, { permissions: {}, scope: "turn" });
      this.emit({ type: "notice", notice: { kind: "approval_not_shown" } });
      return;
    }
    this.pending.set(requestId, {
      type: "permissions",
      jsonRpcId: id,
      toolCall,
      requested,
      about: askedAbout(currentPaths),
    });
    this.emit({
      type: "approval.requested",
      request: {
        requestId,
        kind: "tool",
        toolCall,
        toolNamedBy: "harness",
        paths,
        fields,
        grants: [],
        lasting: null,
        reason: parsed.reason ?? null,
        options: PERMISSION_OPTIONS,
      },
    });
  }

  private blockingQuestion(id: CodexRequestId, params: unknown) {
    const method = "item/tool/requestUserInput";
    const parsed = this.parse(
      CODEX_SERVER_REQUESTS[method].params,
      params,
      method,
    );
    if (parsed === null) {
      return;
    }
    // A question the chat could not carry or answer back ends the turn
    // instead of pausing it on a question nobody can answer.
    const questions = this.parse(
      chatLocalRunQuestionsSchema,
      questionsFromParams(parsed.questions),
      method,
    );
    if (questions === null) {
      return;
    }
    const requestId = requestIdFor(id);
    const toolCall = {
      id: parsed.itemId,
      name: HARNESS_TOOL_NAMES.question,
      input: { questions },
    };
    this.pending.set(requestId, {
      type: "question",
      jsonRpcId: id,
      toolCall,
      questions,
    });
    this.emit({
      type: "question.requested",
      request: { requestId, answerWith: "response", questions, toolCall },
    });
  }

  private respond(
    response: HarnessInteractionResponse,
  ): Result<void, HarnessRespondError> {
    const { requestId } = response;
    if (this.answeredByMessage.has(requestId)) {
      return respondError(
        "answer_with_message",
        "This question is answered by the next user message.",
      );
    }
    if (this.resolved.has(requestId)) {
      return respondError(
        "already_resolved",
        "This request was already resolved.",
      );
    }
    const interaction = this.pending.get(requestId);
    if (interaction === undefined) {
      return respondError("unknown_request", "No pending request has this id.");
    }
    const client = this.client;
    if (this.lifecycle.ended || client === null) {
      return respondError("turn_ended", "The turn has already ended.");
    }
    const changed =
      interaction.type !== "question" &&
      response.type === "approval" &&
      response.decision !== "deny" &&
      !isStillAsked(interaction.about);
    const result = interactionResult(
      interaction,
      changed ? { type: "approval", requestId, decision: "deny" } : response,
    );
    if (Result.isError(result)) {
      return respondError("invalid_response", result.error);
    }
    client.respond(interaction.jsonRpcId, result.value.reply);
    if (changed) {
      this.emit({ type: "notice", notice: { kind: "approval_changed" } });
    }
    this.settle(requestId, changed ? "withdrawn" : undefined);
    if (interaction.type !== "approval") {
      this.emit({
        type: "tool.completed",
        toolCall: interaction.toolCall,
        result: {
          content: result.value.shown,
          status: "succeeded",
        },
      });
    }
    return Result.ok();
  }

  private async interrupt() {
    if (this.failing !== null) {
      // The turn already failed; only its reset time was outstanding.
      this.emit({ type: "turn.failed", failure: this.failing });
      return;
    }
    await this.lifecycle.interrupt(async (client) => {
      await settlesWithin(this.started.promise, this.lifecycle.gracePeriodMs);
      if (this.turnId === null) {
        // Between a capacity failure and its continuation no turn is running:
        // nothing to ask, so the turn ends as interrupted at once.
        return false;
      }
      return this.requestInterrupt(client, this.turnId);
    });
  }

  /**
   * Ask Codex to stop the turn. Right after a turn starts, Codex can answer
   * that no turn is active until it registers the turn, or name another turn
   * it now runs in this process; both are asked again, a few times, while
   * this turn is still the session's own. Whether Codex took the request.
   */
  private async requestInterrupt(
    client: AppServerClient,
    ownTurnId: string,
  ): Promise<boolean> {
    let turnId = ownTurnId;
    for (const delayMs of [...INTERRUPT_RETRY_DELAYS_MS, null]) {
      const requested = await client.request("turn/interrupt", {
        threadId: this.threadId,
        turnId,
      });
      if (Result.isOk(requested)) {
        return true;
      }
      if (delayMs === null || requested.error.reason !== "rejected") {
        return false;
      }
      const next = interruptRetryTarget(requested.error.message, turnId);
      if (next === null) {
        return false;
      }
      await Bun.sleep(delayMs);
      if (this.lifecycle.ended) {
        // The turn ended meanwhile: nothing is left to stop.
        return true;
      }
      if (this.turnId !== ownTurnId) {
        return false;
      }
      turnId = next;
    }
    return false;
  }
}
