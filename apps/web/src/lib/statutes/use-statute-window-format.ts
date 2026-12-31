import { useTranslations } from "use-intl";

import type {
  LegislationExpressionEligibility,
  LegislationWindowEnd,
} from "@stll/api-contract/legislation-expression";

import { useFormatter } from "@/i18n/formatting-context";
import { EM_DASH, formatValidityDate } from "@/lib/statutes/statute-format";
import { formatValidityRange } from "@/lib/statutes/statute-validity-range";

type StatuteWindow = { validFrom: string | null; end: LegislationWindowEnd };

/** A window shown for a day it covers, or beside no version of its own. */
const APPLICABLE = {
  expressionKind: "consolidation",
  windowDisposition: "effective",
} as const satisfies LegislationExpressionEligibility;

/** How a version's window is written, in the reader's language. */
export const useStatuteWindowFormat = () => {
  const t = useTranslations();
  const format = useFormatter();
  const endLabels = {
    open: t("statutes.openEnded"),
    "stated-until": (date: string, from: string | null) =>
      from === null
        ? t("statutes.statedUntil", { date })
        : t("statutes.wordingStatedUntil", { from, date }),
    "force-unknown": (from: string) => t("statutes.forceUnknownFrom", { from }),
    "not-stated": t("statutes.endNotStated"),
  };
  const versionRange = (
    expression: LegislationExpressionEligibility,
    window: StatuteWindow,
  ): string =>
    formatValidityRange({ ...window, expression, endLabels, format });
  const validityRange = (window: StatuteWindow): string =>
    versionRange(APPLICABLE, window);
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
    /** The window of a version, the same in its label and its notice. */
    versionRange,
  };
};
