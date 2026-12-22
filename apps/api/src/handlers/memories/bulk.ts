import { Result } from "better-result";
import { and, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import type { PermissionInput } from "@stll/permissions";

import { aiMemories } from "@/api/db/schema";
import type { AiMemoryScope } from "@/api/db/schema";
import { canManageMemory } from "@/api/handlers/memories/authorization";
import { MEMORY_RESOURCE_SET_UPDATES } from "@/api/handlers/memories/realtime";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { defineLifecycle, transitionLifecycle } from "@/api/lib/db/transitions";
import { AI_MEMORY_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { holdCurrentMemoryWriteAuthority } from "@/api/lib/memory/persist-explicit-memory";
import {
  lockLegalHoldOrganization,
  requireNoHold,
} from "@/api/lib/workspaces/legal-holds/holds";

export const BULK_MEMORY_MAX_IDS = 100;

export const bulkMemoryBodySchema = v.object({
  action: v.picklist(["archive", "delete"]),
  ids: v.pipe(
    v.array(resourceIdSchema("aiMemory")),
    v.minLength(1),
    v.maxLength(BULK_MEMORY_MAX_IDS),
  ),
});

const MEMORY_BULK_PERMISSIONS = {
  organization: { firmMemory: ["update"] },
  user: { chat: ["update"] },
  workspace: { chat: ["update"], workspace: ["update"] },
} satisfies Record<AiMemoryScope, PermissionInput>;

const AI_MEMORY_BULK_LIFECYCLE = defineLifecycle({
  table: aiMemories,
  key: "id",
  graphs: {
    status: {
      edges: {
        suggested: ["active"],
        active: ["stale", "archived"],
        stale: ["active", "archived"],
        archived: ["active"],
      },
      terminal: [],
    },
  },
});

type BulkMemoryItemOutcome =
  "updated" | "deleted" | "skipped" | "forbidden" | "not_found" | "held";

type BulkMemoryItemResult = {
  id: SafeId<"aiMemory">;
  outcome: BulkMemoryItemOutcome;
};

const config = {
  effect: "write",
  featureAccess: { type: "required", featureId: AI_MEMORY_FEATURE_ID },
  contract: "patch",
  permissions: { chat: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "assistant_chat" },
  realtime: MEMORY_RESOURCE_SET_UPDATES,
  body: bulkMemoryBodySchema,
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["memory"],
  },
} satisfies HandlerConfig;

const bulkMutateMemories = createSafeRootHandler(
  config,
  async function* ({
    body: { action, ids },
    getAccessibleWorkspaces,
    memberRole,
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const accessibleWorkspaces = yield* Result.await(
      Result.tryPromise(async () => await getAccessibleWorkspaces()),
    );
    const uniqueSortedIds = Array.from(new Set(ids)).toSorted();
    const results: BulkMemoryItemResult[] = [];

    for (const memoryId of uniqueSortedIds) {
      // db-await-in-loop: each row holds its own live scope/workspace authority
      // before locking the memory row, so independent per-row transactions keep
      // lock ordering intact and isolate per-item authorization outcomes.
      const outcome = yield* Result.await(
        safeDb(async (tx): Promise<BulkMemoryItemOutcome> => {
          const target = (
            await tx
              .select({
                organizationId: aiMemories.organizationId,
                scope: aiMemories.scope,
                workspaceId: aiMemories.workspaceId,
              })
              .from(aiMemories)
              .where(
                and(
                  eq(aiMemories.id, memoryId),
                  eq(aiMemories.organizationId, session.activeOrganizationId),
                ),
              )
              .limit(1)
          ).at(0);
          if (!target) {
            return "not_found";
          }
          if (action === "delete") {
            // The hold fence comes before the memory row, in the order a
            // matter deletion takes them.
            await lockLegalHoldOrganization({
              tx,
              organizationId: target.organizationId,
              mode: "share",
            });
          }
          if (
            !(await holdCurrentMemoryWriteAuthority({
              organizationId: target.organizationId,
              permissions: MEMORY_BULK_PERMISSIONS[target.scope],
              scope: target.scope,
              tx,
              userId: user.id,
              workspaceId: target.workspaceId,
            }))
          ) {
            return "forbidden";
          }

          const lock = await withAggregateLock({
            aggregate: "memory",
            id: { id: memoryId, organizationId: target.organizationId },
            mode: "update",
            tx,
          });
          if (lock.status !== "locked") {
            return "not_found";
          }

          const row = (
            await tx
              .select({
                organizationId: aiMemories.organizationId,
                scope: aiMemories.scope,
                status: aiMemories.status,
                userId: aiMemories.userId,
                workspaceId: aiMemories.workspaceId,
              })
              .from(aiMemories)
              .where(eq(aiMemories.id, memoryId))
              .limit(1)
          ).at(0);
          if (!row) {
            return "not_found";
          }
          if (
            row.organizationId !== target.organizationId ||
            row.scope !== target.scope ||
            row.workspaceId !== target.workspaceId ||
            !canManageMemory({
              accessibleWorkspaces,
              currentUserId: user.id,
              memberRole,
              memory: row,
            })
          ) {
            return "forbidden";
          }

          if (action === "archive") {
            // Keep suggestion dismissal separate from bulk archive so unapproved
            // suggestions are never silently deleted or exposed in archived lists.
            if (row.status === "suggested") {
              return "skipped";
            }
            if (row.status === "archived") {
              return "updated";
            }
            const transitioned = await transitionLifecycle({
              tx,
              spec: AI_MEMORY_BULK_LIFECYCLE,
              id: memoryId,
              moves: { status: { from: ["active", "stale"], to: "archived" } },
              set: { archivedAt: new Date() },
              recordTransitionAuditEvent: async (auditTx) => {
                await recordAuditEvent(auditTx, {
                  action: AUDIT_ACTION.UPDATE,
                  resourceType: AUDIT_RESOURCE_TYPE.AI_MEMORY,
                  resourceId: memoryId,
                  workspaceId: row.workspaceId,
                  changes: { status: { old: row.status, new: "archived" } },
                });
              },
            });
            return transitioned.type === "transitioned"
              ? "updated"
              : "not_found";
          }

          const hold = await requireNoHold({
            tx,
            organizationId: row.organizationId,
            target: { type: "memory", memoryId },
          });
          if (hold.isErr()) {
            return "held";
          }
          const [deleted] = await tx
            .delete(aiMemories)
            .where(
              and(
                eq(aiMemories.id, memoryId),
                eq(aiMemories.organizationId, session.activeOrganizationId),
                eq(aiMemories.scope, row.scope),
                row.userId === null
                  ? isNull(aiMemories.userId)
                  : eq(aiMemories.userId, row.userId),
                row.workspaceId === null
                  ? isNull(aiMemories.workspaceId)
                  : eq(aiMemories.workspaceId, row.workspaceId),
              ),
            )
            .returning({ id: aiMemories.id });
          if (!deleted) {
            return "not_found";
          }
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.DELETE,
            resourceType: AUDIT_RESOURCE_TYPE.AI_MEMORY,
            resourceId: deleted.id,
            workspaceId: row.workspaceId,
            changes: { deleted: { old: null, new: null } },
          });
          return "deleted";
        }),
      );
      results.push({ id: memoryId, outcome });
    }

    return Result.ok({ results });
  },
);

export default bulkMutateMemories;
