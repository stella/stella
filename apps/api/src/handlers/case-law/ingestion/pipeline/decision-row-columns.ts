import { citationExtractionVersionOf } from "@/api/handlers/case-law/ingestion/citation-extraction-version";
import type { DecisionRowWrite } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-context";
import { decisionFallbackState } from "@/api/lib/case-law/fallback-decision-identity";
import { markListingOnly } from "@/api/lib/legal-search/ingestion-normalization";

/** What a new decision's columns are decided from, before any store is asked. */
export type NewDecisionRowInputs = Pick<
  DecisionRowWrite,
  | "persistedSourceDocumentId"
  | "persistedDecisionDate"
  | "result"
  | "sourceFingerprintVersion"
  | "storageIdentity"
> & {
  shape: Pick<
    DecisionRowWrite["shape"],
    "incomingCarriesDocument" | "storesUnpublishedWithoutDocument"
  >;
  plan: Pick<
    DecisionRowWrite["plan"],
    "docketColumns" | "languageGroupKey" | "preparedMetadata"
  >;
  rawArtifact: Pick<
    DecisionRowWrite["rawArtifact"],
    "sourceRawContentType" | "partPresence"
  >;
};

/**
 * The columns of a new decision's row that the observation alone decides.
 *
 * The one owner of them: the online insert adds the row's id, slug,
 * observation, raw pointer and payload columns to these, and the bulk
 * transform records exactly these for its loader to do the same, so a
 * decision loaded in bulk is the row the online path would have inserted.
 */
export const newDecisionRowColumns = ({
  result,
  persistedSourceDocumentId,
  persistedDecisionDate,
  storageIdentity,
  sourceFingerprintVersion,
  shape: { incomingCarriesDocument, storesUnpublishedWithoutDocument },
  plan: { docketColumns, languageGroupKey, preparedMetadata },
  rawArtifact: { sourceRawContentType, partPresence },
}: NewDecisionRowInputs) => ({
  ...docketColumns,
  sourceDocumentId: persistedSourceDocumentId,
  ...decisionFallbackState({
    storage: storageIdentity,
    persistedSourceDocumentId,
  }).columns,
  sheetNumber: result.sheetNumber,
  ecli: result.ecli,
  court: result.court,
  courtId: result.courtId ?? null,
  country: result.country,
  language: result.language,
  languageGroupKey,
  decisionDate: persistedDecisionDate,
  decisionType: result.decisionType,
  sourceUrl: result.sourceUrl,
  documentUrl: result.documentUrl,
  metadata: storesUnpublishedWithoutDocument
    ? markListingOnly(preparedMetadata)
    : preparedMetadata,
  parserVersion: result.parserVersion ?? 0,
  // The derivation of the citation graph this insert writes, if it writes one.
  citationExtractionVersion: citationExtractionVersionOf({
    country: result.country,
    incomingCarriesDocument,
  }),
  sourceRawContentType,
  sourceRawPartPresence: partPresence,
  sourceHash: result.rawHash,
  sourceHashVersion: sourceFingerprintVersion,
  sourceObservationHash: result.rawHash,
});

export type NewDecisionRowColumns = ReturnType<typeof newDecisionRowColumns>;
