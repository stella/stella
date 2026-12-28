import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { lifecycleIs } from "@/api/db/literal-comparison";
import type { SafeDb } from "@/api/db/safe-db-types";
import { BILLING_STATUS, timeEntries } from "@/api/db/schema";
import { timeEntryRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { getTimePolicyViolation, readTimePolicy } from "@/api/lib/billing-time";
import { recordBillingCapCrossings } from "@/api/lib/billing/arrangements";
import {
  canApproveTimeEntries,
  canManageTimeEntry,
} from "@/api/lib/billing/time-entry-authorization";
import { guardRunningTimeEntries } from "@/api/lib/billing/time-entry-running";
import {
  guardTimeEntryVersion,
  timeEntryChanged,
} from "@/api/lib/billing/time-entry-version";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionBatch } from "@/api/lib/db/transitions";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { optionalExpectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { formatTodayInTimeZone } from "@/api/lib/timezone";

const deleteTimeEntryBodySchema = v.object({
  id: resourceIdSchema("timeEntry", {
    description: "Time entry ID to delete or write off",
  }),
  expectedUpdatedAt: optionalExpectedUpdatedAtSchema,
  expectedStatus: v.optional(
    v.pipe(
      v.literal(BILLING_STATUS.DRAFT),
      v.description(
        "Send draft to delete only a draft: an entry that was submitted or " +
          "approved meanwhile is refused instead of written off.",
      ),
    ),
  ),
});

export type DeleteTimeEntryHandlerProps = {
  intent?: "activityUndo";
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  actor: {
    userId: SafeId<"user">;
    memberRole: AuthorizedMemberRole;
  };
  recordAuditEvent: AuditRecorder;
  body: v.InferOutput<typeof deleteTimeEntryBodySchema>;
};

const readEntryForDeletion = async (
  safeDb: SafeDb,
  workspaceId: SafeId<"workspace">,
  entryId: SafeId<"timeEntry">,
) =>
  await safeDb((tx) =>
    tx.query.timeEntries.findFirst({
      where: {
        id: { eq: entryId },
        workspaceId: { eq: workspaceId },
      },
      columns: {
        organizationId: true,
        status: true,
        workItemId: true,
        userId: true,
        dateWorked: true,
        timezoneId: true,
        durationMinutes: true,
        billedMinutes: true,
        rateAtEntry: true,
        currency: true,
        billable: true,
      },
    }),
  );

/** Also the answer for an entry the caller may not manage. */
export const timeEntryNotFound = () =>
  new HandlerError({
    status: 404,
    code: "time_entry_not_found",
    message: "Time entry not found",
  });

// Shared time-entry deletion logic reused by the HTTP handler and the
// `delete_time_entry` MCP tool: a draft is hard-deleted, any other non-billed
// entry is written off, and both paths emit the same audit event.
export const deleteTimeEntryHandler = async function* ({
  safeDb,
  intent,
  workspaceId,
  actor,
  recordAuditEvent,
  body,
}: DeleteTimeEntryHandlerProps) {
  const existing = yield* Result.await(
    readEntryForDeletion(safeDb, workspaceId, body.id),
  );

  if (
    !existing ||
    (intent === "activityUndo" && existing.userId !== actor.userId) ||
    !canManageTimeEntry({
      memberRole: actor.memberRole,
      currentUserId: actor.userId,
      entryUserId: existing.userId,
    })
  ) {
    return Result.err(timeEntryNotFound());
  }

  if (
    body.expectedStatus !== undefined &&
    existing.status !== body.expectedStatus
  ) {
    return Result.err(timeEntryChanged());
  }

  if (
    existing.status !== BILLING_STATUS.DRAFT &&
    !canApproveTimeEntries(actor.memberRole)
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Only draft time entries can be deleted",
      }),
    );
  }

  // A billed entry is attached to an invoice; writing it off here would leave
  // the invoice total stale. Match batch-delete, which excludes BILLED.
  if (existing.status === BILLING_STATUS.BILLED) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Cannot delete a billed entry; revert the invoice first",
      }),
    );
  }

  // An already written-off entry needs no write or policy check.
  if (existing.status === BILLING_STATUS.WRITTEN_OFF) {
    return Result.ok({ deleted: false });
  }

  const policy = yield* Result.await(
    readTimePolicy({ safeDb, organizationId: existing.organizationId }),
  );
  const today = yield* formatTodayInTimeZone({
    timezoneId: existing.timezoneId,
  });
  const policyViolation = getTimePolicyViolation({
    policy,
    dateWorked: existing.dateWorked,
    today,
    canApprove: canApproveTimeEntries(actor.memberRole),
  });
  if (policyViolation) {
    return Result.err(policyViolation);
  }

  const seen = {
    entryId: body.id,
    workspaceId,
    expectedUpdatedAt: body.expectedUpdatedAt,
  };

  if (existing.status === BILLING_STATUS.DRAFT) {
    const deleted = yield* Result.await(
      safeDb(async (tx) => {
        const runningError = await guardRunningTimeEntries({
          tx,
          workspaceId,
          selection: { type: "entries", ids: [body.id] },
          actorUserId: actor.userId,
        });
        if (runningError) {
          return runningError;
        }
        const versionError = await guardTimeEntryVersion(tx, seen);
        if (versionError) {
          return versionError;
        }
        if (intent === "activityUndo") {
          // The running guard holds the same matter and source locks as invoicing.
          const active = await tx.query.workspaces.findFirst({
            where: { id: { eq: workspaceId }, status: { eq: "active" } },
            columns: { id: true },
          });
          if (!active) {
            return timeEntryNotFound();
          }
        }
        const rows = await tx
          .delete(timeEntries)
          .where(
            and(
              eq(timeEntries.id, body.id),
              eq(timeEntries.workspaceId, workspaceId),
              lifecycleIs(timeEntries.status, BILLING_STATUS.DRAFT),
              intent !== "activityUndo" &&
                canApproveTimeEntries(actor.memberRole)
                ? undefined
                : eq(timeEntries.userId, actor.userId),
            ),
          )
          .returning({ id: timeEntries.id });

        if (!rows.at(0)) {
          return timeEntryChanged();
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
          resourceId: body.id,
          changes: {
            deleted: {
              old: {
                ...(intent === "activityUndo"
                  ? { reason: "activity_undo" }
                  : {}),
                workItemId: existing.workItemId,
                dateWorked: existing.dateWorked,
                durationMinutes: existing.durationMinutes,
                billedMinutes: existing.billedMinutes,
                rateAtEntry: existing.rateAtEntry,
                currency: existing.currency,
                billable: existing.billable,
              },
              new: null,
            },
          },
        });
        await recordBillingCapCrossings(tx, { workspaceId, recordAuditEvent });
        return true;
      }),
    );
    if (HandlerError.is(deleted)) {
      return Result.err(deleted);
    }
    return Result.ok({ deleted: true });
  }

  // Non-draft entries get written off instead of deleted
  const writtenOff = yield* Result.await(
    safeDb(async (tx) => {
      const runningError = await guardRunningTimeEntries({
        tx,
        workspaceId,
        selection: { type: "entries", ids: [body.id] },
        actorUserId: actor.userId,
      });
      if (runningError) {
        return runningError;
      }
      const versionError = await guardTimeEntryVersion(tx, seen);
      if (versionError) {
        return versionError;
      }
      const rows = await transitionBatch({
        tx,
        spec: TRANSITIONS.timeEntries,
        ids: [body.id],
        options: {
          from: [existing.status],
          to: BILLING_STATUS.WRITTEN_OFF,
          guard: eq(timeEntries.workspaceId, workspaceId),
        },
        recordTransitionAuditEvent: async (auditTx) => {
          await recordAuditEvent(auditTx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
            resourceId: body.id,
            changes: {
              status: {
                old: existing.status,
                new: BILLING_STATUS.WRITTEN_OFF,
              },
            },
          });
        },
      });
      if (!rows.at(0)) {
        return timeEntryChanged();
      }
      await recordBillingCapCrossings(tx, { workspaceId, recordAuditEvent });
      return true;
    }),
  );

  if (HandlerError.is(writtenOff)) {
    return Result.err(writtenOff);
  }

  return Result.ok({ deleted: false });
};

const deleteTimeEntryById = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Delete a time entry. A draft entry is permanently deleted; an " +
      "approved entry is written off instead (kept for the audit trail, " +
      "excluded from billing). A billed entry cannot be deleted until its " +
      "invoice is reverted. Returns whether the entry was hard-deleted.",
    permissions: { timeEntry: ["delete"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    realtime: timeEntryRealtimeUpdates,
    mcp: { type: "tool", name: "delete_time_entry" },
    body: deleteTimeEntryBodySchema,
  },
  async function* ({
    memberRole,
    safeDb,
    user,
    workspaceId,
    body,
    recordAuditEvent,
  }) {
    return yield* deleteTimeEntryHandler({
      safeDb,
      workspaceId,
      actor: { userId: user.id, memberRole },
      recordAuditEvent,
      body,
    });
  },
);

export default deleteTimeEntryById;
