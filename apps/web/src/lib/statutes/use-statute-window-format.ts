import { useTranslations } from "use-intl";

import type { LegislationWindowEnd } from "@stll/api-contract/legislation-expression";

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
  return {
    wordingSince: (
      { validFrom, end }: StatuteWindow,
      startKnown = true,
    ): string => {
      if (end.type === "stated-until") {
        return formatValidityRange({ validFrom, end, endLabels, format });
      }
      const from = formatValidityDate(validFrom, format) ?? EM_DASH;
      return startKnown
        ? t("statutes.inForceSince", { date: from })
        : t("statutes.inForceSinceAtLeast", { date: from });
    },
    validityRange: (window: StatuteWindow): string =>
      formatValidityRange({ ...window, endLabels, format }),
    statedWindow: (window: StatuteWindow): string =>
      formatStatedWindow({ ...window, endLabels, format }),
  };
};
