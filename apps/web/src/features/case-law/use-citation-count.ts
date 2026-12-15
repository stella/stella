import { useTranslations } from "use-intl";

import {
  CITATIONS_NOT_COUNTED,
  type StoredCitationCount,
} from "@stll/api-contract/case-law-decision-summary";

import { useFormatter } from "@/i18n/formatting-context";

/**
 * How a decision's citation count reads, wherever it is shown: the stored
 * count, or that none has been taken yet, which is not the same as zero.
 */
export const useCitationCount = () => {
  const t = useTranslations();
  const format = useFormatter();
  return {
    /** The count alone, beside a label that says what it counts. */
    figure: (count: StoredCitationCount): string =>
      count === CITATIONS_NOT_COUNTED
        ? t("caseLaw.coverage.notCountedYet")
        : format.number(count),
    /** The count as a statement of its own. */
    statement: (count: StoredCitationCount): string =>
      count === CITATIONS_NOT_COUNTED
        ? t("caseLaw.citation.notCounted")
        : t("caseLaw.citation.citedSummary", { count }),
  };
};
