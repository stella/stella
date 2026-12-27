import { panic } from "better-result";
import { eq } from "drizzle-orm";

import {
  timeEntryDateLimits,
  timeEntryDateRefusal,
  timePeriodRefusal,
} from "@stll/api-contract/time-entry-date";
import type { TimeEntryDateRefusal } from "@stll/api-contract/time-entry-date";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  DEFAULT_TIME_EDIT_WINDOW_DAYS,
  DEFAULT_TIME_MINIMUM_UNIT_MINUTES,
  DEFAULT_TIME_NARRATIVE_REQUIRED,
  organizationSettings,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { orderTimePolicyBeforeTimers } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

export const DEFAULT_TIME_POLICY = {
  timeMinimumUnitMinutes: DEFAULT_TIME_MINIMUM_UNIT_MINUTES,
  timeEditWindowDays: DEFAULT_TIME_EDIT_WINDOW_DAYS,
  timeLockedThroughMonth: null,
  timeNarrativeRequired: DEFAULT_TIME_NARRATIVE_REQUIRED,
} as const;

export type TimePolicy = {
  timeMinimumUnitMinutes: number;
  timeEditWindowDays: number;
  timeLockedThroughMonth: string | null;
  timeNarrativeRequired: boolean;
};

/** The policy as this transaction reads it: a departure holds it already. */
export const readTimePolicyOnTx = async (
  tx: Pick<Transaction, "query">,
  organizationId: SafeId<"organization">,
): Promise<TimePolicy> =>
  toTimePolicy(
    await tx.query.organizationSettings.findFirst({
      where: { organizationId: { eq: organizationId } },
      columns: {
        timeMinimumUnitMinutes: true,
        timeEditWindowDays: true,
        timeLockedThroughMonth: true,
        timeNarrativeRequired: true,
      },
    }),
  );

export const readTimePolicy = async ({
  safeDb,
  organizationId,
}: {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
}) => await safeDb(async (tx) => await readTimePolicyOnTx(tx, organizationId));

type TimePolicySettings = Pick<
  typeof organizationSettings.$inferSelect,
  | "timeMinimumUnitMinutes"
  | "timeEditWindowDays"
  | "timeLockedThroughMonth"
  | "timeNarrativeRequired"
>;
const toTimePolicy = (settings: TimePolicySettings | undefined) => ({
  timeMinimumUnitMinutes:
    settings?.timeMinimumUnitMinutes ??
    DEFAULT_TIME_POLICY.timeMinimumUnitMinutes,
  timeEditWindowDays:
    settings?.timeEditWindowDays ?? DEFAULT_TIME_POLICY.timeEditWindowDays,
  timeLockedThroughMonth: settings?.timeLockedThroughMonth ?? null,
  timeNarrativeRequired:
    settings?.timeNarrativeRequired ??
    DEFAULT_TIME_POLICY.timeNarrativeRequired,
});

/**
 * Keep approval decisions serialized with concurrent month-closing updates.
 * Before the timers of any member of the organization.
 */
export const lockTimePolicy = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) => {
  orderTimePolicyBeforeTimers(tx, organizationId);
  // Materialize the optional defaults so a concurrent first update has a row to lock.
  await tx
    .insert(organizationSettings)
    .values({ id: createSafeId<"organizationSettings">(), organizationId })
    .onConflictDoNothing({ target: organizationSettings.organizationId });
  const [settings] = await tx
    .select({
      timeMinimumUnitMinutes: organizationSettings.timeMinimumUnitMinutes,
      timeEditWindowDays: organizationSettings.timeEditWindowDays,
      timeLockedThroughMonth: organizationSettings.timeLockedThroughMonth,
      timeNarrativeRequired: organizationSettings.timeNarrativeRequired,
    })
    .from(organizationSettings)
    .where(eq(organizationSettings.organizationId, organizationId))
    .limit(1)
    .for("share");
  if (!settings) {
    return panic("Time policy disappeared after initialization");
  }
  return toTimePolicy(settings);
};

const timeEntryDateError = (refusal: TimeEntryDateRefusal) => {
  switch (refusal.type) {
    case "period_locked":
      return new HandlerError({
        status: 400,
        code: "time_period_locked",
        message: "The time period is locked",
        hint: "Ask an organization administrator to move the locked-through month back.",
      });
    case "invalid_date":
      return new HandlerError({
        status: 400,
        code: "invalid_date_worked",
        message: "Date worked must be a valid calendar date",
        hint: "Use a calendar date in YYYY-MM-DD format.",
      });
    case "future_date":
      return new HandlerError({
        status: 400,
        code: "future_date_worked",
        message: "Date worked cannot be in the future",
        hint: "Choose today or an earlier date.",
      });
    case "outside_edit_window":
      return new HandlerError({
        status: 400,
        code: "outside_edit_window",
        message: `Date worked is outside the ${refusal.windowDays}-day edit window`,
        hint: "Ask a time approver to make this change, or choose a newer date.",
      });
    default:
      refusal satisfies never;
      return panic("Unhandled time entry date refusal");
  }
};

export const getTimePolicyViolation = ({
  policy,
  dateWorked,
  today,
  canApprove,
  narrative,
}: {
  policy: TimePolicy;
  dateWorked: string;
  today: string;
  canApprove: boolean;
  narrative?: string | undefined;
}): HandlerError<400> | null => {
  const dateRefusal = timeEntryDateRefusal({
    dateWorked,
    today,
    limits: timeEntryDateLimits({ policy, canApprove }),
  });
  if (dateRefusal) {
    return timeEntryDateError(dateRefusal);
  }
  if (
    policy.timeNarrativeRequired &&
    narrative !== undefined &&
    !narrative.trim()
  ) {
    return new HandlerError({
      status: 400,
      code: "narrative_required",
      message: "A narrative is required for time entries",
      hint: "Add a description of the work.",
    });
  }
  return null;
};

export const getTimePeriodLockError = (
  policy: TimePolicy,
  dateWorked: string,
): HandlerError<400> | null => {
  const locked = timePeriodRefusal(dateWorked, policy.timeLockedThroughMonth);
  return locked === null ? null : timeEntryDateError(locked);
};
