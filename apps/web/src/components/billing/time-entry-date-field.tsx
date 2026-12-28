import { useTranslations } from "use-intl";

import { Label } from "@stll/ui/label";

import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import type { useTimeEntryDates } from "@/components/billing/use-time-entry-dates";
import type { useBlockingSubmission } from "@/components/blocking-form";
import { DatePickerPopover } from "@/components/date-picker-popover";
import { useFormatter } from "@/i18n/formatting-context";

type TimeEntryDateFieldProps = {
  id: string;
  dates: ReturnType<typeof useTimeEntryDates>;
  /** The day is shown, not picked. */
  locked: boolean;
  onChange: (date: string) => void;
  picker: ReturnType<ReturnType<typeof useBlockingSubmission>["picker"]>;
  /** Why the entry cannot be saved on the day; null when it can. */
  refusal: string | null;
  value: string;
};

export const TimeEntryDateField = ({
  id,
  dates,
  locked,
  onChange,
  picker,
  refusal,
  value,
}: TimeEntryDateFieldProps) => {
  const tCommon = useTranslations("common");
  const format = useFormatter();
  const note = refusal === null && !locked ? dates.limitNote : null;
  return (
    <div className="flex flex-col gap-1.5">
      <Label id={`${id}-label`} htmlFor={id}>
        {tCommon("date")}
      </Label>
      {locked ? (
        <output
          aria-labelledby={`${id}-label`}
          className="bg-muted flex min-h-9 items-center rounded-lg border px-3 text-base sm:min-h-8 sm:text-sm"
          id={id}
        >
          {format.dateTime(plainDateEpoch(value), MEDIUM_DATE)}
        </output>
      ) : (
        <DatePickerPopover
          day={dates.day}
          {...picker}
          id={id}
          labelledBy={`${id}-label`}
          maxDate={dates.day.today}
          minDate={dates.earliestDate}
          onChange={(date) => onChange(date ?? "")}
          value={value}
          yearlessDate="latest"
          variant="field"
        />
      )}
      {refusal !== null && (
        <p className="text-destructive text-xs" role="alert">
          {refusal}
        </p>
      )}
      {note !== null && <p className="text-muted-foreground text-xs">{note}</p>}
    </div>
  );
};
