import { useTranslations } from "use-intl";

import type { OutlineRailLabels } from "@stll/ui/outline-rail";

/** Names for the outline's branch controls, in the reader's language. */
export const useOutlineRailLabels = (): OutlineRailLabels => {
  const t = useTranslations();
  return {
    expand: (entry) => t("common.outlineExpand", { entry }),
    collapse: (entry) => t("common.outlineCollapse", { entry }),
  };
};
