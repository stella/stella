import { type InferOk, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { lifecycleIs } from "@/api/db/literal-comparison";
import type { SafeDb } from "@/api/db/safe-db-types";
import { BILLING_STATUS, timeEntries } from "@/api/db/schema";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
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

export const deleteTimeEntryBodySchema = v.object({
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
  intent?: {
    type: "activityUndo";
    recordRemoval: (event: AuditEvent) => Promise<HandlerError | undefined>;
  };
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

type Entry = NonNullable<
  InferOk<Awaited<ReturnType<typeof readEntryForDeletion>>>
>;

export const prepareTimeEntryDeletion = async function* (
  props: DeleteTimeEntryHandlerProps,
) {
  const { safeDb, intent, workspaceId, actor, body } = props;
  const existing = yield* Result.await(
    readEntryForDeletion(safeDb, workspaceId, body.id),
  );

  if (
    !existing ||
    (intent?.type === "activityUndo" && existing.userId !== actor.userId) ||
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

  if (existing.status !== BILLING_STATUS.DRAFT) {
    if (intent || !canApproveTimeEntries(actor.memberRole)) {
      return Result.ok({ type: "draftRequired" } as const);
    }
    if (existing.status === BILLING_STATUS.BILLED) {
      return Result.ok({ type: "invoiced" } as const);
    }
  }
  return Result.ok({
    type: "ready",
    remove: () => deleteTimeEntry(props, existing),
  } as const);
};

const deleteTimeEntry = async function* (
  {
    safeDb,
    intent,
    workspaceId,
    actor,
    recordAuditEvent,
    body,
  }: DeleteTimeEntryHandlerProps,
  existing: Entry,
) {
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
        if (intent?.type === "activityUndo") {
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
              intent?.type !== "activityUndo" &&
                canApproveTimeEntries(actor.memberRole)
                ? undefined
                : eq(timeEntries.userId, actor.userId),
            ),
          )
          .returning({ id: timeEntries.id });

        if (!rows.at(0)) {
          return timeEntryChanged();
        }

        const event: AuditEvent = {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
          resourceId: body.id,
          changes: {
            deleted: {
              old: {
                ...(intent?.type === "activityUndo"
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
        };
        if (intent?.type === "activityUndo") {
          const refusal = await intent.recordRemoval(event);
          if (refusal) {
            return refusal;
          }
        } else {
          await recordAuditEvent(tx, event);
        }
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
