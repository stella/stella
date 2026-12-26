import { useTranslations } from "use-intl";

import { PeriodNavigator } from "@/components/billing/period-navigator";
import { useListDate } from "@/components/billing/use-list-date";
import { shiftWeeks, weekOf } from "@/components/billing/work-week.logic";
import { useDayReading } from "@/lib/organization/day-reading";

type WeekNavigatorProps = {
  /** Any day of the week on show. */
  date: string;
  /** The zone the page reads "today" in. */
  timezoneId: string;
  onSelectDate: (date: string) => void;
  onToday: () => void;
};

/** Move a week at a time, or open the calendar to jump to any week. */
export const WeekNavigator = ({
  date,
  timezoneId,
  onSelectDate,
  onToday,
}: WeekNavigatorProps) => {
  const t = useTranslations("timesheets.week");
  const listDate = useListDate();
  const day = useDayReading(timezoneId);
  const week = weekOf(date);

  return (
    <PeriodNavigator
      date={date}
      day={day}
      label={t("range", {
        start: listDate(week.start),
        end: listDate(week.end),
      })}
      next={{
        label: t("nextWeek"),
        onSelect: () => onSelectDate(shiftWeeks(date, 1)),
      }}
      onSelectDate={onSelectDate}
      onToday={onToday}
      previous={{
        label: t("previousWeek"),
        onSelect: () => onSelectDate(shiftWeeks(date, -1)),
      }}
    />
  );
};
