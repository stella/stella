import { panic, Result, TaggedError } from "better-result";
import path from "node:path";
import * as v from "valibot";

import type { ChatAgentPermissionSubject } from "@stll/api-contract/chat-agent-permission-subject";
import type { ChatLocalRunNoticeCapability } from "@stll/api-contract/chat-local-run-notice";
import { localRunQuestionResultContent } from "@stll/api-contract/chat-local-run-question";
import { CHAT_LOCAL_RUN_TOOL_LIMITS } from "@stll/api-contract/chat-local-run-tool";
import {
  chatLocalRunAnswersRefusal,
  chatLocalRunQuestionsSchema,
} from "@stll/api-contract/chat-run-target";
import { requestedNetworkHost } from "@stll/skills/network-hosts";
import { Temporal } from "@stll/time";

import type {
  HarnessInteractionResponse,
  HarnessRespondError,
  HarnessSteerInput,
  HarnessTurn,
} from "../adapter";
import { changeFields, unshownFields } from "../approval-fields";
import {
  type ApprovalGrant,
  type AskedAbout,
  askedAbout,
  canShowAll,
  inputPaths,
  isStillAsked,
  isThere,
  touchedPath,
  touchedPaths,
} from "../approval-paths";
import {
  type HarnessApprovalOption,
  type HarnessApprovalRequest,
  type HarnessBoundary,
  harnessBoundary,
  harnessContextUsage,
  type HarnessContinuation,
  type HarnessEvent,
  type HarnessQuestion,
  type HarnessSessionId,
  type HarnessToolCall,
  type HarnessToolResult,
  type HarnessUsage,
} from "../events";
import { SubagentConversation } from "../step-output";
import { stepOfSubagent, unsupportedItem } from "../tool-parts";
import {
  type Detached,
  type HarnessTurnBackground,
  HarnessTurnLifecycle,
  respondError,
  settlesWithin,
} from "../turn-lifecycle";
import type { ClaudeCliClient, ClaudeCliHandlers } from "./cli-client";
import {
  blockingReset,
  classifyResultFailure,
  signInEndingNotice,
} from "./errors";
import {
  approvalKindForTool,
  ASK_USER_QUESTION_TOOL,
  claudeMessageHandling,
  claudeSystemHandling,
  EXIT_PLAN_MODE_TOOL,
  givenChange,
  resultText,
  startsSubagent,
  subagentPromptOf,
  subagentReport,
  toolCallForUse,
  toolResultFor,
  WEB_SEARCH_TOOL,
} from "./items";
import {
  ApiRetryMessageSchema,
  AskUserQuestionInputSchema,
  AssistantMessageSchema,
  CanUseToolRequestSchema,
  CLAUDE_AUTONOMOUS_ORIGINS,
  CLAUDE_CONTROL_REQUESTS,
  CLAUDE_DROPPED_COMMAND_STATES,
  CLAUDE_STEER_PRIORITY,
  CLAUDE_STOPPED_TOOL_KINDS,
  type ClaudeControlRequestSubtype,
  type ClaudeResultMessage,
  type ClaudeToolResult,
  type ClaudeToolUse,
  CommandLifecycleSchema,
  ContentBlockSchema,
  InitMessageSchema,
  inlinePluginName,
  isClaudeContentBlockType,
  isClaudeControlRequestSubtype,
  isClaudeMessageType,
  isClaudeSystemSubtype,
  ModelRefusalFallbackSchema,
  permissionModeConfirmed,
  RateLimitEventSchema,
  ResultMessageSchema,
  STREAM_EVENTS,
  StreamEventMessageSchema,
  SystemMessageSchema,
  ToolResultBlockSchema,
  UserMessageSchema,
} from "./protocol";
import { SKILL_PLUGIN_NAME } from "./skill-plugin";

/**
 * One Claude Code turn: routes the CLI's stream-json messages and control
 * requests into harness events, and carries answers back over the live
 * control channel. The process hosts exactly this turn and is shut down when
 * it ends.
 *
 * Protocol traps handled here, adapted from t3code (MIT,
 * `ClaudeAdapterV2.ts`): the CLI writes one assistant message per completed
 * content block, so streamed text deltas are paired with the block they
 * belong to by message id and order; a question is the `AskUserQuestion`
 * tool's permission prompt, answered by allowing the call with the answers
 * in its input; a proposed plan is the `ExitPlanMode` tool's permission
 * prompt, whose input the CLI fills with the plan; a subagent's messages
 * carry the tool call that started it, and of them only its tool calls are
 * this turn's output, as steps of that call.
 */

/** Native permission replies, as the runner protocol's decisions. */
const CLAUDE_APPROVAL_OPTIONS = [
  { id: "allow", decision: "approve" },
  { id: "allowForSession", decision: "approve_for_session" },
  { id: "deny", decision: "deny" },
] as const satisfies readonly HarnessApprovalOption[];

/** Without suggested rules there is nothing to remember for the session. */
const ONE_OFF_OPTIONS = CLAUDE_APPROVAL_OPTIONS.filter(
  ({ decision }) => decision !== "approve_for_session",
);

/** What the model reads when the user denies a tool call. */
const DENIED_MESSAGE = "The user denied this action.";
/** Chat shows a proposed plan up to this length; a longer one is never put
 *  to the member, since approving it would approve steps they cannot see. */
const MAX_PLAN_CHARS = CHAT_LOCAL_RUN_TOOL_LIMITS.proposedPlan;
const PLAN_MISSING_MESSAGE =
  "No plan was given for the user to review: propose the plan's text.";
const PLAN_TOO_LONG_MESSAGE = `The plan is too long for the user to review: keep it under ${MAX_PLAN_CHARS} characters and propose it again.`;
const TOO_LARGE_MESSAGE =
  "This is more than the user can be shown at once: split it into smaller steps.";
/** Rules granted for the session stay in memory, never in a settings file. */
const SESSION_DESTINATION = "session";
const MAX_REASON_CHARS = 2000;
const CHANGED_MESSAGE =
  "What this names changed after the user was asked, so their approval does not cover it: ask again.";

const nonEmptyString = v.pipe(v.string(), v.nonEmpty());

/**
 * The suggestions an approval can name in full, and all it sends back: rules
 * that allow a tool, and folders to add. One of another kind, or with a field
 * not read here, is not offered; nor is `setMode`, since the permission mode
 * is the member's choice for the thread.
 */
const SessionGrantSchema = v.variant("type", [
  v.strictObject({
    type: v.literal("addRules"),
    behavior: v.literal("allow"),
    rules: v.pipe(
      v.array(
        v.strictObject({
          toolName: nonEmptyString,
          ruleContent: v.optional(v.string()),
        }),
      ),
      v.minLength(1),
    ),
    destination: v.optional(v.string()),
  }),
  v.strictObject({
    type: v.literal("addDirectories"),
    directories: v.pipe(v.array(nonEmptyString), v.minLength(1)),
    destination: v.optional(v.string()),
  }),
]);
type SessionGrant = v.InferOutput<typeof SessionGrantSchema>;

/** The suggestions of a permission request the member can be offered. */
const sessionGrants = ({
  permission_suggestions: suggestions = [],
}: v.InferOutput<typeof CanUseToolRequestSchema>): SessionGrant[] =>
  suggestions.flatMap((suggestion) => {
    const grant = v.safeParse(SessionGrantSchema, suggestion);
    return grant.success ? [grant.output] : [];
  });

/** Everything an approval for the session adds to what the run may do. */
const grantsOf = (
  suggestions: readonly SessionGrant[],
  workspaceDir: string,
): ApprovalGrant[] =>
  suggestions.flatMap((suggestion): ApprovalGrant[] => {
    switch (suggestion.type) {
      case "addRules":
        return suggestion.rules.map(({ toolName, ruleContent }) =>
          ruleContent === undefined || ruleContent === ""
            ? { type: "tool", by: "approve_for_session", name: toolName }
            : {
                type: "rule",
                by: "approve_for_session",
                name: `${toolName}(${ruleContent})`,
              },
        );
      case "addDirectories":
        return touchedPaths(suggestion.directories, workspaceDir).map(
          (folder) => ({ type: "folder", by: "approve_for_session", folder }),
        );
      default:
        suggestion satisfies never;
        return panic("Unhandled session grant");
    }
  });

/** Every path the call itself touches. */
const permissionPaths = (
  {
    input,
    blocked_path: blocked,
  }: v.InferOutput<typeof CanUseToolRequestSchema>,
  workspaceDir: string,
) =>
  touchedPaths(
    [...inputPaths(input), ...(typeof blocked === "string" ? [blocked] : [])],
    workspaceDir,
  );
const ESCAPE = "\u001B";

const requestIdFor = (controlId: string) => `claude-request-${controlId}`;

const SubagentMessageSchema = v.looseObject({
  parent_tool_use_id: v.pipe(v.string(), v.nonEmpty()),
});

/**
 * The call that started the subagent a message belongs to, read before the
 * message's own schema, or `null` for a message of the main thread.
 */
/**
 * System messages about background work: they may come from tasks an
 * earlier turn left running, so they say nothing about this turn's request.
 */
const BACKGROUND_PROGRESS: ReadonlySet<string> = new Set([
  "task_started",
  "task_updated",
  "task_progress",
  "task_notification",
  "background_tasks_changed",
]);

const SystemSubtypeSchema = v.looseObject({ subtype: v.string() });

/**
 * Whether a message shows that the turn's model request is alive: anything
 * but a transport keepalive or the progress of background work.
 */
const showsRequestProgress = (type: string, raw: unknown) => {
  if (type === "keep_alive") {
    return false;
  }
  if (type !== "system") {
    return true;
  }
  const system = v.safeParse(SystemSubtypeSchema, raw);
  return !system.success || !BACKGROUND_PROGRESS.has(system.output.subtype);
};

const subagentCallOf = (raw: unknown): string | null => {
  const parsed = v.safeParse(SubagentMessageSchema, raw);
  return parsed.success ? parsed.output.parent_tool_use_id : null;
};

type PendingInteraction =
  | {
      type: "approval";
      controlId: string;
      input: Readonly<Record<string, unknown>>;
      /** Permission rules the CLI suggests remembering, if approved. */
      suggestions: readonly SessionGrant[];
      about: AskedAbout;
      /**
       * The main thread's `ExitPlanMode` call this approval answers, else
       * `null`. A subagent's plan is its own: approving it does not take the
       * turn out of plan mode.
       */
      planToolUseId: string | null;
    }
  | {
      type: "question";
      controlId: string;
      input: Readonly<Record<string, unknown>>;
      questions: readonly HarnessQuestion[];
      /** Question id to the question text the native answer is keyed by. */
      texts: ReadonlyMap<string, string>;
      toolUseId: string;
    };

type EarlyMessage =
  | { kind: "message"; type: string; raw: unknown }
  | {
      kind: "control";
      requestId: string;
      subtype: ClaudeControlRequestSubtype;
      request: unknown;
    }
  | { kind: "cancel"; requestId: string };

type HeldToolUse = {
  use: Pick<ClaudeToolUse, "name" | "input">;
  toolCall: HarnessToolCall;
  /** The call that started the subagent this call belongs to, else `null`. */
  parentCallId: string | null;
};

/**
 * Terminal escape sequences dropped from a reason the CLI wrote for its own
 * terminal; the text is shown as plain text.
 */
const plainReason = (text: string) => {
  let plain = "";
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== ESCAPE) {
      plain += text[index];
      continue;
    }
    // `ESC [ ... final`: skip to the final byte of the sequence.
    if (text[index + 1] === "[") {
      index += 2;
      while (index < text.length && !/[@-~]/u.test(text[index] ?? "")) {
        index += 1;
      }
    }
  }
  return plain.trim().slice(0, MAX_REASON_CHARS);
};

type ClaudeMessageUsage = NonNullable<ClaudeResultMessage["usage"]>;

/** The main thread's last model request: the model and what it held. */
type LastRequest = { model: string | null; contextTokens: number };

/** The ids of the tool calls an assistant message makes. */
const toolUseIdsOf = (
  message: v.InferOutput<typeof AssistantMessageSchema>,
): string[] =>
  message.message.content.flatMap((block) =>
    block.type === "tool_use" && typeof block["id"] === "string"
      ? [block["id"]]
      : [],
  );

/** The messages written to the CLI that `result` answered, by uuid. */
const answeredBy = (result: ClaudeResultMessage): readonly string[] =>
  result.user_message_uuids ??
  (result.user_message_uuid === undefined ? [] : [result.user_message_uuid]);

/**
 * Whether the CLI started the work `result` ends on its own, a background
 * task's notification among others, with none of the turn's `written`
 * messages in it: that result is not the turn's end.
 */
const isAutonomousResult = (
  result: ClaudeResultMessage,
  written: ReadonlySet<string>,
): boolean => {
  const kind = result.origin?.kind;
  if (kind === undefined || !CLAUDE_AUTONOMOUS_ORIGINS.has(kind)) {
    return false;
  }
  return !answeredBy(result).some((uuid) => written.has(uuid));
};

/**
 * Whether `result` ends the context the turn wrote as `context`, which the
 * CLI keeps in the conversation without a model turn: it names that message
 * alone, or, from a CLI that names none, made no model request and
 * succeeded. The member's request after it is the turn.
 */
const endsContext = (result: ClaudeResultMessage, context: string): boolean => {
  const answered = answeredBy(result);
  return answered.length > 0
    ? answered.every((uuid) => uuid === context)
    : result.num_turns === 0 &&
        result.subtype === "success" &&
        !result.is_error;
};

/** Anthropic reports cache reads and writes apart from `input_tokens`. */
const inputTokensOf = (usage: ClaudeMessageUsage) =>
  usage.input_tokens +
  (usage.cache_creation_input_tokens ?? 0) +
  (usage.cache_read_input_tokens ?? 0);

/**
 * The context window of the model that made the last request. A result that
 * names one model only is that model's, whatever the request called it.
 */
const contextWindowOf = (
  result: ClaudeResultMessage,
  model: string | null,
): number | undefined => {
  const models = Object.entries(result.modelUsage ?? {});
  const named =
    model === null
      ? undefined
      : models.find(([name]) => name === model)?.[1].contextWindow;
  if (named !== undefined) {
    return named;
  }
  const [only] = models;
  return models.length === 1 ? only?.[1].contextWindow : undefined;
};

const usageOf = (
  result: ClaudeResultMessage,
  lastRequest: LastRequest | null,
): HarnessUsage | null => {
  const { usage } = result;
  if (usage === undefined) {
    return null;
  }
  return {
    inputTokens: inputTokensOf(usage),
    cachedInputTokens: usage.cache_read_input_tokens ?? 0,
    outputTokens: usage.output_tokens,
    // Thinking tokens are counted inside output tokens and not broken out.
    reasoningOutputTokens: 0,
    context:
      lastRequest === null
        ? null
        : harnessContextUsage(
            lastRequest.contextTokens,
            contextWindowOf(result, lastRequest.model),
          ),
  };
};

/**
 * A completed result held past while a steer was unread. `deciding`: the CLI
 * has not said yet whether it reads the steer; a drop of every unread steer
 * ends the turn on this result. `answering`: it read one and answers it now,
 * so only that answer's result ends the turn.
 */
type HeldResult = SuccessfulResult & {
  type: "deciding" | "answering";
};

/** What a turn's successful result leaves to end the turn with. */
type SuccessfulResult = {
  usage: HarnessUsage | null;
  /** `undefined` when the result carried no structured answer. */
  structuredOutput: unknown;
  result: string | undefined;
};

/** Two parts of one turn's usage; the context is the later part's. */
const addUsage = (
  earlier: HarnessUsage | null,
  later: HarnessUsage | null,
): HarnessUsage | null =>
  earlier === null || later === null
    ? (later ?? earlier)
    : {
        inputTokens: earlier.inputTokens + later.inputTokens,
        cachedInputTokens: earlier.cachedInputTokens + later.cachedInputTokens,
        outputTokens: earlier.outputTokens + later.outputTokens,
        reasoningOutputTokens:
          earlier.reasoningOutputTokens + later.reasoningOutputTokens,
        context: later.context ?? earlier.context,
      };

/** The `can_use_tool` reply for an answer, or why the answer does not fit. */
const interactionResult = (
  pending: PendingInteraction,
  response: HarnessInteractionResponse,
): Result<object, string> => {
  switch (pending.type) {
    case "approval":
      if (response.type !== "approval") {
        return Result.err("This request takes an approval decision.");
      }
      switch (response.decision) {
        case "approve":
          return Result.ok({ behavior: "allow", updatedInput: pending.input });
        case "approve_for_session":
          if (pending.suggestions.length === 0) {
            return Result.err("The harness does not offer this decision.");
          }
          return Result.ok({
            behavior: "allow",
            updatedInput: pending.input,
            updatedPermissions: pending.suggestions.map((suggestion) => ({
              ...suggestion,
              destination: SESSION_DESTINATION,
            })),
          });
        case "deny":
          return Result.ok({ behavior: "deny", message: DENIED_MESSAGE });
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
      const answers: [string, string][] = [];
      for (const question of pending.questions) {
        const given = response.answers[question.id] ?? [];
        if (given.length === 0) {
          // Left out, never an empty answer the member did not give.
          continue;
        }
        // Native answers are keyed by the question text; several selected
        // options are one comma-separated answer.
        answers.push([pending.texts.get(question.id) ?? "", given.join(", ")]);
      }
      return Result.ok({
        behavior: "allow",
        updatedInput: {
          ...pending.input,
          answers: Object.fromEntries(answers),
        },
      });
    }
    default:
      pending satisfies never;
      return panic("Unhandled pending interaction");
  }
};

/**
 * Neighbouring text blocks of a response: one message, as the API cuts one
 * sentence into several blocks where it cites a source. Whatever the response
 * has between two blocks parts them.
 */
type Passage = { readonly responseId: string; messageId: string };

/** A text block of a response: its passage, and what was written of it. */
type TextBlock = { readonly passage: Passage; text: string };

/** The text of one response of the model. */
type ResponseText = {
  /** The blocks streamed and not reported yet, in order. */
  readonly unreported: TextBlock[];
  /** What the next block goes on with; `null` once the response went past it. */
  passage: Passage | null;
};

/** The CLI reported other words for a text block than it had streamed. */
export class ClaudeTextRestated extends TaggedError("ClaudeTextRestated")<{
  message: string;
}> {}

type ClaudeCodeTurnSessionOptions = {
  /** The run's folder, which the CLI works in. */
  workspaceDir: string;
  gracePeriodMs: number;
  detached: Detached;
  /** The server name the turn registered the stella MCP binding under. */
  stellaServer: string;
  /**
   * The hosts a sandboxed command may reach without the member being asked:
   * those the turn's skills declare. The CLI's sandbox routes commands
   * through a proxy that asks about every new host; a host not here is asked
   * about like any other action.
   */
  sandboxNetworkHosts: ReadonlySet<string>;
  /**
   * The organization's network for the turn. `limited`: the sandbox itself
   * refuses every host it does not allow, and a request to reach one anyway
   * is refused here, never put to the member, who cannot lift the limit.
   * `ask`: every request to reach a host is put to the member, once, with no
   * rule to remember; so is every command, which may name hosts.
   */
  network: ClaudeTurnNetwork;
  /**
   * The `--plugin-dir` the member's skills reach the CLI through, or `null`
   * for a turn without skills.
   */
  skillPluginDir: string | null;
  /**
   * The CLI mode a turn started in plan mode switches to once the member
   * approves its plan; `null` for a turn at any other level, where an
   * approved plan returns the CLI to the mode it planned from.
   */
  approvedPlanMode: string | null;
  /**
   * What an approval of the CLI's own web search may be stored as
   * (`webSearchStandingPermission`); `null` where none would hold.
   */
  webSearchStanding?: ChatAgentPermissionSubject | null;
  /** The process's background work at the turn's end. */
  background: HarnessTurnBackground<ClaudeCliClient>;
  /**
   * A completion's turn: the CLI answers through its structured output
   * tool, so a successful result's `structured_output` is the turn's final
   * message, sent as its text. Absent for a chat turn.
   */
  structuredAnswer?: boolean;
};

/** How the organization's network policy reaches the turn. */
export type ClaudeTurnNetwork = "open" | "limited" | "ask";

/**
 * The tool whose calls may name hosts for the sandbox to let through
 * (`allowed_domains`); under an `ask` network each call is asked about once,
 * with no rule to remember.
 */
const BASH_TOOL = "Bash";

/** The input field a command names hosts for the sandbox in. */
const COMMAND_HOSTS_FIELD = "allowed_domains";

/**
 * An approval's reason, naming the hosts a command asks the sandbox to let
 * through, so the member approves them with the command.
 */
const withNamedHosts = (
  reason: string | null,
  input: Readonly<Record<string, unknown>>,
) => {
  const named = input[COMMAND_HOSTS_FIELD];
  const hosts = Array.isArray(named)
    ? named.filter((host): host is string => typeof host === "string")
    : [];
  if (hosts.length === 0) {
    return reason;
  }
  const line = `It would also reach: ${hosts.join(", ")}.`;
  return reason === null ? line : `${reason} ${line}`;
};

/** The message id a completion's structured answer is sent under. */
const STRUCTURED_ANSWER_MESSAGE_ID = "structured-output";

/**
 * The tool name the CLI asks with when a sandboxed command reaches a host its
 * sandbox has not allowed yet. Not a model tool: no tool call carries it.
 */
const SANDBOX_NETWORK_TOOL = "SandboxNetworkAccess";

/** What the agent reads when a host outside the organization's limit is refused. */
const NETWORK_LIMITED_MESSAGE =
  "The organization does not let commands reach this host. Continue without it.";

export class ClaudeCodeTurnSession {
  private began = false;
  /** The session the turn's messages are written to, once it is open. */
  private sessionId: HarnessSessionId | null = null;
  /** Steering messages written and not echoed yet: uuid to input id. */
  private readonly steering = new Map<string, string>();
  /** Every message the turn wrote to the CLI, its prompt and steers, by uuid. */
  private readonly written = new Set<string>();
  /**
   * The context stella wrote ahead of the prompt, by uuid, until the result
   * the CLI ends it with arrives; that result is not the turn's.
   */
  private context: string | null = null;
  /**
   * The calls of each assistant message by its transcript entry, for the
   * CLI to take back by that entry.
   */
  private readonly callsOfEntry = new Map<string, readonly string[]>();
  /**
   * A completed result that arrived while the CLI still held a steer: the
   * usage so far, kept until the CLI reads the steer (the turn answers it)
   * or drops it (the turn ends here).
   */
  private held: HeldResult | null = null;
  private heldTimer: ReturnType<typeof setTimeout> | null = null;
  private assistantError: string | null = null;
  /**
   * The transcript entry of the main thread's last assistant message: where
   * the turn ends in its session once it completes. Subagents write to side
   * chains, which never count.
   */
  private lastAssistantEntry: HarnessBoundary | null = null;
  /** The main thread's last model request, for the context it held. */
  private lastRequest: LastRequest | null = null;
  private readonly rejectedResets: Temporal.Instant[] = [];
  private readonly early: EarlyMessage[] = [];
  private readonly toolUses = new Map<string, HeldToolUse>();
  /** What was answered to a question's call, as chat shows it, until the
   *  call's own result, which only words it for the model. */
  private readonly answeredQuestions = new Map<string, string>();
  /**
   * What each subagent at work has written, by the call that started it,
   * held until that call's result ends the subagent. It never leaves this
   * computer: the call's result keeps it for the member to open here.
   */
  private readonly conversations = new Map<string, SubagentConversation>();
  /** The stella tools that run without the member, by the CLI's names. */
  private unaskedTools: ReadonlySet<string> = new Set();
  private readonly pending = new Map<string, PendingInteraction>();
  private readonly resolved = new Set<string>();
  /** Approved `ExitPlanMode` calls whose result has not arrived yet. */
  private readonly approvedPlans = new Set<string>();
  /**
   * The text of each response. Responses overlap: one may still be reported
   * while the next is being written.
   */
  private readonly responseTexts = new Map<string, ResponseText>();
  /** The streamed response's text blocks by content block index. */
  private readonly streamBlocks = new Map<number, TextBlock>();
  private streamMessageId: string | null = null;
  /** The passage written last; an open message is of this one. */
  private lastPassage: Passage | null = null;
  private textMessages = 0;
  private reasoningBlocks = 0;
  private unsupportedItems = 0;
  /** The member's skills were reported as not loaded. */
  private skillsUnavailable = false;
  /** The sign-in's end was told this turn; it is said once. */
  private signInEndingTold = false;

  private readonly lifecycle: HarnessTurnLifecycle<ClaudeCliClient>;
  private readonly workspaceDir: string;
  private readonly stellaServer: string;
  private readonly sandboxNetworkHosts: ReadonlySet<string>;
  private readonly network: ClaudeTurnNetwork;
  private readonly skillPluginDir: string | null;
  private readonly approvedPlanMode: string | null;
  private readonly webSearchStanding: ChatAgentPermissionSubject | null;
  private readonly structuredAnswer: boolean;
  private readonly detached: Detached;

  constructor({
    workspaceDir,
    gracePeriodMs,
    detached,
    stellaServer,
    sandboxNetworkHosts,
    network,
    skillPluginDir,
    approvedPlanMode,
    webSearchStanding = null,
    background,
    structuredAnswer = false,
  }: ClaudeCodeTurnSessionOptions) {
    this.lifecycle = new HarnessTurnLifecycle({
      gracePeriodMs,
      detached,
      name: "claude-turn",
      background,
    });
    this.workspaceDir = workspaceDir;
    this.stellaServer = stellaServer;
    this.sandboxNetworkHosts = sandboxNetworkHosts;
    this.network = network;
    this.skillPluginDir = skillPluginDir;
    this.approvedPlanMode = approvedPlanMode;
    this.webSearchStanding = webSearchStanding;
    this.structuredAnswer = structuredAnswer;
    this.detached = detached;
  }

  /** Handlers for the process; messages before `begin` are held. */
  readonly handlers: ClaudeCliHandlers = {
    message: (type, raw) => {
      if (!this.began) {
        this.early.push({ kind: "message", type, raw });
        return;
      }
      this.message(type, raw);
    },
    controlRequest: (requestId, subtype, request) => {
      if (!isClaudeControlRequestSubtype(subtype)) {
        this.client?.respondError(
          requestId,
          `Stella does not answer ${subtype}.`,
        );
        return;
      }
      if (!this.began) {
        this.early.push({ kind: "control", requestId, subtype, request });
        return;
      }
      this.controlRequest(requestId, subtype, request);
    },
    controlCancel: (requestId) => {
      if (!this.began) {
        this.early.push({ kind: "cancel", requestId });
        return;
      }
      this.controlCancel(requestId);
    },
    violation: (message) => {
      this.violation(message);
    },
    exit: (exit) => {
      this.lifecycle.exited(exit);
    },
  };

  attach(client: ClaudeCliClient) {
    this.lifecycle.attach(client);
  }

  private get client(): ClaudeCliClient | null {
    return this.lifecycle.client;
  }

  /** The turn's prompt went to the CLI as the message `uuid`. */
  promptWritten(uuid: string) {
    this.written.add(uuid);
  }

  /**
   * Context for the prompt went to the CLI as the message `uuid`, ahead of
   * the prompt, to be kept without a model turn of its own.
   */
  contextWritten(uuid: string) {
    this.context = uuid;
  }

  /**
   * The session is open: announce it, and what the turn was offered and
   * goes without, then release held messages.
   */
  begin(options: {
    sessionId: HarnessSessionId;
    continuation: HarnessContinuation;
    unavailable: readonly ChatLocalRunNoticeCapability[];
    /** The stella tools the turn answers for, by their own names. */
    unaskedStellaTools: ReadonlySet<string>;
  }) {
    const prefix = this.stellaToolPrefix;
    this.unaskedTools = new Set(
      [...options.unaskedStellaTools].map((tool) => `${prefix}${tool}`),
    );
    this.emit({
      type: "session.started",
      sessionId: options.sessionId,
      continuation: options.continuation,
    });
    for (const capability of options.unavailable) {
      this.emit({
        type: "notice",
        notice: { kind: "capability_unavailable", capability },
      });
    }
    this.sessionId = options.sessionId;
    this.began = true;
    for (const message of this.early.splice(0)) {
      switch (message.kind) {
        case "message":
          this.message(message.type, message.raw);
          break;
        case "control":
          this.controlRequest(
            message.requestId,
            message.subtype,
            message.request,
          );
          break;
        case "cancel":
          this.controlCancel(message.requestId);
          break;
        default:
          message satisfies never;
          panic("Unhandled held Claude message");
      }
    }
  }

  /** The turn has emitted its terminal event. */
  get ended(): boolean {
    return this.lifecycle.ended;
  }

  /** The turn never started; nothing more is emitted. */
  abandon() {
    this.lifecycle.abandon();
  }

  turn(): HarnessTurn {
    return this.lifecycle.turn({
      respond: (response) => this.respond(response),
      steer: (input) => {
        this.steer(input);
      },
      interrupt: async () => this.interrupt(),
    });
  }

  /**
   * Write the message to the CLI while the turn runs, at
   * `CLAUDE_STEER_PRIORITY`. The CLI joins it to the turn at its next step,
   * echoing it back with its uuid then; a turn whose result arrives first
   * never took it, and the lifecycle settles it `rejected` with that result.
   */
  private steer({ inputId, text }: HarnessSteerInput) {
    const client = this.client;
    if (client === null || this.sessionId === null) {
      this.lifecycle.settleInput(inputId, "rejected");
      return;
    }
    const uuid = crypto.randomUUID();
    this.steering.set(uuid, inputId);
    this.written.add(uuid);
    client.sendUser({
      content: text,
      sessionId: this.sessionId,
      uuid,
      priority: CLAUDE_STEER_PRIORITY,
      author: "member",
    });
  }

  private emit(event: HarnessEvent) {
    this.lifecycle.emit(event);
  }

  private violation(message: string) {
    this.lifecycle.violation(message);
  }

  private parse<TSchema extends v.GenericSchema>(
    schema: TSchema,
    raw: unknown,
    what: string,
  ): v.InferOutput<TSchema> | null {
    const parsed = v.safeParse(schema, raw);
    if (!parsed.success) {
      this.violation(`The harness sent a malformed ${what}.`);
      return null;
    }
    return parsed.output;
  }

  /**
   * Something the pinned protocol does not define, shown as a failed
   * activity so the turn visibly did something Stella skipped.
   */
  private unsupported(kind: string, parentCallId: string | null = null) {
    this.unsupportedItems += 1;
    const { toolCall, result } = unsupportedItem(
      `claude-unsupported-${String(this.unsupportedItems)}`,
      kind,
    );
    this.emit({
      type: "tool.completed",
      toolCall: stepOfSubagent(toolCall, parentCallId),
      result,
    });
  }

  private message(type: string, raw: unknown) {
    if (showsRequestProgress(type, raw)) {
      this.lifecycle.heard();
    }
    if (!isClaudeMessageType(type)) {
      this.unsupported(type);
      return;
    }
    const handling = claudeMessageHandling(type);
    const parentCallId = subagentCallOf(raw);
    if (
      parentCallId !== null &&
      (handling === "assistant" || handling === "user" || handling === "stream")
    ) {
      this.subagentMessage(handling, raw, parentCallId);
      return;
    }
    switch (handling) {
      case "assistant":
        this.assistant(
          this.parse(AssistantMessageSchema, raw, "assistant message"),
        );
        return;
      case "user":
        this.user(this.parse(UserMessageSchema, raw, "user message"));
        return;
      case "result":
        this.result(this.parse(ResultMessageSchema, raw, "result"));
        return;
      case "system":
        this.system(raw);
        return;
      case "stream":
        this.stream(this.parse(StreamEventMessageSchema, raw, "stream event"));
        return;
      case "command": {
        const parsed = v.safeParse(CommandLifecycleSchema, raw);
        if (parsed.success) {
          this.commandLifecycle(parsed.output);
        }
        return;
      }
      case "rate_limit": {
        const parsed = this.parse(RateLimitEventSchema, raw, "rate limit");
        const reset =
          parsed === null ? null : blockingReset(parsed.rate_limit_info);
        if (reset !== null) {
          this.rejectedResets.push(reset);
        }
        return;
      }
      case "ignore":
        return;
      default:
        handling satisfies never;
        panic("Unhandled Claude message handling");
    }
  }

  private system(raw: unknown) {
    const parsed = this.parse(SystemMessageSchema, raw, "system message");
    if (parsed === null) {
      return;
    }
    if (!isClaudeSystemSubtype(parsed.subtype)) {
      this.unsupported(`system:${parsed.subtype}`);
      return;
    }
    const handling = claudeSystemHandling(parsed.subtype);
    switch (handling) {
      case "retrying": {
        const retry = this.parse(ApiRetryMessageSchema, raw, "retry notice");
        if (retry !== null) {
          this.emit({
            type: "notice",
            notice: {
              kind: "retrying",
              attempt: retry.attempt,
              maxAttempts: retry.max_retries,
            },
          });
        }
        return;
      }
      case "rerouted": {
        const fallback = this.parse(
          ModelRefusalFallbackSchema,
          raw,
          "model fallback",
        );
        if (fallback === null) {
          return;
        }
        this.retract(fallback.retracted_message_uuids ?? [], []);
        if (fallback.scope !== "local") {
          this.emit({ type: "model.rerouted", model: fallback.fallback_model });
        }
        return;
      }
      case "init":
        this.init(raw);
        return;
      case "ignore":
        return;
      default:
        handling satisfies never;
        panic("Unhandled Claude system handling");
    }
  }

  /**
   * The session's start: when the plugin that carries the member's skills
   * did not load, or loaded without its skills, the agent works without
   * them and the member is told once. A start of another shape says nothing
   * about the skills, so it never fails the turn.
   */
  private init(raw: unknown) {
    const dir = this.skillPluginDir;
    const init = v.safeParse(InitMessageSchema, raw);
    if (dir === null || this.skillsUnavailable || !init.success) {
      return;
    }
    const ownPlugin = inlinePluginName(SKILL_PLUGIN_NAME);
    const skillsFailed = init.output.plugin_errors?.some(
      (error) =>
        error.plugin === ownPlugin ||
        (error.path !== undefined &&
          path.normalize(error.path) === path.normalize(dir)),
    );
    if (skillsFailed !== true) {
      return;
    }
    this.skillsUnavailable = true;
    this.emit({
      type: "notice",
      notice: { kind: "capability_unavailable", capability: "skills" },
    });
  }

  /**
   * Raw stream events, read only for the main thread's text as it is
   * written; every other event repeats what the completed messages report.
   */
  private stream(
    parsed: v.InferOutput<typeof StreamEventMessageSchema> | null,
  ) {
    if (parsed === null) {
      return;
    }
    const { event } = parsed;
    switch (event.type) {
      case "message_start": {
        const start = this.parse(STREAM_EVENTS.message_start, event, "stream");
        if (start !== null) {
          this.streamMessageId = start.message.id;
          this.streamBlocks.clear();
          this.heardFrom(start.message.id);
        }
        return;
      }
      case "content_block_start": {
        const start = this.parse(
          STREAM_EVENTS.content_block_start,
          event,
          "stream",
        );
        const responseId = this.streamMessageId;
        if (start === null || responseId === null) {
          return;
        }
        if (start.content_block.type !== "text") {
          this.passText(responseId);
          return;
        }
        const block = this.textBlock(responseId);
        this.streamBlocks.set(start.index, block);
        this.responseText(responseId).unreported.push(block);
        return;
      }
      case "content_block_delta": {
        const delta = this.parse(
          STREAM_EVENTS.content_block_delta,
          event,
          "stream",
        );
        const block =
          delta === null ? undefined : this.streamBlocks.get(delta.index);
        if (
          delta === null ||
          block === undefined ||
          delta.delta.type !== "text_delta" ||
          delta.delta.text === undefined
        ) {
          return;
        }
        this.write(block, delta.delta.text);
        return;
      }
      case "message_stop":
        if (this.streamMessageId !== null) {
          this.passText(this.streamMessageId);
        }
        return;
      default:
        return;
    }
  }

  private responseText(responseId: string): ResponseText {
    const known = this.responseTexts.get(responseId);
    if (known !== undefined) {
      return known;
    }
    const response: ResponseText = { unreported: [], passage: null };
    this.responseTexts.set(responseId, response);
    return response;
  }

  /** A new text block of the response `responseId`. */
  private textBlock(responseId: string): TextBlock {
    const response = this.responseText(responseId);
    response.passage ??= {
      responseId,
      messageId: this.nextTextMessage(responseId),
    };
    return { passage: response.passage, text: "" };
  }

  private nextTextMessage(responseId: string) {
    this.textMessages += 1;
    return `${responseId}:text-${String(this.textMessages)}`;
  }

  /**
   * The response `responseId` went past its text. The CLI reports each block
   * whole, as a rule before the stream goes on, but it may do so later, even
   * after `message_stop`. So the response's message ends once all of its
   * streamed blocks are reported; a message of another response stays open.
   */
  private passText(responseId: string) {
    const response = this.responseText(responseId);
    response.passage = null;
    if (
      response.unreported.length === 0 &&
      this.lastPassage?.responseId === responseId
    ) {
      this.lifecycle.endMessage();
    }
  }

  /**
   * The CLI streams or reports the response `responseId`. One reported without
   * a stream never says that it is over: it is, once a new one starts. A late
   * report of an earlier response says nothing about it.
   */
  private heardFrom(responseId: string) {
    if (this.responseTexts.has(responseId)) {
      return;
    }
    this.responseText(responseId);
    const last = this.lastPassage?.responseId;
    if (last !== undefined && last !== this.streamMessageId) {
      this.passText(last);
    }
  }

  private write(block: TextBlock, delta: string) {
    if (delta === "") {
      return;
    }
    const { passage } = block;
    // Words of another response, or the member's, ended the message before
    // the passage was whole: the rest of it is a message of its own.
    if (this.lifecycle.hasEndedMessage(passage.messageId)) {
      passage.messageId = this.nextTextMessage(passage.responseId);
    }
    block.text += delta;
    this.lastPassage = passage;
    this.emit({ type: "text.delta", messageId: passage.messageId, delta });
  }

  /** Write what the stream left out of a text block: all of it, if unstreamed. */
  private completeText(responseId: string, text: string) {
    const response = this.responseText(responseId);
    const streamed = response.unreported.shift();
    const block = streamed ?? this.textBlock(responseId);
    if (text.startsWith(block.text)) {
      this.write(block, text.slice(block.text.length));
    } else {
      // The member read the streamed words, so they stay.
      this.detached(
        Promise.reject(
          new ClaudeTextRestated({
            message: "The harness restated a text with other words.",
          }),
        ),
        "claude-turn.completeText",
      );
    }
    if (streamed !== undefined && response.passage === null) {
      this.passText(responseId);
    }
  }

  private assistant(
    parsed: v.InferOutput<typeof AssistantMessageSchema> | null,
  ) {
    if (parsed === null) {
      return;
    }
    if (parsed.error !== undefined) {
      // The CLI's own text for an API failure; the result reports it typed.
      this.assistantError = parsed.error;
      return;
    }
    if (parsed.message.model === "<synthetic>") {
      // Non-error synthetic placeholder frames carry no model answer and must
      // not emit text or overwrite the turn's last real assistant entry.
      return;
    }
    this.lastAssistantEntry =
      parsed.uuid === undefined ? null : harnessBoundary(parsed.uuid);
    const { usage } = parsed.message;
    if (usage !== undefined) {
      // The next request carries this one's prompt and answer.
      this.lastRequest = {
        model: parsed.message.model ?? null,
        contextTokens: inputTokensOf(usage) + usage.output_tokens,
      };
    }
    this.retractedBy(parsed);
    const messageId = parsed.message.id;
    this.heardFrom(messageId);
    for (const raw of parsed.message.content) {
      // The stream itself says where the response it writes went past a text.
      if (raw.type !== "text" && messageId !== this.streamMessageId) {
        this.passText(messageId);
      }
      if (!isClaudeContentBlockType(raw.type)) {
        this.unsupported(raw.type);
        continue;
      }
      const block = this.parse(ContentBlockSchema, raw, "content block");
      if (block === null) {
        return;
      }
      switch (block.type) {
        case "text":
          this.completeText(messageId, block.text);
          break;
        case "thinking": {
          const text = block.thinking.trim();
          if (text !== "") {
            this.reasoningBlocks += 1;
            this.emit({
              type: "reasoning.completed",
              messageId: `${messageId}:thinking-${String(this.reasoningBlocks)}`,
              text,
            });
          }
          break;
        }
        case "tool_use":
          this.toolUse(block, null);
          break;
        case "redacted_thinking":
          // Encrypted reasoning carries no text to show.
          break;
        default:
          block satisfies never;
          panic("Unhandled Claude content block");
      }
    }
  }

  /**
   * Close the calls of the earlier responses `message` replaces, and keep
   * its own calls by its transcript entry for a later retry to replace.
   */
  private retractedBy(message: v.InferOutput<typeof AssistantMessageSchema>) {
    const own = toolUseIdsOf(message);
    this.retract(message.supersedes ?? [], own);
    if (message.uuid !== undefined && own.length > 0) {
      this.callsOfEntry.set(message.uuid, own);
    }
  }

  /**
   * The CLI took back the responses at `entries`, after a refusal or to
   * retry a response it could not read, and stopped their calls without a
   * result: those never get one, so they end here as stopped, not failed.
   * A call the replacing message makes itself (`own`) goes on.
   */
  private retract(entries: readonly string[], own: readonly string[]) {
    for (const entry of entries) {
      const calls = this.callsOfEntry.get(entry) ?? [];
      this.callsOfEntry.delete(entry);
      for (const id of calls) {
        const held = this.toolUses.get(id);
        if (
          own.includes(id) ||
          held === undefined ||
          // A plan call opens with its approval, which settles it.
          held.use.name === EXIT_PLAN_MODE_TOOL
        ) {
          continue;
        }
        this.toolUses.delete(id);
        this.conversations.delete(id);
        this.emit({
          type: "tool.completed",
          toolCall: held.toolCall,
          result: { content: "", status: "cancelled" },
        });
      }
    }
  }

  private toolUse(block: ClaudeToolUse, parentCallId: string | null) {
    const toolCall = toolCallForUse(block, this.stellaServer, parentCallId);
    this.toolUses.set(block.id, { use: block, toolCall, parentCallId });
    if (startsSubagent(block)) {
      this.conversations.set(block.id, new SubagentConversation());
    }
    // A proposed plan opens with its approval: the CLI adds the plan
    // to the call's input only when it asks about the call.
    if (block.name !== EXIT_PLAN_MODE_TOOL) {
      this.emit({ type: "tool.started", toolCall });
    }
  }

  /**
   * A subagent's message: its tool calls and their results are steps of the
   * call that started it. What it wrote is held for that call's result to
   * keep on this computer, with what it was told and the report the call
   * returns; none of it is the turn's, and what it thought is not read.
   *
   * These steps only add to what chat shows, so a message or block of a
   * subagent that does not have its shape is never a protocol violation: it
   * becomes an unsupported step of the subagent, and the turn goes on.
   */
  private subagentMessage(
    handling: "assistant" | "user" | "stream",
    raw: unknown,
    parentCallId: string,
  ) {
    switch (handling) {
      case "stream":
        // A subagent's text as it is written.
        return;
      case "assistant": {
        const parsed = this.readOfSubagent(AssistantMessageSchema, raw, {
          kind: "assistant",
          parentCallId,
        });
        if (parsed === null) {
          return;
        }
        this.retractedBy(parsed);
        for (const block of parsed.message.content) {
          if (block.type === "text") {
            // A text block that does not have its shape is left out of the
            // kept conversation; it is no step, so nothing is shown for it.
            const written = v.safeParse(ContentBlockSchema, block);
            if (written.success && written.output.type === "text") {
              this.conversations.get(parentCallId)?.add(written.output.text);
            }
            continue;
          }
          if (block.type !== "tool_use") {
            continue;
          }
          const use = this.readOfSubagent(ContentBlockSchema, block, {
            kind: block.type,
            parentCallId,
          });
          if (use?.type === "tool_use") {
            this.toolUse(use, parentCallId);
          }
        }
        return;
      }
      case "user": {
        const parsed = this.readOfSubagent(UserMessageSchema, raw, {
          kind: "user",
          parentCallId,
        });
        if (parsed !== null) {
          this.user(parsed, parentCallId);
        }
        return;
      }
      default:
        handling satisfies never;
        panic("Unhandled Claude subagent message");
    }
  }

  /**
   * What a subagent sent, or `null` when it does not have `schema`'s shape,
   * which is then shown as an unsupported step of the subagent.
   */
  private readOfSubagent<TSchema extends v.GenericSchema>(
    schema: TSchema,
    raw: unknown,
    { kind, parentCallId }: { kind: string; parentCallId: string },
  ): v.InferOutput<TSchema> | null {
    const parsed = v.safeParse(schema, raw);
    if (parsed.success) {
      return parsed.output;
    }
    this.unsupported(kind, parentCallId);
    return null;
  }

  /**
   * A message's tool results. `parentCallId` is the call that started the
   * subagent whose message this is, or `null` on the main thread.
   */
  private user(
    parsed: v.InferOutput<typeof UserMessageSchema> | null,
    parentCallId: string | null = null,
  ) {
    if (parsed?.isReplay === true) {
      // The echo of a message written to stdin: a steer the turn took now,
      // or the turn's own prompt. Neither is output.
      if (parsed.uuid !== undefined) {
        this.steerRead(parsed.uuid);
      }
      return;
    }
    if (parsed === null || typeof parsed.message.content === "string") {
      return;
    }
    // Text blocks here are the CLI's own notes to the model, or the prompt a
    // subagent was started with; only tool results are output.
    for (const raw of parsed.message.content) {
      if (raw.type !== "tool_result") {
        continue;
      }
      const block =
        parentCallId === null
          ? this.parse(ToolResultBlockSchema, raw, "tool result")
          : this.readOfSubagent(ToolResultBlockSchema, raw, {
              kind: raw.type,
              parentCallId,
            });
      if (block === null) {
        if (parentCallId === null) {
          return;
        }
        continue;
      }
      const held = this.toolUses.get(block.tool_use_id);
      const notRun = parsed.tool_result_meta?.find(
        ({ id }) => id === block.tool_use_id,
      )?.non_execution_kind;
      // A call the stop cut off never ran: not a failure, and not done.
      const stopped =
        notRun !== undefined &&
        notRun !== null &&
        CLAUDE_STOPPED_TOOL_KINDS.has(notRun);
      // A result always follows its call on its own thread, once: the call
      // is released with it.
      if (held !== undefined) {
        this.toolUses.delete(block.tool_use_id);
        const reported = this.withConversation(
          block,
          held,
          toolResultFor(held.use, block),
        );
        const answered = this.answeredQuestions.get(block.tool_use_id);
        this.answeredQuestions.delete(block.tool_use_id);
        const result =
          answered === undefined || block.is_error === true
            ? reported
            : { ...reported, content: answered };
        this.emit({
          type: "tool.completed",
          toolCall: held.toolCall,
          result: stopped ? { ...result, status: "cancelled" } : result,
        });
      }
      // Only a plan call that ran leaves plan mode.
      if (this.approvedPlans.delete(block.tool_use_id)) {
        this.leavePlanMode(block.is_error === true || stopped);
      }
    }
  }

  /**
   * `result` with the conversation of the subagent `held` started, for the
   * sidecar to keep on this computer: what it was told, what it wrote, and
   * the report this result returns. Any other call's result is unchanged.
   */
  private withConversation(
    block: ClaudeToolResult,
    held: HeldToolUse,
    result: HarnessToolResult,
  ): HarnessToolResult {
    const conversation = this.conversations.get(block.tool_use_id);
    if (conversation === undefined) {
      return result;
    }
    this.conversations.delete(block.tool_use_id);
    return {
      ...result,
      localOutput: conversation.ended({
        prompt: subagentPromptOf(held.use),
        report: subagentReport(resultText(block)),
      }),
    };
  }

  /** The CLI read the steer `uuid` into the conversation. */
  private steerRead(uuid: string) {
    const inputId = this.steering.get(uuid);
    if (inputId === undefined) {
      return;
    }
    this.steering.delete(uuid);
    // The member's words stand below all that was written, whoever wrote it.
    this.lifecycle.endMessage();
    this.lifecycle.settleInput(inputId, "accepted");
    // Read after the result it was held past: the CLI answers it now, and
    // that answer's result ends the turn.
    this.stopHolding();
    if (this.held !== null) {
      this.held = { ...this.held, type: "answering" };
    }
  }

  private commandLifecycle({
    command_uuid: uuid,
    state,
  }: v.InferOutput<typeof CommandLifecycleSchema>) {
    if (state === "started") {
      this.steerRead(uuid);
      return;
    }
    const inputId = this.steering.get(uuid);
    if (inputId === undefined || !CLAUDE_DROPPED_COMMAND_STATES.has(state)) {
      return;
    }
    this.steering.delete(uuid);
    this.lifecycle.settleInput(inputId, "rejected");
    if (this.held?.type === "deciding" && this.steering.size === 0) {
      this.completeHeld();
    }
  }

  private stopHolding() {
    if (this.heldTimer !== null) {
      clearTimeout(this.heldTimer);
      this.heldTimer = null;
    }
  }

  /** End the turn on the result it held: the CLI kept no steer to answer. */
  private completeHeld() {
    this.stopHolding();
    const held = this.held;
    this.held = null;
    if (held === null) {
      return;
    }
    if (this.lifecycle.interrupting) {
      this.emit({ type: "turn.interrupted" });
      return;
    }
    this.complete(held);
  }

  /** End the turn on a successful result, with its structured answer if asked. */
  private complete({ usage, structuredOutput, result }: SuccessfulResult) {
    if (this.structuredAnswer) {
      if (structuredOutput === undefined) {
        // The CLI can report success for a reply that stopped before its
        // structured answer; the caller asked for that answer and nothing else.
        this.emit({
          type: "turn.failed",
          failure: {
            type: "provider_error",
            message: "The harness ended without the structured answer.",
            code: "structured_answer_missing",
          },
        });
        return;
      }
      const text = JSON.stringify(structuredOutput);
      this.emit({
        type: "text.delta",
        messageId: STRUCTURED_ANSWER_MESSAGE_ID,
        delta: text,
      });
      this.emit({
        type: "text.completed",
        messageId: STRUCTURED_ANSWER_MESSAGE_ID,
        text,
      });
    }
    this.lifecycle.complete(
      {
        type: "turn.completed",
        usage,
        boundary: this.lastAssistantEntry,
      },
      result,
    );
  }

  private result(parsed: ClaudeResultMessage | null) {
    if (parsed === null) {
      return;
    }
    // The cycle is over, and with it every response in it.
    this.lifecycle.endMessage();
    this.signInEnding(parsed);
    // A cycle the CLI ran on its own between the turn's steps, such as the
    // answer to a background task's notification: the turn goes on.
    if (isAutonomousResult(parsed, this.written)) {
      return;
    }
    // The context the turn wrote ahead of its prompt, kept without a model
    // turn: the prompt's own result ends the turn.
    if (this.context !== null && endsContext(parsed, this.context)) {
      this.context = null;
      return;
    }
    this.stopHolding();
    const earlier = this.held?.usage ?? null;
    this.held = null;
    // Whatever the CLI reports after an interrupt, the user stopped the turn.
    if (this.lifecycle.interrupting) {
      this.emit({ type: "turn.interrupted" });
      return;
    }
    if (parsed.subtype === "success" && !parsed.is_error) {
      const usage = addUsage(earlier, usageOf(parsed, this.lastRequest));
      if (this.steering.size > 0) {
        // The CLI can write a result while it holds a steer it has not
        // read, then answer that steer as its next turn. The turn waits to
        // own that answer: ending here would hand the steer back to be sent
        // again while the CLI still runs it.
        this.held = {
          type: "deciding",
          usage,
          structuredOutput: parsed.structured_output,
          result: parsed.result,
        };
        this.heldTimer = setTimeout(() => {
          this.heldTimer = null;
          this.completeHeld();
        }, this.lifecycle.gracePeriodMs);
        return;
      }
      this.complete({
        usage,
        structuredOutput: parsed.structured_output,
        result: parsed.result,
      });
      return;
    }
    this.emit({
      type: "turn.failed",
      failure: classifyResultFailure({
        result: parsed,
        assistantError: this.assistantError,
        rejectedResets: this.rejectedResets,
      }),
    });
  }

  /** Tells the member, once a turn, that the CLI's sign-in ends soon. */
  private signInEnding({
    credential_expires_at: expiresAt,
  }: ClaudeResultMessage) {
    if (expiresAt === undefined || this.signInEndingTold) {
      return;
    }
    const notice = signInEndingNotice(expiresAt, Temporal.Now.instant());
    if (notice !== null) {
      this.signInEndingTold = true;
      this.emit({ type: "notice", notice });
    }
  }

  private controlRequest(
    requestId: string,
    subtype: ClaudeControlRequestSubtype,
    request: unknown,
  ) {
    switch (subtype) {
      case "can_use_tool":
        this.permission(requestId, request);
        return;
      case "elicitation":
        this.client?.respond(
          requestId,
          CLAUDE_CONTROL_REQUESTS[subtype].response,
        );
        return;
      case "hook_callback":
      case "mcp_message":
      case "request_user_dialog":
        this.client?.respondError(
          requestId,
          `Stella does not answer ${subtype}.`,
        );
        return;
      default:
        subtype satisfies never;
        panic("Unhandled Claude control request");
    }
  }

  /** Whether a sandbox network request names a host the skills declare. */
  private isDeclaredHost(input: Readonly<Record<string, unknown>>): boolean {
    const requested = input["host"];
    const host =
      typeof requested === "string" ? requestedNetworkHost(requested) : null;
    return host !== null && this.sandboxNetworkHosts.has(host);
  }

  /**
   * The answer to a sandboxed command's request to reach a host, given
   * without asking the member: refused under the organization's limit,
   * allowed for a host a skill declared outside an `ask` network, else
   * `null`, put to the member.
   */
  private sandboxNetworkAnswer(input: Record<string, unknown>) {
    switch (this.network) {
      case "limited":
        return { behavior: "deny", message: NETWORK_LIMITED_MESSAGE } as const;
      case "ask":
        return null;
      case "open":
        return this.isDeclaredHost(input)
          ? ({ behavior: "allow", updatedInput: input } as const)
          : null;
      default:
        this.network satisfies never;
        return panic("Unknown turn network");
    }
  }

  /** The answer to a request the member does not see, or `null` to ask. */
  private unaskedAnswer(
    toolName: string,
    input: Readonly<Record<string, unknown>>,
  ) {
    if (toolName === SANDBOX_NETWORK_TOOL) {
      return this.sandboxNetworkAnswer(input);
    }
    return this.unaskedTools.has(toolName)
      ? ({ behavior: "allow", updatedInput: input } as const)
      : null;
  }

  private get stellaToolPrefix() {
    return `mcp__${this.stellaServer}__`;
  }

  /**
   * Whether an approval is given once only: a proposed plan, a stella tool at
   * every level, as the process may go on at another, and under an `ask`
   * network a host request or a command, which may name hosts.
   */
  private approvesOnce(toolName: string) {
    return (
      toolName === EXIT_PLAN_MODE_TOOL ||
      toolName.startsWith(this.stellaToolPrefix) ||
      (this.network === "ask" &&
        (toolName === SANDBOX_NETWORK_TOOL || toolName === BASH_TOOL))
    );
  }

  /**
   * What an approval for the session may add. An unchecked auto-mode call and
   * what `approvesOnce` names are approved once: no rule from them outlives
   * the call.
   */
  private offeredGrants(
    asked: v.InferOutput<typeof CanUseToolRequestSchema>,
  ): SessionGrant[] {
    return this.approvesOnce(asked.tool_name) ||
      asked.auto_mode_unchecked === true
      ? []
      : sessionGrants(asked);
  }

  /** What an approval of `toolName` may be stored as, if anything. */
  private standingFor(
    toolName: string,
  ): Pick<HarnessApprovalRequest, "standingPermission"> {
    return toolName === WEB_SEARCH_TOOL && this.webSearchStanding !== null
      ? { standingPermission: this.webSearchStanding }
      : {};
  }

  private permission(controlId: string, request: unknown) {
    const parsed = this.parse(
      CanUseToolRequestSchema,
      request,
      "permission request",
    );
    if (parsed === null) {
      return;
    }
    const unasked = this.unaskedAnswer(parsed.tool_name, parsed.input);
    if (unasked !== null) {
      this.client?.respond(controlId, unasked);
      return;
    }
    const requestId = requestIdFor(controlId);
    const use = { name: parsed.tool_name, input: parsed.input };
    const held = this.toolUses.get(parsed.tool_use_id);
    const proposesPlan = parsed.tool_name === EXIT_PLAN_MODE_TOOL;
    // A proposed plan's call is built from this input, which carries the
    // plan the member approves.
    const parentCallId = held?.parentCallId ?? null;
    // Built from the input the answer sends back, which may differ from the
    // one the call opened with.
    const asked = toolCallForUse(
      { id: parsed.tool_use_id, ...use },
      this.stellaServer,
      parentCallId,
    );
    // The step stays as it opened; its result is of what was asked.
    this.toolUses.set(parsed.tool_use_id, {
      use,
      toolCall: held === undefined || proposesPlan ? asked : held.toolCall,
      parentCallId,
    });
    if (parsed.tool_name === ASK_USER_QUESTION_TOOL) {
      this.question(controlId, parsed.tool_use_id, asked, parsed.input);
      return;
    }
    const plan = parsed.input["plan"];
    // A plan is put to the member only as the text they approve: none, or
    // more than chat shows, is refused before any approval opens.
    if (proposesPlan && (typeof plan !== "string" || plan.trim() === "")) {
      this.client?.respond(controlId, {
        behavior: "deny",
        message: PLAN_MISSING_MESSAGE,
      });
      return;
    }
    if (
      proposesPlan &&
      typeof plan === "string" &&
      plan.length > MAX_PLAN_CHARS
    ) {
      this.client?.respond(controlId, {
        behavior: "deny",
        message: PLAN_TOO_LONG_MESSAGE,
      });
      return;
    }
    const offered = this.offeredGrants(parsed);
    const touched = permissionPaths(parsed, this.workspaceDir);
    const change = givenChange(use, (file) =>
      isThere(touchedPath(file, this.workspaceDir)),
    );
    const fields =
      change === null
        ? unshownFields({
            toolCall: asked,
            given: parsed.input,
            paths: touched,
            workspaceDir: this.workspaceDir,
          })
        : changeFields({
            changes: [change],
            given: parsed.input,
            cwd: this.workspaceDir,
            workspaceDir: this.workspaceDir,
          });
    const once = {
      toolCall: asked,
      paths: touched,
      fields,
      grants: [],
      lasting: null,
    };
    const lasting = { ...once, grants: grantsOf(offered, this.workspaceDir) };
    // Rules too many to show leave the approval of this one call.
    const suggestions = canShowAll(lasting, this.workspaceDir) ? offered : [];
    const { paths, grants } = suggestions.length === 0 ? once : lasting;
    if (!canShowAll(once, this.workspaceDir)) {
      this.client?.respond(controlId, {
        behavior: "deny",
        message: TOO_LARGE_MESSAGE,
      });
      this.emit({ type: "notice", notice: { kind: "approval_not_shown" } });
      return;
    }
    this.pending.set(requestId, {
      type: "approval",
      controlId,
      input: parsed.input,
      suggestions,
      about: askedAbout(() => [
        permissionPaths(parsed, this.workspaceDir),
        grantsOf(suggestions, this.workspaceDir),
      ]),
      planToolUseId:
        proposesPlan && parentCallId === null ? parsed.tool_use_id : null,
    });
    const stated =
      parsed.decision_reason ?? parsed.description ?? parsed.title ?? null;
    const reason = withNamedHosts(stated, parsed.input);
    this.emit({
      type: "approval.requested",
      request: {
        requestId,
        kind: approvalKindForTool(parsed.tool_name),
        toolCall: asked,
        toolNamedBy: "harness",
        ...this.standingFor(parsed.tool_name),
        paths,
        fields,
        grants,
        lasting: null,
        reason: reason === null ? null : plainReason(reason),
        options:
          suggestions.length > 0 ? CLAUDE_APPROVAL_OPTIONS : ONE_OFF_OPTIONS,
      },
    });
  }

  private question(
    controlId: string,
    toolUseId: string,
    toolCall: HarnessToolCall,
    input: Readonly<Record<string, unknown>>,
  ) {
    const parsed = this.parse(AskUserQuestionInputSchema, input, "question");
    if (parsed === null) {
      return;
    }
    const texts = new Map<string, string>();
    const asked = parsed.questions.map((question, index) => {
      const id = String(index);
      texts.set(id, question.question);
      return {
        id,
        header: question.header,
        prompt: question.question,
        options: question.options,
        // The harness always lets the user write their own answer.
        allowsFreeText: true,
        multiSelect: question.multiSelect ?? false,
        secret: false,
      };
    });
    // A question the chat could not carry or answer back ends the turn
    // instead of pausing it on a question nobody can answer.
    const questions = this.parse(
      chatLocalRunQuestionsSchema,
      asked,
      "question",
    );
    if (questions === null) {
      return;
    }
    const requestId = requestIdFor(controlId);
    this.pending.set(requestId, {
      type: "question",
      controlId,
      input,
      questions,
      texts,
      toolUseId,
    });
    this.emit({
      type: "question.requested",
      request: { requestId, answerWith: "response", questions, toolCall },
    });
  }

  /** Withdrawn by the harness, typically because the turn is stopping. */
  private controlCancel(controlId: string) {
    const requestId = requestIdFor(controlId);
    if (this.pending.has(requestId)) {
      this.settle(requestId);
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

  private respond(
    response: HarnessInteractionResponse,
  ): Result<void, HarnessRespondError> {
    const { requestId } = response;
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
    // The input goes back as it was shown; where its paths lead may have
    // changed since.
    if (
      interaction.type === "approval" &&
      response.type === "approval" &&
      response.decision !== "deny" &&
      !isStillAsked(interaction.about)
    ) {
      client.respond(interaction.controlId, {
        behavior: "deny",
        message: CHANGED_MESSAGE,
      });
      this.emit({ type: "notice", notice: { kind: "approval_changed" } });
      this.settle(requestId, "withdrawn");
      return Result.ok();
    }
    const result = interactionResult(interaction, response);
    if (Result.isError(result)) {
      return respondError("invalid_response", result.error);
    }
    // The call's own result follows from the harness once it has run.
    client.respond(interaction.controlId, result.value);
    if (
      interaction.type === "approval" &&
      interaction.planToolUseId !== null &&
      response.type === "approval" &&
      response.decision === "approve"
    ) {
      this.approvedPlans.add(interaction.planToolUseId);
    }
    if (interaction.type === "question" && response.type === "answers") {
      this.answeredQuestions.set(
        interaction.toolUseId,
        localRunQuestionResultContent(interaction.questions, response.answers),
      );
    }
    this.settle(requestId);
    return Result.ok();
  }

  /**
   * An approved plan has run its `ExitPlanMode` call, which returned the CLI
   * to `default`; a turn started in plan mode now continues in its approved
   * mode. The switch waits for the call's result so the CLI's own exit from
   * plan mode has finished, and until it lands the CLI asks more, never less.
   */
  private leavePlanMode(failed: boolean) {
    const mode = this.approvedPlanMode;
    const client = this.client;
    if (failed || mode === null || client === null || this.lifecycle.ended) {
      return;
    }
    this.detached(this.switchMode(client, mode), "claude-turn.leavePlanMode");
  }

  private async switchMode(client: ClaudeCliClient, mode: string) {
    const switched = await client.request("set_permission_mode", { mode });
    if (
      Result.isError(switched) ||
      !permissionModeConfirmed(switched.value, mode)
    ) {
      this.violation("The harness did not leave plan mode.");
    }
  }

  private async interrupt() {
    await this.lifecycle.interrupt(async (client) => {
      // The CLI confirms an interrupt with its result, not with this reply;
      // the lifecycle waits for that result either way.
      await settlesWithin(
        client.request("interrupt"),
        this.lifecycle.gracePeriodMs,
      );
      return true;
    });
  }
}
