import { useTranslations } from "use-intl";

import { Temporal, todayFor } from "@stll/time";
import { DatePickerPopover as UIDatePickerPopover } from "@stll/ui/date-picker-popover";
import type { DatePickerPopoverProps as UIDatePickerPopoverProps } from "@stll/ui/date-picker-popover";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useFormattingLocale } from "@/i18n/formatting-context";
import { useMessageLocale } from "@/i18n/message-locale";
import type { DayReading } from "@/lib/organization/day-reading";
import { useOrganizationToday } from "@/lib/organization/organization-today";

/**
 * Whose calendar day the picker calls today: the organization's for a date the
 * organization keeps, the person's own for a filter or a view, or the caller's
 * reading in the time zone a record is sent with or a page is kept in. Bounds
 * that follow today come from the same reading.
 */
type PickerDay = "organization" | "personal" | DayReading;

// Every field that accepts a partial date declares what a missing year means.
type DatePickerPopoverProps = Omit<
  UIDatePickerPopoverProps,
  "getToday" | "editable" | "variant" | "yearlessDate"
> & {
  day: PickerDay;
} & (
    | {
        variant: "field";
        yearlessDate: NonNullable<UIDatePickerPopoverProps["yearlessDate"]>;
      }
    | {
        variant?: Exclude<
          UIDatePickerPopoverProps["variant"],
          "field" | undefined
        >;
        yearlessDate?: NonNullable<UIDatePickerPopoverProps["yearlessDate"]>;
      }
  );

export const getPickerToday = () =>
  todayFor(Temporal.Now.timeZoneId()).toString();

export const useDateFieldLabels = (): NonNullable<
  UIDatePickerPopoverProps["fieldLabels"]
> => {
  const language = useMessageLocale();
  const t = useTranslations();
  return {
    language,
    hint: t("common.datePicker.hint"),
    invalid: t("common.datePicker.invalid"),
    monthLimit: ({ month, days, year }) =>
      t("common.datePicker.monthLimit", { month, days, year }),
  };
};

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
  const fieldLabels = useDateFieldLabels();
  const t = useTranslations();

  return (
    <UIDatePickerPopover
      {...props}
      fieldLabels={fieldLabels}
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

const OrganizationDatePicker = (props: UIDatePickerPopoverProps) => {
  const today = useOrganizationToday();
  if (today.type === "items") {
    const day = today.items;
    return <LocalizedDatePicker key="known" {...props} getToday={() => day} />;
  }
  // Until the day is known nothing can be picked: another day would be
  // offered as today. The key lets `defaultOpen` apply once it is.
  const picker = (
    <LocalizedDatePicker
      key="unknown"
      {...props}
      defaultOpen={false}
      disabled
      open={false}
    />
  );
  return today.type === "error" ? (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      {picker}
      <QueryViewFeedback view={today} />
    </div>
  ) : (
    picker
  );
};

const DatePickerPopover = ({ day, ...props }: DatePickerPopoverProps) => {
  if (day === "organization") {
    // The person's own day stands in only while the picker is closed for want
    // of the organization's.
    return (
      <OrganizationDatePicker
        {...props}
        editable={props.variant === "field"}
        getToday={getPickerToday}
      />
    );
  }
  return (
    <LocalizedDatePicker
      {...props}
      editable={props.variant === "field"}
      getToday={day === "personal" ? getPickerToday : () => day.today}
    />
  );
};

export { DatePickerPopover };
export type { DatePickerPopoverProps };
