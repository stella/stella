import { useTranslations } from "use-intl";

import type { WorkspaceCalculationLabels } from "@stll/workspace-ui/calculations";

import { COUNTING_LABEL_KEYS } from "@/lib/workspaces/calculations";

export const useWorkspaceCalculationLabels = () => {
  const t = useTranslations();

  return {
    choose: t("workspaces.calculations.choose"),
    kinds: {
      average: t("workspaces.calculations.kinds.average"),
      count: t(COUNTING_LABEL_KEYS.count),
      "count-empty": t(COUNTING_LABEL_KEYS["count-empty"]),
      "count-filled": t(COUNTING_LABEL_KEYS["count-filled"]),
      "count-unique": t(COUNTING_LABEL_KEYS["count-unique"]),
      max: t("workspaces.calculations.kinds.max"),
      median: t("workspaces.calculations.kinds.median"),
      min: t("workspaces.calculations.kinds.min"),
      "percent-empty": t(COUNTING_LABEL_KEYS["percent-empty"]),
      "percent-filled": t(COUNTING_LABEL_KEYS["percent-filled"]),
      "percent-of-total": t("workspaces.calculations.kinds.percentOfTotal"),
      range: t("workspaces.calculations.kinds.range"),
      sum: t("workspaces.calculations.kinds.sum"),
    },
    noProperties: t("workspaces.calculations.noProperties"),
    none: t("common.none"),
    unavailable: t("workspaces.calculations.unavailable"),
  } satisfies WorkspaceCalculationLabels;
};
