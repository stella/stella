import { panic } from "better-result";

import { storedDecisionDocketOf } from "@stll/api-contract/decision-docket-grammar";
import type { DecisionLanguageIdentity } from "@stll/case-law-ingestion-core/adapter-manifest";
import type { RawIngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";

import { fitsCitationStorageField } from "@/api/lib/case-law/citation-storage-bounds";
import { fitsSearchCandidateRow } from "@/api/lib/case-law/search-candidate-row-bound-sql";
import { DANGEROUS_CHARS } from "@/api/lib/legal-search/corpus-sanitize";
import { decisionLanguageGroupKey } from "@/api/lib/legal-search/decision-language-identity";
import { DEFAULT_PRIMARY_REFERENCE_TYPE } from "@/api/lib/legal-search/decision-primary-reference";

// Source IDs are UUIDs: every real source contributes the same 36 ASCII
// bytes. Adapters can validate the generated index key before they know it.
const BYTE_BUDGET_SOURCE_UUID = "00000000-0000-0000-0000-000000000000";

type DecisionSearchCandidate = Pick<
  RawIngestionResult,
  "caseNumber" | "court" | "decisionType" | "ecli" | "sourceDocumentId"
>;

export const fitsDecisionSearchCandidateRow = (
  result: DecisionSearchCandidate,
  languageIdentity: DecisionLanguageIdentity,
): boolean =>
  fitsSearchCandidateRow({
    court: result.court,
    decisionType: result.decisionType,
    languageGroupKey: decisionLanguageGroupKey({
      caseNumber: result.caseNumber,
      ecli: result.ecli,
      languageIdentity,
      sourceDocumentId: result.sourceDocumentId,
      sourceId: BYTE_BUDGET_SOURCE_UUID,
    }),
  });

/** Refuse the court only when omitting it repairs the shared storage budget. */
export const decisionCourtExceedsStorage = (
  candidate: DecisionSearchCandidate,
  languageIdentity: DecisionLanguageIdentity,
): boolean =>
  !fitsCitationStorageField("court", candidate.court) ||
  (!fitsDecisionSearchCandidateRow(candidate, languageIdentity) &&
    fitsDecisionSearchCandidateRow(
      { ...candidate, court: "" },
      languageIdentity,
    ));

/**
 * How an observed docket is stored, read against its jurisdiction's grammar.
 *
 * - `kept`: it parses as written, is a placeholder, is a primary reference
 *   other than a docket, or its jurisdiction has no grammar; stored as
 *   written.
 * - `trimmed`: a tail the grammar has no place for (`- II.`, a stray dot) is
 *   cut, and the docket is stored without it.
 * - `unkeyed`: the same tail, left in place because the observation names no
 *   publisher document. Such a row is found again by its docket, and a tail
 *   may be all that tells two of a docket's documents apart, so cutting it
 *   would merge them or orphan the stored row.
 * - `unparsed`: no docket the grammar accepts is in it; stored as written.
 */
export type ObservedDocket =
  | { type: "kept" }
  | { type: "trimmed"; caseNumber: string; removed: string }
  | { type: "unkeyed"; caseNumber: string; removed: string }
  | { type: "unparsed" };

export const observedDocketOf = (
  result: Pick<
    RawIngestionResult,
    | "caseNumber"
    | "caseNumberIsPlaceholder"
    | "caseNumberType"
    | "country"
    | "sourceDocumentId"
  >,
): ObservedDocket => {
  if (
    result.caseNumberIsPlaceholder === true ||
    (result.caseNumberType !== undefined &&
      result.caseNumberType !== DEFAULT_PRIMARY_REFERENCE_TYPE)
  ) {
    return { type: "kept" };
  }
  const stored = storedDecisionDocketOf(
    result.caseNumber.replace(DANGEROUS_CHARS, ""),
    result.country,
  );
  switch (stored.type) {
    case "canonical":
    case "ungoverned":
      return { type: "kept" };
    case "unparsed":
      return stored;
    case "trimmed":
      return {
        type: result.sourceDocumentId ? "trimmed" : "unkeyed",
        caseNumber: stored.caseNumber,
        removed: stored.removed,
      };
    default: {
      stored satisfies never;
      return panic(`Unhandled stored docket: ${String(stored)}`);
    }
  }
};

/**
 * The primary reference as the row stores it: control characters removed and,
 * for a keyed observation, the docket's trailing sheet cut. A comparison with
 * a stored row reads the observation through this, not raw, or a value the
 * write would store unchanged reads as changed on every pass.
 */
export const storedCaseNumberOf = (
  result: Parameters<typeof observedDocketOf>[0],
): string => {
  const docket = observedDocketOf(result);
  return docket.type === "trimmed"
    ? docket.caseNumber
    : result.caseNumber.replace(DANGEROUS_CHARS, "");
};
