import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { FaceLabelPending } from "@stll/ui/control-face";
import { cn } from "@stll/ui/utils";

import { plainDateEpoch } from "@/components/billing/format-plain-date";
import type { Week } from "@/components/billing/work-week.logic";
import type { WeekTotals } from "@/features/my-week/my-week.logic";
import {
  WEEK_STRIP_DATE,
  WeekStripDay,
  WeekStripLayout,
} from "@/features/my-week/week-strip.pending";
import { useFormatter } from "@/i18n/formatting-context";
import {
  formatMinutes,
  formatMinutesCompact,
} from "@/lib/workspaces/format-duration";

type WeekStripProps = {
  week: Week;
  selectedDate: string;
  totals: WeekTotals | undefined;
  pendingByDay: ReadonlyMap<string, number> | undefined;
  onSelectDate: (date: string) => void;
};

/** A day without time reads as a dash, so the days with time stand out. */
const LoggedDuration = ({ minutes }: { minutes: number }) =>
  minutes === 0 ? (
    <span className="text-muted-foreground font-normal">
      <span aria-hidden="true">–</span>
      <span className="sr-only">{formatMinutes(minutes)}</span>
    </span>
  ) : (
    <>
      <span aria-hidden="true" className="sm:hidden">
        {formatMinutesCompact(minutes)}
      </span>
      <span className="max-sm:sr-only">{formatMinutes(minutes)}</span>
    </>
  );

/** A phone's column has room for a mark, not for the words. */
const PendingSuggestions = ({ count }: { count: number }) => {
  const t = useTranslations("timesheets.week");
  return (
    <span
      className={cn(
        "flex h-4 items-center justify-center",
        count === 0 && "invisible",
      )}
    >
      <span
        aria-hidden="true"
        className="bg-foreground size-1 rounded-full sm:hidden"
      />
      <span className="max-sm:sr-only">{t("pendingCount", { count })}</span>
    </span>
  );
};

/** Monday to Sunday, each with its logged total; choosing one opens that day. */
export const WeekStrip = ({
  week,
  selectedDate,
  totals,
  pendingByDay,
  onSelectDate,
}: WeekStripProps) => {
  const t = useTranslations("timesheets.week");
  const format = useFormatter();

  return (
    <WeekStripLayout label={t("days")}>
      {week.days.map((date) => {
        const selected = date === selectedDate;
        const pending = pendingByDay?.get(date) ?? 0;
        return (
          <li key={date}>
            <Button
              aria-current={selected ? "date" : undefined}
              className="group/plain flex w-full"
              onClick={() => onSelectDate(date)}
              variant="plain"
            >
              <WeekStripDay
                date={format.dateTime(plainDateEpoch(date), WEEK_STRIP_DATE)}
                selected={selected}
                durationLabel={
                  totals === undefined ? (
                    <FaceLabelPending className="w-8" />
                  ) : (
                    <LoggedDuration minutes={totals.byDay.get(date) ?? 0} />
                  )
                }
                pendingLabel={
                  pendingByDay === undefined ? (
                    <FaceLabelPending className="w-12" />
                  ) : (
                    <PendingSuggestions count={pending} />
                  )
                }
              />
            </Button>
          </li>
        );
      })}
    </WeekStripLayout>
  );
};
