import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { lifecycleIs, lifecycleIsNot } from "@/api/db/literal-comparison";
import { BILLING_STATUS, timeEntries } from "@/api/db/schema";
import { timeEntryRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import { getTimePolicyViolation, readTimePolicy } from "@/api/lib/billing-time";
import { recordBillingCapCrossings } from "@/api/lib/billing/arrangements";
import { guardRunningTimeEntries } from "@/api/lib/billing/time-entry-running";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { lockRowsForWrite } from "@/api/lib/db/aggregate-lock";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionBatch } from "@/api/lib/db/transitions";
import { formatTodayInTimeZone } from "@/api/lib/timezone";

const batchDeleteBodySchema = v.object({
  ids: v.pipe(
    v.array(resourceIdSchema("timeEntry")),
    v.minLength(1),
    v.maxLength(200),
  ),
});

const buildBatchDeleteEvents = (params: {
  deleted: { id: SafeId<"timeEntry"> }[];
  writtenOff: { id: SafeId<"timeEntry"> }[];
}): AuditEvent[] => {
  const events: AuditEvent[] = [];
  for (const row of params.deleted) {
    events.push({
      action: AUDIT_ACTION.DELETE,
      resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
      resourceId: row.id,
      changes: {
        deleted: {
          old: { reason: "batch_delete_draft" },
          new: null,
        },
      },
    });
  }
  for (const row of params.writtenOff) {
    events.push({
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
      resourceId: row.id,
      changes: {
        status: {
          old: null,
          new: BILLING_STATUS.WRITTEN_OFF,
        },
      },
    });
  }
  return events;
};

const batchDelete = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Delete or write off many time entries in one matter at once: draft " +
      "entries are permanently deleted and every other unbilled entry is " +
      "written off. Billed, already written-off, and unknown ids are skipped " +
      "without an error and there is no per-entry ownership check, so the " +
      "returned count is the only report of what happened.",
    permissions: { timeEntry: ["approve"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    realtime: timeEntryRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "billing_admin",
      consumesServices: false,
    },
    access: "write",
    body: batchDeleteBodySchema,
  },
  async function* ({
    safeDb,
    session,
    user,
    workspaceId,
    body,
    recordAuditEvent,
  }) {
    const { ids } = body;
    const policy = yield* Result.await(
      readTimePolicy({
        safeDb,
        organizationId: session.activeOrganizationId,
      }),
    );
    const now = new Date();
    // Draft entries: hard delete. Non-draft: write off.
    // Wrapped in a transaction for atomicity.
    const updated = yield* Result.await(
      safeDb(async (tx) => {
        const runningError = await guardRunningTimeEntries({
          tx,
          workspaceId,
          selection: { type: "entries", ids },
          actorUserId: user.id,
        });
        if (runningError) {
          return { type: "policy" as const, error: runningError, rows: [] };
        }
        const locked = await lockRowsForWrite({
          table: timeEntries,
          query: tx
            .select({
              id: timeEntries.id,
              dateWorked: timeEntries.dateWorked,
              timezoneId: timeEntries.timezoneId,
            })
            .from(timeEntries)
            .where(
              and(
                eq(timeEntries.workspaceId, workspaceId),
                inArray(timeEntries.id, ids),
                lifecycleIsNot(timeEntries.status, BILLING_STATUS.BILLED),
                lifecycleIsNot(timeEntries.status, BILLING_STATUS.WRITTEN_OFF),
              ),
            )
            .limit(ids.length),
        });
        for (const entry of locked.rows) {
          const today = formatTodayInTimeZone({
            timezoneId: entry.timezoneId,
            now,
          });
          if (Result.isError(today)) {
            return { type: "policy" as const, error: today.error };
          }
          const violation = getTimePolicyViolation({
            policy,
            dateWorked: entry.dateWorked,
            today: today.value,
            canApprove: true,
          });
          if (violation) {
            return { type: "policy" as const, error: violation };
          }
        }

        // Only the locked entries passed the policy check: drafts among them
        // are deleted and the rest written off.
        const deleted =
          locked.ids.length === 0
            ? []
            : await tx
                .delete(timeEntries)
                .where(
                  locked.where(
                    and(
                      eq(timeEntries.workspaceId, workspaceId),
                      lifecycleIs(timeEntries.status, BILLING_STATUS.DRAFT),
                    ),
                  ),
                )
                .returning({ id: timeEntries.id });

        const writtenOff =
          locked.ids.length === 0
            ? []
            : await transitionBatch({
                tx,
                spec: TRANSITIONS.timeEntries,
                ids: locked.ids,
                options: {
                  from: [BILLING_STATUS.SUBMITTED, BILLING_STATUS.APPROVED],
                  to: BILLING_STATUS.WRITTEN_OFF,
                  guard: eq(timeEntries.workspaceId, workspaceId),
                },
                recordTransitionAuditEvent: async (auditTx, changed) => {
                  await recordAuditEvent(
                    auditTx,
                    buildBatchDeleteEvents({
                      deleted,
                      writtenOff: [...changed],
                    }),
                  );
                },
              });

        if (writtenOff.length === 0) {
          await recordAuditEvent(
            tx,
            buildBatchDeleteEvents({ deleted, writtenOff: [] }),
          );
        }
        await recordBillingCapCrossings(tx, { workspaceId, recordAuditEvent });

        return {
          type: "updated" as const,
          count: deleted.length + writtenOff.length,
        };
      }),
    );

    if (updated.type === "policy") {
      return Result.err(updated.error);
    }
    return Result.ok({ updated: updated.count });
  },
);

export default batchDelete;
