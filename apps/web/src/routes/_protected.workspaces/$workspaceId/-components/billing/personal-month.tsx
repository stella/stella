import type { ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { BILLING_STATUS } from "@stll/api-contract";
import type { TimeEntryDateRefusal } from "@stll/api-contract/time-entry-date";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { PencilIcon, TrashIcon } from "@stll/ui/icons";
import { ListSurface } from "@stll/ui/list-shell";
import { TruncatedText } from "@stll/ui/truncated-text";

import { EntryDay, EntryRow } from "@/components/billing/entry-row";
import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import { useTimeEntryDates } from "@/components/billing/use-time-entry-dates";
import { EmptyPeriod } from "@/components/empty-period";
import {
  QueryViewFeedback,
  SettledQueryViewFeedback,
} from "@/components/query-view-feedback";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { formatMinutes } from "@/lib/workspaces/format-duration";

import { BillingLead, BillingMonthSkeleton } from "./billing-page.pending";
import { entriesByDay } from "./entry-days.logic";
import type {
  PersonalEntry,
  PersonalTimesheetView,
} from "./use-personal-timesheet";

type PersonalMonthProps = {
  onDelete: (entry: PersonalEntry) => void;
  onEdit: (entry: PersonalEntry) => void;
  /** Opens the form on a day; null for a member who cannot log time. */
  onLogTime: ((date: string) => void) | null;
  onShowDate: (date: string) => void;
  /** Why time cannot be logged on a day; null when it can. */
  refusalOf: (date: string) => string | null;
  /** What the day suggests, below the answer the month gives. */
  suggestions: ReactNode;
  timesheet: PersonalTimesheetView;
};

const minutesOf = (entries: readonly PersonalEntry[]) => {
  let minutes = 0;
  for (const { durationMinutes } of entries) {
    minutes += durationMinutes;
  }
  return minutes;
};

/** The entries of one month by day, led by their total. */
export const PersonalMonth = ({
  onDelete,
  onEdit,
  onLogTime,
  onShowDate,
  refusalOf,
  suggestions,
  timesheet: { entries: entriesView, summary },
}: PersonalMonthProps) => {
  const tBilling = useTranslations("billing");
  switch (entriesView.type) {
    case "pending":
      return <BillingMonthSkeleton />;
    case "error":
      return <QueryViewFeedback view={entriesView} />;
    case "empty":
      return (
        <>
          <EmptyMonth onShowDate={onShowDate} view={summary} />
          {suggestions}
        </>
      );
    case "items": {
      const notBillable = minutesOf(
        entriesView.items.filter(({ billable }) => !billable),
      );
      return (
        <>
          <SettledQueryViewFeedback view={entriesView} />
          <BillingLead
            detail={[
              tBilling("month.loggedByYou"),
              notBillable > 0
                ? tBilling("month.notBillable", {
                    amount: formatMinutes(notBillable),
                  })
                : null,
            ]
              .filter((detail) => detail !== null)
              .join(" · ")}
          >
            {formatMinutes(minutesOf(entriesView.items))}
          </BillingLead>
          {suggestions}
          <ListSurface>
            {entriesByDay(
              entriesView.items,
              ({ dateWorked }) => dateWorked,
            ).map((day) => (
              <EntryDay
                add={
                  onLogTime === null || refusalOf(day.date) !== null
                    ? null
                    : {
                        label: (date) => tBilling("month.logTimeOn", { date }),
                        onSelect: () => onLogTime(day.date),
                      }
                }
                date={day.date}
                key={day.date}
                total={formatMinutes(minutesOf(day.entries))}
              >
                {day.entries.map((entry) => (
                  <PersonalEntryRow
                    entry={entry}
                    key={entry.id}
                    onDelete={onDelete}
                    onEdit={onEdit}
                  />
                ))}
              </EntryDay>
            ))}
          </ListSurface>
        </>
      );
    }
    default:
      entriesView satisfies never;
      return panic("Unhandled timesheet state");
  }
};

/**
 * What closes a stored entry, in the words of its row. The API refuses a day
 * after today too, but this device's clock may be the one that is wrong: the
 * entry stays open and the form explains.
 */
const CLOSED_KEYS = {
  period_locked: "month.closed",
  outside_edit_window: "month.tooOld",
  future_date: null,
  invalid_date: null,
} as const satisfies Record<TimeEntryDateRefusal["type"], string | null>;

type PersonalEntryRowProps = Pick<PersonalMonthProps, "onDelete" | "onEdit"> & {
  entry: PersonalEntry;
};

/** An entry with what may still be done to it, by the API's own rule. */
const PersonalEntryRow = ({
  entry,
  onDelete,
  onEdit,
}: PersonalEntryRowProps) => {
  const t = useTranslations();
  const tBilling = useTranslations("billing");
  const canUpdate = usePermissions({ timeEntry: ["update"] });
  const canDelete = usePermissions({ timeEntry: ["delete"] });
  const { dateWorked, timezoneId } = entry;
  const { storedRefusal } = useTimeEntryDates({
    timezoneId,
    recordedDay: { dateWorked, timezoneId },
  });
  const isDraft = entry.status === BILLING_STATUS.DRAFT;
  const closedKey =
    !isDraft || storedRefusal === null ? null : CLOSED_KEYS[storedRefusal.type];
  const isOpen = isDraft && entry.timerStartedAt === null && closedKey === null;
  // Only what sets an entry apart: most are billable, and a draft is the usual
  // state here; anything else says why the row is fixed.
  const details = [
    entry.billable ? null : tBilling("nonBillable"),
    isDraft ? null : tBilling(`statuses.${entry.status}`),
    closedKey === null ? null : tBilling(closedKey),
  ].filter((detail) => detail !== null);
  return (
    <EntryRow
      actions={[
        ...(isOpen && canUpdate
          ? [
              {
                label: t("common.edit"),
                icon: <PencilIcon />,
                onClick: () => onEdit(entry),
              },
            ]
          : []),
        ...(isOpen && canDelete
          ? [
              {
                label: t("common.delete"),
                icon: <TrashIcon />,
                onClick: () => onDelete(entry),
                variant: "destructive" as const,
              },
            ]
          : []),
      ]}
      details={details}
      figure={
        entry.timerStartedAt === null ? (
          formatMinutes(entry.durationMinutes)
        ) : (
          <span className="text-muted-foreground">
            {tBilling("timerActive")}
          </span>
        )
      }
      frame="plain"
      name={entry.narrative}
      note={
        entry.returnComment !== null &&
        isDraft && (
          <BidiText as="p" className="text-sm">
            {t("timesheets.week.returned", { comment: entry.returnComment })}
          </BidiText>
        )
      }
      title={
        <TruncatedText lines={2} render={<BidiText as="p" />}>
          {entry.narrative}
        </TruncatedText>
      }
    />
  );
};

/** A month without time: where the last time in the matter is. */
const EmptyMonth = ({
  onShowDate,
  view,
}: {
  onShowDate: (date: string) => void;
  view: PersonalTimesheetView["summary"];
}) => {
  const t = useTranslations("billing.month");
  const format = useFormatter();
  if (view.type === "pending") {
    return <BillingMonthSkeleton />;
  }
  const latest = view.type === "items" ? view.items.latestDateWorked : null;
  return (
    <>
      <SettledQueryViewFeedback view={view} />
      <div className="pt-3">
        <EmptyPeriod
          action={
            latest !== null && (
              <Button
                onClick={() => onShowDate(latest)}
                size="sm"
                variant="outline"
              >
                {t("lastLogged", {
                  date: format.dateTime(plainDateEpoch(latest), MEDIUM_DATE),
                })}
              </Button>
            )
          }
        >
          {t("noTime")}
        </EmptyPeriod>
      </div>
    </>
  );
};
