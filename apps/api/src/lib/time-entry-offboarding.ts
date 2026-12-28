import { APIError } from "better-auth/api";
import { Result } from "better-result";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import { roundToBillingIncrement } from "@stll/api-contract/billing";
import { ORGANIZATION_LEAVE_REFUSAL_CODE } from "@stll/api-contract/error";

import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import { timeEntries, timeTimers, workspaces } from "@/api/db/schema";
import { runScopedWorkInTransaction } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import {
  DEFAULT_TIME_POLICY,
  getTimePeriodLockError,
} from "@/api/lib/billing-time";
import { recordBillingCapCrossings } from "@/api/lib/billing/arrangements";
import {
  recordDepartingTimers,
  unrecordedTimers,
} from "@/api/lib/billing/departing-timers";
import {
  ownedTimers,
  pauseRunningTimers,
  timerSeconds,
} from "@/api/lib/billing/time-timers";
import type { TimerOwner } from "@/api/lib/billing/time-timers";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockDepartingTimerOwner,
  lockWorkspaceLifecycle,
} from "@/api/lib/db/aggregate-lock";

/**
 * How a person leaves the organization: who the audit names, and what an entry
 * in a locked month does. Removing a member can wait until the month is
 * unlocked; a person who deletes their account cannot unlock it, so their
 * clock pauses with its time and the entry stays as it is.
 */
const TIMER_DEPARTURES = {
  organization_member_removed: {
    execution: {
      performer: {
        type: "service",
        id: "organization-member-removal",
        name: "Organization member removal",
      },
      trigger: { type: "system", source: "organization_member_removal" },
    },
    lockedMonth: "refuse",
  },
  account_deleted: {
    execution: {
      performer: {
        type: "service",
        id: "account-deletion",
        name: "Account deletion",
      },
      trigger: { type: "system", source: "account-deletion" },
    },
    lockedMonth: "keep_entry",
  },
} as const;

type LockedEntryKept = {
  cause: keyof typeof TIMER_DEPARTURES;
  timeEntryId: SafeId<"timeEntry">;
  /** Absent when the entry carries the only record of the clock. */
  timerId: SafeId<"timeTimer"> | undefined;
  workspaceId: SafeId<"workspace"> | null;
};

/** Why a departing person's clock ended without its entry changing. */
const lockedEntryKeptAuditEvent = ({
  cause,
  timeEntryId,
  timerId,
  workspaceId,
}: LockedEntryKept) =>
  ({
    action: AUDIT_ACTION.UPDATE,
    ...(timerId === undefined
      ? {
          resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
          resourceId: timeEntryId,
        }
      : { resourceType: AUDIT_RESOURCE_TYPE.TIME_TIMER, resourceId: timerId }),
    workspaceId,
    metadata: {
      cause,
      reason: ORGANIZATION_LEAVE_REFUSAL_CODE.timerInLockedMonth,
      timeEntryId,
    },
  }) satisfies AuditEvent;

/**
 * The entry a clock runs on, of which a person has at most one, and the
 * matters of it and of the timers, also of those the person no longer reaches.
 */
const readRunningWork = async (tx: Transaction, owner: TimerOwner) => {
  const rows = await unionAll(
    tx
      .select({
        entryId: sql<SafeId<"timeEntry"> | null>`${timeEntries.id}`.as(
          "entry_id",
        ),
        workspaceId: timeEntries.workspaceId,
      })
      .from(timeEntries)
      .where(
        and(
          eq(timeEntries.organizationId, owner.organizationId),
          eq(timeEntries.userId, owner.userId),
          isNotNull(timeEntries.timerStartedAt),
          isNull(timeEntries.timerStoppedAt),
        ),
      ),
    tx
      .selectDistinct({
        entryId: sql<SafeId<"timeEntry"> | null>`NULL::uuid`.as("entry_id"),
        workspaceId: timeTimers.workspaceId,
      })
      .from(timeTimers)
      .where(and(unrecordedTimers(owner), isNotNull(timeTimers.workspaceId))),
  );
  const running = rows.find((row) => row.entryId !== null);
  return {
    activeTimer: running?.entryId
      ? { id: running.entryId, workspaceId: running.workspaceId }
      : undefined,
    workspaceIds: [
      ...new Set(
        rows.flatMap((row) => (row.workspaceId ? [row.workspaceId] : [])),
      ),
    ],
  };
};

/**
 * End every timer of a departing member while the caller's offboarding
 * transaction owns the user/workspace locks: one that runs on an entry stops
 * there, and the time of the others becomes entries
 * that wait for approval.
 */
export const closeRemovedMemberActiveTimer = async ({
  cause = "organization_member_removed",
  organizationId,
  tx: ownerTx,
  userId,
  lockWorkspaces,
}: {
  cause?: keyof typeof TIMER_DEPARTURES;
  organizationId: SafeId<"organization">;
  tx: Transaction;
  userId: SafeId<"user">;
  lockWorkspaces?: (tx: Transaction) => Promise<void>;
}) => {
  const owner = { organizationId, userId };
  const departure = TIMER_DEPARTURES[cause];
  await lockDepartingTimerOwner(ownerTx, owner);

  await lockWorkspaces?.(ownerTx);

  const { activeTimer, workspaceIds } = await readRunningWork(ownerTx, owner);

  return await runScopedWorkInTransaction({
    tx: ownerTx,
    organizationId,
    userId,
    workspaceScope: {
      type: WORKSPACE_ACCESS_MODE.explicit,
      workspaceIds,
    },
    fn: async (tx) => {
      const recordAuditEvent = createBackgroundAuditRecorder({
        execution: departure.execution,
        organizationId,
        userId,
        workspaceId: null,
      });

      if (activeTimer) {
        let workspaceExists = true;
        if (activeTimer.workspaceId !== null) {
          await lockWorkspaceLifecycle(tx, activeTimer.workspaceId);
          const [lockedWorkspace] = await tx
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(eq(workspaces.id, activeTimer.workspaceId))
            .for("update");
          workspaceExists = lockedWorkspace !== undefined;
        }
        const [timer] = workspaceExists
          ? await tx
              .select({
                activityGroup: timeEntries.activityGroup,
                billedMinutes: timeEntries.billedMinutes,
                dateWorked: timeEntries.dateWorked,
                durationMinutes: timeEntries.durationMinutes,
                id: timeEntries.id,
                timerStartedAt: timeEntries.timerStartedAt,
                clock: timeTimers,
              })
              .from(timeEntries)
              .leftJoin(
                timeTimers,
                and(
                  eq(timeTimers.legacyTimeEntryId, timeEntries.id),
                  ownedTimers(owner),
                ),
              )
              .where(
                and(
                  eq(timeEntries.id, activeTimer.id),
                  eq(timeEntries.organizationId, organizationId),
                  eq(timeEntries.userId, userId),
                  isNotNull(timeEntries.timerStartedAt),
                  isNull(timeEntries.timerStoppedAt),
                ),
              )
              .limit(1)
              .for("update", { of: timeEntries })
          : [];

        if (timer?.timerStartedAt) {
          const settings = await tx.query.organizationSettings.findFirst({
            where: { organizationId: { eq: organizationId } },
            columns: {
              timeMinimumUnitMinutes: true,
              timeLockedThroughMonth: true,
            },
          });
          const monthLocked =
            getTimePeriodLockError(
              { ...DEFAULT_TIME_POLICY, ...settings },
              timer.dateWorked,
            ) !== null;
          if (monthLocked && departure.lockedMonth === "refuse") {
            return Result.err(
              new APIError("BAD_REQUEST", {
                error: ORGANIZATION_LEAVE_REFUSAL_CODE.timerInLockedMonth,
                message:
                  "The time period is locked. Move the locked-through month back before removing this member.",
              }),
            );
          }
          if (monthLocked) {
            // The clock pauses below, with every other running one.
            await recordAuditEvent(
              tx,
              lockedEntryKeptAuditEvent({
                cause,
                timeEntryId: timer.id,
                timerId: timer.clock?.id,
                workspaceId: activeTimer.workspaceId,
              }),
            );
          } else {
            const minimumUnitMinutes =
              settings?.timeMinimumUnitMinutes ??
              DEFAULT_TIME_POLICY.timeMinimumUnitMinutes;
            const now = new Date();
            const durationMinutes = Math.max(
              1,
              Math.round(
                (timer.clock
                  ? timerSeconds(timer.clock, now)
                  : (now.getTime() - timer.timerStartedAt.getTime()) / 1000) /
                  60,
              ),
            );
            const billedMinutes =
              timer.activityGroup === TIME_ENTRY_ACTIVITY_GROUP.INTERNAL
                ? 0
                : roundToBillingIncrement(durationMinutes, minimumUnitMinutes);
            await tx
              .update(timeEntries)
              .set({
                durationMinutes,
                billedMinutes,
                timerStartedAt: null,
                timerStoppedAt: now,
              })
              .where(eq(timeEntries.id, timer.id));

            await recordAuditEvent(tx, {
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
              resourceId: timer.id,
              workspaceId: activeTimer.workspaceId,
              changes: {
                timerStartedAt: {
                  old: timer.timerStartedAt.toISOString(),
                  new: null,
                },
                timerStoppedAt: { old: null, new: now.toISOString() },
                durationMinutes: {
                  old: timer.durationMinutes,
                  new: durationMinutes,
                },
                billedMinutes: { old: timer.billedMinutes, new: billedMinutes },
              },
              metadata: { cause },
            });
            if (activeTimer.workspaceId !== null) {
              await recordBillingCapCrossings(tx, {
                workspaceId: activeTimer.workspaceId,
                recordAuditEvent,
              });
            }
          }
        }
      }
      // Read in the person's scope: outside it a connection may see no timers.
      const [held] = await tx
        .select({ id: timeTimers.id })
        .from(timeTimers)
        .where(ownedTimers(owner))
        .limit(1);
      if (held === undefined) {
        return Result.ok(undefined);
      }
      const now = new Date();
      await recordDepartingTimers({ tx, owner, now, cause, recordAuditEvent });
      // What is left runs on an entry of its own.
      await pauseRunningTimers({ tx, owner, now, recordAuditEvent });
      const [remaining] = await tx
        .select({ id: timeTimers.id })
        .from(timeTimers)
        .where(and(ownedTimers(owner), eq(timeTimers.state, "running")))
        .limit(1);
      if (remaining) {
        return Result.err(
          new APIError("BAD_REQUEST", {
            error: "timer_offboarding_incomplete",
            message: "Timers could not be stopped before member removal",
          }),
        );
      }
      return Result.ok(undefined);
    },
  });
};
