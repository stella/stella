import { useState } from "react";

import { useTranslations } from "use-intl";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import { Temporal } from "@stll/time";
import { NumberInput } from "@stll/ui/number-input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";

import { useFormatter } from "@/i18n/formatting-context";

type MonthLockPickerProps = {
  id: string;
  describedBy: string;
  disabled: boolean;
  value: string;
  today: Temporal.PlainDate;
  popup: { open: boolean; onOpenChange: (open: boolean) => void };
  onEdit: () => void;
  onChange: (value: string) => void;
};

export const MonthLockPicker = ({
  id,
  describedBy,
  disabled,
  value,
  today,
  onChange,
  onEdit,
  popup,
}: MonthLockPickerProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const previousMonth = today.subtract({ months: 1 });
  const [year, setYear] = useState(
    value === "" ? String(previousMonth.year) : value.slice(0, 4),
  );
  const month = value === "" ? null : value.slice(-2);
  const yearValue = parseDecimalToken(year).unwrapOr(null);
  const effectiveYear =
    yearValue !== null && yearValue >= 1 ? yearValue : previousMonth.year;
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <Select
        {...popup}
        disabled={disabled}
        value={month}
        onValueChange={(next) => {
          if (disabled || next === null) {
            return;
          }
          onEdit();
          const resolvedYear =
            yearValue !== null && yearValue >= 1
              ? yearValue
              : previousMonth.year;
          if (yearValue === null || yearValue < 1) {
            setYear(String(resolvedYear));
          }
          onChange(`${String(resolvedYear).padStart(4, "0")}-${next}`);
        }}
      >
        <SelectTrigger
          id={id}
          className="min-h-11"
          aria-describedby={describedBy}
          aria-label={t("workspaces.views.calendar.month")}
        >
          <SelectValue placeholder={t("workspaces.views.calendar.month")} />
        </SelectTrigger>
        <SelectPopup>
          {Array.from({ length: 12 }, (_, index) => {
            const monthNumber = index + 1;
            const monthValue = String(monthNumber).padStart(2, "0");
            const date = Temporal.PlainDate.from({
              year: previousMonth.year,
              month: monthNumber,
              day: 1,
            }).toZonedDateTime({ timeZone: "UTC", plainTime: "00:00" });
            return (
              <SelectItem
                disabled={
                  effectiveYear > previousMonth.year ||
                  (effectiveYear === previousMonth.year &&
                    monthNumber > previousMonth.month)
                }
                key={monthValue}
                value={monthValue}
              >
                {format.dateTime(date.epochMilliseconds, {
                  month: "long",
                  timeZone: "UTC",
                })}
              </SelectItem>
            );
          })}
        </SelectPopup>
      </Select>
      <NumberInput
        aria-label={t("workspaces.views.calendar.year")}
        className="min-h-11 w-28"
        disabled={disabled}
        // A year reads without a thousands separator.
        format={{ useGrouping: false }}
        inputProps={{
          "aria-describedby": describedBy,
          "aria-label": t("workspaces.views.calendar.year"),
        }}
        max={previousMonth.year}
        min={1}
        onValueChange={(next) => {
          onEdit();
          const nextYear = next === null ? "" : String(next);
          setYear(nextYear);
          if (month !== null) {
            if (next !== null && next >= 1) {
              onChange(`${String(next).padStart(4, "0")}-${month}`);
            } else {
              onChange("");
            }
          }
        }}
        required={month !== null}
        step={1}
        value={yearValue}
      />
    </div>
  );
};
