import * as v from "valibot";

import { chatLocalRunExitCodeSchema } from "@stll/api-contract/chat-local-run-tool";

/**
 * The part of the `codex app-server` protocol (JSON-RPC over stdio, one JSON
 * object per line, no `jsonrpc` member) this adapter consumes. Unknown fields
 * are dropped; a known message with the wrong shape is a protocol violation.
 * `adapter.test.ts` binds the method and item lists below to the schema an
 * installed CLI generates, so an upstream change fails a test.
 */

const RequestId = v.union([v.string(), v.number()]);
export type CodexRequestId = v.InferOutput<typeof RequestId>;

export const JsonRpcMessageSchema = v.union([
  v.object({
    id: RequestId,
    method: v.string(),
    params: v.optional(v.unknown()),
  }),
  v.object({
    id: RequestId,
    error: v.object({
      code: v.number(),
      message: v.string(),
      data: v.optional(v.unknown()),
    }),
  }),
  v.object({ id: RequestId, result: v.unknown() }),
  v.object({ method: v.string(), params: v.optional(v.unknown()) }),
]);

export const InitializeResponseSchema = v.object({
  userAgent: v.string(),
  codexHome: v.string(),
});

export const GetAccountResponseSchema = v.object({
  account: v.nullable(
    v.object({ type: v.string(), planType: v.nullish(v.string()) }),
  ),
  requiresOpenaiAuth: v.boolean(),
});

export const ModelListResponseSchema = v.object({
  data: v.array(
    v.object({
      id: v.string(),
      displayName: v.string(),
      hidden: v.boolean(),
      isDefault: v.boolean(),
      supportedReasoningEfforts: v.array(
        v.object({ reasoningEffort: v.string() }),
      ),
      inputModalities: v.array(v.string()),
    }),
  ),
  nextCursor: v.nullable(v.string()),
});

const ActivePermissionProfileSchema = v.nullish(
  v.object({ id: v.string(), extends: v.nullish(v.string()) }),
);

/**
 * The settings in effect are read as they come: one that is missing or that
 * stella does not know is not kept (`keepsPermissions`), not malformed.
 */
export const ThreadResponseSchema = v.object({
  activePermissionProfile: ActivePermissionProfileSchema,
  approvalPolicy: v.optional(v.unknown()),
  approvalsReviewer: v.optional(v.unknown()),
  cwd: v.optional(v.unknown()),
  sandbox: v.optional(v.unknown()),
  thread: v.object({ id: v.string() }),
});

/** The permissions Codex says a thread runs at. */
export type CodexReportedPermissions = Pick<
  v.InferOutput<typeof ThreadResponseSchema>,
  | "activePermissionProfile"
  | "approvalPolicy"
  | "approvalsReviewer"
  | "cwd"
  | "sandbox"
>;

/** The skills the app server found per working directory. */
export const SkillsListResponseSchema = v.object({
  data: v.array(
    v.object({
      /** The working directory this entry lists skills for. */
      cwd: v.string(),
      /** Skills discovery could not read, so it could not list them either. */
      errors: v.array(v.unknown()),
      skills: v.array(
        v.object({
          /** The `SKILL.md`, as `skills.config` names it. */
          path: v.string(),
          /** `system` is one Codex installs with itself. */
          scope: v.string(),
        }),
      ),
    }),
  ),
});

export const CODEX_TURN_STATUSES = [
  "completed",
  "interrupted",
  "failed",
  "inProgress",
] as const;

const TurnStatusSchema = v.picklist(CODEX_TURN_STATUSES);
export type CodexTurnStatus = v.InferOutput<typeof TurnStatusSchema>;

const TurnErrorSchema = v.object({
  message: v.string(),
  /** Open upstream: known string codes, object variants, and new strings. */
  codexErrorInfo: v.nullable(
    v.union([v.string(), v.record(v.string(), v.unknown())]),
  ),
});
export type CodexTurnError = v.InferOutput<typeof TurnErrorSchema>;

const TurnSchema = v.object({
  id: v.string(),
  status: TurnStatusSchema,
  error: v.nullish(TurnErrorSchema),
  startedAt: v.nullish(v.number()),
});

export const TurnStartResponseSchema = v.object({ turn: TurnSchema });

/**
 * `turn/steer` queues input for the turn `expectedTurnId` names while it runs;
 * the server refuses it when that turn is not the active one. The turn reads
 * it at its next step, as a `userMessage` item.
 */
export const TurnSteerResponseSchema = v.object({ turnId: v.string() });

/**
 * Every thread item kind the pinned protocol defines. `adapter.test.ts`
 * binds this list to the schema the installed CLI generates; what Stella does
 * with each kind is decided in `items.ts`.
 */
export const CODEX_ITEM_TYPES = [
  "userMessage",
  "hookPrompt",
  "agentMessage",
  "functionCallOutput",
  "plan",
  "reasoning",
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "subAgentActivity",
  "webSearch",
  "imageView",
  "sleep",
  "imageGeneration",
  "enteredReviewMode",
  "exitedReviewMode",
  "contextCompaction",
] as const;
export type CodexItemType = (typeof CODEX_ITEM_TYPES)[number];

const CODEX_ITEM_TYPE_SET: ReadonlySet<string> = new Set(CODEX_ITEM_TYPES);

export const isCodexItemType = (type: string): type is CodexItemType =>
  CODEX_ITEM_TYPE_SET.has(type);

const McpContentBlock = v.object({
  type: v.string(),
  text: v.optional(v.string()),
});

/** One file of a file change, and what happens to it. */
const FileChangeSchema = v.object({
  path: v.string(),
  kind: v.variant("type", [
    v.object({ type: v.picklist(["add", "delete"]) }),
    v.object({
      type: v.literal("update"),
      /** Where the file is now, when the update also moved it. */
      move_path: v.nullish(v.string()),
    }),
  ]),
  /**
   * The file's text for an add or a delete, a unified diff for an
   * update, which a move ends with a note of where the file went. It
   * is the step's content (`HarnessStepOutput`).
   */
  diff: v.nullish(v.string()),
});

const AgentMessageSchema = v.object({
  type: v.literal("agentMessage"),
  id: v.string(),
  text: v.string(),
  phase: v.nullish(v.string()),
  delivery: v.nullish(v.literal("async")),
  questions: v.nullish(
    v.array(
      v.object({
        title: v.string(),
        options: v.nullable(v.array(v.string())),
      }),
    ),
  ),
});

/** A summary can repeat a streamed item. The turn lifecycle deduplicates by id. */
export const summaryAnswer = (
  items: readonly unknown[],
  options?: { readonly preferLatest?: boolean },
) => {
  const preferLatest = options?.preferLatest ?? false;
  let unphased: v.InferOutput<typeof AgentMessageSchema> | undefined;
  for (const raw of items.toReversed()) {
    const parsed = v.safeParse(AgentMessageSchema, raw);
    if (
      !parsed.success ||
      parsed.output.delivery === "async" ||
      parsed.output.text.trim() === ""
    ) {
      continue;
    }
    const message = parsed.output;
    if (message.phase === "final_answer") {
      return message;
    }
    if (message.phase === null || message.phase === undefined) {
      if (preferLatest) {
        return message;
      }
      unphased ??= message;
    }
  }
  return unphased;
};

export const CodexItemSchema = v.variant("type", [
  v.object({
    type: v.literal("userMessage"),
    id: v.string(),
    /** The `clientUserMessageId` the message was sent with, if any. */
    clientId: v.nullish(v.string()),
  }),
  AgentMessageSchema,
  v.object({
    type: v.literal("reasoning"),
    id: v.string(),
    summary: v.array(v.string()),
    content: v.array(v.string()),
  }),
  v.object({
    type: v.literal("commandExecution"),
    id: v.string(),
    command: v.string(),
    status: v.picklist(["inProgress", "completed", "failed", "declined"]),
    aggregatedOutput: v.nullish(v.string()),
    exitCode: v.nullish(chatLocalRunExitCodeSchema),
  }),
  v.object({
    type: v.literal("fileChange"),
    id: v.string(),
    changes: v.array(FileChangeSchema),
    status: v.picklist(["inProgress", "completed", "failed", "declined"]),
  }),
  v.object({
    type: v.literal("mcpToolCall"),
    id: v.string(),
    server: v.string(),
    tool: v.string(),
    status: v.picklist(["inProgress", "completed", "failed"]),
    arguments: v.unknown(),
    // Optional in the pinned schema: an item may omit what it does not have.
    result: v.nullish(
      v.object({
        content: v.array(v.unknown()),
        structuredContent: v.nullish(v.unknown()),
      }),
    ),
    error: v.nullish(v.object({ message: v.string() })),
  }),
  v.object({ type: v.literal("webSearch"), id: v.string(), query: v.string() }),
  v.object({
    type: v.literal("imageView"),
    id: v.string(),
    /** The image file the harness viewed. */
    path: v.string(),
  }),
  /**
   * A call to one of the tools an agent manages its subagents with. The
   * prompt it carries and the message an agent's state reports are no part
   * of a turn: they are kept on the computer, as the subagent's conversation.
   */
  v.object({
    type: v.literal("collabAgentToolCall"),
    id: v.string(),
    /** What the call told the agents it addressed, when it carries any. */
    prompt: v.nullish(v.string()),
    /** Open upstream; `CODEX_SPAWN_AGENT_TOOL` is the one shown as a step. */
    tool: v.string(),
    status: v.picklist(["inProgress", "completed", "failed", "interrupted"]),
    /** The agents the call addressed: for a spawn, the one it started. */
    receiverThreadIds: v.array(v.string()),
    /** The last known state of those agents, by thread. */
    agentsStates: v.record(
      v.string(),
      v.object({
        status: v.string(),
        /** The agent's last message: its report, once it ended. */
        message: v.nullish(v.string()),
      }),
    ),
  }),
  /** A point in a subagent's life, named by the subagent's thread. */
  v.object({
    type: v.literal("subAgentActivity"),
    id: v.string(),
    kind: v.string(),
    agentThreadId: v.string(),
  }),
]);
export type CodexItem = v.InferOutput<typeof CodexItemSchema>;

/** The subagent tool that starts an agent on a thread of its own. */
export const CODEX_SPAWN_AGENT_TOOL = "spawnAgent";

/** The kind of activity that says an agent was started. */
export const CODEX_SPAWNED_ACTIVITY = "started";

export type CodexAgentOutcome = "succeeded" | "failed" | "cancelled";

/**
 * How a subagent stands, by the state a subagent call reports for it: at
 * work, or how it ended. A state not named here (one newer than the pinned
 * protocol) says neither.
 */
export const CODEX_AGENT_STATES: ReadonlyMap<
  string,
  "working" | CodexAgentOutcome
> = new Map([
  ["pendingInit", "working"],
  ["running", "working"],
  ["completed", "succeeded"],
  ["errored", "failed"],
  ["notFound", "failed"],
  ["interrupted", "cancelled"],
  ["shutdown", "cancelled"],
]);

/**
 * How a subagent ended, by the kind of activity that reports it; `started`
 * and `interacted` are an agent still at work.
 */
export const CODEX_ENDED_AGENT_ACTIVITIES: ReadonlyMap<
  string,
  CodexAgentOutcome
> = new Map([
  ["completed", "succeeded"],
  ["interrupted", "cancelled"],
]);

export const isMcpTextBlock = (
  block: unknown,
): block is v.InferOutput<typeof McpContentBlock> =>
  v.is(McpContentBlock, block);

/**
 * The first item fields, read before the kind decides the full schema. The
 * id is read as it comes: whether an item without a usable one is a
 * violation is its kind's to say (`CodexTurnSession.readItem`).
 */
const ItemEnvelopeSchema = v.object({
  threadId: v.string(),
  turnId: v.string(),
  item: v.object({ type: v.string(), id: v.optional(v.unknown()) }),
});

const RateLimitWindowSchema = v.object({
  usedPercent: v.number(),
  /** Unix seconds. */
  resetsAt: v.nullish(v.number()),
});

/** One allowance's windows; `limitId` names it (`codex` is the main one). */
const RateLimitsSchema = v.object({
  limitId: v.nullish(v.string()),
  primary: v.nullish(RateLimitWindowSchema),
  secondary: v.nullish(RateLimitWindowSchema),
  /** Credits the account can spend once its windows are exhausted. */
  credits: v.nullish(
    v.object({ hasCredits: v.boolean(), unlimited: v.boolean() }),
  ),
});

/** `account/rateLimits/read`: every allowance, by limit id when Codex says. */
export const GetAccountRateLimitsResponseSchema = v.object({
  rateLimits: RateLimitsSchema,
  rateLimitsByLimitId: v.nullish(v.record(v.string(), RateLimitsSchema)),
});

/** Notifications this adapter consumes; every other method is ignored. */
export const CODEX_NOTIFICATIONS = {
  "turn/started": v.object({ threadId: v.string(), turn: TurnSchema }),
  "turn/completed": v.object({
    threadId: v.string(),
    turn: v.object({
      ...TurnSchema.entries,
      items: v.optional(v.array(v.unknown())),
    }),
  }),
  "item/started": ItemEnvelopeSchema,
  "item/completed": ItemEnvelopeSchema,
  /** A file change's files as they now are, which may differ from its start. */
  "item/fileChange/patchUpdated": v.object({
    itemId: v.string(),
    changes: v.array(FileChangeSchema),
  }),
  "item/agentMessage/delta": v.object({
    threadId: v.string(),
    turnId: v.string(),
    itemId: v.string(),
    delta: v.string(),
  }),
  error: v.object({
    threadId: v.string(),
    turnId: v.string(),
    willRetry: v.boolean(),
    error: TurnErrorSchema,
  }),
  "thread/tokenUsage/updated": v.object({
    threadId: v.string(),
    turnId: v.string(),
    tokenUsage: v.object({
      last: v.object({
        inputTokens: v.number(),
        cachedInputTokens: v.number(),
        outputTokens: v.number(),
        reasoningOutputTokens: v.number(),
      }),
      /** The model's context window; absent or null when Codex knows none. */
      modelContextWindow: v.nullish(v.number()),
    }),
  }),
  /** The provider moved the turn to another model; the turn names it. */
  "model/rerouted": v.object({
    threadId: v.string(),
    turnId: v.string(),
    toModel: v.string(),
  }),
  /** The harness's working plan changed; only step titles are shown. */
  "turn/plan/updated": v.object({
    threadId: v.string(),
    turnId: v.string(),
    plan: v.array(v.object({ step: v.string() })),
  }),
  "serverRequest/resolved": v.object({
    threadId: v.string(),
    requestId: RequestId,
  }),
  /** An MCP server's startup changed state; stella's must not fail. */
  "mcpServer/startupStatus/updated": v.object({
    name: v.string(),
    status: v.string(),
    error: v.nullish(v.string()),
  }),
  "account/rateLimits/updated": v.object({ rateLimits: RateLimitsSchema }),
  /** A thread's settings changed: what it runs at from then on. */
  "thread/settings/updated": v.object({
    threadId: v.string(),
    threadSettings: v.object({
      activePermissionProfile: ActivePermissionProfileSchema,
      approvalPolicy: v.optional(v.unknown()),
      approvalsReviewer: v.optional(v.unknown()),
      cwd: v.optional(v.unknown()),
      sandboxPolicy: v.optional(v.unknown()),
    }),
  }),
  /**
   * Codex could not use part of its configuration and runs on without it.
   * Sent by the process, not a turn; only the fact is reported, never its
   * text, which names the member's settings and files.
   */
  configWarning: v.object({
    summary: v.string(),
    details: v.nullish(v.string()),
  }),
} as const;
export type CodexNotificationMethod = keyof typeof CODEX_NOTIFICATIONS;

export type CodexPlanUpdate = v.InferOutput<
  (typeof CODEX_NOTIFICATIONS)["turn/plan/updated"]
>;

export type CodexRateLimits = v.InferOutput<typeof RateLimitsSchema>;

export const isCodexNotificationMethod = (
  method: string,
): method is CodexNotificationMethod =>
  Object.hasOwn(CODEX_NOTIFICATIONS, method);

const ApprovalTarget = {
  threadId: v.string(),
  turnId: v.string(),
  itemId: v.string(),
  reason: v.nullish(v.string()),
  startedAtMs: v.nullish(v.number()),
};

/**
 * What a permission request asks for in the file system. Read strictly: a
 * request with a part stella cannot name is declined, not shown without it.
 */
export const CodexFileSystemPermissionsSchema = v.object({
  read: v.nullish(v.array(v.string())),
  write: v.nullish(v.array(v.string())),
  entries: v.nullish(
    v.array(
      v.object({
        path: v.variant("type", [
          v.object({ type: v.literal("path"), path: v.string() }),
          v.object({ type: v.literal("glob_pattern"), pattern: v.string() }),
          v.object({
            type: v.literal("special"),
            value: v.variant("kind", [
              v.object({ kind: v.picklist(["root", "tmpdir", "slash_tmp"]) }),
              v.object({
                kind: v.literal("project_roots"),
                subpath: v.nullish(v.string()),
              }),
            ]),
          }),
        ]),
      }),
    ),
  ),
});
export type CodexFileSystemPermissions = v.InferOutput<
  typeof CodexFileSystemPermissionsSchema
>;

/**
 * An elicitation in which Codex asks before it runs an MCP tool call it has
 * already announced as an item. It names no item: the call is the announced
 * one of this thread, server, tool and arguments. The oldest supported
 * release names the tool only in `message`.
 */
const McpToolApprovalSchema = v.object({
  threadId: v.string(),
  serverName: v.string(),
  message: v.string(),
  _meta: v.object({
    codex_approval_kind: v.literal("mcp_tool_call"),
    tool_name: v.optional(v.string()),
    tool_params: v.optional(v.unknown()),
  }),
});
export type CodexMcpToolApproval = v.InferOutput<typeof McpToolApprovalSchema>;

/**
 * Every request the server can send, and how Stella answers it. `approval`
 * and `question` reach the user; `decline` and `refuse` are answered at once
 * because Stella never enables what would make them meaningful.
 */
export const CODEX_SERVER_REQUESTS = {
  "item/commandExecution/requestApproval": {
    handling: "approval",
    params: v.object({
      ...ApprovalTarget,
      command: v.nullish(v.string()),
      cwd: v.nullish(v.string()),
      /**
       * What the command is read as doing, with the files it names: beside
       * these it only repeats parts of the command.
       */
      commandActions: v.nullish(
        v.array(
          v.object({
            type: v.nullish(v.string()),
            command: v.nullish(v.string()),
            name: v.nullish(v.string()),
            path: v.nullish(v.string()),
            query: v.nullish(v.string()),
          }),
        ),
      ),
      approvalId: v.nullish(v.string()),
      // The answers Codex takes, and what some of them would remember: stella
      // gives none of the ones that take these.
      availableDecisions: v.nullish(v.unknown()),
      proposedExecpolicyAmendment: v.nullish(v.unknown()),
      proposedNetworkPolicyAmendments: v.nullish(v.unknown()),
      /** The host a running command asks to reach, in place of a command. */
      networkApprovalContext: v.nullish(
        v.object({ host: v.string(), protocol: v.string() }),
      ),
    }),
  },
  "item/fileChange/requestApproval": {
    handling: "approval",
    params: v.object({
      ...ApprovalTarget,
      /** A folder the approval opens for writing. */
      grantRoot: v.nullish(v.string()),
    }),
  },
  "item/permissions/requestApproval": {
    handling: "approval",
    params: v.object({
      ...ApprovalTarget,
      cwd: v.nullish(v.string()),
      permissions: v.object({
        network: v.nullish(v.unknown()),
        fileSystem: v.nullish(v.unknown()),
      }),
    }),
  },
  "item/tool/requestUserInput": {
    handling: "question",
    params: v.object({
      threadId: v.string(),
      turnId: v.string(),
      itemId: v.string(),
      questions: v.array(
        v.object({
          id: v.string(),
          header: v.string(),
          question: v.string(),
          isOther: v.boolean(),
          isSecret: v.boolean(),
          options: v.nullable(
            v.array(v.object({ label: v.string(), description: v.string() })),
          ),
        }),
      ),
    }),
  },
  // Codex asks about an MCP tool call through an elicitation of its own; one
  // a server sends itself is answered with `response` at once.
  "mcpServer/elicitation/request": {
    handling: "approval",
    params: McpToolApprovalSchema,
    response: { action: "decline", content: null, _meta: null },
  },
  // No dynamic tools are registered.
  "item/tool/call": {
    handling: "decline",
    response: { contentItems: [], success: false },
  },
  // The v1 approval flow is not used by turns started through `turn/start`.
  applyPatchApproval: { handling: "decline", response: { decision: "abort" } },
  execCommandApproval: { handling: "decline", response: { decision: "abort" } },
  // Credentials stay in the harness's own store; Stella supplies none.
  "account/chatgptAuthTokens/refresh": { handling: "refuse" },
  // `initialize` does not opt into attestation.
  "attestation/generate": { handling: "refuse" },
} as const;
export type CodexServerRequestMethod = keyof typeof CODEX_SERVER_REQUESTS;

export const isCodexServerRequestMethod = (
  method: string,
): method is CodexServerRequestMethod =>
  Object.hasOwn(CODEX_SERVER_REQUESTS, method);

/** The requests Stella sends the server. */
export type CodexClientRequestMethod =
  | "initialize"
  | "account/read"
  | "account/rateLimits/read"
  | "model/list"
  | "skills/extraRoots/set"
  | "skills/list"
  | "thread/start"
  | "thread/resume"
  | "thread/fork"
  | "thread/unarchive"
  | "turn/start"
  | "turn/steer"
  | "turn/interrupt"
  | "thread/backgroundTerminals/list"
  | "thread/backgroundTerminals/clean";

/**
 * Who answers the approval requests Codex raises (leaving the sandbox, the
 * network, an MCP tool): the member, through stella. Left unset, Codex may
 * route a session's requests to a model reviewer instead, so every thread
 * names it, whatever its approval policy.
 */
export const CODEX_APPROVALS_REVIEWER = "user";

/** Codex's own decision per folder on loading the settings kept in it. */
export type CodexFolderTrust = Readonly<
  Record<string, { readonly trust_level: "untrusted" }>
>;

/**
 * What `thread/start`, `thread/resume` and `thread/fork` carry. The reviewer
 * and the folder decisions are required, so no thread opens without them.
 * Only the repeat of a refused request leaves the approval policy out.
 */
export type CodexThreadRequest = {
  readonly model?: string;
  readonly cwd: string;
  readonly approvalPolicy?: "untrusted" | "on-request" | "never";
  readonly approvalsReviewer: typeof CODEX_APPROVALS_REVIEWER;
  readonly developerInstructions?: string;
  readonly config: Readonly<Record<string, unknown>> & {
    readonly projects: CodexFolderTrust;
  };
} & (
  | {
      readonly sandbox: "workspace-write" | "read-only";
      readonly permissions?: never;
    }
  | { readonly permissions: string; readonly sandbox?: never }
);

/** The settings a thread is asked to run at. */
export type CodexThreadSettings = CodexThreadRequest & {
  readonly approvalPolicy: "untrusted" | "on-request" | "never";
};

/** A request's method and what it carries; the thread methods take a thread's settings. */
type CodexClientRequestCall<TOnAnswer> =
  | [method: "thread/start", params: CodexThreadRequest, onAnswer?: TOnAnswer]
  | [
      method: "thread/resume" | "thread/fork",
      params: CodexThreadRequest & {
        readonly threadId: string;
        readonly excludeTurns: boolean;
        /** `thread/fork` only: the turn the fork runs through, inclusive. */
        readonly lastTurnId?: string;
      },
      onAnswer?: TOnAnswer,
    ]
  | [
      method: Exclude<
        CodexClientRequestMethod,
        "thread/start" | "thread/resume" | "thread/fork"
      >,
      params: unknown,
      onAnswer?: TOnAnswer,
    ];
export type { CodexClientRequestCall };

/**
 * A page of the thread's background terminals: commands the agent left
 * running (`exec_command` past its yield), which the app-server keeps for the
 * thread until they exit or are cleaned. Experimental protocol.
 */
export const BackgroundTerminalsListResponseSchema = v.object({
  data: v.array(v.object({ itemId: v.string() })),
  nextCursor: v.nullable(v.string()),
});

/**
 * The `turnId` with which `turn/interrupt` ends whatever turn a thread runs,
 * and is answered at once. A named turn is refused until the thread has
 * registered it.
 */
export const CODEX_CURRENT_TURN = "";

/** The notifications Stella sends the server. */
export type CodexClientNotificationMethod = "initialized";

/**
 * How `initialize` introduces Stella, unless a credential was registered
 * under another client name.
 */
export const CODEX_CLIENT_INFO = { name: "stella", title: "stella" } as const;

/** JSON-RPC "method not found". */
export const METHOD_NOT_FOUND = -32_601;

/** `initialize` capabilities; diffs are not consumed, so opt out of them. */
export const CODEX_OPT_OUT_NOTIFICATIONS = ["turn/diff/updated"] as const;
