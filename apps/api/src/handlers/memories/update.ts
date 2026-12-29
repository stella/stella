import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { MEMORY_CONTENT_MAX_CHARS } from "@stll/api-contract/memory-search";
import type { PermissionInput } from "@stll/permissions";

import { aiMemories } from "@/api/db/schema";
import type { AiMemoryKind, AiMemoryScope } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { canManageMemory } from "@/api/handlers/memories/authorization";
import { MEMORY_RESOURCE_SET_UPDATES } from "@/api/handlers/memories/realtime";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { AuditRecorder, FieldDiffs } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { AI_MEMORY_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { sanitizePersonMemoryContent } from "@/api/lib/memory/memory-content-safety";
import { createMemoryDedupIdentity } from "@/api/lib/memory/memory-dedup";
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
  description:
    "Change one assistant memory: accept a suggested memory (status " +
    "active), permanently dismiss a suggested memory (status archived " +
    "deletes an unapproved suggestion rather than archiving it), retire " +
    "an active or stale memory (status archived, reversible by setting " +
    "status active again before editing its content), pin or unpin it, " +
    "or edit its content. Firm-wide memory needs firm-memory permission, " +
    "matter memory needs permission to update that active matter.",
  permissions: { chat: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    confirmation: "required",
    reason: "assistant_memory",
    consumesServices: false,
  },
  realtime: MEMORY_RESOURCE_SET_UPDATES,
  params: v.object({ memoryId: resourceIdSchema("aiMemory") }),
  body: v.object({
    // Accept a suggestion (-> active) or dismiss/retire it (-> archived).
    // "suggested" is a machine-only state.
    status: v.optional(v.picklist(["active", "archived"])),
    pinned: v.optional(v.boolean()),
    content: v.optional(
      v.pipe(v.string(), v.minLength(1), v.maxLength(MEMORY_CONTENT_MAX_CHARS)),
    ),
  }),
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["memory"],
  },
} satisfies HandlerConfig;

const REDACTED_AUDIT_VALUE = "[redacted]";
const MEMORY_UPDATE_PERMISSIONS = {
  organization: { firmMemory: ["update"] },
  user: { chat: ["update"] },
  workspace: { chat: ["update"], workspace: ["update"] },
} satisfies Record<AiMemoryScope, PermissionInput>;

type DismissSuggestedMemoryOptions = {
  memoryId: SafeId<"aiMemory">;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  tx: Transaction;
  workspaceId: SafeId<"workspace"> | null;
};

/**
 * Unapproved suggestions are private to their creator; transitioning them to
 * `archived` would drop the `status = 'suggested'` RLS guard and expose them
 * to other matter members. Dismissing deletes the row instead, unless a
 * legal hold retains it.
 */
const dismissSuggestedMemory = async ({
  memoryId,
  organizationId,
  recordAuditEvent,
  tx,
  workspaceId,
}: DismissSuggestedMemoryOptions) => {
  const hold = await requireNoHold({
    tx,
    organizationId,
    target: { type: "memory", memoryId },
  });
  if (hold.isErr()) {
    return { type: "held", error: hold.error } as const;
  }
  const [dismissed] = await tx
    .delete(aiMemories)
    .where(and(eq(aiMemories.id, memoryId), eq(aiMemories.status, "suggested")))
    .returning({ id: aiMemories.id });
  if (!dismissed) {
    return { type: "not_found" } as const;
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.DELETE,
    resourceType: AUDIT_RESOURCE_TYPE.AI_MEMORY,
    resourceId: dismissed.id,
    workspaceId,
    changes: { status: { old: "suggested", new: null } },
    metadata: { reason: "suggestion_dismissed" },
  });
  return { type: "updated", id: dismissed.id } as const;
};

type MemoryDedupRow = {
  kind: AiMemoryKind;
  scope: AiMemoryScope;
  sourceDataWorkspaceIds: readonly SafeId<"workspace">[];
  userId: SafeId<"user"> | null;
  workspaceId: SafeId<"workspace"> | null;
};

const computeUpdatedMemoryDedupIdentity = (
  row: MemoryDedupRow,
  sanitizedContent: string,
) => {
  const common = {
    kind: row.kind,
    content: sanitizedContent,
    sourceDataWorkspaceIds: row.sourceDataWorkspaceIds,
  } as const;
  if (row.scope === "organization") {
    return createMemoryDedupIdentity({
      ...common,
      scope: row.scope,
      userId: null,
      workspaceId: null,
    });
  }
  if (row.scope === "user" && row.userId !== null) {
    return createMemoryDedupIdentity({
      ...common,
      scope: row.scope,
      userId: row.userId,
      workspaceId: null,
    });
  }
  if (row.scope === "workspace" && row.workspaceId !== null) {
    return createMemoryDedupIdentity({
      ...common,
      scope: row.scope,
      userId: null,
      workspaceId: row.workspaceId,
    });
  }
  return panic("Invalid memory scope identity");
};

type BuildMemoryUpdatePatchOptions = {
  body: {
    pinned?: boolean | undefined;
    status?: "active" | "archived" | undefined;
  };
  row: MemoryDedupRow & {
    content: string;
    pinned: boolean;
    status: "suggested" | "active" | "stale" | "archived";
  };
  sanitizedContent: string | undefined;
};

const buildMemoryUpdatePatch = ({
  body,
  row,
  sanitizedContent,
}: BuildMemoryUpdatePatchOptions) => {
  const nextContent =
    sanitizedContent !== undefined && sanitizedContent !== row.content
      ? sanitizedContent
      : undefined;
  const contentChanged = nextContent !== undefined;
  const statusChanged = body.status !== undefined && body.status !== row.status;
  const pinnedChanged = body.pinned !== undefined && body.pinned !== row.pinned;
  if (!(contentChanged || statusChanged || pinnedChanged)) {
    return null;
  }

  const dedupIdentity =
    nextContent !== undefined
      ? computeUpdatedMemoryDedupIdentity(row, nextContent)
      : undefined;
  const archiving = statusChanged && body.status === "archived";
  const activating = statusChanged && body.status === "active";

  const set = {
    ...(statusChanged ? { status: body.status } : {}),
    ...(pinnedChanged ? { pinned: body.pinned } : {}),
    ...(nextContent !== undefined
      ? {
          content: nextContent,
          ...(dedupIdentity
            ? {
                dedupKey: dedupIdentity.dedupKey,
                sourceDataWorkspaceIds: dedupIdentity.sourceDataWorkspaceIds,
              }
            : {}),
        }
      : {}),
    ...(archiving ? { archivedAt: new Date() } : {}),
    ...(activating ? { archivedAt: null } : {}),
  };

  const changes: FieldDiffs = {
    ...(statusChanged ? { status: { old: row.status, new: body.status } } : {}),
    ...(pinnedChanged ? { pinned: { old: row.pinned, new: body.pinned } } : {}),
    ...(contentChanged
      ? {
          content: {
            old: REDACTED_AUDIT_VALUE,
            new: REDACTED_AUDIT_VALUE,
          },
        }
      : {}),
  };

  return { changes, set };
};

const updateMemory = createSafeRootHandler(
  config,
  async function* ({
    body,
    getAccessibleWorkspaces,
    memberRole,
    params,
    recordAuditEvent,
    safeDb,
    user,
  }) {
    // An edited body re-enters future prompts, so re-run the same fail-closed
    // sanitizer the create paths use before opening the transaction.
    let sanitizedContent: string | undefined;
    if (body.content !== undefined) {
      const sanitized = sanitizePersonMemoryContent(body.content);
      if (Result.isError(sanitized)) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: "Memory content contains disallowed sequences",
          }),
        );
      }
      sanitizedContent = sanitized.value;
    }

    const accessibleWorkspaces = yield* Result.await(
      Result.tryPromise(async () => await getAccessibleWorkspaces()),
    );

    const updateResult = yield* Result.ok(
      await safeDb(async (tx) => {
        // Read only the immutable ownership fields before locking. The live
        // authority hold must precede the memory-row lock so archive, deletion,
        // and member offboarding cannot commit between the final check and write.
        const targets = await tx
          .select({
            organizationId: aiMemories.organizationId,
            scope: aiMemories.scope,
            workspaceId: aiMemories.workspaceId,
          })
          .from(aiMemories)
          .where(eq(aiMemories.id, params.memoryId))
          .limit(1);
        const target = targets.at(0);
        if (!target) {
          return { type: "not_found" } as const;
        }
        if (body.status === "archived") {
          // Dismissing a suggestion deletes it. The hold fence comes before
          // the memory row, in the order a matter deletion takes them.
          await lockLegalHoldOrganization({
            tx,
            organizationId: target.organizationId,
            mode: "share",
          });
        }
        if (
          !(await holdCurrentMemoryWriteAuthority({
            organizationId: target.organizationId,
            permissions: MEMORY_UPDATE_PERMISSIONS[target.scope],
            scope: target.scope,
            tx,
            userId: user.id,
            workspaceId: target.workspaceId,
          }))
        ) {
          return { type: "forbidden" } as const;
        }

        const lock = await withAggregateLock({
          aggregate: "memory",
          id: {
            id: params.memoryId,
            organizationId: target.organizationId,
          },
          mode: "update",
          tx,
        });
        if (lock.status !== "locked") {
          return { type: "not_found" } as const;
        }

        // Lock the row that drives authorization, lifecycle validation, dedup,
        // mutation, and audit. No curator or concurrent PATCH can change its
        // status between those decisions and the write.
        const existing = await tx
          .select({
            content: aiMemories.content,
            kind: aiMemories.kind,
            organizationId: aiMemories.organizationId,
            pinned: aiMemories.pinned,
            scope: aiMemories.scope,
            sourceDataWorkspaceIds: aiMemories.sourceDataWorkspaceIds,
            status: aiMemories.status,
            userId: aiMemories.userId,
            workspaceId: aiMemories.workspaceId,
          })
          .from(aiMemories)
          .where(eq(aiMemories.id, params.memoryId))
          .limit(1);

        const row = existing.at(0);
        if (!row) {
          return { type: "not_found" } as const;
        }
        if (
          row.organizationId !== target.organizationId ||
          row.scope !== target.scope ||
          row.workspaceId !== target.workspaceId
        ) {
          return { type: "forbidden" } as const;
        }

        if (
          !canManageMemory({
            accessibleWorkspaces,
            currentUserId: user.id,
            memberRole,
            memory: row,
          })
        ) {
          return { type: "forbidden" } as const;
        }

        if (row.status === "suggested" && body.status === "archived") {
          return await dismissSuggestedMemory({
            memoryId: params.memoryId,
            organizationId: row.organizationId,
            recordAuditEvent,
            tx,
            workspaceId: row.workspaceId,
          });
        }

        if (sanitizedContent !== undefined && row.status === "archived") {
          return { type: "archived_content" } as const;
        }

        const patch = buildMemoryUpdatePatch({ body, row, sanitizedContent });
        if (patch === null) {
          return { type: "updated", id: params.memoryId } as const;
        }
        const [result] = await tx
          .update(aiMemories)
          .set(patch.set)
          .where(eq(aiMemories.id, params.memoryId))
          .returning({ id: aiMemories.id });

        if (!result) {
          return { type: "not_found" } as const;
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.AI_MEMORY,
          resourceId: result.id,
          workspaceId: row.workspaceId,
          changes: patch.changes,
        });

        return { type: "updated", id: result.id } as const;
      }),
    );

    if (Result.isError(updateResult)) {
      if (
        DatabaseError.is(updateResult.error) &&
        updateResult.error.code === PG_ERROR.UNIQUE_VIOLATION
      ) {
        return Result.err(
          new HandlerError({
            status: 409,
            message: "An identical memory already exists",
          }),
        );
      }
      return Result.err(updateResult.error);
    }
    const outcome = updateResult.value;
    switch (outcome.type) {
      case "updated":
        return Result.ok({ id: outcome.id });
      case "not_found":
        return Result.err(
          new HandlerError({ status: 404, message: "Memory not found" }),
        );
      case "forbidden":
        return Result.err(
          new HandlerError({ status: 403, message: "Forbidden" }),
        );
      case "held":
        return Result.err(legalHoldRefusal(outcome.error));
      case "archived_content":
        return Result.err(
          new HandlerError({
            status: 409,
            message: "Archived memories must be restored before editing",
          }),
        );
      default: {
        outcome satisfies never;
        return panic(`Unhandled outcome: ${String(outcome)}`);
      }
    }
  },
);

export default updateMemory;
