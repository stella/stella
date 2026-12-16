import { useLocale, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { NumberInput } from "@stll/ui/number-input";

import { useMinutesLabel } from "./use-duration-label";

/** The most minutes one entry can claim: a whole day. */
const MAX_ENTRY_MINUTES = 1440;

type WorkedMinutesFieldProps = {
  /** The minutes recorded for the entry. */
  recordedMinutes: number;
  /** The minutes the member set, `null` while the entry claims what was
   * recorded. */
  workedMinutes: number | null;
  disabled: boolean;
  onChange: (workedMinutes: number | null) => void;
};

/**
 * The minutes an entry claims, as the member says they worked: what was
 * recorded until they type another number, which they can take back. The
 * recorded time stays the evidence either way.
 */
export const WorkedMinutesField = ({
  recordedMinutes,
  workedMinutes,
  disabled,
  onChange,
}: WorkedMinutesFieldProps) => {
  const t = useTranslations("activity");
  const locale = useLocale();
  const minutes = useMinutesLabel();
  // The locale's own short unit ("min", "Min."), so the field needs no
  // message of its own.
  const unit = new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "minute",
    unitDisplay: "short",
  })
    .formatToParts(1)
    .find(({ type }) => type === "unit")?.value;
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
      <NumberInput
        className="w-28"
        disabled={disabled}
        inputProps={{ "aria-label": t("entryWorked") }}
        max={MAX_ENTRY_MINUTES}
        min={1}
        onValueChange={(value) => {
          // An emptied field keeps the last number until another is typed.
          if (value !== null) {
            const whole = Math.round(value);
            onChange(whole === recordedMinutes ? null : whole);
          }
        }}
        size="sm"
        step={1}
        suffix={unit}
        value={workedMinutes ?? recordedMinutes}
      />
      {workedMinutes === null || disabled ? null : (
        <span className="text-muted-foreground flex items-center gap-1 text-xs">
          {t("workedRecorded", { recorded: minutes(recordedMinutes) })}
          <Button onClick={() => onChange(null)} size="xs" variant="link">
            {t("useRecordedMinutes")}
          </Button>
        </span>
      )}
    </div>
  );
};
