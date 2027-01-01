import { panic, Result } from "better-result";
import { and, desc, eq, or, sql } from "drizzle-orm";
import * as v from "valibot";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import { CHAT_THREAD_CONTEXT_MODE } from "@stll/api-contract/chat-thread-shares";
import { rememberInputSchema } from "@stll/api-contract/memory-remember";

import { AI_MEMORY_SCOPES, aiMemories } from "@/api/db/schema";
import { resolveFeatureAccess } from "@/api/lib/auth/feature-access/context";
import type { SafeId } from "@/api/lib/branded-types";
import {
  MEMORY_SCOPE_NAMES,
  REMEMBER_PROJECTION,
  SEARCH_MEMORY_PROJECTION,
} from "@/api/lib/chat/memory-result-projection";
import { personalContextAllowed } from "@/api/lib/chat/thread-context-mode";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import { readMemoryInAnswers } from "@/api/lib/db/account-row";
import { findTermMatches } from "@/api/lib/entity-filters";
import {
  AI_MEMORY_FEATURE_ID,
  REMEMBER_TOOL_NAME,
  SEARCH_MEMORY_TOOL_NAME,
} from "@/api/lib/feature-access/registry";
import { LIMITS } from "@/api/lib/limits";
import { sanitizeMemoryContent } from "@/api/lib/memory/memory-content-safety";
import {
  buildMemoryReadPredicate,
  MEMORY_CHAT_READABLE_STATUSES,
  MEMORY_CURRENT_STATUSES,
  MEMORY_TEXT_STANDING,
  memoryMatterIdsOf,
} from "@/api/lib/memory/memory-read-scope";
import {
  memoryWriteRefusalChatMessage,
  type MemoryWriteRefusedError,
  persistExplicitMemory,
  resolveMemoryWriteScope,
} from "@/api/lib/memory/persist-explicit-memory";
import {
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import { stripPromptUnsafeChars } from "@/api/lib/prompt-safety";
import { brandPersistedAiMemoryId } from "@/api/lib/safe-id-boundaries";
import {
  type McpChatFacts,
  McpRunChatUnavailable,
  resolveMcpChatFacts,
} from "@/api/mcp/chat-facts";
import type { McpRequestResources } from "@/api/mcp/context";
import { mcpMemberAuthority } from "@/api/mcp/effective-authority";
import { AGENT_RUN_SURFACE } from "@/api/mcp/gateway/mode-policy";

import { cursorInput, nullAsAbsent } from "./input-schemas";
import { defineMcpToolSet } from "./tool-types";
import type { TypedMcpToolHandler } from "./tool-types";
import {
  internalFailureResult,
  invalidCursorResult,
  structuredErrorResult,
  toolDataResult,
  validationErrorResult,
} from "./tool-utils";
import {
  defineChatProjectionMcpToolOutput,
  defineValibotMcpTool,
} from "./valibot-tool-definition";

const SEARCH_MEMORY_DEFAULT_LIMIT = 10;
const SEARCH_MEMORY_MAX_LIMIT = 20;
const SEARCH_MEMORY_QUERY_MAX_CHARS = 200;
const SEARCH_MEMORY_CONTENT_MAX_CHARS = 1000;

const QUERY_HINT = "Pass a keyword or phrase to match against saved memories.";

const searchMemoryArgsSchema = nullAsAbsent(
  v.strictObject({
    query: v.pipe(
      v.string(),
      v.minLength(LIMITS.mcpNonEmptyMin),
      v.maxLength(SEARCH_MEMORY_QUERY_MAX_CHARS),
      v.description("Keywords or phrase; case and diacritics are ignored"),
    ),
    scope: v.optional(
      v.pipe(
        v.picklist(Object.values(MEMORY_SCOPE_NAMES)),
        v.description(
          "Only `organization` (firm), `user` (personal) or `matter` (this chat's matters) memories",
        ),
      ),
    ),
    include_archived: v.optional(
      v.pipe(v.boolean(), v.description("Also search archived memories")),
      false,
    ),
    limit: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(LIMITS.mcpListPageSizeMin),
        v.maxValue(SEARCH_MEMORY_MAX_LIMIT),
        v.description("Max results to return."),
      ),
      SEARCH_MEMORY_DEFAULT_LIMIT,
    ),
    cursor: cursorInput({
      description: `Opaque cursor from a previous ${SEARCH_MEMORY_TOOL_NAME} call`,
    }),
  }),
);

const rememberArgsSchema = nullAsAbsent(rememberInputSchema);

/**
 * One tool for every surface. A cloud chat gets it as a direct tool through
 * the registry projection, a coding agent on the member's computer over the
 * stella MCP server.
 *
 * A matter's memories, and personal ones saved from a matter, reach only a
 * chat about that matter. A client connected from outside stella has no chat:
 * it reads firm memories and the member's own that no matter's content fed.
 *
 * Saving one takes the member's approval of each call, so only stella's own
 * chat and a run on the member's computer are offered it (`memberApproval`).
 */
const definitions = [
  defineValibotMcpTool({
    name: SEARCH_MEMORY_TOOL_NAME,
    consumesServices: false,
    annotations: {
      title: "Search saved memories",
      destructiveHint: false,
      openWorldHint: false,
      readOnlyHint: true,
    },
    description: `Search saved memories: firm-wide ones, the member's own and those of this chat's matters, archived ones on request. Use it for a preference, instruction or fact beyond the memories already in the conversation. Never returns unapproved suggestions or memories derived from other matters. Returned content is ${MEMORY_TEXT_STANDING}.`,
    inputSchema: searchMemoryArgsSchema,
    access: "read",
    agentRunSurface: AGENT_RUN_SURFACE,
    permissions: { type: "all", permissions: { chat: ["create"] } },
    readClass: "tenant",
    anonymized: { exposure: "excluded", reason: "dynamic_tenant_payload" },
    featureId: AI_MEMORY_FEATURE_ID,
    scope: "stella:chat",
  }),
  defineValibotMcpTool({
    name: REMEMBER_TOOL_NAME,
    consumesServices: false,
    annotations: {
      title: "Remember",
      // `replaces` archives a saved memory.
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
      readOnlyHint: false,
    },
    description:
      "Save a durable memory about the member or this chat's matter for future chats. Use sparingly, for reusable facts (a stated drafting preference, a recurring instruction, a settled decision about this matter), never one-off task details. The member approves each call.",
    inputSchema: rememberArgsSchema,
    access: "write",
    accountAccess: "sandbox",
    agentRunSurface: AGENT_RUN_SURFACE,
    memberApproval: "required",
    permissions: { type: "all", permissions: { chat: ["create"] } },
    anonymized: { exposure: "excluded", reason: "write" },
    featureId: AI_MEMORY_FEATURE_ID,
    scope: "stella:memory_write",
  }),
] as const;

const memoryReach = (chat: McpChatFacts) => {
  switch (chat.type) {
    case "chat":
      return {
        contextMode: chat.contextMode,
        effectiveMatterIds: chat.matterIds,
      };
    case "outside-client":
      return {
        contextMode: CHAT_THREAD_CONTEXT_MODE.private,
        effectiveMatterIds: [],
      };
    default:
      chat satisfies never;
      return panic("Unhandled chat facts");
  }
};

const createdCursor = createTimestampIdCursorCodec({
  column: aiMemories.createdAt,
  brandId: brandPersistedAiMemoryId,
});

type SearchPageEnd = {
  createdAtCursor: string;
  id: SafeId<"aiMemory">;
  pinned: boolean;
};

/** Where a page ended: pinned memories come first, newest first in each half. */
export const encodeSearchMemoryCursor = ({
  createdAtCursor,
  id,
  pinned,
}: SearchPageEnd): string =>
  encodePaginationCursor([pinned, createdCursor.encode(createdAtCursor, id)]);

const decodeSearchCursor = (cursor: string) => {
  const parts = decodePaginationCursor(cursor);
  if (parts?.length !== 2) {
    return null;
  }
  const [pinned, created] = parts;
  if (typeof pinned !== "boolean" || typeof created !== "string") {
    return null;
  }
  const position = createdCursor.decode(created);
  return position === null ? null : { pinned, position };
};

const afterCursor = ({
  pinned,
  position,
}: NonNullable<ReturnType<typeof decodeSearchCursor>>) => {
  const inSameHalf = and(
    eq(aiMemories.pinned, pinned),
    createdCursor.keysetAfter({
      cursor: position,
      direction: "descending",
      idColumn: aiMemories.id,
    }),
  );
  return pinned ? or(eq(aiMemories.pinned, false), inSameHalf) : inSameHalf;
};

/** The stored text as one line, cut without leaving half a link behind. */
const formatMemorySnippet = (text: string): string => {
  const cleaned = stripPromptUnsafeChars(text).replace(/\s+/gu, " ").trim();
  return cleaned.length > SEARCH_MEMORY_CONTENT_MAX_CHARS
    ? `${cleaned
        .slice(0, SEARCH_MEMORY_CONTENT_MAX_CHARS)
        .replace(/\[[^\][]*\]\([^()]*$/u, "")}…`
    : cleaned;
};

/**
 * Whether the member uses memory now: the request's snapshot admitted the
 * call, and they may have changed it since.
 */
const readMemoryAccess = async ({
  organizationId,
  safeDb,
  userId,
}: Pick<McpRequestResources, "organizationId" | "safeDb" | "userId">) =>
  await safeDb(async (tx) => {
    const decision = await resolveFeatureAccess({
      tx,
      organizationId,
      userId,
      featureId: AI_MEMORY_FEATURE_ID,
    });
    return {
      enabled: decision.status === "enabled",
      inAnswers: await readMemoryInAnswers(tx, userId),
    };
  });

const handleSearchMemory: TypedMcpToolHandler<
  v.InferOutput<typeof SEARCH_MEMORY_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(searchMemoryArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const { include_archived: includeArchived, limit } = parsed.output;
  const scopeFilter = AI_MEMORY_SCOPES.find(
    (scope) => MEMORY_SCOPE_NAMES[scope] === parsed.output.scope,
  );
  const query = parsed.output.query.trim();
  if (query.length === 0) {
    const message = "Search query must not be blank.";
    return structuredErrorResult({
      code: "validation_error",
      message,
      hint: QUERY_HINT,
      issues: [
        {
          path: "query",
          message,
          reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
        },
      ],
    });
  }

  const position =
    parsed.output.cursor === undefined
      ? undefined
      : decodeSearchCursor(parsed.output.cursor);
  if (position === null) {
    return invalidCursorResult({
      cursor: parsed.output.cursor ?? "",
      tool: SEARCH_MEMORY_TOOL_NAME,
    });
  }

  const { organizationId, safeDb, userId } = context;
  const access = await readMemoryAccess(context);
  if (Result.isError(access)) {
    return internalFailureResult(
      access.error,
      "mcp.search_memory.access_error",
    );
  }
  if (!access.value.enabled) {
    return structuredErrorResult({
      code: "feature_disabled",
      message: "Memory is unavailable for this account.",
      hint: "Continue without saved memories.",
    });
  }
  if (!access.value.inAnswers) {
    return structuredErrorResult({
      code: "feature_disabled",
      message: "The member turned off using memory in answers.",
      hint: "Continue without saved memories. The member can turn on Use memory in answers in stella's settings.",
    });
  }

  const chat = await resolveMcpChatFacts(context);
  if (Result.isError(chat)) {
    return McpRunChatUnavailable.is(chat.error)
      ? structuredErrorResult({
          code: "not_found",
          message: chat.error.message,
          hint: "Continue without saved memories. The member can send a new message in the chat to search them.",
        })
      : internalFailureResult(chat.error, "mcp.search_memory.chat_error");
  }
  const { contextMode, effectiveMatterIds } = memoryReach(chat.value);
  if (!personalContextAllowed(contextMode, "personalMemory")) {
    return structuredErrorResult({
      code: "feature_disabled",
      message: "Saved memories are not used in a shared chat.",
      hint: "Continue without saved memories. The member can ask in a chat that is not shared.",
    });
  }

  const predicate = buildMemoryReadPredicate({
    contextMode,
    effectiveMatterIds,
    organizationId,
    scopeFilter,
    statuses: includeArchived
      ? MEMORY_CHAT_READABLE_STATUSES
      : MEMORY_CURRENT_STATUSES,
    userId,
  });
  if (predicate === null) {
    return toolDataResult({ query, results: [], nextCursor: null });
  }
  const rows = await safeDb(
    async (tx) =>
      await tx
        .select({
          id: aiMemories.id,
          scope: aiMemories.scope,
          kind: aiMemories.kind,
          status: aiMemories.status,
          pinned: aiMemories.pinned,
          workspaceId: aiMemories.workspaceId,
          sourceDataWorkspaceIds: aiMemories.sourceDataWorkspaceIds,
          content: aiMemories.content,
          updatedAt: aiMemories.updatedAt,
          createdAtCursor: createdCursor.cursorValue.as("created_at_cursor"),
        })
        .from(aiMemories)
        .where(
          and(
            predicate,
            findTermMatches(sql`${aiMemories.content}`, query),
            position === undefined ? undefined : afterCursor(position),
          ),
        )
        .orderBy(
          desc(aiMemories.pinned),
          desc(aiMemories.createdAt),
          desc(aiMemories.id),
        )
        .limit(limit + 1),
  );
  if (Result.isError(rows)) {
    return internalFailureResult(rows.error, "mcp.search_memory.read_error");
  }

  const page = rows.value.slice(0, limit);
  const last = rows.value.length > limit ? page.at(-1) : undefined;
  if (chat.value.type === "chat") {
    chat.value.readMatters(page.flatMap(memoryMatterIdsOf));
  }
  return toolDataResult({
    query,
    nextCursor: last === undefined ? null : encodeSearchMemoryCursor(last),
    results: page.flatMap((row) => {
      const content = formatMemorySnippet(row.content);
      return row.status === "suggested" || content.length === 0
        ? []
        : [
            {
              memoryId: row.id,
              scope: MEMORY_SCOPE_NAMES[row.scope],
              kind: row.kind,
              status: row.status,
              pinned: row.pinned,
              matterRef: row.workspaceId,
              content,
              updatedAt: row.updatedAt.toISOString(),
            },
          ];
    }),
  });
};

const memoryWriteRefusalResult = (error: MemoryWriteRefusedError) => {
  const message = memoryWriteRefusalChatMessage(error);
  switch (error.code) {
    case "forbidden":
      return structuredErrorResult({
        code: "permission_denied",
        message,
        hint: "Continue without saving it, or save a preference or instruction with scope `user`.",
      });
    case "workspace-not-found":
    case "workspace-not-active":
      return structuredErrorResult({
        code: "conflict",
        message,
        hint: "Continue without saving it. A memory about this matter can be saved once it is active again.",
      });
    case "kind-requires-workspace":
      return structuredErrorResult({
        code: "validation_error",
        message,
        hint: "In a chat about a matter, pass scope `matter`. Otherwise do not save it: only a preference or an instruction can be the member's own.",
        issues: [
          {
            path: "kind",
            message,
            reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
          },
        ],
      });
    default:
      error.code satisfies never;
      return panic("Unhandled memory write refusal");
  }
};

/** The chat a memory is saved from, or why this one saves none. */
const readRememberOrigin = async (context: McpRequestResources) => {
  const chat = await resolveMcpChatFacts(context);
  if (Result.isError(chat)) {
    return Result.err(
      McpRunChatUnavailable.is(chat.error)
        ? structuredErrorResult({
            code: "not_found",
            message: chat.error.message,
            hint: "Nothing was saved. The member can send a new message in the chat and ask again.",
          })
        : internalFailureResult(chat.error, "mcp.remember.chat_error"),
    );
  }
  if (chat.value.type !== "chat" || chat.value.memoryOrigin === null) {
    return panic("A memory was to be saved outside a chat that saves them");
  }
  const { contextMode, memoryOrigin } = chat.value;
  if (!personalContextAllowed(contextMode, "memoryWrites")) {
    return Result.err(
      structuredErrorResult({
        code: "feature_disabled",
        message: "Nothing is remembered from a shared chat.",
        hint: "Continue without saving it. The member can ask in a chat that is not shared.",
      }),
    );
  }
  if (
    memoryOrigin.reads === "unknown" &&
    context.runCall?.approval.type === "unasked"
  ) {
    return Result.err(
      structuredErrorResult({
        code: "confirmation_required",
        message:
          "At Full auto, a memory is saved only in a chat limited to its own matters.",
        hint: "Tell the member what you would remember. They can ask again with the permission level Ask or Auto, or in a chat with a matter pinned.",
      }),
    );
  }
  return Result.ok(memoryOrigin);
};

const handleRemember: TypedMcpToolHandler<
  v.InferOutput<typeof REMEMBER_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(rememberArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const { content, kind, replaces, scope } = parsed.output;

  const access = await readMemoryAccess(context);
  if (Result.isError(access)) {
    return internalFailureResult(access.error, "mcp.remember.access_error");
  }
  if (!access.value.enabled || !access.value.inAnswers) {
    return structuredErrorResult({
      code: "feature_disabled",
      message: access.value.enabled
        ? "The member turned memory off, so nothing was saved."
        : "Memory is unavailable for this account, so nothing was saved.",
      hint: "Do not offer to remember things in this chat.",
    });
  }

  const readOrigin = await readRememberOrigin(context);
  if (Result.isError(readOrigin)) {
    return readOrigin.error;
  }
  const origin = readOrigin.value;
  if (scope === MEMORY_SCOPE_NAMES.workspace && origin.matter === null) {
    const message = "This chat has no matter of its own to save a memory to.";
    return structuredErrorResult({
      code: "validation_error",
      message,
      hint: "Save a preference or an instruction with scope `user`, or ask in a chat opened in the matter.",
      issues: [
        {
          path: "scope",
          message,
          reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
        },
      ],
    });
  }
  const { organizationId, recordAuditEvent, userId } = context;
  const target = resolveMemoryWriteScope({
    accessibleWorkspaces: origin.matter === null ? [] : [origin.matter],
    authority: mcpMemberAuthority(context),
    organizationId,
    request:
      scope === MEMORY_SCOPE_NAMES.workspace && origin.matter !== null
        ? { scope: "workspace", kind, workspaceId: origin.matter.id }
        : { scope: "user", kind },
    userId,
  });
  if (Result.isError(target)) {
    return memoryWriteRefusalResult(target.error);
  }

  // Replayed into later prompts, so text that would steer a model is refused.
  const text = sanitizeMemoryContent({
    origin: "model",
    text: origin.toDurableText(content),
  });
  if (Result.isError(text)) {
    const message = "The text has control or model-instruction sequences.";
    return structuredErrorResult({
      code: "validation_error",
      message,
      hint: "Call remember again with plain words.",
      issues: [
        {
          path: "content",
          message,
          reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
        },
      ],
    });
  }

  const saved = await origin.safeDb(
    async (tx) =>
      await persistExplicitMemory({
        tx,
        recordAuditEvent,
        replacesMemoryId:
          replaces === undefined
            ? undefined
            : brandPersistedAiMemoryId(replaces),
        scope: target.value,
        memory: {
          content: text.value,
          language: null,
          pinned: false,
          source: "tool",
          sourceDataWorkspaceIds: origin.sourceMatterIds(),
          sourceMessageId: origin.sourceMessageId,
        },
      }),
  );
  if (Result.isError(saved)) {
    return internalFailureResult(saved.error, "mcp.remember.save_error");
  }
  return saved.value.type === "authority_unavailable"
    ? memoryWriteRefusalResult(saved.value.error)
    : toolDataResult({ status: "saved", memoryId: saved.value.id });
};

export const MEMORY_TOOL_HANDLERS = {
  [SEARCH_MEMORY_TOOL_NAME]: handleSearchMemory,
  [REMEMBER_TOOL_NAME]: handleRemember,
};

export const MEMORY_TOOL_SET = defineMcpToolSet(
  definitions,
  MEMORY_TOOL_HANDLERS,
  {
    [SEARCH_MEMORY_TOOL_NAME]: defineChatProjectionMcpToolOutput(
      SEARCH_MEMORY_PROJECTION,
    ),
    [REMEMBER_TOOL_NAME]:
      defineChatProjectionMcpToolOutput(REMEMBER_PROJECTION),
  },
);
