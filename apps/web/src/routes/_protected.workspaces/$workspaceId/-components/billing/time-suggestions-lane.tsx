import { useId } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { TimeEntrySuggestionsResponse } from "@stll/api-contract/time-entry-types";
import { DottedDetail } from "@stll/ui/dotted-detail";

import { EntryRows } from "@/components/billing/entry-row.pending";
import {
  TimeSuggestionRow,
  type TimeSuggestionRowActions,
} from "@/components/billing/time-suggestion-row";
import { useListDate } from "@/components/billing/use-list-date";
import { DatePickerPopover } from "@/components/date-picker-popover";
import { SettledQueryViewFeedback } from "@/components/query-view-feedback";
import type { DayReading } from "@/lib/organization/day-reading";
import type { QueryView } from "@/lib/query-view.logic";
import { formatMinutes } from "@/lib/workspaces/format-duration";

import { BillingSection } from "./billing-page.pending";
import { TimeSuggestionRowPending } from "./time-suggestions-lane.pending";

type TimeSuggestionsLaneProps = TimeSuggestionRowActions & {
  /** Why the day takes no time; null when it does. */
  acceptRefusal: string | null;
  /** Suggestions whose decision is in flight; each stays disabled until its own request settles. */
  busyFingerprints: ReadonlySet<string>;
  /** The day the suggestions are of, YYYY-MM-DD. */
  date: string;
  day: DayReading;
  onSelectDate: (date: string) => void;
  view: QueryView<TimeEntrySuggestionsResponse, Error>;
};

/** What the member did in the matter on one day and has not logged yet. */
export const TimeSuggestionsLane = ({
  acceptRefusal,
  busyFingerprints,
  date,
  day,
  onSelectDate,
  view,
  ...actions
}: TimeSuggestionsLaneProps) => {
  const t = useTranslations("billing.suggestions");
  const tCommon = useTranslations("common");
  const listDate = useListDate();
  const titleId = useId();

  const rows = () => {
    switch (view.type) {
      case "pending":
        return <TimeSuggestionRowPending />;
      case "error":
        return (
          <div className="px-4 py-2.5">
            <SettledQueryViewFeedback view={view} />
          </div>
        );
      case "empty":
        return null;
      case "items":
        return (
          <>
            {view.refetchError !== undefined && (
              <div className="px-4 py-2.5">
                <SettledQueryViewFeedback view={view} />
              </div>
            )}
            {view.items.items.length === 0 ? (
              <p className="text-muted-foreground px-4 py-2.5 text-sm">
                {t("noneThisDay")}
              </p>
            ) : (
              <EntryRows>
                {view.items.items.map((suggestion) => (
                  <TimeSuggestionRow
                    acceptRefusal={acceptRefusal}
                    busy={busyFingerprints.has(suggestion.fingerprint)}
                    key={suggestion.fingerprint}
                    suggestion={suggestion}
                    {...actions}
                  />
                ))}
              </EntryRows>
            )}
          </>
        );
      default:
        view satisfies never;
        return panic("Unhandled suggestions state");
    }
  };
  // Two zeros say less than the sentence under them.
  const totals =
    view.type === "items" &&
    view.items.activeMinutes + view.items.loggedMinutes > 0
      ? t("activeVsLogged", {
          active: formatMinutes(view.items.activeMinutes),
          logged: formatMinutes(view.items.loggedMinutes),
        })
      : undefined;

  return (
    <BillingSection
      actions={
        <DatePickerPopover
          day={day}
          hideClear
          maxDate={day.today}
          onChange={(value) => {
            if (value !== null) {
              onSelectDate(value);
            }
          }}
          showIcon={false}
          triggerLabel={date === day.today ? tCommon("today") : listDate(date)}
          value={date}
          variant="toolbar"
        />
      }
      detail={totals}
      title={t.rich("activityTitle", {
        detail: (words) => (
          <DottedDetail detail={t("nothingRecorded")} title={t("onlyYou")}>
            {words}
          </DottedDetail>
        ),
      })}
      titleId={titleId}
    >
      {rows()}
    </BillingSection>
  );
};
