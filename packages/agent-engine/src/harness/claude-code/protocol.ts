import { panic } from "better-result";
import * as v from "valibot";

import type { HarnessImageMediaType } from "../adapter";

/**
 * The part of the Claude Code CLI's stream-json protocol (one JSON object per
 * line on stdin and stdout, `--input-format stream-json --output-format
 * stream-json`) this adapter consumes. Conversation messages arrive by `type`;
 * `control_request` / `control_response` pairs carry the side channel the
 * Agent SDK uses (initialize, permission prompts, interrupt). Unknown fields
 * are dropped; a known message with the wrong shape is a protocol violation.
 */

const RequestId = v.pipe(v.string(), v.nonEmpty());

/** The fields every stdout line is read by before its type decides the rest. */
export const ClaudeOutputEnvelopeSchema = v.looseObject({ type: v.string() });

export const ControlRequestSchema = v.object({
  type: v.literal("control_request"),
  request_id: RequestId,
  request: v.looseObject({ subtype: v.string() }),
});

export const ControlResponseSchema = v.object({
  type: v.literal("control_response"),
  response: v.variant("subtype", [
    v.object({
      subtype: v.literal("success"),
      request_id: RequestId,
      response: v.optional(v.unknown()),
    }),
    v.object({
      subtype: v.literal("error"),
      request_id: RequestId,
      error: v.string(),
    }),
  ]),
});

export const ControlCancelRequestSchema = v.object({
  type: v.literal("control_cancel_request"),
  request_id: RequestId,
});

export const InitializeResponseSchema = v.object({
  models: v.array(
    v.object({
      value: v.string(),
      displayName: v.string(),
      /** The model id an alias row (`default`, `opus`) stands for. */
      resolvedModel: v.optional(v.string()),
      supportedEffortLevels: v.optional(v.array(v.string())),
    }),
  ),
  account: v.object({
    /**
     * `none` when no subscription sign-in is present. Newer releases leave it
     * out for a subscription sign-in and report the account instead.
     */
    tokenSource: v.optional(v.string()),
    /** Where an API key would come from; `none` when no key is in use. */
    apiKeySource: v.optional(v.string()),
    subscriptionType: v.optional(v.string()),
    /** Read only to tell a sign-in is present; never logged or reported. */
    email: v.optional(v.string()),
    apiProvider: v.optional(v.string()),
  }),
  claude_code_version: v.optional(v.string()),
});

export const McpSetServersResponseSchema = v.object({
  added: v.array(v.string()),
  errors: v.record(v.string(), v.string()),
});

const UsageWindowSchema = v.nullish(
  v.object({
    /** Percentage of the window used, 0-100. */
    utilization: v.nullable(v.number()),
    /** ISO 8601. */
    resets_at: v.nullable(v.string()),
  }),
);

/** `get_usage`: experimental upstream; only the plan's main windows are read. */
export const GetUsageResponseSchema = v.object({
  rate_limits_available: v.boolean(),
  rate_limits: v.nullable(
    v.object({ five_hour: UsageWindowSchema, seven_day: UsageWindowSchema }),
  ),
});
export type ClaudeUsageWindows = NonNullable<
  v.InferOutput<typeof GetUsageResponseSchema>["rate_limits"]
>;

/** A list of paths or rules in the CLI's settings; absent reads as empty. */
const SettingsListSchema = v.optional(v.array(v.string()), []);

/**
 * `get_settings` (public since 2.1.309): `effective` is the settings merged
 * from every source the CLI loaded, `--settings` (`flagSettings`) and the
 * organization's managed settings (`policySettings`) among them, lists
 * joined. A source that failed validation is skipped, so none of its
 * settings appear. `withheld`: the answer was cut down to permission lists,
 * as on a connection that stores its answers; a local stdio connection is
 * not one. `sources` and `applied` are not read.
 */
export const GetSettingsResponseSchema = v.object({
  effective: v.record(v.string(), v.unknown()),
  withheld: v.optional(v.boolean()),
});

/**
 * The parts of `effective` that decide whether full auto's sandbox and the
 * skill-folder rules (at every permission level) are in effect. The CLI runs the sandbox only where
 * `sandbox.enabled` is on and the managed `sandbox.enabledPlatforms`, when
 * set, names its platform; under the managed
 * `allowManagedPermissionRulesOnly` it ignores every rule from another
 * source.
 */
export const EffectiveSettingsSchema = v.object({
  sandbox: v.optional(
    v.object({
      enabled: v.optional(v.boolean()),
      failIfUnavailable: v.optional(v.boolean()),
      enabledPlatforms: v.optional(v.array(v.string())),
      allowUnsandboxedCommands: v.optional(v.boolean()),
      // Whether a sandboxed command runs without being asked about; under an
      // ask network a command may name hosts, so it must be asked about.
      autoAllowBashIfSandboxed: v.optional(v.boolean()),
      // What the pinned release lists as loosening the sandbox's egress:
      // commands run outside it, a weaker network lock, and macOS
      // automation, through which a command can have another app fetch.
      excludedCommands: SettingsListSchema,
      enableWeakerNetworkIsolation: v.optional(v.boolean()),
      allowAppleEvents: v.optional(v.boolean()),
      filesystem: v.optional(
        v.object({
          disabled: v.optional(v.boolean()),
          denyWrite: SettingsListSchema,
          denyRead: SettingsListSchema,
        }),
        {},
      ),
      // `sandbox.network` in the pinned release's settings schema: hosts its
      // proxy lets commands reach, whether it refuses the rest without
      // asking, the sockets and services commands reach past it, and a
      // proxy of the member's own that would replace it.
      network: v.optional(
        v.object({
          allowedDomains: SettingsListSchema,
          strictAllowlist: v.optional(v.boolean()),
          allowUnixSockets: SettingsListSchema,
          allowAllUnixSockets: v.optional(v.boolean()),
          allowMachLookup: SettingsListSchema,
          httpProxyPort: v.optional(v.unknown()),
          socksProxyPort: v.optional(v.unknown()),
        }),
        {},
      ),
    }),
  ),
  permissions: v.optional(
    v.object({
      allow: SettingsListSchema,
      ask: SettingsListSchema,
      deny: SettingsListSchema,
    }),
    {},
  ),
  allowManagedPermissionRulesOnly: v.optional(v.boolean()),
});

/** The CLI's own name for each platform, as `enabledPlatforms` lists it. */
export const CLAUDE_PLATFORM_NAMES: Readonly<
  Partial<Record<NodeJS.Platform, string>>
> = {
  darwin: "macos",
  linux: "linux",
  win32: "windows",
};

/**
 * Every top-level message type the pinned CLI writes besides the control
 * channel. What Stella does with each is decided in `items.ts`; a type not
 * listed here is reported as an unsupported item.
 */
const CLAUDE_MESSAGE_TYPES = [
  "assistant",
  "user",
  "result",
  "system",
  "stream_event",
  "rate_limit_event",
  "auth_status",
  "tool_progress",
  "tool_use_summary",
  "prompt_suggestion",
  "conversation_reset",
  "active_goal",
  "keep_alive",
  "command_lifecycle",
] as const;
export type ClaudeMessageType = (typeof CLAUDE_MESSAGE_TYPES)[number];

const CLAUDE_MESSAGE_TYPE_SET: ReadonlySet<string> = new Set(
  CLAUDE_MESSAGE_TYPES,
);

export const isClaudeMessageType = (type: string): type is ClaudeMessageType =>
  CLAUDE_MESSAGE_TYPE_SET.has(type);

/**
 * Every `system` message subtype of the pinned CLI's published message
 * union. Its internal subtypes belong to launch modes stella does not use,
 * so one would read as unsupported.
 */
const CLAUDE_SYSTEM_SUBTYPES = [
  "init",
  "api_retry",
  "status",
  "compact_boundary",
  "control_request_progress",
  "model_refusal_fallback",
  "model_refusal_no_fallback",
  "local_command_output",
  "hook_started",
  "hook_progress",
  "hook_response",
  "plugin_install",
  "task_started",
  "task_updated",
  "task_progress",
  "task_notification",
  "background_tasks_changed",
  "thinking_tokens",
  "session_state_changed",
  "worker_shutting_down",
  "commands_changed",
  "notification",
  "files_persisted",
  "memory_recall",
  "elicitation_complete",
  "permission_denied",
  "mirror_error",
  "informational",
  "session_writes_lost",
] as const;
export type ClaudeSystemSubtype = (typeof CLAUDE_SYSTEM_SUBTYPES)[number];

const CLAUDE_SYSTEM_SUBTYPE_SET: ReadonlySet<string> = new Set(
  CLAUDE_SYSTEM_SUBTYPES,
);

export const isClaudeSystemSubtype = (
  subtype: string,
): subtype is ClaudeSystemSubtype => CLAUDE_SYSTEM_SUBTYPE_SET.has(subtype);

/** Content blocks the CLI's assistant messages carry, Messages API shaped. */
export const CLAUDE_CONTENT_BLOCK_TYPES = [
  "text",
  "thinking",
  "redacted_thinking",
  "tool_use",
] as const;
type ClaudeContentBlockType = (typeof CLAUDE_CONTENT_BLOCK_TYPES)[number];

const CLAUDE_CONTENT_BLOCK_TYPE_SET: ReadonlySet<string> = new Set(
  CLAUDE_CONTENT_BLOCK_TYPES,
);

export const isClaudeContentBlockType = (
  type: string,
): type is ClaudeContentBlockType => CLAUDE_CONTENT_BLOCK_TYPE_SET.has(type);

export const ContentBlockSchema = v.variant("type", [
  v.object({ type: v.literal("text"), text: v.string() }),
  v.object({ type: v.literal("thinking"), thinking: v.string() }),
  v.object({ type: v.literal("redacted_thinking") }),
  v.object({
    type: v.literal("tool_use"),
    id: v.string(),
    name: v.string(),
    input: v.record(v.string(), v.unknown()),
  }),
]);
type ClaudeContentBlock = v.InferOutput<typeof ContentBlockSchema>;
export type ClaudeToolUse = Extract<ClaudeContentBlock, { type: "tool_use" }>;

/** A subagent's messages carry the tool call that started it. */
const ParentToolUseId = v.nullish(v.string());

/** What one model request read and wrote, as Anthropic reports it. */
const MessageUsageSchema = v.object({
  input_tokens: v.number(),
  output_tokens: v.number(),
  cache_creation_input_tokens: v.nullish(v.number()),
  cache_read_input_tokens: v.nullish(v.number()),
});

export const AssistantMessageSchema = v.object({
  type: v.literal("assistant"),
  message: v.object({
    id: v.string(),
    content: v.array(v.looseObject({ type: v.string() })),
    /** The model that wrote it, as `result.modelUsage` keys it. */
    model: v.optional(v.string()),
    /** The request that wrote it; every block of one message repeats it. */
    usage: v.optional(MessageUsageSchema),
  }),
  parent_tool_use_id: ParentToolUseId,
  /** Set on the synthetic message an API failure produces. */
  error: v.optional(v.string()),
  /** The message's entry in the session's transcript. */
  uuid: v.optional(v.string()),
  /**
   * On the first message of a retry: the entries of the earlier response
   * the CLI took back. Their calls without a result never get one.
   */
  supersedes: v.optional(v.array(v.string())),
});

const TextBlockSchema = v.object({
  type: v.string(),
  text: v.optional(v.string()),
});

export const ToolResultBlockSchema = v.object({
  type: v.literal("tool_result"),
  tool_use_id: v.string(),
  content: v.optional(v.union([v.string(), v.array(TextBlockSchema)])),
  is_error: v.optional(v.boolean()),
});
export type ClaudeToolResult = v.InferOutput<typeof ToolResultBlockSchema>;

export const UserMessageSchema = v.object({
  type: v.literal("user"),
  message: v.object({
    content: v.union([
      v.string(),
      v.array(v.looseObject({ type: v.string() })),
    ]),
  }),
  parent_tool_use_id: ParentToolUseId,
  /** The id a message written to stdin carried, on its echo. */
  uuid: v.optional(v.string()),
  /**
   * Set on the echo of a message written to stdin
   * (`--replay-user-messages`), once the CLI took it into the conversation.
   */
  isReplay: v.optional(v.boolean()),
  /**
   * Why a tool call in this message did not run, by tool use id: a call cut
   * off by an interrupt or a new message is `cancelled` or `interrupted`,
   * which is not the tool failing.
   */
  tool_result_meta: v.optional(
    v.array(
      v.object({
        id: v.string(),
        non_execution_kind: v.nullish(v.string()),
      }),
    ),
  ),
});

/** The kinds of a call the harness did not run that a stop or a new message
 *  caused. */
export const CLAUDE_STOPPED_TOOL_KINDS: ReadonlySet<string> = new Set([
  "cancelled",
  "interrupted",
]);

/**
 * What became of a message written to stdin with a uuid: `started` once the
 * CLI reads it into the conversation; `cancelled`, `discarded` or `refused`
 * when it drops it unread.
 */
export const CommandLifecycleSchema = v.object({
  type: v.literal("command_lifecycle"),
  command_uuid: v.string(),
  state: v.string(),
});

/** The states of a message the CLI dropped without reading it. */
export const CLAUDE_DROPPED_COMMAND_STATES: ReadonlySet<string> = new Set([
  "cancelled",
  "discarded",
  "refused",
]);

/**
 * A call the CLI refused without asking. `auto_mode_unchecked` (from 2.1.337)
 * says auto mode refused it because its safety check could not judge the
 * call, not because it judged the call unsafe; its values name why
 * (`no_check_in_session`, `no_verdict`), and new ones may come.
 */
const PermissionDenialSchema = v.object({
  tool_name: v.string(),
  auto_mode_unchecked: v.optional(v.string()),
});

/**
 * The result's `api_error` when the member's plan runs the model only on
 * extra usage credits. The CLI reports it as a rate limit too, but no reset
 * lifts it: another model does.
 */
export const CLAUDE_MODEL_REQUIRES_CREDITS = "model_requires_usage_credits";

export const ResultMessageSchema = v.object({
  type: v.literal("result"),
  subtype: v.string(),
  is_error: v.boolean(),
  result: v.optional(v.string()),
  /**
   * What the turn answered through the CLI's structured output tool, when
   * the CLI ran with `--json-schema`; the turn's text does not hold it.
   */
  structured_output: v.optional(v.unknown()),
  errors: v.optional(v.array(v.string())),
  api_error_status: v.nullish(v.number()),
  /** The CLI's own name for the API's refusal, where it has one. */
  api_error: v.optional(v.unknown()),
  usage: v.optional(MessageUsageSchema),
  /** Per model the turn used: its context window among the rest. */
  modelUsage: v.optional(
    v.record(v.string(), v.object({ contextWindow: v.optional(v.number()) })),
  ),
  /**
   * What started the work this result ends: absent or `human` for messages
   * written to the CLI; a cycle the CLI started on its own (a background
   * task's notification, among others) names its kind.
   */
  origin: v.nullish(v.looseObject({ kind: v.string() })),
  /** The messages written to the CLI that this work answered, by uuid. */
  user_message_uuids: v.optional(v.array(v.string())),
  /** The same, from a CLI that names only the last one. */
  user_message_uuid: v.optional(v.string()),
  /** The calls of the turn the CLI refused without asking. */
  permission_denials: v.optional(v.array(PermissionDenialSchema)),
  /** Model requests the work made; none for context kept without a turn. */
  num_turns: v.optional(v.number()),
  /**
   * When the claude.ai sign-in the CLI uses ends for good, ISO 8601: the end
   * of the stored login's refresh chain, which renewing the access token does
   * not move; the real end can be up to three days earlier. Absent for any
   * other credential and from releases before 2.1.318.
   */
  credential_expires_at: v.optional(v.string()),
});

/**
 * The result a CLI writes when it refuses to start, before it answers
 * `initialize`. `startup_failure_reason` types the cause on newer releases;
 * an older one says it only in `errors`.
 */
export const StartupResultSchema = v.object({
  errors: v.array(v.string()),
  startup_failure_reason: v.optional(v.string()),
});
export type ClaudeStartupResult = v.InferOutput<typeof StartupResultSchema>;

/**
 * Origins of work the CLI started on its own, never a message written to it.
 * Any other kind, an unknown one included, is the turn's own.
 */
export const CLAUDE_AUTONOMOUS_ORIGINS: ReadonlySet<string> = new Set([
  "task-notification",
  "peer",
  "coordinator",
  "observer",
  "observer-activity",
]);
export type ClaudeResultMessage = v.InferOutput<typeof ResultMessageSchema>;

export const SystemMessageSchema = v.object({
  type: v.literal("system"),
  subtype: v.string(),
});

/**
 * The session's start, read only for the plugins that did not load. An
 * entry names a `--plugin-dir` that did not load at all by its `path`
 * (resolved against the working directory), and a plugin that loaded
 * without one of its parts by `plugin` (`<name>@inline` for a
 * `--plugin-dir`). Every other field, and any later shape of these, is left
 * as it comes.
 */
export const InitMessageSchema = v.looseObject({
  plugin_errors: v.optional(
    v.array(
      v.looseObject({
        plugin: v.optional(v.string()),
        path: v.optional(v.string()),
      }),
    ),
  ),
});

/** The plugin name a `--plugin-dir` plugin is reported under. */
export const inlinePluginName = (name: string) => `${name}@inline`;

/**
 * The CLI could not save the session's transcript (a full disk, a quota):
 * the session on disk lacks what the process last held, so resuming it
 * would lose the latest turns. Written after the last result (from 2.1.317;
 * from 2.1.319 only as the process exits).
 */
export const SessionWritesLostSchema = v.object({
  type: v.literal("system"),
  subtype: v.literal("session_writes_lost"),
});

export const ApiRetryMessageSchema = v.object({
  attempt: v.number(),
  max_retries: v.number(),
  error: v.string(),
});

/**
 * The turn was retried once on the fallback model after the asked one
 * refused. `local`: only a subagent's response came from the fallback, and
 * the main thread's model is unchanged; an older CLI leaves `scope` out,
 * which is the main thread.
 */
export const ModelRefusalFallbackSchema = v.object({
  fallback_model: v.string(),
  scope: v.optional(v.picklist(["session", "local"])),
  /**
   * The entries of the refused response the CLI took back; their calls
   * without a result never get one.
   */
  retracted_message_uuids: v.optional(v.array(v.string())),
});

export const StreamEventMessageSchema = v.object({
  type: v.literal("stream_event"),
  parent_tool_use_id: ParentToolUseId,
  event: v.looseObject({ type: v.string() }),
});

/** The raw stream events that carry the answer's text as it is written. */
export const STREAM_EVENTS = {
  message_start: v.object({ message: v.object({ id: v.string() }) }),
  content_block_start: v.object({
    index: v.number(),
    content_block: v.object({ type: v.string() }),
  }),
  content_block_delta: v.object({
    index: v.number(),
    delta: v.object({ type: v.string(), text: v.optional(v.string()) }),
  }),
} as const;

export const RateLimitEventSchema = v.object({
  type: v.literal("rate_limit_event"),
  rate_limit_info: v.object({
    status: v.string(),
    /** Unix seconds. */
    resetsAt: v.optional(v.number()),
    rateLimitType: v.optional(v.string()),
  }),
});
export type ClaudeRateLimitInfo = v.InferOutput<
  typeof RateLimitEventSchema
>["rate_limit_info"];

export const CanUseToolRequestSchema = v.object({
  subtype: v.literal("can_use_tool"),
  tool_name: v.string(),
  input: v.record(v.string(), v.unknown()),
  tool_use_id: v.string(),
  /** The path that made the CLI ask, when one did. */
  blocked_path: v.nullish(v.string()),
  permission_suggestions: v.optional(
    v.array(v.looseObject({ type: v.string() })),
  ),
  decision_reason: v.optional(v.string()),
  title: v.optional(v.string()),
  description: v.optional(v.string()),
  auto_mode_unchecked: v.optional(v.boolean()),
});

/**
 * Every request the CLI sends on the control channel, and how Stella answers
 * it. `prompt` reaches the user; `decline` and `refuse` are answered at once
 * because Stella never enables what would make them meaningful.
 */
export const CLAUDE_CONTROL_REQUESTS = {
  can_use_tool: { handling: "prompt" },
  // MCP servers never elicit through the client; stella's enforces its own.
  elicitation: { handling: "decline", response: { action: "decline" } },
  // No hooks are registered on initialize.
  hook_callback: { handling: "refuse" },
  // No in-process (SDK) MCP servers are registered.
  mcp_message: { handling: "refuse" },
  // No dialog kinds are declared on initialize.
  request_user_dialog: { handling: "refuse" },
} as const;
export type ClaudeControlRequestSubtype = keyof typeof CLAUDE_CONTROL_REQUESTS;

/**
 * When the CLI takes a message written while a turn runs. `next`: at the
 * agent's next step, after the tool call that runs ends, the way a Codex
 * steer is taken, so a steer behaves the same on both harnesses. Not `now`,
 * which takes it at once by cancelling the running tool call (and, unless
 * they are moved to the background first, running subagents), leaving a
 * command or a write half done; a member who wants the step cut presses
 * Stop. Not omitted: without it the CLI defaults to `later`, which holds the
 * message until the turn ends, so the turn would never take it.
 */
export const CLAUDE_STEER_PRIORITY = "next";

/** A user content block of the CLI's stream-json input, as the API takes it. */
export type ClaudeUserContentBlock =
  | { type: "text"; text: string }
  | {
      type: "image";
      source: {
        type: "base64";
        media_type: HarnessImageMediaType;
        data: string;
      };
    }
  | {
      type: "document";
      source: { type: "base64"; media_type: "application/pdf"; data: string };
    };

/**
 * Who wrote a user message's text. `member`: the member typed it (their
 * message, a steer). `stella`: stella composed it (the chat's earlier
 * messages handed over, a note about the turn, a completion's task), so the
 * CLI never takes it as the member's own word, which its auto mode reads as
 * their approval.
 */
type ClaudeUserAuthorship =
  | { author: "member" }
  | {
      author: "stella";
      /**
       * Context for the member's message that follows: kept in the
       * conversation without a model turn of its own, which the next message
       * that asks for one takes in. The CLI still ends it with a result.
       */
      context: boolean;
    };

/** What a user message written to stdin says, and where it goes. */
export type ClaudeUserInput = {
  content: string | readonly ClaudeUserContentBlock[];
  sessionId: string;
  /** Echoed back on the message, so the writer knows it when it comes. */
  uuid: string;
  /** Omitted: the CLI's own default, `later`. */
  priority?: typeof CLAUDE_STEER_PRIORITY;
} & ClaudeUserAuthorship;

/** The origin of text a person typed; without one the CLI treats it as unattributed. */
const CLAUDE_HUMAN_ORIGIN = { kind: "human" } as const;

/** How a user frame says who wrote it. */
type ClaudeUserProvenance =
  | { origin: typeof CLAUDE_HUMAN_ORIGIN }
  | { isSynthetic: true; shouldQuery?: false };

/**
 * A user message as written to stdin. `client_composed` asks the CLI to take
 * the text as written: it otherwise reads an `@/path` in it as a file to
 * inline and a leading `/name` as a command, and a prompt carries text the
 * member did not type (an earlier tool result, a page, a document). Every
 * user message goes out in this shape, built by the CLI client alone, and
 * says who wrote it.
 */
export type ClaudeUserFrame = {
  type: "user";
  message: { role: "user"; content: ClaudeUserInput["content"] };
  parent_tool_use_id: null;
  session_id: string;
  uuid: string;
  priority?: typeof CLAUDE_STEER_PRIORITY;
  client_composed: true;
} & ClaudeUserProvenance;

const provenanceOf = (
  authorship: ClaudeUserAuthorship,
): ClaudeUserProvenance => {
  switch (authorship.author) {
    case "member":
      return { origin: CLAUDE_HUMAN_ORIGIN };
    case "stella":
      return authorship.context
        ? { isSynthetic: true, shouldQuery: false }
        : { isSynthetic: true };
    default:
      authorship satisfies never;
      return panic("Unhandled Claude user message author");
  }
};

export const claudeUserFrame = (input: ClaudeUserInput): ClaudeUserFrame => ({
  type: "user",
  message: { role: "user", content: input.content },
  parent_tool_use_id: null,
  session_id: input.sessionId,
  uuid: input.uuid,
  ...(input.priority === undefined ? {} : { priority: input.priority }),
  client_composed: true,
  ...provenanceOf(input),
});

/** The control requests Stella sends the CLI. */
export type ClaudeHostControlRequest =
  | "initialize"
  | "interrupt"
  | "get_usage"
  | "get_settings"
  | "mcp_set_servers"
  | "set_permission_mode"
  | "set_model"
  | "apply_flag_settings"
  | "stop_task";

/**
 * `set_permission_mode` answers with `{ mode }`, the mode actually in effect
 * after the request. Older releases answer `{}` without `mode`.
 */
const SetPermissionModeResponseSchema = v.object({
  mode: v.optional(v.string()),
});

/**
 * Whether a `set_permission_mode` success payload confirms `requested`: an
 * absent `mode` (older releases) is accepted; a stated mode must match.
 */
export const permissionModeConfirmed = (
  payload: unknown,
  requested: string,
): boolean => {
  if (payload === undefined || payload === null) {
    return true;
  }
  const parsed = v.safeParse(SetPermissionModeResponseSchema, payload);
  if (!parsed.success) {
    return false;
  }
  return parsed.output.mode === undefined || parsed.output.mode === requested;
};

/**
 * The CLI's whole set of live background tasks, sent whenever it changes; it
 * replaces the set held before. Per process: a new process starts empty.
 */
export const BackgroundTasksChangedSchema = v.object({
  subtype: v.literal("background_tasks_changed"),
  tasks: v.array(
    v.object({
      task_id: v.string(),
      task_type: v.string(),
      /** Names the task in the origin of the turn that reports its end. */
      run_id: v.optional(v.string()),
    }),
  ),
});

/** The CLI starts a turn: a user message's, or one it opens itself. */
const TurnInitSchema = v.object({ subtype: v.literal("init") });

export const isClaudeTurnInit = (type: string, raw: unknown) =>
  type === "system" && v.is(TurnInitSchema, raw);

const TaskReportResultSchema = v.object({
  origin: v.object({ runId: v.string() }),
});

/** The run of the background task whose end the turn of `result` reports. */
export const claudeReportedRun = (result: unknown): string | null => {
  const parsed = v.safeParse(TaskReportResultSchema, result);
  return parsed.success ? parsed.output.origin.runId : null;
};

/**
 * The kinds of background task a finished turn may leave running: a shell
 * command (the Bash tool's `run_in_background`) and a sub-agent (the Agent
 * tool's). The CLI has other kinds, and new versions add more.
 */
const CLAUDE_KEPT_TASKS: ReadonlySet<string> = new Set([
  "local_bash",
  "local_agent",
]);

export const isClaudeKeptTask = (kind: string) => CLAUDE_KEPT_TASKS.has(kind);

/**
 * A message of a sub-agent rather than of the CLI's own turn: it names the
 * tool call that started the agent. One without a usable name is the turn's.
 */
const SubagentMessageSchema = v.object({
  parent_tool_use_id: v.pipe(v.string(), v.nonEmpty()),
});

export const isClaudeSubagentMessage = (raw: unknown) =>
  v.is(SubagentMessageSchema, raw);

export const isClaudeControlRequestSubtype = (
  subtype: string,
): subtype is ClaudeControlRequestSubtype =>
  Object.hasOwn(CLAUDE_CONTROL_REQUESTS, subtype);

export const AskUserQuestionInputSchema = v.object({
  questions: v.array(
    v.object({
      question: v.string(),
      header: v.string(),
      options: v.array(
        v.object({ label: v.string(), description: v.string() }),
      ),
      multiSelect: v.optional(v.boolean()),
    }),
  ),
});
