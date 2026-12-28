import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { TIME_ENTRY_NARRATIVE_MAX_LENGTH } from "@stll/api-contract/billing";
import {
  keyboardTimerAction,
  keyboardTimerActionSchemaFor,
} from "@stll/api-contract/timer-activity";

import { lifecycleIs } from "@/api/db/literal-comparison";
import type { SafeDb } from "@/api/db/safe-db-types";
import {
  BILLING_STATUS,
  TIME_ENTRY_SOURCE,
  timeEntries,
  timeTimerConfirmations,
  timeTimers,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { announceTimerChange } from "@/api/lib/billing/timer-changes";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { lockTimerOwner } from "@/api/lib/db/aggregate-lock";
import { readLeading } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import { hasCurrentTimerMatterAccess } from "@/api/lib/time-entry-timer-access";

export const timerParams = v.object({ id: resourceIdSchema("timeTimer") });
export const keyboardTimerBody = keyboardTimerActionSchemaFor(
  timerParams.entries.id,
);
export const timerDetails = v.object({
  matterId: v.optional(v.nullable(resourceIdSchema("workspace"))),
  description: v.optional(
    v.nullable(
      v.pipe(v.string(), v.maxLength(TIME_ENTRY_NARRATIVE_MAX_LENGTH)),
    ),
  ),
});

export type TimerOwner = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

// Ownership is deliberately independent of the organization's administrative role.
export const ownedTimers = ({ organizationId, userId }: TimerOwner) =>
  and(
    eq(timeTimers.organizationId, organizationId),
    eq(timeTimers.userId, userId),
  );

/** The owner's running timer; at most one runs at a time. */
export const runningTimers = (owner: TimerOwner) =>
  and(ownedTimers(owner), lifecycleIs(timeTimers.state, "running"));

export const timerNotFound = (caller: "owner" | "admin" = "owner") =>
  new HandlerError({
    status: 404,
    code: "time_timer_not_found",
    message: "Timer not found",
    hint:
      caller === "admin"
        ? "List organization running timers with time-timers.admin.list before choosing a timer ID."
        : "List your timers before choosing a timer ID.",
  });

type ReadOwnedTimerOptions = {
  tx: Transaction;
  owner: TimerOwner;
  id: SafeId<"timeTimer">;
  lock?: "update" | "advisory";
};
export const readOwnedTimer = async ({
  tx,
  owner,
  id,
  lock = "update",
}: ReadOwnedTimerOptions) => {
  const query = tx
    .select()
    .from(timeTimers)
    .where(and(ownedTimers(owner), eq(timeTimers.id, id)))
    .limit(1);
  // Admin completion has DELETE permission only; the owner advisory lock
  // serializes its read with every timer mutation without an UPDATE policy.
  const [timer] = lock === "update" ? await query.for("update") : await query;
  return timer;
};

export const timerSeconds = (
  timer: typeof timeTimers.$inferSelect,
  now: Date,
) => {
  switch (timer.state) {
    case "paused":
      return timer.accumulatedSeconds;
    case "running": {
      const resumedAt = timer.lastResumedAt;
      if (!resumedAt) {
        return panic("Running timer has no resume timestamp");
      }
      return (
        timer.accumulatedSeconds +
        Math.max(0, Math.floor((now.getTime() - resumedAt.getTime()) / 1000))
      );
    }
    default:
      timer.state satisfies never;
      return panic("Unknown timer state");
  }
};

export const timerItem = (timer: typeof timeTimers.$inferSelect) => ({
  id: timer.id,
  matterId: timer.workspaceId,
  description: timer.description,
  state: timer.state,
  startedAt: timer.startedAt.toISOString(),
  accumulatedSeconds: timer.accumulatedSeconds,
  lastResumedAt: timer.lastResumedAt?.toISOString() ?? null,
  createdAt: timer.createdAt.toISOString(),
  updatedAt: timer.updatedAt.toISOString(),
});

type TimerProjectionSource = Omit<
  typeof timeTimers.$inferSelect,
  "workspaceId"
> & {
  matterId: (typeof timeTimers.$inferSelect)["workspaceId"];
};
const UNPROJECTED_TIMER_COLUMNS = [
  "organizationId",
  "userId",
  "legacyTimeEntryId",
] as const satisfies readonly (keyof TimerProjectionSource)[];
type MissingTimerColumn = UnprojectedColumns<
  TimerProjectionSource,
  ReturnType<typeof timerItem>,
  (typeof UNPROJECTED_TIMER_COLUMNS)[number]
>;
type UnexpectedTimerColumn = UnbackedProjectionKeys<
  TimerProjectionSource,
  ReturnType<typeof timerItem>,
  (typeof UNPROJECTED_TIMER_COLUMNS)[number]
>;
true satisfies MissingTimerColumn extends never ? true : never;
true satisfies UnexpectedTimerColumn extends never ? true : never;

// A migrated timer runs on its original draft entry. Submitting or approving
// that entry takes this owner lock and refuses a running timer, so under the
// lock a resume sees whether the entry is still a draft it may run on.
const linkedEntryIsDraft = async (
  tx: Transaction,
  owner: TimerOwner,
  timer: typeof timeTimers.$inferSelect,
) => {
  if (timer.legacyTimeEntryId === null) {
    return true;
  }
  const [entry] = await tx
    .select({ status: timeEntries.status })
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.id, timer.legacyTimeEntryId),
        eq(timeEntries.organizationId, owner.organizationId),
        eq(timeEntries.userId, owner.userId),
      ),
    )
    .limit(1);
  return entry === undefined || entry.status === BILLING_STATUS.DRAFT;
};

type ChangeTimerStateOptions = {
  tx: Transaction;
  owner: TimerOwner;
  id: SafeId<"timeTimer">;
  state: (typeof timeTimers.$inferSelect)["state"];
  recordAuditEvent: AuditRecorder;
};
const changeLockedTimerState = async ({
  tx,
  owner,
  id,
  state,
  recordAuditEvent,
}: ChangeTimerStateOptions) => {
  const timer = await readOwnedTimer({ tx, owner, id });
  if (!timer) {
    return Result.err(timerNotFound());
  }
  if (timer.state === state) {
    return Result.ok(timerItem(timer));
  }
  if (state === "running" && !(await linkedEntryIsDraft(tx, owner, timer))) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "timer_original_entry_changed",
        message: "The original timer entry has changed",
        hint: "The entry this timer runs on was submitted or approved. Review that entry, then discard the timer.",
      }),
    );
  }
  if (
    state === "running" &&
    timer.workspaceId !== null &&
    !(await hasCurrentTimerMatterAccess({
      tx,
      ...owner,
      workspaceId: timer.workspaceId,
    }))
  ) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "timer_matter_inaccessible",
        message: "Matter not found or not accessible",
      }),
    );
  }
  const now = new Date();
  if (state === "running") {
    await pauseRunningTimers({ tx, owner, now, recordAuditEvent });
  }
  const [changed] = await tx
    .update(timeTimers)
    .set({
      state,
      accumulatedSeconds: timerSeconds(timer, now),
      lastResumedAt: state === "running" ? now : null,
      updatedAt: now,
    })
    .where(and(ownedTimers(owner), eq(timeTimers.id, timer.id)))
    .returning();
  if (!changed) {
    return panic("Locked timer update returned no row");
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.TIME_TIMER,
    resourceId: timer.id,
    workspaceId: timer.workspaceId,
    changes: { state: { old: timer.state, new: state } },
  });
  return Result.ok(timerItem(changed));
};

type PauseRunningTimersOptions = {
  tx: Transaction;
  owner: TimerOwner;
  now: Date;
  recordAuditEvent: AuditRecorder;
};

export const pauseRunningTimers = async ({
  tx,
  owner,
  now,
  recordAuditEvent,
}: PauseRunningTimersOptions) => {
  const paused = await tx
    .update(timeTimers)
    .set({
      state: "paused",
      accumulatedSeconds: sql`${timeTimers.accumulatedSeconds} + GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (${now.toISOString()}::timestamptz - ${timeTimers.lastResumedAt}))))::integer`,
      lastResumedAt: null,
      updatedAt: now,
    })
    .where(runningTimers(owner))
    .returning();
  if (paused.length === 0) {
    return;
  }
  await recordAuditEvent(
    tx,
    paused.map((timer) => ({
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.TIME_TIMER,
      resourceId: timer.id,
      workspaceId: timer.workspaceId,
      changes: { state: { old: "running", new: "paused" } },
    })),
  );
};

type ConsumeTimerOptions = {
  tx: Transaction;
  owner: TimerOwner;
  timer: Pick<typeof timeTimers.$inferSelect, "id" | "workspaceId">;
  entryId: SafeId<"timeEntry">;
  recordAuditEvent: AuditRecorder;
  /** What the event says besides the entry. */
  changes?: Record<string, { old: unknown; new: unknown }>;
  metadata?: Record<string, unknown>;
};

/**
 * Ends a timer whose time is in an entry now, unless it is gone already. The
 * receipt has the timer's id as its key, so one timer becomes one entry.
 */
export const consumeTimer = async ({
  tx,
  owner,
  timer,
  entryId,
  recordAuditEvent,
  changes,
  metadata,
}: ConsumeTimerOptions): Promise<boolean> => {
  await tx
    .insert(timeTimerConfirmations)
    .values({ ...owner, timerId: timer.id, timeEntryId: entryId });
  const deleted = await tx
    .delete(timeTimers)
    .where(and(ownedTimers(owner), eq(timeTimers.id, timer.id)))
    .returning({ id: timeTimers.id });
  if (deleted.length !== 1) {
    return false;
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.DELETE,
    resourceType: AUDIT_RESOURCE_TYPE.TIME_TIMER,
    resourceId: timer.id,
    workspaceId: timer.workspaceId,
    changes: { confirmedEntryId: { old: null, new: entryId }, ...changes },
    ...(metadata && { metadata }),
  });
  return true;
};

type DeleteLegacyTimerDraftOptions = {
  tx: Transaction;
  owner: TimerOwner;
  entry: typeof timeEntries.$inferSelect;
  timerId: SafeId<"timeTimer">;
  recordAuditEvent: AuditRecorder;
};
export const deleteLegacyTimerDraft = async ({
  tx,
  owner,
  entry,
  timerId,
  recordAuditEvent,
}: DeleteLegacyTimerDraftOptions) => {
  if (
    entry.status !== BILLING_STATUS.DRAFT ||
    entry.source !== TIME_ENTRY_SOURCE.TIMER
  ) {
    return;
  }
  const [deleted] = await tx
    .delete(timeEntries)
    .where(
      and(
        eq(timeEntries.id, entry.id),
        eq(timeEntries.organizationId, owner.organizationId),
        eq(timeEntries.userId, owner.userId),
        lifecycleIs(timeEntries.status, BILLING_STATUS.DRAFT),
        eq(timeEntries.source, TIME_ENTRY_SOURCE.TIMER),
      ),
    )
    .returning({ id: timeEntries.id, workspaceId: timeEntries.workspaceId });
  if (!deleted) {
    panic("Locked timer draft was not deleted");
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.DELETE,
    resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
    resourceId: deleted.id,
    workspaceId: deleted.workspaceId,
    changes: { migratedTimerId: { old: timerId, new: null } },
  });
};

type TimerStateTransitionContext = {
  safeDb: SafeDb;
  session: { activeOrganizationId: SafeId<"organization"> };
  user: { id: SafeId<"user"> };
  params: { id: SafeId<"timeTimer"> };
  recordAuditEvent: AuditRecorder;
};
const createLockedTimer = async ({
  tx,
  owner,
  body,
  now,
  recordAuditEvent,
}: PauseRunningTimersOptions & {
  body: v.InferOutput<typeof timerDetails>;
}) => {
  const [timer] = await tx
    .insert(timeTimers)
    .values({
      ...owner,
      workspaceId: body.matterId ?? null,
      description: body.description ?? null,
      state: "running",
      startedAt: now,
      lastResumedAt: now,
    })
    .returning();
  if (!timer) {
    return panic("Timer insert returned no row");
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.CREATE,
    resourceType: AUDIT_RESOURCE_TYPE.TIME_TIMER,
    resourceId: timer.id,
    workspaceId: timer.workspaceId,
    changes: { state: { old: null, new: timer.state } },
  });
  return Result.ok(timerItem(timer));
};

/** Select and apply a shortcut under the same lock as explicit timer changes. */
export async function* quickOwnedTimer({
  safeDb,
  session,
  user,
  recordAuditEvent,
  body,
  canStart,
}: Omit<TimerStateTransitionContext, "params"> & {
  body: v.InferOutput<typeof keyboardTimerBody>;
  canStart: boolean;
}) {
  const owner = {
    organizationId: session.activeOrganizationId,
    userId: user.id,
  };
  const outcome = yield* Result.await(
    safeDb(async (tx) => {
      await lockTimerOwner(tx, owner);
      // One running timer, then the keyboard's previous timer. A second
      // paused row is sufficient to detect an ambiguous choice.
      const rows = await readLeading(
        tx
          .select({ id: timeTimers.id, state: timeTimers.state })
          .from(timeTimers)
          .where(ownedTimers(owner))
          .orderBy(
            sql`case when ${timeTimers.state} = 'running' then 0 when ${timeTimers.id} = ${body.action === "quick" ? null : body.timerId} then 1 else 2 end`,
            timeTimers.id,
          ),
        2,
      );
      const target = keyboardTimerAction(rows, body);
      switch (target.action) {
        case "choose":
          return Result.err(
            new HandlerError({
              status: 409,
              code: "conflict",
              message: "Choose a timer in Timers",
            }),
          );
        case "start": {
          if (!canStart) {
            return Result.err(
              new HandlerError({
                status: 403,
                code: "permission_denied",
                message: "Timer creation is unavailable to this account",
              }),
            );
          }
          const created = await createLockedTimer({
            tx,
            owner,
            recordAuditEvent,
            body: {},
            now: new Date(),
          });
          const { id, state } = created.value;
          return Result.ok({ id, state, action: target.action });
        }
        case "pause":
        case "resume": {
          const changed = await changeLockedTimerState({
            tx,
            owner,
            id: target.timer.id,
            state: target.action === "pause" ? "paused" : "running",
            recordAuditEvent,
          });
          if (changed.isErr()) {
            return Result.err(changed.error);
          }
          const { id, state } = changed.value;
          return Result.ok({ id, state, action: target.action });
        }
        default:
          target satisfies never;
          return panic("Unhandled keyboard timer action");
      }
    }),
  );
  if (outcome.isOk()) {
    announceTimerChange(owner);
  }
  return Result.ok(yield* outcome);
}

export async function* startOwnedTimer({
  safeDb,
  session,
  user,
  body,
  recordAuditEvent,
}: Omit<TimerStateTransitionContext, "params"> & {
  body: v.InferOutput<typeof timerDetails>;
}) {
  const owner = {
    organizationId: session.activeOrganizationId,
    userId: user.id,
  };
  const outcome = yield* Result.await(
    safeDb(async (tx) => {
      await lockTimerOwner(tx, owner);
      const now = new Date();
      if (
        body.matterId &&
        !(await hasCurrentTimerMatterAccess({
          tx,
          ...owner,
          workspaceId: body.matterId,
        }))
      ) {
        return Result.err(
          new HandlerError({
            status: 404,
            code: "not_found",
            message: "Matter not found or not accessible",
          }),
        );
      }
      await pauseRunningTimers({ tx, owner, now, recordAuditEvent });
      return await createLockedTimer({
        tx,
        owner,
        body,
        now,
        recordAuditEvent,
      });
    }),
  );
  if (outcome.isOk()) {
    announceTimerChange(owner);
  }
  return Result.ok(yield* outcome);
}

export const timerStateTransition = (state: "running" | "paused") =>
  async function* ({
    safeDb,
    session,
    user,
    params,
    recordAuditEvent,
  }: TimerStateTransitionContext) {
    const owner = {
      organizationId: session.activeOrganizationId,
      userId: user.id,
    };
    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        await lockTimerOwner(tx, owner);
        return await changeLockedTimerState({
          tx,
          owner,
          id: params.id,
          state,
          recordAuditEvent,
        });
      }),
    );
    if (outcome.isOk()) {
      announceTimerChange(owner);
    }
    return Result.ok(yield* outcome);
  };
