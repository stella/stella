import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { DOCUMENT_DELIVERY } from "@stll/case-law-ingestion-core/ingestion-types";

import type { ExistingDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import type { DecisionRefresh } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { payloadCarriesDocument } from "@/api/lib/legal-search/corpus-content-hash";
import { partialObservationFromMetadata } from "@/api/lib/legal-search/ingestion-normalization";
import {
  OBSERVATION_DETAIL,
  OBSERVATION_DETAIL_RANK,
  observationDetailOf,
} from "@/api/lib/legal-search/partial-observation-sql";

/** What an observation carries, measured against the row it would write. */
export type ObservationShape = {
  storedPartialObservation: ReturnType<typeof partialObservationFromMetadata>;
  incomingCarriesDocument: boolean;
  /**
   * An inline observation fetched what the publisher serves, so one with no
   * document is a decision a reader cannot open. It is stored unpublished,
   * under the marker a listing-only row carries, and the same repair re-asks
   * the publisher for it. The marker is only ever set by a write that also
   * proves the row holds no document; a deferred source's text arrives by a
   * queue that never passes here, so its rows are left public.
   */
  storesUnpublishedWithoutDocument: boolean;
  /** A partial observation of a row that was enriched from detail before. */
  preservesExistingDetail: boolean;
  /**
   * An observation that carries more detail than the stored row, such as a
   * complete one of a listing-only row. It is always written: a source
   * fingerprint that leaves the detail out cannot tell the two apart.
   */
  upgradesStoredDetail: boolean;
};

type ClassifyObservationOptions = {
  result: IngestionResult;
  /** The stored row, as far as its shape decides: what its metadata says. */
  existing: Pick<ExistingDecision, "metadata"> | undefined;
  refresh?: DecisionRefresh | undefined;
};

/**
 * Measure an observation against the row it would write. Decided from the
 * observation and the row's metadata alone, so an offline plan takes it too.
 */
export const classifyObservation = ({
  result,
  existing,
  refresh,
}: ClassifyObservationOptions): ObservationShape => {
  const storedPartialObservation = existing
    ? partialObservationFromMetadata(existing.metadata)
    : partialObservationFromMetadata(undefined);
  const incomingCarriesDocument = payloadCarriesDocument({
    text: result.fulltext ?? null,
    sections: result.sections ?? null,
    ast: result.documentAst,
  });
  const storesUnpublishedWithoutDocument =
    !incomingCarriesDocument &&
    result.documentDelivery !== DOCUMENT_DELIVERY.DEFERRED;
  const incomingDetailRank =
    OBSERVATION_DETAIL_RANK[observationDetailOf(result)];
  const storedDetailRank =
    OBSERVATION_DETAIL_RANK[storedPartialObservation.detail];
  const protectedSecondaryCompletion =
    refresh === DECISION_REFRESH.PROTECTED_SECONDARY_COMPLETION &&
    result.observationDetail === OBSERVATION_DETAIL.SECONDARY_PENDING &&
    incomingCarriesDocument;
  const preservesExistingDetail =
    existing !== undefined &&
    ((result.caseNumberIsPlaceholder === true &&
      !storedPartialObservation.caseNumberIsPlaceholder) ||
      (!protectedSecondaryCompletion &&
        (result.observationDetail === OBSERVATION_DETAIL.SECONDARY_PENDING ||
          incomingDetailRank < storedDetailRank)));
  return {
    storedPartialObservation,
    incomingCarriesDocument,
    storesUnpublishedWithoutDocument,
    preservesExistingDetail,
    // An observation stored under the listing-only marker for want of a
    // document upgrades nothing.
    upgradesStoredDetail:
      existing !== undefined &&
      !storesUnpublishedWithoutDocument &&
      incomingDetailRank > storedDetailRank,
  };
};
