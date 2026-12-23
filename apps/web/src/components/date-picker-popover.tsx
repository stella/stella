import type { ReactElement } from "react";

import { useTranslations } from "use-intl";

import { Temporal, todayFor } from "@stll/time";
import { DatePickerPopover as UIDatePickerPopover } from "@stll/ui/date-picker-popover";
import type { DatePickerPopoverProps as UIDatePickerPopoverProps } from "@stll/ui/date-picker-popover";

import { useFormattingLocale } from "@/i18n/formatting-context";
import { useOrganizationToday } from "@/lib/organization/organization-today";

/**
 * Whose calendar day the picker calls today: the organization's for a date the
 * organization keeps, the person's own for a filter or a view, or the day in
 * the time zone a record is sent with or a page reads its own today in.
 */
type PickerDay = "organization" | "personal" | { timeZone: string };

type DatePickerPopoverProps = Omit<UIDatePickerPopoverProps, "getToday"> & {
  day: PickerDay;
};

export const getPickerToday = () =>
  todayFor(Temporal.Now.timeZoneId()).toString();

const LocalizedDatePicker = ({
  clearLabel,
  dialogLabel,
  locale,
  nextDecadeLabel,
  nextMonthLabel,
  nextYearLabel,
  placeholderLabel,
  previousDecadeLabel,
  previousMonthLabel,
  previousYearLabel,
  timeLabel,
  todayLabel,
  ...props
}: UIDatePickerPopoverProps) => {
  const appLocale = useFormattingLocale();
  const t = useTranslations();

  return (
    <UIDatePickerPopover
      {...props}
      outOfRangeLabel={t("common.datePicker.outOfRange")}
      clearLabel={clearLabel ?? t("common.clearDate")}
      dialogLabel={dialogLabel ?? t("common.datePicker.label")}
      locale={locale ?? appLocale}
      nextDecadeLabel={nextDecadeLabel ?? t("common.datePicker.nextDecade")}
      nextMonthLabel={nextMonthLabel ?? t("common.datePicker.nextMonth")}
      nextYearLabel={nextYearLabel ?? t("common.datePicker.nextYear")}
      placeholderLabel={placeholderLabel ?? t("common.selectDate")}
      previousDecadeLabel={
        previousDecadeLabel ?? t("common.datePicker.previousDecade")
      }
      previousMonthLabel={
        previousMonthLabel ?? t("common.datePicker.previousMonth")
      }
      previousYearLabel={
        previousYearLabel ?? t("common.datePicker.previousYear")
      }
      timeLabel={timeLabel ?? t("common.datePicker.time")}
      todayLabel={todayLabel ?? t("common.today")}
    />
  );
};

type OrganizationDayProps = {
  /** Null until the day is known. */
  children: (today: string | null) => ReactElement;
};

const OrganizationDay = ({ children }: OrganizationDayProps) => {
  const today = useOrganizationToday();
  return children(today.type === "items" ? today.items : null);
};

const DatePickerPopover = ({ day, ...props }: DatePickerPopoverProps) => {
  if (day === "organization") {
    return (
      <OrganizationDay>
        {(today) =>
          // Until the day is known nothing can be picked: another day would be
          // offered as today. The key lets `defaultOpen` apply once it is.
          today === null ? (
            <LocalizedDatePicker
              key="unknown"
              {...props}
              defaultOpen={false}
              disabled
              getToday={getPickerToday}
              open={false}
            />
          ) : (
            <LocalizedDatePicker
              key="known"
              {...props}
              getToday={() => today}
            />
          )
        }
      </OrganizationDay>
    );
  }
  return (
    <LocalizedDatePicker
      {...props}
      getToday={
        day === "personal"
          ? getPickerToday
          : () => todayFor(day.timeZone).toString()
      }
    />
  );
};

export { DatePickerPopover };
export type { DatePickerPopoverProps };
