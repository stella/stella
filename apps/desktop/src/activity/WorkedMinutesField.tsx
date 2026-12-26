import { useLocale, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DurationField } from "@stll/ui/duration-field";

import { useMinutesLabel } from "./use-duration-label";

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
 * The time an entry claims, as the member says they worked: what was recorded
 * until they type another duration, which they can take back. The recorded
 * time stays the evidence either way. A text that is no duration claims
 * nothing, so the entry cannot be made from it.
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
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
      <DurationField
        aria-label={t("entryWorked")}
        className="w-44"
        disabled={disabled}
        labels={{
          hint: t("durationField.hint"),
          hours: t("durationField.hours"),
          minutes: t("durationField.minutes"),
          pick: t("durationField.pick"),
          notWhole: t("durationField.notWhole"),
          tooLong: t("durationField.tooLong"),
          unclear: t("durationField.unclear"),
          zero: t("durationField.zero"),
        }}
        locale={locale}
        onChange={(typed) => onChange(typed === recordedMinutes ? null : typed)}
        size="sm"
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
