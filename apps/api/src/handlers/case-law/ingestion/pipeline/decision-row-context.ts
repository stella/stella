import { and, eq, isNull, lte, sql } from "drizzle-orm";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  SHARED_TEXT_RULE_BASELINE_EPOCH,
  SHARED_TEXT_RULE_CURRENT_EPOCH,
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
  sharedTextRuleEpoch,
  type SharedTextRuleVersionVector,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";

import { storedDecisionSharedTextRuleEpoch } from "@/api/db/case-law-parsed-input-state";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
} from "@/api/db/schema";
import type { CaseLawRereadPriorState } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { FailureEvidenceClaim } from "@/api/handlers/case-law/ingestion/failure-evidence-retry-types";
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
import type { ObservationShape } from "@/api/handlers/case-law/ingestion/pipeline/observation-shape";
import type { SettledDecisionProof } from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-writer";
import type {
  DecisionInputProvenance,
  OwnWithdrawalEnd,
} from "@/api/handlers/case-law/ingestion/pipeline/types";
import type { StoredSupplement } from "@/api/handlers/case-law/ingestion/supplement-composition";
import type { SafeId } from "@/api/lib/branded-types";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import type { RereadGateDecision } from "@/api/lib/case-law/reread-gate";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";
import { synchronizeLockedCorpusProjectionDesiredStateTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import type { ActiveCorpusProjectionSourceLock } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import type { StagedCorpusWrite } from "@/api/lib/legal-search/corpus-pack-batch";
import type { HeldDecisionAttachment } from "@/api/lib/legal-search/held-decision-attachment";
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
    /**
     * Optional re-read gate decided BEFORE the write transaction. When present,
     * checked under the row lock right before the first `tx.update` on
     * `case_law_decisions`; omitted by every normal ingestion caller.
     */
    rereadGate?: DecisionRereadGate | undefined;
  };

export type DecisionRereadGate = {
  readonly runId: SafeId<"caseLawRereadRun">;
  readonly seq: number;
  readonly decision: RereadGateDecision;
  readonly priorSnapshot: CaseLawRereadPriorState;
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
  return parseProofOf({
    sourceHash: result.rawHash,
    sourceHashVersion: sourceFingerprintVersion,
    sourceRawS3Key,
    sharedTextRuleVersions: SHARED_TEXT_RULE_CURRENT_VERSIONS,
    sharedTextRuleEvidence: result.sharedTextRuleEvidence,
  });
};

/**
 * The parse proof of a payload parsed from the raw object stored under
 * `sourceRawS3Key`, whose fingerprint is `sourceHash`, under the shared text
 * rules its parser ran with. The online insert parses now and names the
 * current ones; a bulk load names the ones its transform recorded, which the
 * loader's own may have passed since.
 */
export const parseProofOf = ({
  sourceHash,
  sourceHashVersion,
  sourceRawS3Key,
  sharedTextRuleVersions,
  sharedTextRuleEvidence,
}: {
  sourceHash: string;
  sourceHashVersion: number;
  sourceRawS3Key: string;
  sharedTextRuleVersions: SharedTextRuleVersionVector;
  sharedTextRuleEvidence:
    SettledDecisionProof["sharedTextRuleEvidence"] | undefined;
}): SettledDecisionProof => {
  const epoch = sharedTextRuleEpoch(sharedTextRuleVersions);
  return {
    parsedSourceHash: sourceHash,
    parsedSourceHashVersion: sourceHashVersion,
    parsedSourceRawS3Key: sourceRawS3Key,
    sharedTextRuleEpoch:
      epoch === SHARED_TEXT_RULE_BASELINE_EPOCH ? null : epoch,
    sharedTextRuleVersions,
    sharedTextRuleEvidence: sharedTextRuleEvidence ?? null,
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
