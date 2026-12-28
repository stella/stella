import type { CitationStyleName } from "@stll/citations/citation-style";

import type { TranslationKey } from "@/i18n/types";

export const CITATION_STYLE_NAMES = {
  cz: "settings.organization.citationStyle.styles.cz",
  national: "settings.organization.citationStyle.styles.national",
  eu: "settings.organization.citationStyle.styles.eu",
  oscola: "settings.organization.citationStyle.styles.oscola",
} as const satisfies Record<CitationStyleName, TranslationKey>;
