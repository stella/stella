import type { ComponentProps } from "react";

import { useLocale, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DurationField } from "@stll/ui/duration-field";

import { useMinutesLabel } from "./use-duration-label";

/** The minutes a member sets and the text they typed for them. */
export type WorkedTime = {
  workedMinutes: number | null;
  workedText: string | null;
};

type WorkedMinutesFieldProps = {
  /** The minutes recorded for the entry. */
  recordedMinutes: number;
  /** The minutes the member set, `null` while the entry claims what was
   * recorded. */
  workedMinutes: number | null;
  /** What the member typed for them, `null` while nothing was. */
  workedText: string | null;
  disabled: boolean;
  readingSpace?: ComponentProps<typeof DurationField>["readingSpace"];
  onChange: (change: WorkedTime) => void;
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
  workedText,
  disabled,
  readingSpace,
  onChange,
}: WorkedMinutesFieldProps) => {
  const t = useTranslations("activity");
  const locale = useLocale();
  const minutes = useMinutesLabel();
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
      <DurationField
        aria-label={t("entryWorked")}
        className="w-full max-w-44"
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
        onChange={(typed, text) =>
          onChange({
            workedMinutes: typed === recordedMinutes ? null : typed,
            workedText: text,
          })
        }
        readingSpace={readingSpace}
        size="sm"
        storedMinutes={recordedMinutes}
        text={workedText}
        value={workedMinutes ?? recordedMinutes}
      />
      {workedMinutes === null || disabled ? null : (
        <span className="text-muted-foreground flex items-center gap-1 text-xs">
          {t("workedRecorded", { recorded: minutes(recordedMinutes) })}
          <Button
            onClick={() => onChange({ workedMinutes: null, workedText: null })}
            size="xs"
            variant="link"
          >
            {t("useRecordedMinutes")}
          </Button>
        </span>
      )}
    </div>
  );
};
