import { panic, Result } from "better-result";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import * as v from "valibot";

import { lifecycleIs, lifecycleIsNot } from "@/api/db/literal-comparison";
import { BILLING_STATUS, timeEntries } from "@/api/db/schema";
import { timeEntryRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import { UNPRICED_TIME_ENTRY_CURRENCY } from "@/api/lib/billing-constants";
import { getTimePolicyViolation, readTimePolicy } from "@/api/lib/billing-time";
import type { TimePolicy } from "@/api/lib/billing-time";
import { recordBillingCapCrossings } from "@/api/lib/billing/arrangements";
import {
  rateLookupKey,
  resolveRatesInTransaction,
} from "@/api/lib/billing/rates";
import {
  guardRunningTimeEntries,
  timeEntryIsRunning,
} from "@/api/lib/billing/time-entry-running";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  lockBatchTimeEntryCandidates,
  lockRowsForWrite,
  lockUnbillableRateCandidates,
} from "@/api/lib/db/aggregate-lock";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionBatch } from "@/api/lib/db/transitions";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";
import { formatTodayInTimeZone } from "@/api/lib/timezone";

const batchUpdateBodySchema = v.object({
  ids: v.pipe(
    v.array(resourceIdSchema("timeEntry")),
    v.minLength(1),
    v.maxLength(200),
  ),
  action: v.picklist([
    "approve",
    "revert_to_draft",
    "mark_billable",
    "mark_non_billable",
  ]),
});

type BatchAction =
  "approve" | "revert_to_draft" | "mark_billable" | "mark_non_billable";

const buildBatchEvents = (
  rows: { id: SafeId<"timeEntry"> }[],
  action: UniformBatchAction,
  rateChanges?: ReadonlyMap<
    SafeId<"timeEntry">,
    {
      newCurrency: string;
      newRateAtEntry: number;
      oldCurrency: string;
      oldRateAtEntry: number;
    }
  >,
): AuditEvent[] => {
  const changes = batchChangesFor(action);
  const events: AuditEvent[] = [];
  for (const row of rows) {
    const rateChange = rateChanges?.get(row.id);
    events.push({
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
      resourceId: row.id,
      changes:
        rateChange === undefined
          ? changes
          : {
              ...changes,
              rateAtEntry: {
                old: rateChange.oldRateAtEntry,
                new: rateChange.newRateAtEntry,
              },
              currency: {
                old: rateChange.oldCurrency,
                new: rateChange.newCurrency,
              },
            },
    });
  }
  return events;
};

// Approval records each entry's own previous status, read under its lock.
type UniformBatchAction = Exclude<BatchAction, "approve">;

const batchChangesFor = (
  action: UniformBatchAction,
): Record<string, { old: unknown; new: unknown }> => {
  if (action === "revert_to_draft") {
    return {
      status: {
        old: BILLING_STATUS.APPROVED,
        new: BILLING_STATUS.DRAFT,
      },
    };
  }
  if (action === "mark_billable") {
    return { billable: { old: false, new: true } };
  }
  return { billable: { old: true, new: false } };
};

type PolicyCandidate = {
  dateWorked: string;
  narrative: string;
  timezoneId: string;
};

type BatchPolicyCheckOptions = {
  candidates: readonly PolicyCandidate[];
  policy: TimePolicy;
  now: Date;
  checkNarrative: boolean;
};

const getBatchPolicyViolation = ({
  candidates,
  policy,
  now,
  checkNarrative,
}: BatchPolicyCheckOptions): HandlerError<400> | null => {
  for (const entry of candidates) {
    const today = formatTodayInTimeZone({ timezoneId: entry.timezoneId, now });
    if (Result.isError(today)) {
      return today.error;
    }
    const violation = getTimePolicyViolation({
      policy,
      dateWorked: entry.dateWorked,
      today: today.value,
      canApprove: true,
      narrative: checkNarrative ? entry.narrative : undefined,
    });
    if (violation) {
      return violation;
    }
  }
  return null;
};

const batchUpdate = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Apply one action to up to 200 time entries in a matter at once: " +
      "approve, revert_to_draft, mark_billable, or mark_non_billable. " +
      "approve takes submitted entries, and drafts only when they are the " +
      "caller's own. " +
      "Entries that are not in the action's starting state are skipped and " +
      "only the number of changed rows is returned. Approval is refused " +
      "while any selected entry has a running timer or a billable entry has " +
      "no rate; mark_billable re-resolves each entry's rate and is refused " +
      "when one of them has no effective rate.",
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
    body: batchUpdateBodySchema,
  },
  async function* ({
    safeDb,
    session,
    user,
    workspaceId,
    body,
    recordAuditEvent,
  }) {
    const { ids, action } = body;
    const policy = yield* Result.await(
      readTimePolicy({
        safeDb,
        organizationId: session.activeOrganizationId,
      }),
    );
    const now = new Date();

    const condition = and(
      eq(timeEntries.workspaceId, workspaceId),
      inArray(timeEntries.id, ids),
    );

    // Submitted entries are approvable; a draft only by its own timekeeper,
    // who approves their own work in one step. Others' drafts are skipped.
    const approvable = or(
      lifecycleIs(timeEntries.status, BILLING_STATUS.SUBMITTED),
      and(
        lifecycleIs(timeEntries.status, BILLING_STATUS.DRAFT),
        eq(timeEntries.userId, user.id),
      ),
    );

    switch (action) {
      case "approve": {
        const rows = yield* Result.await(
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
                  status: timeEntries.status,
                  billable: timeEntries.billable,
                  currency: timeEntries.currency,
                  dateWorked: timeEntries.dateWorked,
                  narrative: timeEntries.narrative,
                  timezoneId: timeEntries.timezoneId,
                  running: timeEntryIsRunning(),
                })
                .from(timeEntries)
                .where(and(condition, approvable))
                .limit(ids.length),
            });
            const blockers = locked.rows;
            const violation = getBatchPolicyViolation({
              candidates: blockers,
              policy,
              now,
              checkNarrative: true,
            });
            if (violation) {
              return { type: "policy" as const, error: violation, rows: [] };
            }
            const hasRunningTimer = blockers.some((entry) => entry.running);
            if (hasRunningTimer) {
              return { type: "running_timer" as const, rows: [] };
            }
            const hasUnpricedEntry = blockers.some(
              (entry) =>
                entry.billable &&
                entry.currency === UNPRICED_TIME_ENTRY_CURRENCY,
            );
            if (hasUnpricedEntry) {
              return { type: "unpriced" as const, rows: [] };
            }
            // The rows were locked when read, so each one's status then is
            // the status the approval moves it from.
            const previousStatus = new Map(
              blockers.map(({ id, status }) => [id, status]),
            );
            const updated = await transitionBatch({
              tx,
              spec: TRANSITIONS.timeEntries,
              ids: locked.ids,
              options: {
                from: [BILLING_STATUS.DRAFT, BILLING_STATUS.SUBMITTED],
                to: BILLING_STATUS.APPROVED,
                guard:
                  and(condition, approvable) ??
                  panic("Batch approval eligibility predicate must exist"),
                set: {
                  approvedByUserId: user.id,
                  approvedAt: now,
                  returnedAt: null,
                  returnedByUserId: null,
                  returnComment: null,
                },
              },
              recordTransitionAuditEvent: async (auditTx, changed) => {
                await recordAuditEvent(
                  auditTx,
                  changed.map(({ id }) => ({
                    action: AUDIT_ACTION.UPDATE,
                    resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
                    resourceId: id,
                    changes: {
                      status: {
                        old:
                          previousStatus.get(id) ??
                          panic(
                            "An approved entry was not among the locked rows",
                          ),
                        new: BILLING_STATUS.APPROVED,
                      },
                    },
                  })),
                );
              },
            });
            await recordBillingCapCrossings(tx, {
              workspaceId,
              recordAuditEvent,
            });
            return { type: "updated" as const, rows: updated };
          }),
        );
        if (rows.type === "policy") {
          return Result.err(rows.error);
        }
        if (rows.type === "unpriced") {
          return Result.err(
            new HandlerError({
              status: 400,
              message: "Billable time entries need a rate before approval",
            }),
          );
        }
        if (rows.type === "running_timer") {
          return Result.err(
            new HandlerError({
              status: 400,
              message: "Stop running timers before approval",
            }),
          );
        }
        return Result.ok({ updated: rows.rows.length });
      }

      case "revert_to_draft": {
        const rows = yield* Result.await(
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
            const locked = await lockBatchTimeEntryCandidates(
              tx,
              and(
                condition,
                lifecycleIs(timeEntries.status, BILLING_STATUS.APPROVED),
              ),
              ids.length,
            );
            const violation = getBatchPolicyViolation({
              candidates: locked.rows,
              policy,
              now,
              checkNarrative: false,
            });
            if (violation) {
              return { type: "policy" as const, error: violation };
            }
            const updated = await transitionBatch({
              tx,
              spec: TRANSITIONS.timeEntries,
              ids: locked.ids,
              options: {
                from: [BILLING_STATUS.APPROVED],
                to: BILLING_STATUS.DRAFT,
                guard:
                  and(
                    condition,
                    lifecycleIs(timeEntries.status, BILLING_STATUS.APPROVED),
                  ) ?? panic("Batch revert eligibility predicate must exist"),
                set: {
                  approvedByUserId: null,
                  approvedAt: null,
                },
              },
              recordTransitionAuditEvent: async (auditTx, changed) => {
                await recordAuditEvent(
                  auditTx,
                  buildBatchEvents([...changed], action),
                );
              },
            });
            await recordBillingCapCrossings(tx, {
              workspaceId,
              recordAuditEvent,
            });
            return { type: "updated" as const, rows: updated };
          }),
        );
        if (rows.type === "policy") {
          return Result.err(rows.error);
        }
        return Result.ok({ updated: rows.rows.length });
      }

      case "mark_billable": {
        const result = yield* Result.await(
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
            const locked = await lockUnbillableRateCandidates(
              tx,
              and(
                condition,
                eq(timeEntries.billable, false),
                lifecycleIsNot(timeEntries.status, BILLING_STATUS.BILLED),
                lifecycleIsNot(timeEntries.status, BILLING_STATUS.WRITTEN_OFF),
              ),
            );
            const candidates = locked.rows;
            const violation = getBatchPolicyViolation({
              candidates,
              policy,
              now,
              checkNarrative: false,
            });
            if (violation) {
              return { type: "policy" as const, error: violation, rows: [] };
            }

            const rateLookups = candidates.flatMap((row) =>
              row.userId
                ? [
                    {
                      dateWorked: row.dateWorked,
                      activityCode: row.activityCode,
                      userId: brandPersistedUserId(row.userId),
                    },
                  ]
                : [],
            );
            const resolvedRates = await resolveRatesInTransaction({
              lookups: rateLookups,
              tx,
              workspaceId,
            });
            const unresolved = candidates.some(
              (row) =>
                !row.userId ||
                !resolvedRates.has(
                  rateLookupKey({
                    dateWorked: row.dateWorked,
                    activityCode: row.activityCode,
                    userId: brandPersistedUserId(row.userId),
                  }),
                ),
            );
            if (unresolved) {
              return { type: "unpriced" as const, rows: [] };
            }

            const rateChanges = new Map<
              SafeId<"timeEntry">,
              {
                newCurrency: string;
                newRateAtEntry: number;
                oldCurrency: string;
                oldRateAtEntry: number;
              }
            >();
            const rateCases = candidates.flatMap((row) => {
              const resolved = row.userId
                ? resolvedRates.get(
                    rateLookupKey({
                      dateWorked: row.dateWorked,
                      activityCode: row.activityCode,
                      userId: brandPersistedUserId(row.userId),
                    }),
                  )
                : undefined;
              if (!resolved) {
                return [];
              }
              if (
                row.currency !== resolved.currency ||
                row.rateAtEntry !== resolved.hourlyRate
              ) {
                rateChanges.set(row.id, {
                  newCurrency: resolved.currency,
                  newRateAtEntry: resolved.hourlyRate,
                  oldCurrency: row.currency,
                  oldRateAtEntry: row.rateAtEntry,
                });
              }
              return [
                {
                  id: row.id,
                  currency: resolved.currency,
                  rateAtEntry: resolved.hourlyRate,
                },
              ];
            });
            const rateAtEntry =
              rateCases.length > 0
                ? sqlCaseFragment({
                    branches: rateCases.map(
                      ({ id, rateAtEntry: rate }) =>
                        sql`WHEN ${eq(timeEntries.id, id)} THEN ${rate}`,
                    ),
                    fallback: sql`${timeEntries.rateAtEntry}`,
                  })
                : undefined;
            const currency =
              rateCases.length > 0
                ? sqlCaseFragment({
                    branches: rateCases.map(
                      ({ id, currency: value }) =>
                        sql`WHEN ${eq(timeEntries.id, id)} THEN ${value}`,
                    ),
                    fallback: sql`${timeEntries.currency}`,
                  })
                : undefined;
            const updated =
              locked.ids.length === 0
                ? []
                : await tx
                    .update(timeEntries)
                    .set({
                      billable: true,
                      ...(rateAtEntry === undefined ? {} : { rateAtEntry }),
                      ...(currency === undefined ? {} : { currency }),
                    })
                    .where(
                      locked.where(
                        and(
                          condition,
                          eq(timeEntries.billable, false),
                          lifecycleIsNot(
                            timeEntries.status,
                            BILLING_STATUS.BILLED,
                          ),
                          lifecycleIsNot(
                            timeEntries.status,
                            BILLING_STATUS.WRITTEN_OFF,
                          ),
                        ),
                      ),
                    )
                    .returning({ id: timeEntries.id });
            await recordAuditEvent(
              tx,
              buildBatchEvents(updated, action, rateChanges),
            );
            await recordBillingCapCrossings(tx, {
              workspaceId,
              recordAuditEvent,
            });
            return { type: "updated" as const, rows: updated };
          }),
        );
        if (result.type === "policy") {
          return Result.err(result.error);
        }
        if (result.type === "unpriced") {
          return Result.err(
            new HandlerError({
              status: 400,
              message: "Billable time entries need a rate before this change",
            }),
          );
        }
        return Result.ok({ updated: result.rows.length });
      }

      case "mark_non_billable": {
        const rows = yield* Result.await(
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
            const locked = await lockBatchTimeEntryCandidates(
              tx,
              and(
                condition,
                eq(timeEntries.billable, true),
                lifecycleIsNot(timeEntries.status, BILLING_STATUS.BILLED),
                lifecycleIsNot(timeEntries.status, BILLING_STATUS.WRITTEN_OFF),
              ),
              ids.length,
            );
            const violation = getBatchPolicyViolation({
              candidates: locked.rows,
              policy,
              now,
              checkNarrative: false,
            });
            if (violation) {
              return { type: "policy" as const, error: violation };
            }
            const updated =
              locked.ids.length === 0
                ? []
                : await tx
                    .update(timeEntries)
                    .set({ billable: false })
                    .where(
                      locked.where(
                        and(
                          condition,
                          eq(timeEntries.billable, true),
                          lifecycleIsNot(
                            timeEntries.status,
                            BILLING_STATUS.BILLED,
                          ),
                          lifecycleIsNot(
                            timeEntries.status,
                            BILLING_STATUS.WRITTEN_OFF,
                          ),
                        ),
                      ),
                    )
                    .returning({ id: timeEntries.id });
            await recordAuditEvent(tx, buildBatchEvents(updated, action));
            await recordBillingCapCrossings(tx, {
              workspaceId,
              recordAuditEvent,
            });
            return { type: "updated" as const, rows: updated };
          }),
        );
        if (rows.type === "policy") {
          return Result.err(rows.error);
        }
        return Result.ok({ updated: rows.rows.length });
      }

      default:
        return Result.err(
          new HandlerError({ status: 400, message: "Invalid action" }),
        );
    }
  },
);

export default batchUpdate;
