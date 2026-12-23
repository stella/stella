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
import { localISODate } from "@/lib/local-iso-date";
import { organizationSettingsOptions } from "@/lib/organization/settings-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

/**
 * The days the member can record time on, by the API's own rule. Until the
 * organization's policy and the member's role are read, no limit that depends
 * on them is claimed: the API still decides.
 */
export const useTimeEntryDates = () => {
  const user = useAuthenticatedUser();
  const t = useTranslations("billing.quickEntry");
  const format = useFormatter();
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
  const today = localISODate();
  const limits =
    policyView.type !== "items"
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

  return {
    today,
    earliestDate: floor?.earliestDate,
    /** What limits past days; null when nothing known does. */
    limitNote: floor === null ? null : explain(floor.reason),
    /** Why the day is not allowed, limit included; null when it is. */
    refusalOf: (dateWorked: string) => {
      const refusal = timeEntryDateRefusal({ dateWorked, today, limits });
      return refusal === null ? null : explain(refusal);
    },
  };
};
