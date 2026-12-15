import { toolDefinition } from "@tanstack/ai";
import { Result } from "better-result";
import { and, desc, sql } from "drizzle-orm";
import * as v from "valibot";

import type { ChatThreadContextMode } from "@stll/api-contract/chat-thread-shares";

import type { SafeDb } from "@/api/db/safe-db-types";
import { AI_MEMORY_KINDS, AI_MEMORY_SCOPES, aiMemories } from "@/api/db/schema";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { raiseChatToolError } from "@/api/handlers/chat/tools/tool-failure";
import { resolveFeatureAccess } from "@/api/lib/auth/feature-access/context";
import type { SafeId } from "@/api/lib/branded-types";
import type { ChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { findTermMatches } from "@/api/lib/entity-filters";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import {
  AI_MEMORY_FEATURE_ID,
  SEARCH_MEMORY_TOOL_NAME,
} from "@/api/lib/feature-access/registry";
import {
  buildMemoryReadPredicate,
  MEMORY_CHAT_READABLE_STATUSES,
  resolveEffectiveMatterIds,
} from "@/api/lib/memory/memory-read-scope";
import type { MemoryChatReadableStatus } from "@/api/lib/memory/memory-read-scope";
import { stripPromptUnsafeChars } from "@/api/lib/prompt-safety";

export { SEARCH_MEMORY_TOOL_NAME } from "@/api/lib/feature-access/registry";

const SEARCH_MEMORY_DEFAULT_LIMIT = 10;
const SEARCH_MEMORY_MAX_LIMIT = 20;
const SEARCH_MEMORY_QUERY_MAX_CHARS = 200;
const SEARCH_MEMORY_CONTENT_MAX_CHARS = 1000;

const searchMemoryInputSchema = v.strictObject({
  query: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(SEARCH_MEMORY_QUERY_MAX_CHARS),
    v.description(
      "Keywords or phrase to match against saved memory content (case- and diacritic-insensitive).",
    ),
  ),
  scope: v.optional(
    v.pipe(
      v.picklist(AI_MEMORY_SCOPES),
      v.description(
        "Optional scope filter: `organization` (firm), `user` (personal), or `workspace` (this matter).",
      ),
    ),
  ),
  includeArchived: v.optional(
    v.pipe(
      v.boolean(),
      v.description(
        "When true, also searches archived memories in addition to active and stale memories.",
      ),
    ),
    false,
  ),
  limit: v.optional(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(1),
      v.maxValue(SEARCH_MEMORY_MAX_LIMIT),
      v.description("Maximum number of matching memories to return (1-20)."),
    ),
    SEARCH_MEMORY_DEFAULT_LIMIT,
  ),
});

const searchMemoryOutputSchema = v.strictObject({
  query: v.string(),
  results: v.array(
    v.strictObject({
      memoryId: v.string(),
      scope: v.picklist(AI_MEMORY_SCOPES),
      kind: v.picklist(AI_MEMORY_KINDS),
      status: v.picklist(MEMORY_CHAT_READABLE_STATUSES),
      pinned: v.boolean(),
      matterRef: v.nullable(v.string()),
      content: v.string(),
      updatedAt: v.string(),
    }),
  ),
});

type SearchMemoryOutput = v.InferOutput<typeof searchMemoryOutputSchema>;

type CreateSearchMemoryToolProps = {
  contextMatterIds: readonly SafeId<"workspace">[];
  contextMode: ChatThreadContextMode;
  organizationId: SafeId<"organization">;
  refRegistry: Pick<
    ChatRefRegistry,
    "hydrateAssistantTextRefs" | "toMatterRef"
  >;
  safeDb: SafeDb;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

const formatMemorySnippet = (text: string): string => {
  const cleaned = stripPromptUnsafeChars(text).replace(/\s+/gu, " ").trim();
  return cleaned.length > SEARCH_MEMORY_CONTENT_MAX_CHARS
    ? `${cleaned.slice(0, SEARCH_MEMORY_CONTENT_MAX_CHARS)}…`
    : cleaned;
};

export const createSearchMemoryTool = ({
  contextMatterIds,
  contextMode,
  organizationId,
  refRegistry,
  safeDb,
  userId,
  workspaceId,
}: CreateSearchMemoryToolProps) =>
  toolDefinition({
    name: SEARCH_MEMORY_TOOL_NAME,
    description:
      "Search saved memories beyond the always-loaded memory block (including overflow, stale, or optionally archived memories) within this chat's authorized scope. Never returns unapproved suggested memories or memories derived from other matters.",
    inputSchema: toTanStackToolSchema(searchMemoryInputSchema),
    outputSchema: toTanStackToolSchema(searchMemoryOutputSchema),
  }).server(
    async ({
      query,
      scope,
      includeArchived = false,
      limit = SEARCH_MEMORY_DEFAULT_LIMIT,
    }) => {
      const outcome = await (async (): Promise<
        Result<SearchMemoryOutput, ChatToolError>
      > => {
        const trimmedQuery = query.trim();
        if (trimmedQuery.length === 0) {
          return Result.err(
            new ChatToolError({
              kind: "invalid-input",
              message: "Search query must not be blank.",
            }),
          );
        }

        const decision = await safeDb(async (tx) =>
          resolveFeatureAccess({
            tx,
            organizationId,
            userId,
            featureId: AI_MEMORY_FEATURE_ID,
          }),
        );
        if (Result.isError(decision)) {
          return Result.err(
            new ChatToolError({
              kind: "server-defect",
              message: "Failed to check memory access.",
              cause: decision.error,
            }),
          );
        }
        if (decision.value.status !== "enabled") {
          return Result.err(
            new ChatToolError({
              kind: "unavailable",
              message: "Memory is unavailable for this account.",
            }),
          );
        }

        const effectiveMatterIds = resolveEffectiveMatterIds({
          contextMatterIds,
          workspaceId,
        });
        const statuses: readonly [
          MemoryChatReadableStatus,
          ...MemoryChatReadableStatus[],
        ] = includeArchived
          ? ["active", "stale", "archived"]
          : ["active", "stale"];

        const rowsResult = await safeDb(async (tx) => {
          const visibilityPredicate = buildMemoryReadPredicate({
            contextMode,
            effectiveMatterIds,
            organizationId,
            scopeFilter: scope,
            statuses,
            userId,
          });
          if (visibilityPredicate === null) {
            return [];
          }
          return await tx
            .select({
              id: aiMemories.id,
              scope: aiMemories.scope,
              kind: aiMemories.kind,
              status: aiMemories.status,
              pinned: aiMemories.pinned,
              workspaceId: aiMemories.workspaceId,
              content: aiMemories.content,
              updatedAt: aiMemories.updatedAt,
            })
            .from(aiMemories)
            .where(
              and(
                visibilityPredicate,
                findTermMatches(sql`${aiMemories.content}`, trimmedQuery),
              ),
            )
            .orderBy(
              desc(aiMemories.pinned),
              desc(aiMemories.lastUsedAt),
              desc(aiMemories.createdAt),
              desc(aiMemories.id),
            )
            .limit(limit);
        });

        if (Result.isError(rowsResult)) {
          return Result.err(
            new ChatToolError({
              kind: "server-defect",
              message: "Failed to search memories.",
              cause: rowsResult.error,
            }),
          );
        }

        const results: SearchMemoryOutput["results"] = [];
        for (const row of rowsResult.value) {
          if (row.status === "suggested") {
            continue;
          }
          const content = formatMemorySnippet(
            refRegistry.hydrateAssistantTextRefs(row.content),
          );
          if (content.length === 0) {
            continue;
          }
          results.push({
            memoryId: row.id,
            scope: row.scope,
            kind: row.kind,
            status: row.status,
            pinned: row.pinned,
            matterRef:
              row.workspaceId === null
                ? null
                : refRegistry.toMatterRef(row.workspaceId),
            content,
            updatedAt: row.updatedAt.toISOString(),
          });
        }

        return Result.ok({ query: trimmedQuery, results });
      })();

      if (Result.isError(outcome)) {
        raiseChatToolError(outcome.error);
      }
      return outcome.value;
    },
  );
