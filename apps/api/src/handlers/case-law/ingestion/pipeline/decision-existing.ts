import { Result } from "better-result";
import { and, eq, isNull, sql } from "drizzle-orm";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { DOCUMENT_DELIVERY } from "@stll/case-law-ingestion-core/ingestion-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { lockRetainedFailureEvidenceForDecisionWrite } from "@/api/handlers/case-law/ingestion/failure-evidence-retry-store";
import type { FailureEvidenceClaim } from "@/api/handlers/case-law/ingestion/failure-evidence-retry-types";
import type { ExistingDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import type { DecisionRowWrite } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-context";
import {
  clearUnreadDetailEvidenceTx,
  supersedableUnreadDetailTx,
} from "@/api/handlers/case-law/ingestion/pipeline/failure-evidence-persistence";
import { takeGraphTurnAlone } from "@/api/handlers/case-law/ingestion/pipeline/graph-turns";
import {
  type DerivedOutputVersions,
  PROCESS_DECISION_KEPT,
  PROCESS_DECISION_RETRY_REASON,
  PROCESS_DECISION_STATUS,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { storedObservationPrecedes } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import {
  DECISION_REFRESH,
  FOREIGN_OWNER,
  RECONCILE_CONTENTION,
  withdrawalEndFor,
} from "@/api/handlers/case-law/ingestion/pipeline/types";
import type {
  AttemptStep,
  DecisionRefresh,
  OwnWithdrawalEnd,
  ProcessDecisionAttemptOptions,
} from "@/api/handlers/case-law/ingestion/pipeline/types";
import { unreadOutcomeOf } from "@/api/handlers/case-law/ingestion/pipeline/unread-items";
import { shouldSkipRefresh } from "@/api/handlers/case-law/ingestion/refresh-policy";
import type { SafeId } from "@/api/lib/branded-types";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import type { PlainTextMetadataValue } from "@/api/lib/case-law/plain-text";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { corpusCarriesDocument } from "@/api/lib/case-law/stored-payload";
import { timestampMatchesCasToken } from "@/api/lib/db/timestamp-cas";
import { errorTag } from "@/api/lib/errors/error-tag";
import { READ_OUTCOME_METADATA_KEY } from "@/api/lib/errors/read-outcome";
import { payloadCarriesDocument } from "@/api/lib/legal-search/corpus-content-hash";
import {
  lockActiveCorpusProjectionSourceTx,
  synchronizeLockedCorpusProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { parsePrimaryReferenceType } from "@/api/lib/legal-search/decision-primary-reference";
import { partialObservationFromMetadata } from "@/api/lib/legal-search/ingestion-normalization";
import {
  OBSERVATION_DETAIL,
  OBSERVATION_DETAIL_RANK,
  observationDetailOf,
} from "@/api/lib/legal-search/partial-observation-sql";
import { logger } from "@/api/lib/observability/logger";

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

/**
 * Bring the corpus projection of a settled row this observation did not
 * write up to the row, when a projection is active for it.
 */
const synchronizeSettledProjection = async (
  scopedDb: ScopedDb,
  existing: ExistingDecision,
): Promise<void> => {
  await scopedDb(async (tx) => {
    const projectionLock = await lockActiveCorpusProjectionSourceTx(tx, {
      family: "case_law",
      entityId: existing.id,
    });
    if (projectionLock === null) {
      return;
    }
    const current = (
      await tx
        .select({
          corpusMirrorStatus: caseLawDecisions.corpusMirrorStatus,
          redactedAt: caseLawDecisions.redactedAt,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, existing.id))
        .for("update")
        .limit(1)
    ).at(0);
    if (
      current === undefined ||
      current.redactedAt !== null ||
      current.corpusMirrorStatus !== CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED
    ) {
      return;
    }
    await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
      lock: projectionLock,
      subject: { family: "case_law", entityId: existing.id },
    });
  });
};

type WatermarkOptions = {
  retainedEvidenceClaim?: FailureEvidenceClaim | undefined;
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  existing: ExistingDecision;
  result: IngestionResult;
  observedAt: Date;
  observationOrder: bigint;
};

/**
 * The row's withdrawal as the attempt read it. A mark written since then
 * leaves a watermark unwritten; the attempt then reads the row again, and
 * input rebuilt from stored bytes writes nothing onto a withdrawn row.
 */
const withdrawalAsRead = (existing: ExistingDecision) =>
  existing.textWithdrawnToken === null
    ? isNull(caseLawDecisions.textWithdrawnAt)
    : timestampMatchesCasToken(
        caseLawDecisions.textWithdrawnAt,
        existing.textWithdrawnToken,
      );

/**
 * Write an unread item's typed outcome under its metadata key. An outcome
 * already stored keeps the stored value itself: a rebuilt copy of a TOASTed
 * value counts as a change of every index reading `metadata`, so the update
 * could not be heap-only.
 */
const recordReadOutcome = (outcome: PlainTextMetadataValue) => {
  const value = sql`${JSON.stringify(outcome)}::text::jsonb`;
  return sql`CASE WHEN ${caseLawDecisions.metadata} -> ${READ_OUTCOME_METADATA_KEY}::text IS NOT DISTINCT FROM ${value} THEN ${caseLawDecisions.metadata} ELSE jsonb_set(coalesce(${caseLawDecisions.metadata}, '{}'::jsonb), ${`{${READ_OUTCOME_METADATA_KEY}}`}::text[], ${value}) END`;
};

/**
 * The read-outcome marker an unchanged observation leaves on its row: an
 * unread item's outcome, or none once a read produced the item again.
 */
const unchangedReadOutcomeMetadata = (
  existing: ExistingDecision,
  result: IngestionResult,
) => {
  const unreadOutcome = unreadOutcomeOf(result);
  if (unreadOutcome !== undefined) {
    return recordReadOutcome(unreadOutcome);
  }
  if (existing.metadata?.[READ_OUTCOME_METADATA_KEY] !== undefined) {
    // sql-perf-allow: changes always: the stored row holds the key, since the watermark update requires its metadata to equal `existing`'s.
    return sql`${caseLawDecisions.metadata} - ${READ_OUTCOME_METADATA_KEY}::text`;
  }
  return undefined;
};

/**
 * The metadata a partial observation writes on a settled row: an unread
 * item's typed outcome, and otherwise nothing. The one owner of that write:
 * the watermark advance stores it, and replay compares it.
 */
export const partialObservationMetadata = (result: IngestionResult) => {
  const unreadOutcome =
    result.observationDetail === OBSERVATION_DETAIL.SECONDARY_PENDING
      ? undefined
      : unreadOutcomeOf(result);
  return unreadOutcome === undefined
    ? undefined
    : recordReadOutcome(unreadOutcome);
};

const METADATA_COLUMN = sql.identifier(caseLawDecisions.metadata.name);

/**
 * What a watermark update reports of the row it advanced: whether it
 * changed the row's metadata, read from the update's own old and new row,
 * so no write is reported as changing what it did not, and the versions of
 * the derivations the row holds, which the update leaves as they are.
 */
const watermarkAdvance = {
  id: caseLawDecisions.id,
  metadataChanged: sql<boolean>`old.${METADATA_COLUMN} IS DISTINCT FROM new.${METADATA_COLUMN}`,
  citationExtractionVersion: caseLawDecisions.citationExtractionVersion,
  reviewExtractionVersion: caseLawDecisions.reviewExtractionVersion,
};

/**
 * What a watermark advance completes as: the observation moved, and with
 * it the metadata or not. One whose retained evidence claim was lost wrote
 * nothing, and the row stands.
 */
const observationKept = (
  advanced:
    | ({ metadataChanged: boolean; rederived: boolean } & DerivedOutputVersions)
    | null,
): AttemptStep =>
  advanced === null
    ? {
        status: PROCESS_DECISION_STATUS.COMPLETE,
        inserted: false,
        kept: PROCESS_DECISION_KEPT.NOTHING,
        searchVectorFailed: false,
      }
    : {
        status: PROCESS_DECISION_STATUS.COMPLETE,
        inserted: false,
        kept: PROCESS_DECISION_KEPT.OBSERVATION,
        changed: advanced.metadataChanged,
        derived: {
          citationExtractionVersion: advanced.citationExtractionVersion,
          reviewExtractionVersion: advanced.reviewExtractionVersion,
        },
        rederived: advanced.rederived,
        searchVectorFailed: false,
      };

type PartialWatermarkOptions = WatermarkOptions &
  Pick<ProcessDecisionAttemptOptions, "graphTurn" | "storedRederivation">;

/**
 * Advance only the observation watermark of a row a partial observation
 * reached, while the row's corpus mirror is settled. An observation of an
 * unread item also records its typed outcome under one metadata key; the
 * row's detail, text and payload stay as stored.
 *
 * With a stored re-derivation (a replay's), the advance takes the citation
 * graph in turn, and derives the row's citations and reviews again from its
 * stored document when the versions its update returns are still behind and
 * the row still holds the document the plan read. A row with current
 * derivations reads nothing more than the update returns.
 */
const advancePartialObservationWatermark = async (
  options: PartialWatermarkOptions,
) => {
  const { storedRederivation } = options;
  if (storedRederivation === undefined) {
    const advanced = await options.scopedDb(
      async (tx) => await advancePartialObservationWatermarkTx(tx, options),
    );
    return advanced && { ...advanced, rederived: false };
  }
  const graphTurn = options.graphTurn ?? takeGraphTurnAlone;
  return await graphTurn(
    async () =>
      await runCitationGraphTransaction(options.scopedDb, async (tx) => {
        const advanced = await advancePartialObservationWatermarkTx(
          tx,
          options,
        );
        if (!advanced) {
          return advanced;
        }
        if (
          advanced.asPlanned !== true ||
          !storedRederivation.behind(advanced)
        ) {
          return { ...advanced, rederived: false };
        }
        return {
          ...advanced,
          ...(await storedRederivation.write(tx, {
            observedAt: options.observedAt,
          })),
          rederived: true,
        };
      }),
  );
};

const advancePartialObservationWatermarkTx = async (
  tx: Transaction,
  {
    sourceId,
    existing,
    result,
    observedAt,
    observationOrder,
    retainedEvidenceClaim,
    storedRederivation,
  }: PartialWatermarkOptions,
) => {
  const projectionActive = await lockActiveCorpusProjectionSourceTx(tx, {
    family: "case_law",
    entityId: existing.id,
  });
  if (
    !(await lockRetainedFailureEvidenceForDecisionWrite(tx, {
      claim: retainedEvidenceClaim,
      existing,
    }))
  ) {
    return null;
  }
  const write = replayWrite(caseLawDecisions, {
    sourceObservedAt: observedAt,
    sourceObservationOrder: observationOrder,
    sourceObservationHash: result.rawHash,
    metadata: partialObservationMetadata(result),
    updatedAt: sql`${caseLawDecisions.updatedAt}`,
  });
  // audit: skip — background case-law observation watermark; public data
  const advanced = (
    await tx
      .update(caseLawDecisions)
      .set(write.set)
      .where(
        and(
          write.setWhere,
          eq(caseLawDecisions.id, existing.id),
          eq(caseLawDecisions.sourceId, sourceId),
          storedObservationPrecedes({ order: observationOrder }),
          isNull(caseLawDecisions.redactedAt),
          withdrawalAsRead(existing),
          eq(
            caseLawDecisions.corpusMirrorStatus,
            CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
          ),
        ),
      )
      .returning({
        ...watermarkAdvance,
        // Read from the same update, so a stored re-derivation is applied
        // only to the row version its document was read from.
        ...(storedRederivation === undefined
          ? {}
          : { asPlanned: storedRederivation.asPlanned }),
      })
  ).at(0);
  if (advanced !== undefined && projectionActive !== null) {
    await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
      lock: projectionActive,
      subject: { family: "case_law", entityId: existing.id },
    });
  }
  return advanced;
};

/**
 * Advance only the observation watermark of a row an unchanged observation
 * reached, while the row still holds the source hash and metadata the
 * refresh check compared. The row's read-outcome marker follows this
 * observation.
 */
const advanceUnchangedObservationWatermark = async ({
  scopedDb,
  sourceId,
  existing,
  result,
  observedAt,
  observationOrder,
  sourceFingerprintVersion,
  datePolicyBasis,
  retainedEvidenceClaim,
}: WatermarkOptions &
  Pick<DecisionRowWrite, "datePolicyBasis"> & {
    sourceFingerprintVersion: number;
  }) =>
  await scopedDb(async (tx) => {
    const fence =
      result.sourceDocumentId !== undefined && result.isListingOnly !== true
        ? {
            sourceId,
            sourceDocumentId: result.sourceDocumentId,
            observationOrder,
          }
        : null;
    const projectionActive = await lockActiveCorpusProjectionSourceTx(tx, {
      family: "case_law",
      entityId: existing.id,
    });
    if (
      !(await lockRetainedFailureEvidenceForDecisionWrite(tx, {
        claim: retainedEvidenceClaim,
        existing,
      }))
    ) {
      return null;
    }
    const write = replayWrite(caseLawDecisions, {
      sourceObservedAt: observedAt,
      sourceObservationOrder: observationOrder,
      sourceObservationHash: result.rawHash,
      sourceHash: result.rawHash,
      sourceHashVersion: sourceFingerprintVersion,
      metadata: unchangedReadOutcomeMetadata(existing, result),
      // Drizzle applies the schema's on-update value unless this column is
      // explicit. A watermark-only replay is not a content modification.
      updatedAt: sql`${caseLawDecisions.updatedAt}`,
    });
    // audit: skip — background case-law ingestion ordering metadata; public case-law data, not user actions
    const advanced = (
      await tx
        .update(caseLawDecisions)
        .set(write.set)
        .where(
          and(
            write.setWhere,
            eq(caseLawDecisions.id, existing.id),
            eq(caseLawDecisions.sourceId, sourceId),
            storedObservationPrecedes({ order: observationOrder }),
            isNull(caseLawDecisions.redactedAt),
            withdrawalAsRead(existing),
            sql`${caseLawDecisions.sourceHash} IS NOT DISTINCT FROM ${existing.sourceHash}`,
            eq(caseLawDecisions.sourceHashVersion, existing.sourceHashVersion),
            // The reference the skip compared, so a concurrent correction of
            // it is not overwritten by a watermark that says nothing changed.
            eq(caseLawDecisions.caseNumber, existing.caseNumber),
            eq(caseLawDecisions.caseNumberType, existing.caseNumberType),
            // `::text::jsonb`, never a bare `::jsonb`: the cast fixes the
            // bind parameter's type, and the driver then JSON-encodes the
            // already-serialized string, so the comparison sees a jsonb
            // *string* rather than the object and never matches.
            sql`${caseLawDecisions.metadata} IS NOT DISTINCT FROM ${JSON.stringify(existing.metadata)}::text::jsonb`,
            // Only a declared policy planned against this canonical date.
            // Without a policy, retain the previous predicate and bind order.
            ...(datePolicyBasis === undefined
              ? []
              : [
                  sql`${caseLawDecisions.decisionDate} IS NOT DISTINCT FROM ${datePolicyBasis.storedDate}::date`,
                ]),
          ),
        )
        .returning(watermarkAdvance)
    ).at(0);
    if (advanced === undefined) {
      return undefined;
    }
    // The watermark update holds the same row lock as the evidence writer.
    // Read committed now sees any park that committed while the update waited.
    if (fence !== null && (await supersedableUnreadDetailTx(tx, fence))) {
      await clearUnreadDetailEvidenceTx(tx, fence);
    }
    if (projectionActive !== null) {
      await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
        lock: projectionActive,
        subject: { family: "case_law", entityId: existing.id },
      });
    }
    return advanced;
  });

type WatermarkMissOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  existing: ExistingDecision;
  observationOrder: bigint;
};

/**
 * What a watermark update that matched no row means: the row is another
 * source's, it was erased, its mirror is pending, a newer observation owns
 * it, or a concurrent write moved it under this one.
 */
const watermarkMissOutcome = async ({
  scopedDb,
  sourceId,
  existing,
  observationOrder,
}: WatermarkMissOptions): Promise<AttemptStep> => {
  const current = await scopedDb((tx) =>
    tx.query.caseLawDecisions.findFirst({
      where: { id: { eq: existing.id } },
      columns: {
        corpusMirrorStatus: true,
        sourceId: true,
        sourceObservationOrder: true,
        redactedAt: true,
      },
    }),
  );
  if (current !== undefined && current.sourceId !== sourceId) {
    return {
      status: FOREIGN_OWNER,
      decisionId: existing.id,
      ownerSourceId: current.sourceId,
    };
  }
  if (current?.redactedAt) {
    return {
      status: PROCESS_DECISION_STATUS.COMPLETE,
      inserted: false,
      kept: PROCESS_DECISION_KEPT.TAKEN_DOWN,
      searchVectorFailed: false,
    };
  }
  if (current?.corpusMirrorStatus === CASE_LAW_CORPUS_MIRROR_STATUS.PENDING) {
    return {
      status: PROCESS_DECISION_STATUS.RETRYABLE,
      inserted: false,
      reason: PROCESS_DECISION_RETRY_REASON.CORPUS_WRITE,
    };
  }
  if (
    !current ||
    (current.sourceObservationOrder !== null &&
      current.sourceObservationOrder >= observationOrder)
  ) {
    if (current !== undefined) {
      await synchronizeSettledProjection(scopedDb, existing);
    }
    return {
      status: PROCESS_DECISION_STATUS.COMPLETE,
      inserted: false,
      kept:
        current === undefined
          ? PROCESS_DECISION_KEPT.TAKEN_DOWN
          : PROCESS_DECISION_KEPT.NOTHING,
      searchVectorFailed: false,
    };
  }
  return RECONCILE_CONTENTION;
};

type PublisherDetailsComparison = {
  existing: Pick<
    ExistingDecision,
    | "caseNumber"
    | "caseNumberType"
    | "contentHash"
    | "ecli"
    | "hasStoredDocument"
    | "sheetNumber"
  >;
  result: IngestionResult;
  shape: ObservationShape;
};

/** A publisher fingerprint can leave these parts of the observation out. */
export const publisherDetailsMatch = ({
  existing,
  result,
  shape: {
    incomingCarriesDocument,
    storedPartialObservation,
    storesUnpublishedWithoutDocument,
    upgradesStoredDetail,
  },
}: PublisherDetailsComparison): boolean =>
  // A matching publisher hash cannot settle a row this observation
  // completes: the hash may leave out the detail that completes it.
  !upgradesStoredDetail &&
  // A matching publisher hash cannot settle a row whose stored document
  // is gone when this observation can restore it.
  !(incomingCarriesDocument && !existing.hasStoredDocument) &&
  // A row stored with no document before the marker existed is still
  // public. The unchanged observation that would be skipped is the one
  // that can mark it, so it is written instead.
  !(
    storesUnpublishedWithoutDocument &&
    storedPartialObservation.detail !== OBSERVATION_DETAIL.LISTING_ONLY &&
    !corpusCarriesDocument(existing.contentHash)
  ) &&
  (result.ecli === undefined || existing.ecli === result.ecli) &&
  (result.sheetNumber === undefined ||
    existing.sheetNumber === result.sheetNumber) &&
  existing.caseNumber === result.caseNumber &&
  existing.caseNumberType === parsePrimaryReferenceType(result.caseNumberType);

type ResolveExistingDecisionPolicyOptions = Omit<
  PartialWatermarkOptions,
  "existing"
> &
  Pick<DecisionRowWrite, "datePolicyBasis"> & {
    existing: ExistingDecision | undefined;
    shape: ObservationShape;
    refresh: DecisionRefresh;
    sourceFingerprintVersion: number;
    sourceFingerprintFromStoredRaw: (key: string) => Promise<string>;
    /** See `OwnWithdrawalEnd`. */
    endsWithdrawal?: OwnWithdrawalEnd | undefined;
  };

/**
 * Settle an observation that has nothing to write beyond its watermark: a
 * partial observation of a row enriched from detail, or an unchanged one.
 * Null when the observation goes on to write the row.
 */
export const resolveExistingDecisionPolicy = async ({
  scopedDb,
  sourceId,
  existing,
  result,
  shape,
  observedAt,
  observationOrder,
  refresh,
  sourceFingerprintVersion,
  sourceFingerprintFromStoredRaw,
  endsWithdrawal,
  datePolicyBasis,
  retainedEvidenceClaim,
  graphTurn,
  storedRederivation,
}: ResolveExistingDecisionPolicyOptions): Promise<AttemptStep | null> => {
  if (
    shape.preservesExistingDetail &&
    existing !== undefined &&
    existing.corpusMirrorStatus !== CASE_LAW_CORPUS_MIRROR_STATUS.PENDING
  ) {
    // A listing-only result carries less information than an identified row
    // that was previously enriched from detail. Advance only the source
    // observation watermark: replacing metadata, dates, raw-source pointers
    // or payload fields would make a temporary publisher regression durable.
    // A pending corpus mirror deliberately continues below: it must replay
    // the stored payload before this source page is allowed to advance.
    const watermarkAdvanced = await advancePartialObservationWatermark({
      scopedDb,
      sourceId,
      existing,
      result,
      observedAt,
      observationOrder,
      retainedEvidenceClaim,
      graphTurn,
      storedRederivation,
    });
    if (watermarkAdvanced === undefined) {
      return await watermarkMissOutcome({
        scopedDb,
        sourceId,
        existing,
        observationOrder,
      });
    }
    return observationKept(watermarkAdvanced);
  }

  const couldSkip =
    existing !== undefined &&
    existing.corpusMirrorStatus === CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED &&
    refresh === DECISION_REFRESH.WHEN_SOURCE_CHANGED &&
    // A matching publisher hash cannot settle a withdrawn row its owner's
    // end reached: only the row write that stores the document again ends
    // that withdrawal. Any other attempt leaves the row withdrawn either way.
    (existing.textWithdrawnToken === null ||
      withdrawalEndFor(endsWithdrawal, existing.id).type === "none") &&
    publisherDetailsMatch({ existing, result, shape });
  if (!couldSkip) {
    return null;
  }

  let comparedSourceHash =
    existing.sourceHashVersion === sourceFingerprintVersion
      ? existing.sourceHash
      : null;
  if (
    existing.sourceHashVersion < sourceFingerprintVersion &&
    existing.sourceRawS3Key !== null
  ) {
    const storedRawKey = existing.sourceRawS3Key;
    const fingerprint = await Result.tryPromise({
      try: async () => await sourceFingerprintFromStoredRaw(storedRawKey),
      catch: (cause) => cause,
    });
    if (Result.isError(fingerprint)) {
      logger.warn("case_law.ingestion.stored_source_fingerprint_unavailable", {
        decisionId: existing.id,
        "error.type": errorTag(fingerprint.error),
      });
      // No comparable hash means the unchanged check cannot succeed, so the
      // incoming observation continues through the normal changed-write path.
      comparedSourceHash = null;
    } else {
      comparedSourceHash = fingerprint.value;
    }
  }

  if (
    shouldSkipRefresh({
      existingMetadata: existing.metadata,
      existingSourceRawContentType: existing.sourceRawContentType,
      existingSourceHash: comparedSourceHash,
      incomingMetadata: result.metadata,
      incomingRawHash: result.rawHash,
      incomingSourceRawContentType: result.sourceRawContentType ?? "text/plain",
      incomingUsesSourceRawBytes: result.sourceRawBytes !== undefined,
    })
  ) {
    const watermarkAdvanced = await advanceUnchangedObservationWatermark({
      scopedDb,
      sourceId,
      existing,
      result,
      observedAt,
      observationOrder,
      sourceFingerprintVersion,
      retainedEvidenceClaim,
      ...(datePolicyBasis === undefined ? {} : { datePolicyBasis }),
    });
    if (watermarkAdvanced === undefined) {
      return await watermarkMissOutcome({
        scopedDb,
        sourceId,
        existing,
        observationOrder,
      });
    }
    return observationKept(
      watermarkAdvanced && { ...watermarkAdvanced, rederived: false },
    );
  }

  return null;
};
