import { useTranslations } from "use-intl";

import type { LegislationWindowEnd } from "@stll/api-contract/legislation-expression";

import { useFormatter } from "@/i18n/formatting-context";
import {
  formatStatedWindow,
  formatValidityRange,
} from "@/lib/statutes/statute-format";

type StatuteWindow = { validFrom: string | null; end: LegislationWindowEnd };

/** The two ways a version's window is written, in the reader's language. */
export const useStatuteWindowFormat = () => {
  const t = useTranslations();
  const format = useFormatter();
  const endLabels = {
    open: t("statutes.openEnded"),
    "not-stated": t("statutes.endNotStated"),
  };
  return {
    validityRange: (window: StatuteWindow): string =>
      formatValidityRange({ ...window, endLabels, format }),
    statedWindow: (window: StatuteWindow): string =>
      formatStatedWindow({ ...window, endLabels, format }),
  };
};
