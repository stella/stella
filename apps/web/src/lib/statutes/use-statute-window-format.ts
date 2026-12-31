import { useTranslations } from "use-intl";

import { isEligibleLegislationExpression } from "@stll/api-contract/legislation-expression";
import type {
  LegislationExpressionEligibility,
  LegislationWindowEnd,
} from "@stll/api-contract/legislation-expression";

import { useFormatter } from "@/i18n/formatting-context";
import {
  EM_DASH,
  formatStatedWindow,
  formatValidityDate,
  formatValidityRange,
} from "@/lib/statutes/statute-format";

type StatuteWindow = { validFrom: string | null; end: LegislationWindowEnd };

/** The two ways a version's window is written, in the reader's language. */
export const useStatuteWindowFormat = () => {
  const t = useTranslations();
  const format = useFormatter();
  const endLabels = {
    open: t("statutes.openEnded"),
    "stated-until": (date: string, from: string | null) =>
      from === null
        ? t("statutes.statedUntil", { date })
        : t("statutes.wordingStatedUntil", { from, date }),
    "not-stated": t("statutes.endNotStated"),
  };
  const validityRange = (window: StatuteWindow): string =>
    formatValidityRange({ ...window, endLabels, format });
  const statedWindow = (window: StatuteWindow): string =>
    formatStatedWindow({ ...window, endLabels, format });
  return {
    wordingSince: (
      { validFrom, end }: StatuteWindow,
      startKnown = true,
    ): string => {
      if (end.type === "stated-until") {
        return validityRange({ validFrom, end });
      }
      const from = formatValidityDate(validFrom, format) ?? EM_DASH;
      return startKnown
        ? t("statutes.inForceSince", { date: from })
        : t("statutes.inForceSinceAtLeast", { date: from });
    },
    validityRange,
    statedWindow,
    /**
     * The window of a version named in a label: the days it covers where it
     * can apply, else the publisher's dates as its notice shows them.
     */
    versionRange: (
      expression: LegislationExpressionEligibility,
      window: StatuteWindow,
    ): string =>
      isEligibleLegislationExpression(expression)
        ? validityRange(window)
        : statedWindow(window),
  };
};
