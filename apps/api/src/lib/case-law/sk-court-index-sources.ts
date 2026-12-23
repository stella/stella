import {
  IMPORT_SOURCE_KEYS,
  type ImportSourceKey,
} from "@stll/case-law-ingestion-core/ingestion-constants";

import type { CorpusSourceDescriptor } from "@/api/lib/legal-search/corpus-source";

type SkCourtIndexSourceKey = Extract<ImportSourceKey, `sk-nss-${string}`>;

/** The terms both rows of the court index are stored under. */
const TERMS = {
  license: "permitted-redistribution",
  attribution: "Najvyšší správny súd Slovenskej republiky",
  allowsRedistribution: true,
  allowsDerivedAi: true,
} as const satisfies CorpusSourceDescriptor;

/** Each source keeps terms of its own, so either can be withdrawn alone. */
export const SK_COURT_INDEX_DESCRIPTORS = {
  [IMPORT_SOURCE_KEYS.SK_NSS_INDEX]: { ...TERMS },
  [IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES]: { ...TERMS },
} as const satisfies Record<SkCourtIndexSourceKey, CorpusSourceDescriptor>;
