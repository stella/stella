import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";

import type { TranslationKey } from "@/i18n/types";

export const CITATION_STYLE_NAMES = {
  cz: "settings.organization.citationStyle.styles.cz",
  eu: "settings.organization.citationStyle.styles.eu",
  oscola: "settings.organization.citationStyle.styles.oscola",
} as const satisfies Record<ReleasedCitationStyleId, TranslationKey>;
