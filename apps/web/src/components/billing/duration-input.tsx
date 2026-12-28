import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { DurationField } from "@stll/ui/duration-field";

import { useFormattingLocale } from "@/i18n/formatting-context";

type DurationInputProps = {
  id?: string;
  value: number;
  /** What was typed for the value; null while nothing was. */
  text: string | null;
  /** The duration of an entry that exists; it stays valid over the limit. */
  storedMinutes?: number | undefined;
  /** Gets 0 while the text is empty or cannot be read. */
  onChange: (minutes: number, text: string) => void;
  autoFocus?: boolean;
};

/** A form's date beside its duration. */
export const DateAndDurationRow = ({ children }: { children: ReactNode }) => (
  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">{children}</div>
);

/** The shared duration field in the words of the billing forms. */
export const DurationInput = (props: DurationInputProps) => {
  const t = useTranslations("billing");
  return (
    <DurationField
      {...props}
      labels={{
        hint: t("durationField.hint"),
        hours: t("hours"),
        minutes: t("minutes"),
        pick: t("durationField.pick"),
        notWhole: t("durationField.notWhole"),
        tooLong: t("durationField.tooLong"),
        unclear: t("durationField.unclear"),
        zero: t("quickEntry.positiveDurationRequired"),
      }}
      locale={useFormattingLocale()}
    />
  );
};
