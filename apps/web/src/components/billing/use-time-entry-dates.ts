import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  timeEntryDateFloor,
  timeEntryDateLimits,
  timeEntryDateRefusal,
  UNKNOWN_TIME_ENTRY_DATE_LIMITS,
} from "@stll/api-contract/time-entry-date";
import type { TimeEntryDateRefusal } from "@stll/api-contract/time-entry-date";
import { memberHasPermissions } from "@stll/permissions";

import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import { useFormatter } from "@/i18n/formatting-context";
import { roleOptions } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { useDayReading, useDaysByZone } from "@/lib/organization/day-reading";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { organizationSettingsOptions } from "@/queries/organization-settings";

/** The day an existing entry is stored on, in the time zone it was logged in. */
export type RecordedDay = { dateWorked: string; timezoneId: string };

type UseTimeEntryDatesOptions = {
  /** The zone the caller sends with the entry: the API reads "today" in it. */
  timezoneId: string;
  /** Where the edited entry is stored now; null for time not yet recorded. */
  recordedDay: RecordedDay | null;
};

/**
 * What limits the days the member can record time on. Until the organization's
 * policy and the member's role are read, no limit that depends on them is
 * claimed: the API still decides.
 */
const useTimeEntryLimits = () => {
  const user = useAuthenticatedUser();
  const policyView = queryView(
    useQuery(
      organizationSettingsOptions({
        organizationId: user.activeOrganizationId,
        userId: user.id,
      }),
    ),
  );
  useQueryViewError(policyView, "useTimeEntryDates:policy-query");
  // `usePermissions` fails closed while the role is unknown, which here would
  // claim a limit an approver does not have. It also reports the failed read.
  const roleView = queryView(useQuery(roleOptions));
  return policyView.type !== "items"
    ? UNKNOWN_TIME_ENTRY_DATE_LIMITS
    : timeEntryDateLimits({
        policy: policyView.items,
        canApprove:
          roleView.type !== "items" ||
          memberHasPermissions({
            role: roleView.items,
            billingAccess: false,
            permissions: { timeEntry: ["approve"] },
          }),
      });
};

/**
 * What closes each stored entry to every change, by the day it is now in the
 * zone it was logged in; null for an open one.
 */
export const useStoredRefusals = (recorded: readonly RecordedDay[]) => {
  const limits = useTimeEntryLimits();
  const days = useDaysByZone(
    new Set(recorded.map(({ timezoneId }) => timezoneId)),
  );
  return ({
    dateWorked,
    timezoneId,
  }: RecordedDay): TimeEntryDateRefusal | null => {
    const today = days.get(timezoneId);
    return today === undefined
      ? null
      : timeEntryDateRefusal({ dateWorked, today, limits });
  };
};

/** The days the member can record time on, by the API's own rule. */
export const useTimeEntryDates = ({
  timezoneId,
  recordedDay,
}: UseTimeEntryDatesOptions) => {
  const t = useTranslations("billing.quickEntry");
  const format = useFormatter();
  const limits = useTimeEntryLimits();
  const day = useDayReading(timezoneId);
  const recordedInDay = useDayReading(recordedDay?.timezoneId ?? timezoneId);
  const { today } = day;
  const floor = timeEntryDateFloor({ today, limits });

  const formatDate = (date: string) =>
    format.dateTime(plainDateEpoch(date), MEDIUM_DATE);
  const explain = (refusal: TimeEntryDateRefusal) => {
    switch (refusal.type) {
      case "period_locked":
        return t("lockedThroughLimit", {
          date: formatDate(refusal.lockedThrough),
        });
      case "invalid_date":
        return t("invalidDate");
      case "future_date":
        return t("futureDate");
      case "outside_edit_window":
        return t("editWindowLimit", {
          days: refusal.windowDays,
          date: formatDate(refusal.windowStart),
        });
      default:
        refusal satisfies never;
        return panic("Unhandled time entry date refusal");
    }
  };

  // The API holds an entry to the day it is stored on, in the zone it was
  // logged in, before it looks at a new day: moving an old entry to an open
  // day needs an approver too.
  const explainStored = (refusal: TimeEntryDateRefusal) => {
    switch (refusal.type) {
      case "outside_edit_window":
        return t("recordedOutsideWindow", { days: refusal.windowDays });
      case "period_locked":
        return t("recordedInLockedPeriod");
      case "invalid_date":
      case "future_date":
        return explain(refusal);
      default:
        refusal satisfies never;
        return panic("Unhandled time entry date refusal");
    }
  };
  const storedRefusal =
    recordedDay === null
      ? null
      : timeEntryDateRefusal({
          dateWorked: recordedDay.dateWorked,
          today: recordedInDay.today,
          limits,
        });
  const editRefusal =
    storedRefusal === null ? null : explainStored(storedRefusal);

  return {
    /** Today in the zone sent: the last day time can be recorded on. */
    day,
    earliestDate: floor?.earliestDate,
    /** What limits past days; null when nothing known does. */
    limitNote: floor === null ? null : explain(floor.reason),
    /** Why the stored entry takes no change, for the form that edits it. */
    editRefusal,
    /** Why the entry cannot be saved on the day; null when it can. */
    refusalOf: (dateWorked: string) => {
      // An edit that keeps its day is judged only where it was logged.
      if (editRefusal !== null || dateWorked === recordedDay?.dateWorked) {
        return editRefusal;
      }
      const refusal = timeEntryDateRefusal({ dateWorked, today, limits });
      return refusal === null ? null : explain(refusal);
    },
  };
};
