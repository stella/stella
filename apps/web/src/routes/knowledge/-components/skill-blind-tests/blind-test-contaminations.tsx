import { useTranslations } from "use-intl";

import type { SkillBlindTestContamination } from "@stll/api-contract/skill-blind-test";
import { ListItemStatus } from "@stll/ui/list";
import { Prose } from "@stll/ui/prose";

import { CONTAMINATION_KEY } from "./skill-blind-tests.logic";

/** Why a result may not be read as blind. */
export const BlindTestContaminations = ({
  contaminations,
}: {
  contaminations: readonly SkillBlindTestContamination[];
}) => {
  const t = useTranslations();
  return contaminations.map((sign) => (
    <div className="flex items-baseline gap-2" key={sign}>
      <ListItemStatus tone="warning" />
      <Prose size="sm">{t(CONTAMINATION_KEY[sign])}</Prose>
    </div>
  ));
};
