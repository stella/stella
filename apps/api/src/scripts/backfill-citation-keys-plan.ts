import { decisionDocketColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import { primaryReferenceTypeFromStored } from "@/api/lib/legal-search/decision-primary-reference";

/**
 * What `backfill-citation-keys.ts` does to one row, separated from the script
 * so a test can hold it to the row writer: a script module runs on import.
 */

/**
 * A decision row as the backfill reads it: what it stores, named apart from
 * the columns it writes so the row-writer guard does not read it as a write.
 */
export type StoredDecisionKeys = {
  storedReference: string;
  storedReferenceType: unknown;
  country: string;
  storedCitationKey: string | null;
  storedDocketFamilyKey: string | null;
};

/** The keys a decision row should hold after the pass. */
export type DecisionKeysToWrite = {
  citationKey: string | null;
  docketFamilyKey: string | null;
};

/**
 * A decision's keys as its row writer derives them (`decisionDocketColumns`),
 * so a backfilled row holds what ingestion would have written for a missing
 * key. Existing keys stay with the reconciliation owner.
 */
export const decisionKeysToWrite = (
  row: StoredDecisionKeys,
): DecisionKeysToWrite => {
  const derived = decisionDocketColumns({
    caseNumber: row.storedReference,
    caseNumberType: primaryReferenceTypeFromStored(row.storedReferenceType),
    country: row.country,
  });
  return {
    citationKey: row.storedCitationKey ?? derived.citationKey,
    docketFamilyKey: row.storedDocketFamilyKey ?? derived.docketFamilyKey,
  };
};

/** A decision row's keys before (`stored`, `storedFamily`) and after the pass. */
export type DecisionKeyChange = {
  key: string | null;
  stored: string | null;
  family: string | null;
  storedFamily: string | null;
};

/** Whether the pass rewrites either of a row's keys. */
export const rowKeysChange = ({
  family,
  key,
  stored,
  storedFamily,
}: DecisionKeyChange): boolean => key !== stored || family !== storedFamily;
