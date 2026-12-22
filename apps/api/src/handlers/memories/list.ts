import { panic, Result } from "better-result";
import type { SQL } from "drizzle-orm";
import { desc, eq, ilike, inArray, ne } from "drizzle-orm";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";
import { MEMORY_SEARCH_MAX_CHARS } from "@stll/api-contract/memory-search";
import { workspaceIsVisible } from "@stll/api-contract/workspace-status";

import { allOf } from "@/api/db/predicates";
import { aiMemories, workspaces } from "@/api/db/schema";
import { toMemoryResponse } from "@/api/handlers/memories/response";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import {
  paginationCursorSchema,
  resourceIdSchema,
  searchQueryParamSchema,
} from "@/api/lib/custom-schema";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { escapeLike } from "@/api/lib/escape-like";
import { AI_MEMORY_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { MEMORY_CURRENT_STATUSES } from "@/api/lib/memory/memory-read-scope";
import type { Page } from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedAiMemoryId } from "@/api/lib/safe-id-boundaries";

const DEFAULT_LIMIT = 50;

const config = {
  effect: "unverified",
  featureAccess: { type: "required", featureId: AI_MEMORY_FEATURE_ID },
  contract: "patch",
  description:
    "List the assistant memories you can see, newest first: firm-wide " +
    "memory, your own, and memory of matters you can access. Archived " +
    "memories are left out unless status asks for them. Narrow by scope " +
    "(organization, user, workspace = a matter), status, matterId, or " +
    "words the memory contains (query).",
  // Memory is an AI-assistant capability; gate reads on chat access.
  // Row visibility (firm / own / accessible matters) is enforced by RLS,
  // so firm memory still reads org-wide for any chat-capable member.
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "assistant_memory",
    consumesServices: false,
  },
  // The `chat:create` gate is the caller floor, not the operation: this only
  // reads.
  access: "read",
  query: v.object({
    scope: v.optional(v.picklist(["organization", "user", "workspace"])),
    status: v.optional(
      // "stale" is part of the released tool input. Nothing writes it any more, so
      // it matches only rows `memory.curator` has yet to return to "active".
      v.picklist(["suggested", "active", "stale", "archived"]),
    ),
    workspaceId: v.optional(resourceIdSchema("workspace")),
    query: v.optional(
      v.pipe(
        searchQueryParamSchema,
        v.maxLength(MEMORY_SEARCH_MAX_CHARS),
        v.trim(),
        v.description(
          "Words the memory contains, matched anywhere in it, ignoring case.",
        ),
      ),
    ),
    cursor: v.optional(paginationCursorSchema()),
    limit: v.optional(
      numberFromString(
        v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100)),
      ),
    ),
  }),
} satisfies HandlerConfig;

type MemoryListItem = ReturnType<typeof toMemoryResponse> & {
  /** The matters a memory is confined to, by name; empty applies everywhere. */
  sourceMatters: { id: SafeId<"workspace">; name: string }[];
};

const memoryCursor = createTimestampIdCursorCodec({
  column: aiMemories.createdAt,
  brandId: brandPersistedAiMemoryId,
});

const memoryStatusFilter = (
  status: "suggested" | "active" | "stale" | "archived" | undefined,
): SQL => {
  switch (status) {
    case undefined:
      return ne(aiMemories.status, "archived");
    case "active":
      return inArray(aiMemories.status, [...MEMORY_CURRENT_STATUSES]);
    case "suggested":
    case "stale":
    case "archived":
      return eq(aiMemories.status, status);
    default:
      status satisfies never;
      return panic("Unhandled memory status filter");
  }
};

const listMemories = createSafeRootHandler(
  config,
  async function* ({
    getAccessibleWorkspaces,
    query: {
      cursor: encodedCursor,
      limit: requestedLimit,
      query: searchText,
      scope,
      status,
      workspaceId: requestedWorkspaceId,
    },
    safeDb,
    session,
  }) {
    const limit = normalizeTenantPageLimit(requestedLimit ?? DEFAULT_LIMIT);
    let workspaceId: typeof requestedWorkspaceId;
    if (requestedWorkspaceId) {
      const accessibleWorkspaces = yield* Result.await(
        Result.tryPromise(async () => await getAccessibleWorkspaces()),
      );
      workspaceId = accessibleWorkspaces.find(
        ({ id, status: workspaceStatus }) =>
          id === requestedWorkspaceId && workspaceIsVisible(workspaceStatus),
      )?.id;
      if (!workspaceId) {
        return Result.err(
          new HandlerError({ status: 404, message: "Workspace not found" }),
        );
      }
    }

    const cursor = encodedCursor ? memoryCursor.decode(encodedCursor) : null;
    if (encodedCursor && !cursor) {
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid cursor" }),
      );
    }

    // RLS already restricts rows to what this session may see (firm +
    // own user memory + accessible matters, gated by source data scope).
    // These filters only narrow the visible set further.
    const conditions: SQL[] = [
      eq(aiMemories.organizationId, session.activeOrganizationId),
      memoryStatusFilter(status),
    ];
    if (scope) {
      conditions.push(eq(aiMemories.scope, scope));
    }
    if (workspaceId) {
      conditions.push(eq(aiMemories.workspaceId, workspaceId));
    }
    if (searchText) {
      // Matched within the organization, status and scope narrowed above.
      // sql-perf-allow: bounded by one organization's memories in one status, index ai_memories_org_status_created_idx
      conditions.push(ilike(aiMemories.content, `%${escapeLike(searchText)}%`));
    }
    if (cursor) {
      const keysetCondition = memoryCursor.keysetAfter({
        cursor,
        idColumn: aiMemories.id,
        direction: "descending",
      });
      if (keysetCondition) {
        conditions.push(keysetCondition);
      }
    }

    const { rows, sourceMatters } = yield* Result.await(
      safeDb(async (tx) => {
        const memoryRows = await tx
          .select({
            id: aiMemories.id,
            scope: aiMemories.scope,
            kind: aiMemories.kind,
            content: aiMemories.content,
            language: aiMemories.language,
            status: aiMemories.status,
            pinned: aiMemories.pinned,
            source: aiMemories.source,
            workspaceId: aiMemories.workspaceId,
            sourceDataWorkspaceIds: aiMemories.sourceDataWorkspaceIds,
            createdAt: aiMemories.createdAt,
            createdAtCursor: memoryCursor.cursorValue.as("created_at_cursor"),
            updatedAt: aiMemories.updatedAt,
          })
          .from(aiMemories)
          .where(allOf(conditions))
          .orderBy(desc(aiMemories.createdAt), desc(aiMemories.id))
          .limit(limit + 1);
        const sourceMatterIds = [
          ...new Set(memoryRows.flatMap((row) => row.sourceDataWorkspaceIds)),
        ];
        // RLS returns a memory only to a reader of every matter it draws on, so
        // these are names the reader can already open.
        const matters =
          sourceMatterIds.length === 0
            ? []
            : await tx
                .select({ id: workspaces.id, name: workspaces.name })
                .from(workspaces)
                .where(inArray(workspaces.id, sourceMatterIds));
        return { rows: memoryRows, sourceMatters: matters };
      }),
    );

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const lastItem = pageRows.at(-1);
    const nextCursor =
      hasMore && lastItem
        ? memoryCursor.encode(lastItem.createdAtCursor, lastItem.id)
        : null;

    const matterById = new Map(
      sourceMatters.map((matter) => [matter.id, matter]),
    );

    const items = pageRows.map((row) => ({
      ...toMemoryResponse(row),
      sourceMatters: row.sourceDataWorkspaceIds.flatMap((id) => {
        const matter = matterById.get(id);
        return matter ? [matter] : [];
      }),
    }));

    return Result.ok({
      items,
      nextCursor,
      limit,
    } satisfies Page<MemoryListItem>);
  },
);

export default listMemories;
