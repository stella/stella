import { Result } from "better-result";

import { IMPORT_SOURCE_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import { IMPORT_SOURCE_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  decodeSourceRawEnvelope,
  excludedSourceSurface,
  type SourceFieldDisposition,
  type SourceFieldInventory,
  type StoredRawReparseInput,
  type StoredRawReparseOutcome,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { decodeUtf8 } from "@stll/mojibake/declared-charset";

import type { SkCourtIndexKnownRow } from "@/api/handlers/case-law/ingestion/adapters/sk-court-index";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import type { SkCourtIndexFacts } from "@/api/lib/legal-search/sk-collection-enrichment";
import { isRecord } from "@/api/lib/type-guards";

/**
 * What the index's decisions and its court's sentences share: one stored
 * row and one identity. Each source stamps its own version in its own module.
 */
export const INDEX_RECORD_PART = "index-record";

/** The court's name as the portal states it, so both sources name one court. */
export const COURT = "Najvyšší správny súd SR";

/** The index's own search page; it has no lasting address per decision. */
const INDEX_PAGE_URL = "https://www.nssud.sk/rozhodovacia-cinnost/";

export const identityOf = ({
  ecli,
  docket,
  decisionDate,
  form,
}: Pick<SkCourtIndexFacts, "ecli" | "docket" | "decisionDate" | "form">) => ({
  caseNumber: docket,
  ecli,
  court: COURT,
  country: IMPORT_SOURCE_MANIFESTS[IMPORT_SOURCE_KEYS.SK_NSS_INDEX].country,
  language: "sk",
  decisionDate,
  decisionType: form,
  // The complete ECLI: one record of the index, whoever loads it.
  sourceDocumentId: ecli,
  sourceUrl: INDEX_PAGE_URL,
  textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
});

/** The index signs its document links for a few hours; none is a stable URL. */
export const NO_DOCUMENT_URL = {
  documentUrlStatus: "not-published-by-source",
} as const;

/** The publisher's row a stored payload holds, or null when it holds none. */
export const storedRow = (
  stored: StoredRawReparseInput,
): Record<string, unknown> | null => {
  const part = decodeSourceRawEnvelope(decodeUtf8(stored.raw))?.[
    INDEX_RECORD_PART
  ];
  if (part === undefined) {
    return null;
  }
  const row = Result.try((): unknown => JSON.parse(part));
  return Result.isOk(row) && isRecord(row.value) ? row.value : null;
};

/** A field kept verbatim in the stored row; `reason` says why it is only there. */
export const rowField = (
  field: keyof SkCourtIndexKnownRow,
  reason: string,
): SourceFieldDisposition => ({
  disposition: "stored",
  target: { type: "raw", part: INDEX_RECORD_PART, path: [field], reason },
});

export const rejected = (
  rejection: Extract<
    StoredRawReparseOutcome,
    { type: "rejected" }
  >["rejection"],
  detail: string,
): StoredRawReparseOutcome => ({ type: "rejected", rejection, detail });

export const listRecordFields: SourceFieldInventory["listSourceFields"] = (
  parts,
) => {
  const record: unknown = JSON.parse(parts[INDEX_RECORD_PART] ?? "{}");
  return isRecord(record) ? Object.keys(record) : [];
};

export const SEARCH_PAGE = excludedSourceSurface(
  "The search page lists the same records the index serves",
);
