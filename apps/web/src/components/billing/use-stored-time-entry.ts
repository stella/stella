import { useTranslations } from "use-intl";

import { displayLanguageName } from "@stll/locales";

import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import type { ManualTimeEntryValues } from "@/components/billing/manual-time-entry-form";
import { storedChange } from "@/components/billing/stored-now.logic";
import { useFormatter } from "@/i18n/formatting-context";
import { useMessageLocale } from "@/i18n/message-locale";
import { formatMinutes } from "@/lib/workspaces/format-duration";

type UseStoredTimeEntryOptions = {
  stored: Partial<ManualTimeEntryValues> | undefined;
  edited: Partial<ManualTimeEntryValues> | undefined;
  current: ManualTimeEntryValues;
  take: {
    [Field in keyof ManualTimeEntryValues]: (
      value: ManualTimeEntryValues[Field],
    ) => void;
  };
};

/** The time entry fields two people changed, with what the other stored. */
export const useStoredTimeEntry = ({
  stored,
  edited,
  current,
  take,
}: UseStoredTimeEntryOptions) => {
  const tBilling = useTranslations("billing");
  const tCommon = useTranslations("common");
  const format = useFormatter();
  const locale = useMessageLocale();
  const change = <Field extends keyof ManualTimeEntryValues>(
    field: Field,
    text: (value: ManualTimeEntryValues[Field]) => string,
  ) =>
    storedChange({
      stored: stored?.[field],
      edited: edited?.[field],
      current: current[field],
      text,
      take: take[field],
    });
  return {
    dateWorked: change("dateWorked", (date) =>
      format.dateTime(plainDateEpoch(date), MEDIUM_DATE),
    ),
    durationMinutes: change("durationMinutes", formatMinutes),
    narrative: change("narrative", (text) => text),
    narrativeLanguage: change("narrativeLanguage", (language) =>
      language === null
        ? tCommon("none")
        : displayLanguageName(language, { displayLocale: locale }),
    ),
    billable: change("billable", (billable) =>
      tBilling(billable ? "billable" : "nonBillable"),
    ),
  };
};
