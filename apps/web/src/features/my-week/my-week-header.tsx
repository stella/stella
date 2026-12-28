import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { WeekNavigator } from "@/components/billing/week-navigator";
import { MyWeekTotalsSkeleton } from "@/features/my-week/my-week-day.pending";
import type { WeekTotals } from "@/features/my-week/my-week.logic";
import { formatMinutes } from "@/lib/workspaces/format-duration";
import { MyWeekHeaderFrame } from "@/routes/-my-week.pending";

type MyWeekHeaderProps = {
  date: string;
  timezoneId: string;
  totals: WeekTotals | undefined;
  onSelectDate: (date: string) => void;
  onToday: () => void;
  /** Another page of the same time, beside the title. */
  link?: ReactNode;
  /** Week-level actions, such as submitting the week. */
  actions?: ReactNode;
};

export const MyWeekHeader = ({
  date,
  timezoneId,
  totals,
  onSelectDate,
  onToday,
  link,
  actions,
}: MyWeekHeaderProps) => {
  const t = useTranslations("timesheets.week");

  return (
    <MyWeekHeaderFrame
      title={t("title")}
      totals={
        totals === undefined ? (
          <MyWeekTotalsSkeleton />
        ) : (
          t("totals", {
            logged: formatMinutes(totals.loggedMinutes),
            billable: formatMinutes(totals.billableMinutes),
          })
        )
      }
      navigator={
        <WeekNavigator
          date={date}
          timezoneId={timezoneId}
          onSelectDate={onSelectDate}
          onToday={onToday}
        />
      }
      link={link}
      actions={actions}
    />
  );
};
