import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ChevronLeftIcon, ChevronRightIcon } from "@stll/ui/icons";

import { plainDateEpoch } from "@/components/billing/format-plain-date";
import { MonthNavigatorFrame } from "@/components/billing/month-navigator.pending";
import {
  isInMonth,
  MONTH_AND_YEAR,
  monthOf,
  shiftMonths,
} from "@/components/billing/month.logic";
import { WeekNavigatorFrame } from "@/components/billing/week-navigator.pending";
import { DatePickerPopover } from "@/components/date-picker-popover";
import { useFormatter } from "@/i18n/formatting-context";
import type { DayReading } from "@/lib/organization/day-reading";

type PeriodStep = { label: string; onSelect: () => void };

type PeriodNavigatorProps = {
  day: DayReading;
  /** Any day of the period on show. */
  date: string;
  /** The period's name; it opens the calendar to jump to another. */
  label: string;
  next: PeriodStep;
  onSelectDate: (date: string) => void;
  onToday: () => void;
  previous: PeriodStep;
};

/** Today, one period back, the period's name, one period on. */
export const PeriodNavigator = ({
  day,
  date,
  label,
  next,
  onSelectDate,
  onToday,
  previous,
}: PeriodNavigatorProps) => {
  const t = useTranslations("common");
  return (
    <WeekNavigatorFrame
      today={
        <Button onClick={onToday} size="sm" variant="outline">
          {t("today")}
        </Button>
      }
      previous={
        <Button
          aria-label={previous.label}
          onClick={previous.onSelect}
          size="icon-sm"
          variant="ghost"
        >
          <DirectionalIcon className="size-4" icon={ChevronLeftIcon} />
        </Button>
      }
      range={
        <DatePickerPopover
          day={day}
          hideClear
          onChange={(value) => {
            if (value !== null) {
              onSelectDate(value);
            }
          }}
          showIcon={false}
          triggerLabel={label}
          value={date}
          variant="toolbar"
        />
      }
      next={
        <Button
          aria-label={next.label}
          onClick={next.onSelect}
          size="icon-sm"
          variant="ghost"
        >
          <DirectionalIcon className="size-4" icon={ChevronRightIcon} />
        </Button>
      }
    />
  );
};

type MonthNavigatorProps = Pick<
  PeriodNavigatorProps,
  "date" | "day" | "onSelectDate"
>;

/**
 * The month a page shows, as one quiet line of its headline: its name opens
 * the calendar, the arrows move by one, and the way back to this month shows
 * once another is open.
 */
export const MonthNavigator = ({
  date,
  day,
  onSelectDate,
}: MonthNavigatorProps) => {
  const t = useTranslations("common");
  const format = useFormatter();
  return (
    <MonthNavigatorFrame
      month={
        <DatePickerPopover
          day={day}
          hideClear
          onChange={(value) => {
            if (value !== null) {
              onSelectDate(value);
            }
          }}
          showIcon={false}
          triggerLabel={format.dateTime(plainDateEpoch(date), MONTH_AND_YEAR)}
          value={date}
          variant="toolbar"
        />
      }
      next={
        <Button
          aria-label={t("next")}
          onClick={() => onSelectDate(shiftMonths(date, 1))}
          size="icon-sm"
          variant="ghost"
        >
          <DirectionalIcon className="size-4" icon={ChevronRightIcon} />
        </Button>
      }
      previous={
        <Button
          aria-label={t("previous")}
          onClick={() => onSelectDate(shiftMonths(date, -1))}
          size="icon-sm"
          variant="ghost"
        >
          <DirectionalIcon className="size-4" icon={ChevronLeftIcon} />
        </Button>
      }
      today={
        !isInMonth(day.today, monthOf(date)) && (
          <Button
            onClick={() => onSelectDate(day.today)}
            size="sm"
            variant="ghost"
          >
            {t("today")}
          </Button>
        )
      }
    />
  );
};
