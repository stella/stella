import type { ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { BILLING_STATUS } from "@stll/api-contract";
import type { TimeEntryDateRefusal } from "@stll/api-contract/time-entry-date";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { PencilIcon, TrashIcon } from "@stll/ui/icons";
import { ListSurface } from "@stll/ui/list-shell";

import { EntryDay, EntryRow } from "@/components/billing/entry-row";
import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import { useStoredRefusals } from "@/components/billing/use-time-entry-dates";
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
    case "items":
      return (
        <>
          <SettledQueryViewFeedback view={entriesView} />
          <RecordedMonth
            entries={entriesView.items}
            onDelete={onDelete}
            onEdit={onEdit}
            onLogTime={onLogTime}
            refusalOf={refusalOf}
            suggestions={suggestions}
          />
        </>
      );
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
  period_locked: "closed",
  outside_edit_window: "tooOld",
  future_date: null,
  invalid_date: null,
} as const satisfies Record<TimeEntryDateRefusal["type"], string | null>;

type ClosedKey = NonNullable<(typeof CLOSED_KEYS)[keyof typeof CLOSED_KEYS]>;

type RecordedMonthProps = Pick<
  PersonalMonthProps,
  "onDelete" | "onEdit" | "onLogTime" | "refusalOf" | "suggestions"
> & { entries: readonly PersonalEntry[] };

/** The month's total, and its days. */
const RecordedMonth = ({
  entries,
  onDelete,
  onEdit,
  onLogTime,
  refusalOf,
  suggestions,
}: RecordedMonthProps) => {
  const t = useTranslations("billing.month");
  const storedRefusalOf = useStoredRefusals(entries);
  // A status says by itself that an entry is fixed: only a draft is closed.
  const closedKeyOf = (entry: PersonalEntry): ClosedKey | null => {
    const refusal =
      entry.status === BILLING_STATUS.DRAFT ? storedRefusalOf(entry) : null;
    return refusal === null ? null : CLOSED_KEYS[refusal.type];
  };
  const closedKeys = new Set(
    entries
      .filter(({ status }) => status === BILLING_STATUS.DRAFT)
      .map(closedKeyOf),
  );
  // What closes every draft of the month is said once, above them.
  const [first = null] = closedKeys;
  const monthClosedKey = closedKeys.size === 1 ? first : null;
  const notBillable = minutesOf(entries.filter(({ billable }) => !billable));
  return (
    <>
      <BillingLead
        detail={[
          t("loggedByYou"),
          notBillable > 0
            ? t("notBillable", { amount: formatMinutes(notBillable) })
            : null,
          monthClosedKey === null ? null : t(monthClosedKey),
        ]
          .filter((detail) => detail !== null)
          .join(" · ")}
      >
        {formatMinutes(minutesOf(entries))}
      </BillingLead>
      {suggestions}
      <ListSurface>
        {entriesByDay(entries, ({ dateWorked }) => dateWorked).map((day) => (
          <EntryDay
            add={
              onLogTime === null || refusalOf(day.date) !== null
                ? null
                : {
                    label: (date) => t("logTimeOn", { date }),
                    onSelect: () => onLogTime(day.date),
                  }
            }
            date={day.date}
            key={day.date}
            total={formatMinutes(minutesOf(day.entries))}
          >
            {day.entries.map((entry) => (
              <PersonalEntryRow
                closedKey={closedKeyOf(entry)}
                entry={entry}
                isClosedSaid={monthClosedKey !== null}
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
};

type PersonalEntryRowProps = Pick<PersonalMonthProps, "onDelete" | "onEdit"> & {
  /** What closes the entry, by the API's own rule; null for an open one. */
  closedKey: ClosedKey | null;
  entry: PersonalEntry;
  /** Whether the month says it above, for all of its entries. */
  isClosedSaid: boolean;
};

/** An entry with what may still be done to it. */
const PersonalEntryRow = ({
  closedKey,
  entry,
  isClosedSaid,
  onDelete,
  onEdit,
}: PersonalEntryRowProps) => {
  const t = useTranslations();
  const tBilling = useTranslations("billing");
  const canUpdate = usePermissions({ timeEntry: ["update"] });
  const canDelete = usePermissions({ timeEntry: ["delete"] });
  const isDraft = entry.status === BILLING_STATUS.DRAFT;
  const isOpen = isDraft && entry.timerStartedAt === null && closedKey === null;
  // Only what sets an entry apart: most are billable, and a draft is the usual
  // state here; anything else says why the row is fixed.
  const details = [
    entry.billable ? null : tBilling("nonBillable"),
    isDraft ? null : tBilling(`statuses.${entry.status}`),
    closedKey === null || isClosedSaid ? null : tBilling(`month.${closedKey}`),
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
      lines={2}
      note={
        entry.returnComment !== null &&
        isDraft && (
          <BidiText as="p" className="text-sm">
            {t("timesheets.week.returned", { comment: entry.returnComment })}
          </BidiText>
        )
      }
      title={entry.narrative}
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
