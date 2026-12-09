import { and, eq, isNull, lte, sql } from "drizzle-orm";

import { isCaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  SHARED_TEXT_RULE_BASELINE_EPOCH,
  SHARED_TEXT_RULE_CURRENT_EPOCH,
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";

import { storedDecisionSharedTextRuleEpoch } from "@/api/db/case-law-parsed-input-state";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { enqueueCitationArrivals } from "@/api/handlers/case-law/citation-arrivals";
import type { FailureEvidenceClaim } from "@/api/handlers/case-law/ingestion/failure-evidence-retry-types";
import type { ObservationShape } from "@/api/handlers/case-law/ingestion/pipeline/decision-existing";
import type {
  DecisionIdentity,
  ObservedDecision,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import type { DecisionWritePlan } from "@/api/handlers/case-law/ingestion/pipeline/decision-plan";
import type {
  RawWriteState,
  SourceRawArtifact,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-raw";
import type { CaseLawJudgeDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import type { OwnCollectionPart } from "@/api/handlers/case-law/ingestion/pipeline/held-decision-attachment";
import type { SettledDecisionProof } from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-writer";
import type {
  DecisionInputProvenance,
  OwnWithdrawalEnd,
} from "@/api/handlers/case-law/ingestion/pipeline/types";
import type { StoredSupplement } from "@/api/handlers/case-law/ingestion/supplement-composition";
import type { SafeId } from "@/api/lib/branded-types";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";
import { synchronizeLockedCorpusProjectionDesiredStateTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import type { ActiveCorpusProjectionSourceLock } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import type { StagedCorpusWrite } from "@/api/lib/legal-search/corpus-pack-batch";
import type { HeldDecisionAttachment } from "@/api/lib/legal-search/held-decision-attachment";
import { logger } from "@/api/lib/observability/logger";
import type { S3CredentialRefreshOptions } from "@/api/lib/s3/credential-guard";

/** Everything one decision's row write reads, decided before it runs. */
export type DecisionRowWrite = Omit<DecisionIdentity, "type" | "decisionId"> &
  Pick<ObservedDecision, "persistedDecisionDate" | "storageIdentity"> & {
    /** Rechecked against the snapshot the existing update already locks. */
    datePolicyBasis?: {
      storedDate: string | null;
      metadataKeys: readonly string[];
    };
    signal?: AbortSignal;
    retainedEvidenceClaim?: FailureEvidenceClaim | undefined;
    s3Policy?: S3CredentialRefreshOptions;
    ownCollectionPart?: OwnCollectionPart | undefined;
    heldDecisionCheck?:
      | {
          declaration: HeldDecisionAttachment<string>;
          observation: ObservedDecision;
        }
      | undefined;
    unreadDetailIdentities?: readonly string[] | undefined;
    sourceId: SafeId<"caseLawSource">;
    decisionId: SafeId<"caseLawDecision">;
    /** The observation composed with the supplements its document takes in. */
    result: IngestionResult;
    composedSupplements: StoredSupplement[];
    observedAt: Date;
    observationOrder: bigint;
    sourceFingerprintVersion: number;
    inputProvenance: DecisionInputProvenance;
    /** See `OwnWithdrawalEnd`. */
    endsWithdrawal?: OwnWithdrawalEnd | undefined;
    shape: ObservationShape;
    plan: DecisionWritePlan;
    rawArtifact: SourceRawArtifact;
    rawWrites: RawWriteState;
    judges: CaseLawJudgeDependencies;
    /**
     * A new decision's payloads, already durable under a reservation, for
     * the row insert to claim. `settledAtInsert` is set by the insert that
     * claimed it and read only once its transaction committed; otherwise
     * the reservation is released and the row took the pending path.
     */
    stagedCorpus?: StagedCorpusClaim | undefined;
  };

export type StagedCorpusClaim = {
  readonly staged: StagedCorpusWrite;
  /** The deployment's storage mode: whether settling trims the payload. */
  readonly mode: CorpusStorageMode;
  settledAtInsert: boolean;
  /**
   * Set with `settledAtInsert`: whether the source projects, so the insert
   * carries the epoch the same transaction's reconciliation gives it.
   */
  projectedAtInsert: boolean;
};

type DecisionIdentifierLookup = Pick<
  DecisionWritePlan["identifierRows"][number],
  "type" | "normalizedValue"
>;

/**
 * Tell the citation graph which normalized identifiers this decision holds.
 *
 * A stored decision changes the answer for citations that are not its own,
 * in both directions: it can satisfy citations that gave up on that key, and
 * it can make a key that had exactly one holder ambiguous, which retracts
 * edges drawn to the earlier holder. Neither is discoverable from the citing
 * side, so the standing walk would never revisit them.
 *
 * Only when the identifier set is genuinely new to this row: a metadata
 * refresh under the same identities changes nothing about who can be cited.
 *
 * The identifiers are enqueued in this write's transaction, so they commit
 * with the row; the drain after the page (or after this decision, for a
 * caller with one) reopens and settles what they answer
 * (`citation-arrivals.ts`). Returns how many it enqueued.
 */
export const announceDecisionIdentifiers = async (
  tx: CitationGraphTransaction<Transaction>,
  { result, persistedDecisionDate }: DecisionRowWrite,
  id: SafeId<"caseLawDecision">,
  identifiers: readonly DecisionIdentifierLookup[],
): Promise<number> => {
  if (identifiers.length === 0) {
    return 0;
  }
  if (!isCaseLawJurisdiction(result.country)) {
    // A stored country nobody declares a resolution policy for. Loud rather
    // than defaulted: guessing a reach would write cross-border edges on an
    // assumption, and the fix is a declaration, not a fallback.
    logger.error("case_law.citation_resolution.undeclared_jurisdiction", {
      jurisdiction: result.country,
    });
    return 0;
  }
  return await enqueueCitationArrivals(tx, {
    identifiers,
    decisionId: id,
    jurisdiction: result.country,
    decisionDate: persistedDecisionDate ?? null,
  });
};

export const reconcileStableProjection = async (
  tx: CitationGraphTransaction<Transaction>,
  { plan: { corpusPlan }, stagedCorpus }: DecisionRowWrite,
  id: SafeId<"caseLawDecision">,
  projectionLock: ActiveCorpusProjectionSourceLock | null,
): Promise<void> => {
  // A pending row projects once its payload settles; a row inserted settled
  // projects now.
  if (
    projectionLock === null ||
    (stagedCorpus?.settledAtInsert !== true &&
      (corpusPlan.type === "postgres-mirrored" ||
        corpusPlan.type === "object-storage"))
  ) {
    return;
  }
  await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
    lock: projectionLock,
    subject: { family: "case_law", entityId: id },
  });
};

/**
 * The decision's judges, in the transaction that writes the row they belong
 * to. An observation that states none leaves the stored rows alone: only a
 * source that named judges can say the decision has different ones.
 */
export const writeDecisionJudges = async (
  tx: CitationGraphTransaction<Transaction>,
  { result, judges }: DecisionRowWrite,
  writtenDecisionId: SafeId<"caseLawDecision">,
): Promise<void> => {
  if (result.judges === undefined) {
    return;
  }
  await judges.replace(tx, {
    decisionId: writtenDecisionId,
    judges: result.judges,
  });
};

/**
 * The mutation trigger invalidates the old input before any payload write.
 * Only this canonical persist operation can establish its proved input again,
 * after the actual payload is settled, under the same row lock and source CAS.
 */
type RecordParsedGenerationOptions = {
  write: DecisionRowWrite;
  phase: "row" | "mirror";
};

/**
 * The parse proof this write may record once its payload is settled, or null
 * when it proves nothing: no document, a preserved one, a raw object that did
 * not land, or an old object homed under a new key (that key needs its own
 * real parse; an old-key reservation cannot credit it). A settled insert
 * carries these columns itself; every other write records them with
 * `recordParsedGenerationTx`.
 */
export const parsedGenerationProofColumns = ({
  inputProvenance,
  sourceFingerprintVersion,
  result,
  shape: { incomingCarriesDocument, preservesExistingDetail },
  rawArtifact: { sourceRawS3Key, s3UploadFailed },
}: DecisionRowWrite): SettledDecisionProof | null => {
  if (
    !incomingCarriesDocument ||
    preservesExistingDetail ||
    s3UploadFailed ||
    sourceRawS3Key === null
  ) {
    return null;
  }
  if (
    inputProvenance.type === "stored" &&
    inputProvenance.sourceRawS3Key !== sourceRawS3Key
  ) {
    return null;
  }
  return {
    parsedSourceHash: result.rawHash,
    parsedSourceHashVersion: sourceFingerprintVersion,
    parsedSourceRawS3Key: sourceRawS3Key,
    sharedTextRuleEpoch:
      SHARED_TEXT_RULE_CURRENT_EPOCH === SHARED_TEXT_RULE_BASELINE_EPOCH
        ? null
        : SHARED_TEXT_RULE_CURRENT_EPOCH,
    sharedTextRuleVersions: SHARED_TEXT_RULE_CURRENT_VERSIONS,
    sharedTextRuleEvidence: result.sharedTextRuleEvidence ?? null,
  };
};

export const recordParsedGenerationTx = async (
  tx: Pick<Transaction, "update">,
  { write, phase }: RecordParsedGenerationOptions,
): Promise<void> => {
  const {
    decisionId,
    observationOrder,
    sourceFingerprintVersion,
    result,
    rawArtifact: { sourceRawS3Key },
    plan: { corpusPlan },
  } = write;
  // Pending payloads acquire provenance only after their actual settlement;
  // a settled insert already carries it.
  if (
    phase === "row" &&
    (write.stagedCorpus?.settledAtInsert === true ||
      corpusPlan.type === "postgres-mirrored" ||
      corpusPlan.type === "object-storage")
  ) {
    return;
  }
  const columns = parsedGenerationProofColumns(write);
  if (columns === null || sourceRawS3Key === null) {
    return;
  }
  const proof = replayWrite(caseLawDecisions, {
    parsedSourceHash: columns.parsedSourceHash,
    parsedSourceHashVersion: columns.parsedSourceHashVersion,
    parsedSourceRawS3Key: columns.parsedSourceRawS3Key,
    sharedTextRuleEpoch: columns.sharedTextRuleEpoch,
    sharedTextRuleVersions: columns.sharedTextRuleVersions,
    sharedTextRuleEvidence: columns.sharedTextRuleEvidence,
    updatedAt: sql`${caseLawDecisions.updatedAt}`,
  });
  // audit: skip — metadata-only public corpus parse proof; canonical ingestion owns the row transaction
  await tx
    .update(caseLawDecisions)
    .set(proof.set)
    .where(
      and(
        proof.setWhere,
        eq(caseLawDecisions.id, decisionId),
        eq(caseLawDecisions.sourceId, write.sourceId),
        eq(caseLawDecisions.parserVersion, result.parserVersion ?? 0),
        lte(
          storedDecisionSharedTextRuleEpoch(
            caseLawDecisions.sharedTextRuleEpoch,
          ),
          SHARED_TEXT_RULE_CURRENT_EPOCH,
        ),
        eq(caseLawDecisions.sourceHash, result.rawHash),
        eq(caseLawDecisions.sourceHashVersion, sourceFingerprintVersion),
        eq(caseLawDecisions.sourceRawS3Key, sourceRawS3Key),
        eq(caseLawDecisions.sourceObservationOrder, observationOrder),
        eq(
          caseLawDecisions.corpusMirrorStatus,
          CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
        ),
        isNull(caseLawDecisions.redactedAt),
      ),
    );
};
