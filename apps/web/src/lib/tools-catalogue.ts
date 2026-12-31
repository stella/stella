import type { PracticeArea } from "@stll/catalogue";

import type { TranslationKey } from "@/i18n/types";

export const PRACTICE_AREA_LABEL_KEY = {
  "banking-finance": "publicTools.practiceAreas.bankingFinance",
  "capital-markets": "publicTools.practiceAreas.capitalMarkets",
  commercial: "publicTools.practiceAreas.commercial",
  competition: "publicTools.practiceAreas.competition",
  corporate: "publicTools.practiceAreas.corporate",
  criminal: "publicTools.practiceAreas.criminal",
  "data-protection": "publicTools.practiceAreas.dataProtection",
  "dispute-resolution": "publicTools.practiceAreas.disputeResolution",
  employment: "publicTools.practiceAreas.employment",
  energy: "publicTools.practiceAreas.energy",
  environmental: "publicTools.practiceAreas.environmental",
  family: "publicTools.practiceAreas.family",
  immigration: "publicTools.practiceAreas.immigration",
  insolvency: "publicTools.practiceAreas.insolvency",
  "intellectual-property": "publicTools.practiceAreas.intellectualProperty",
  litigation: "publicTools.practiceAreas.litigation",
  "mergers-acquisitions": "publicTools.practiceAreas.mergersAcquisitions",
  "private-client": "publicTools.practiceAreas.privateClient",
  "public-administrative": "publicTools.practiceAreas.publicAdministrative",
  "real-estate": "publicTools.practiceAreas.realEstate",
  regulatory: "publicTools.practiceAreas.regulatory",
  tax: "publicTools.practiceAreas.tax",
  technology: "publicTools.practiceAreas.technology",
  "white-collar-crime": "publicTools.practiceAreas.whiteCollarCrime",
} as const satisfies Record<PracticeArea, TranslationKey>;
