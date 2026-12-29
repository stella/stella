import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { MEMORY_CONTENT_MAX_CHARS } from "@stll/api-contract/memory-search";

import { aiMemories } from "@/api/db/schema";
import { MEMORY_RESOURCE_SET_UPDATES } from "@/api/handlers/memories/realtime";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { AI_MEMORY_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { createMemoryDedupIdentity } from "@/api/lib/memory/memory-dedup";
import { MEMORY_CURRENT_STATUSES } from "@/api/lib/memory/memory-read-scope";
import { holdCurrentMemoryWriteAuthority } from "@/api/lib/memory/persist-explicit-memory";
import { PG_ERROR } from "@/api/lib/pg-error";
import {
  lockLegalHoldOrganization,
  requireNoHold,
} from "@/api/lib/workspaces/legal-holds/holds";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";

const config = {
  effect: "write",
  featureAccess: { type: "required", featureId: AI_MEMORY_FEATURE_ID },
  contract: "patch",
  permissions: { chat: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  // Only the person may lift a memory out of the matters it came from, after
  // reading it, so no assistant or client can call this.
  mcp: { type: "internal", reason: "assistant_chat" },
  realtime: MEMORY_RESOURCE_SET_UPDATES,
  params: v.object({ memoryId: resourceIdSchema("aiMemory") }),
  body: v.object({
    // The text the person read and confirmed. A memory edited since is
    // refused rather than released unread.
    content: v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(MEMORY_CONTENT_MAX_CHARS),
    ),
  }),
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["memory"],
  },
} satisfies HandlerConfig;

/**
 * Let one of the caller's own memories apply in all their matters. A memory
 * saved in a matter's chat names that matter as a source, which confines it to
 * chats that include the matter; this clears the sources. The memory stays
 * private to its owner.
 */
const widenMemory = createSafeRootHandler(
  config,
  async function* ({ body, params, recordAuditEvent, safeDb, session, user }) {
    const organizationId = session.activeOrganizationId;
    const written = yield* Result.ok(
      await safeDb(async (tx) => {
        // The hold fence comes before the member and memory rows, in the order
        // a matter deletion takes them.
        await lockLegalHoldOrganization({ tx, organizationId, mode: "share" });
        if (
          !(await holdCurrentMemoryWriteAuthority({
            organizationId,
            permissions: { chat: ["update"] },
            scope: "user",
            tx,
            userId: user.id,
            workspaceId: null,
          }))
        ) {
          return { type: "forbidden" } as const;
        }
        const lock = await withAggregateLock({
          aggregate: "memory",
          id: { id: params.memoryId, organizationId },
          mode: "update",
          tx,
        });
        if (lock.status !== "locked") {
          return { type: "not_found" } as const;
        }
        const ownMemory = and(
          eq(aiMemories.id, params.memoryId),
          eq(aiMemories.organizationId, organizationId),
          eq(aiMemories.scope, "user"),
          eq(aiMemories.userId, user.id),
        );
        const row = (
          await tx
            .select({
              content: aiMemories.content,
              kind: aiMemories.kind,
              sourceDataWorkspaceIds: aiMemories.sourceDataWorkspaceIds,
              status: aiMemories.status,
            })
            .from(aiMemories)
            .where(ownMemory)
            .limit(1)
        ).at(0);
        if (!row) {
          return { type: "not_found" } as const;
        }
        if (!MEMORY_CURRENT_STATUSES.some((status) => status === row.status)) {
          return { type: "not_in_use" } as const;
        }
        if (row.content !== body.content) {
          return { type: "content_changed" } as const;
        }
        if (row.sourceDataWorkspaceIds.length === 0) {
          return { type: "updated" } as const;
        }
        // A hold on a source matter retains the memory through its sources.
        const hold = await requireNoHold({
          tx,
          organizationId,
          target: { type: "memory", memoryId: params.memoryId },
        });
        if (hold.isErr()) {
          return { type: "held", error: hold.error } as const;
        }

        const identity = createMemoryDedupIdentity({
          content: row.content,
          kind: row.kind,
          scope: "user",
          sourceDataWorkspaceIds: [],
          userId: user.id,
          workspaceId: null,
        });
        const [released] = await tx
          .update(aiMemories)
          .set({
            dedupKey: identity.dedupKey,
            sourceDataWorkspaceIds: identity.sourceDataWorkspaceIds,
          })
          .where(ownMemory)
          .returning({ id: aiMemories.id });
        // Row security hides the memory from someone who has just lost one of
        // its source matters.
        if (!released) {
          return { type: "not_found" } as const;
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.AI_MEMORY,
          resourceId: released.id,
          workspaceId: null,
          changes: {
            sourceDataWorkspaceIds: {
              old: row.sourceDataWorkspaceIds,
              new: identity.sourceDataWorkspaceIds,
            },
          },
        });
        return { type: "updated" } as const;
      }),
    );

    if (Result.isError(written)) {
      if (
        DatabaseError.is(written.error) &&
        written.error.code === PG_ERROR.UNIQUE_VIOLATION
      ) {
        return Result.err(
          new HandlerError({
            status: 409,
            code: "memory_already_everywhere",
            message:
              "You already have this memory for all your matters. Delete this one, or restore the other if it is archived.",
          }),
        );
      }
      return Result.err(written.error);
    }
    const outcome = written.value;
    switch (outcome.type) {
      case "updated":
        return Result.ok({ id: params.memoryId });
      case "not_found":
        return Result.err(
          new HandlerError({
            status: 404,
            code: "not_found",
            message: "Memory not found",
          }),
        );
      case "forbidden":
        return Result.err(
          new HandlerError({
            status: 403,
            code: "forbidden",
            message: "Forbidden",
          }),
        );
      case "not_in_use":
        return Result.err(
          new HandlerError({
            status: 409,
            code: "memory_not_in_use",
            message: "Accept or restore this memory first",
          }),
        );
      case "content_changed":
        return Result.err(
          new HandlerError({
            status: 409,
            code: "memory_content_changed",
            message: "This memory changed. Read it again, then confirm.",
          }),
        );
      case "held":
        return Result.err(legalHoldRefusal(outcome.error));
      default:
        outcome satisfies never;
        return panic("Unhandled memory outcome");
    }
  },
);

export default widenMemory;
