import { useTranslations } from "use-intl";

import { MINUTES_PER_HOUR } from "@stll/api-contract/billing";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "@stll/ui/input-group";
import { cn } from "@stll/ui/utils";

import {
  combineDurationParts,
  parseDurationPart,
  splitDurationMinutes,
} from "@/components/billing/duration-input.logic";
import { useFormattingLocale } from "@/i18n/formatting-context";

type DurationInputProps = {
  id: string;
  labelledBy: string;
  value: number;
  onChange: (minutes: number) => void;
  className?: string;
  autoFocus?: boolean;
  disabled?: boolean;
};

export const DurationInput = ({
  id,
  labelledBy,
  value,
  onChange,
  className,
  autoFocus,
  disabled,
}: DurationInputProps) => {
  const t = useTranslations("billing");
  const locale = useFormattingLocale();
  const { hours, minutes } = splitDurationMinutes(value);

  const updateHours = (rawHours: string) => {
    const nextHours = parseDurationPart(rawHours, locale);
    if (nextHours === null) {
      return;
    }
    onChange(combineDurationParts({ hours: nextHours, minutes }));
  };

  const updateMinutes = (rawMinutes: string) => {
    const nextMinutes = parseDurationPart(rawMinutes, locale);
    if (nextMinutes === null) {
      return;
    }
    onChange(combineDurationParts({ hours, minutes: nextMinutes }));
  };

  return (
    <div
      aria-labelledby={labelledBy}
      className={cn(
        // The browser's own stepper would cover the second digit.
        "grid grid-cols-2 gap-2 [&_input]:[appearance:textfield] [&_input::-webkit-inner-spin-button]:appearance-none",
        className,
      )}
      role="group"
    >
      <InputGroup>
        <InputGroupInput
          aria-label={t("hours")}
          autoFocus={autoFocus}
          className="tabular-nums"
          disabled={disabled}
          id={`${id}-hours`}
          inputMode="numeric"
          min={0}
          onChange={(event) => updateHours(event.currentTarget.value)}
          placeholder="0"
          step={1}
          type="number"
          value={hours === 0 ? "" : hours}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupText>{t("hours")}</InputGroupText>
        </InputGroupAddon>
      </InputGroup>
      <InputGroup>
        <InputGroupInput
          aria-label={t("minutes")}
          className="tabular-nums"
          disabled={disabled}
          id={`${id}-minutes`}
          inputMode="numeric"
          max={MINUTES_PER_HOUR - 1}
          min={0}
          onChange={(event) => updateMinutes(event.currentTarget.value)}
          placeholder="0"
          step={1}
          type="number"
          value={minutes === 0 ? "" : minutes}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupText>{t("minutes")}</InputGroupText>
        </InputGroupAddon>
      </InputGroup>
    </div>
  );
};
