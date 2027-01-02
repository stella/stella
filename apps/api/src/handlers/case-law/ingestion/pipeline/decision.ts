import { panic, Result } from "better-result";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  isReadRefusal,
  isStoredReadUnavailable,
  READ_OUTCOME_METADATA_KEY,
} from "@stll/case-law-ingestion-core/read-outcome";

import { CASE_LAW_DECISIONS_SOURCE_DOCUMENT_IDX } from "@/api/db/online-unique-indexes";
import type { ScopedDb } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import {
  CITATION_ARRIVAL_DRAIN_OWNER,
  drainCitationArrivalsAfterWrite,
} from "@/api/handlers/case-law/citation-arrivals";
import { parseDatabaseCitationSourceKey } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { compareItalianDelivery } from "@/api/handlers/case-law/ingestion/italian-delivery";
import {
  absorbComposedSupplementRows,
  SUPPLEMENT_ABSORB_FAILED,
} from "@/api/handlers/case-law/ingestion/pipeline/composed-supplements";
import {
  enqueueCorpusMirror,
  releaseUnclaimedCorpusStage,
  stageCorpusBeforeRow,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-corpus";
import { resolveExistingDecisionPolicy } from "@/api/handlers/case-law/ingestion/pipeline/decision-existing";
import {
  DECISION_IDENTITY_OUTCOME,
  observeDecision,
  readLockedRowClosureTx,
  readObservedDecision,
  resolveDecisionIdentityTx,
  resolveStoredDecisionIdentityTx,
  rowClosedToInput,
  storedInputMatchesRow,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import type {
  DecisionIdentity,
  ObservedDecision,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import { planDecisionWrite } from "@/api/handlers/case-law/ingestion/pipeline/decision-plan";
import {
  acquireSourceRawArtifact,
  archivePreservedObservationRaw,
  recordAbandonedRawWrite,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-raw";
import type { RawWriteState } from "@/api/handlers/case-law/ingestion/pipeline/decision-raw";
import {
  finishPendingReplacement,
  verifyReplacementInput,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-reread";
import {
  isConcurrentIdentityInsert,
  writeDecisionRowWithSlug,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-row";
import type { DecisionRowWrite } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-context";
import {
  CASE_LAW_JUDGE_DEPENDENCIES,
  caseLawCorpusDependencies,
} from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import {
  FAILURE_EVIDENCE_RETENTION,
  IngestionFailureEvidenceError,
  lockParkedDecisionTx,
  parkIngestionFailureTx,
} from "@/api/handlers/case-law/ingestion/pipeline/failure-evidence-persistence";
import {
  type GraphTurn,
  takeGraphTurnAlone,
} from "@/api/handlers/case-law/ingestion/pipeline/graph-turns";
import {
  attachToHeldDecision,
  isSolePublisherHostTx,
  stageOwnCollectionPart,
} from "@/api/handlers/case-law/ingestion/pipeline/held-decision-attachment";
import { classifyObservation } from "@/api/handlers/case-law/ingestion/pipeline/observation-shape";
import {
  PROCESS_DECISION_KEPT,
  PROCESS_DECISION_RETRY_REASON,
  PROCESS_DECISION_STATUS,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import type {
  ProcessResult,
  RulingIdentityKept,
  StoredIdentityConflictResult,
  StoredProcessResult,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { createSourceContractResolver } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import type { SourceContractResolver } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import {
  applySourceDatePolicy,
  sourceDatePolicyNeedsWrite,
} from "@/api/handlers/case-law/ingestion/pipeline/source-date-policy";
import {
  CONTENTION_RECONCILIATION,
  DECISION_FOREIGN_OWNER_PARKED,
  DECISION_REFRESH,
  DECISION_ROW_WRITE_STATUS,
  FOREIGN_OWNER,
  RECONCILE_CONTENTION,
} from "@/api/handlers/case-law/ingestion/pipeline/types";
import type {
  AttemptStep,
  DecisionRecoveryFence,
  DecisionRowWriteStatus,
  ForeignOwnerStep,
  ProcessDecisionAttemptOptions,
  ProcessDecisionOptions,
  ProtectedReplacement,
} from "@/api/handlers/case-law/ingestion/pipeline/types";
import { startDecisionRetentionCheck } from "@/api/handlers/case-law/ingestion/retention/retention-check";
import {
  composeDecisionWithSupplements,
  type StoredSupplement,
} from "@/api/handlers/case-law/ingestion/supplement-composition";
import { detached } from "@/api/lib/analytics/capture";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DecisionCourtUnrecognizedError } from "@/api/lib/case-law/decision-court-identity";
import {
  decisionParkIdentity,
  INGESTION_PARK_KIND,
} from "@/api/lib/case-law/ingestion-failure-identity";
import { sourceFingerprintFromStoredRaw as readSourceFingerprintFromStoredRaw } from "@/api/lib/case-law/payload-read-admission";
import {
  UNPERSISTABLE_DECISION_FIELDS,
  UnpersistableDecisionFieldError,
} from "@/api/lib/errors/tagged-errors";
import {
  activeIsirProceedingWriteDb,
  czIsirProceedingFromMetadata,
  isirProceedingWriteDb,
  isIsirProceedingStruckOff,
  isIsirProceedingStruckOffTx,
  isIsirProceedingWithdrawal,
} from "@/api/lib/legal-search/cz-isir-proceeding-store";
import { assertDecisionLanguageIdentity } from "@/api/lib/legal-search/decision-language-identity";
import { fitsDecisionSearchCandidateRow } from "@/api/lib/legal-search/decision-storage-fields";
import { openRawSourceWriteWindow } from "@/api/lib/legal-search/raw-source-storage";
import { logger } from "@/api/lib/observability/logger";
import { isPgConstraintError, isPgError, PG_ERROR } from "@/api/lib/pg-error";

/** Complete without a write: the decision was taken down or struck off. */
const COMPLETE_TAKEN_DOWN = {
  status: PROCESS_DECISION_STATUS.COMPLETE,
  inserted: false,
  kept: PROCESS_DECISION_KEPT.TAKEN_DOWN,
  searchVectorFailed: false,
} as const;

/**
 * Complete without a write, the decision standing: another writer settled
 * it, the record parked, or the document is a twin another one answers for.
 */
const COMPLETE_WITHOUT_DECISION_WRITE = {
  status: PROCESS_DECISION_STATUS.COMPLETE,
  inserted: false,
  kept: PROCESS_DECISION_KEPT.NOTHING,
  searchVectorFailed: false,
} as const;

/** Complete without a write: the decision keeps the ruling it is attached as. */
const KEPT_RULING_IDENTITY = {
  status: PROCESS_DECISION_STATUS.COMPLETE,
  inserted: false,
  kept: PROCESS_DECISION_KEPT.RULING_IDENTITY,
  searchVectorFailed: false,
} as const satisfies RulingIdentityKept;

/** Retry later: the source raw payload could not be stored for this attempt. */
const RETRY_SOURCE_RAW_WRITE = {
  status: PROCESS_DECISION_STATUS.RETRYABLE,
  inserted: false,
  reason: PROCESS_DECISION_RETRY_REASON.SOURCE_RAW_WRITE,
} as const;

type SettleRowWriteStatusOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  decisionId: SafeId<"caseLawDecision">;
  existing: DecisionRowWrite["existing"];
  composedSupplements: StoredSupplement[];
  observationOrder: bigint;
  writeStatus: Exclude<
    DecisionRowWriteStatus,
    typeof DECISION_ROW_WRITE_STATUS.HELD_IDENTITY_CONFLICT
  >;
};

/**
 * What the row write's status means for the attempt. Null once the row is
 * written and the attempt goes on to its corpus mirror.
 */
const settleRowWriteStatus = async ({
  scopedDb,
  sourceId,
  decisionId,
  existing,
  composedSupplements,
  observationOrder,
  writeStatus,
}: SettleRowWriteStatusOptions): Promise<AttemptStep | null> => {
  switch (writeStatus) {
    case DECISION_ROW_WRITE_STATUS.APPLIED: {
      // The judgment itself is written; a row left standing is not a reason
      // to observe it again. The reconciliation lists that supplement again.
      const absorbed = await absorbComposedSupplementRows({
        scopedDb,
        sourceId,
        judgmentId: decisionId,
        supplements: composedSupplements,
        observationOrder,
      });
      if (absorbed.type === "incomplete") {
        logger.warn(SUPPLEMENT_ABSORB_FAILED, {
          sourceId,
          judgmentId: decisionId,
          "error.detail": `left for reconciliation: ${absorbed.sourceDocumentIds.join(", ")}`,
        });
      }
      return null;
    }
    case DECISION_ROW_WRITE_STATUS.IDENTITY_MOVED:
    case DECISION_ROW_WRITE_STATUS.SUPPLEMENTS_MOVED:
      return RECONCILE_CONTENTION;
    case DECISION_ROW_WRITE_STATUS.WINNER_PENDING:
      return {
        status: PROCESS_DECISION_STATUS.RETRYABLE,
        inserted: false,
        reason: PROCESS_DECISION_RETRY_REASON.CORPUS_WRITE,
      };
    case DECISION_ROW_WRITE_STATUS.PROCEEDING_STRUCK_OFF:
    case DECISION_ROW_WRITE_STATUS.WINNER_REDACTED:
      return COMPLETE_TAKEN_DOWN;
    case DECISION_ROW_WRITE_STATUS.WINNER_SETTLED:
    case DECISION_ROW_WRITE_STATUS.REREAD_REFUSED:
      return COMPLETE_WITHOUT_DECISION_WRITE;
    case DECISION_ROW_WRITE_STATUS.STALE_PAYLOAD:
      return RECONCILE_CONTENTION;
    case DECISION_ROW_WRITE_STATUS.NEWER_RULE_EPOCH:
      return {
        status: PROCESS_DECISION_STATUS.RETRYABLE,
        inserted: false,
        reason: PROCESS_DECISION_RETRY_REASON.NEWER_RULE_EPOCH,
      };
    case DECISION_ROW_WRITE_STATUS.NEWER_PARSER_VERSION:
      return {
        status: PROCESS_DECISION_STATUS.RETRYABLE,
        inserted: false,
        reason: PROCESS_DECISION_RETRY_REASON.NEWER_PARSER_VERSION,
      };
    case DECISION_ROW_WRITE_STATUS.FOREIGN_OWNER:
      // Only an update of a stored row reports this, and a row's owner
      // never changes, so the row identity resolution read names it.
      return existing === undefined
        ? panic("A foreign-owner write status needs the row it reached")
        : {
            status: FOREIGN_OWNER,
            decisionId: existing.id,
            ownerSourceId: existing.sourceId,
          };
    default:
      writeStatus satisfies never;
      return panic(`Unhandled write status: ${String(writeStatus)}`);
  }
};

const storedInputMatchesDecision = (
  input: ProcessDecisionAttemptOptions["inputProvenance"],
  existing: DecisionRowWrite["existing"],
): boolean => {
  switch (input.type) {
    case "observation":
      return true;
    case "stored":
      return storedInputMatchesRow(input, existing);
    case "recovery":
      return existing !== undefined && existing.id === input.fence.decisionId;
    default:
      input satisfies never;
      return panic("Unhandled decision input provenance");
  }
};

/** How a row closed to the input settles it; `null` for an open one. */
const closedRowStep = (
  existing: Parameters<typeof rowClosedToInput>[0],
  input: ProcessDecisionAttemptOptions["inputProvenance"],
  endsWithdrawal: ProcessDecisionAttemptOptions["endsWithdrawal"],
): AttemptStep | null => {
  if (!rowClosedToInput(existing, input, endsWithdrawal)) {
    return null;
  }
  return existing?.redactedAt
    ? COMPLETE_TAKEN_DOWN
    : COMPLETE_WITHOUT_DECISION_WRITE;
};

/**
 * What the existing row makes of this input before anything is written: no
 * write to a row closed to it, contention for stored or recovered input read
 * from another row, and `null` when the attempt goes on.
 */
const rowRefusesInput = (
  existing: DecisionRowWrite["existing"],
  input: ProcessDecisionAttemptOptions["inputProvenance"],
  endsWithdrawal: ProcessDecisionAttemptOptions["endsWithdrawal"],
): AttemptStep | null => {
  const closed = closedRowStep(existing, input, endsWithdrawal);
  if (closed !== null) {
    return closed;
  }
  return storedInputMatchesDecision(input, existing)
    ? null
    : RECONCILE_CONTENTION;
};

/**
 * The row write, once the decision's graph turn comes. A turn can come long
 * after it was asked for: a stop raised while waiting ends the attempt
 * before it takes the graph lock.
 */
const writeRowInTurn = async (
  graphTurn: GraphTurn,
  scopedDb: ScopedDb,
  write: DecisionRowWrite,
) =>
  await graphTurn(async () => {
    write.signal?.throwIfAborted();
    const proceeding = czIsirProceedingFromMetadata(write.result.metadata);
    const outcome = await writeDecisionRowWithSlug(
      activeIsirProceedingWriteDb(scopedDb, write.sourceId, proceeding),
      write,
    );
    return outcome.isErr() && isIsirProceedingWithdrawal(outcome.error)
      ? Result.ok(DECISION_ROW_WRITE_STATUS.PROCEEDING_STRUCK_OFF)
      : outcome;
  });

/**
 * Write the row once the batch's stage has made a new decision's payloads
 * durable, so the insert lands settled (`stageCorpusBeforeRow`). Whatever
 * the row write did with a staged reservation other than claim it in a
 * committed insert, the reservation goes to cleanup here.
 */
const writeStagedRowInTurn = async (
  graphTurn: GraphTurn,
  scopedDb: ScopedDb,
  write: DecisionRowWrite,
  {
    corpusBatch,
    corpus,
  }: Pick<ProcessDecisionAttemptOptions, "corpusBatch" | "corpus">,
): Promise<Result<DecisionRowWriteStatus, unknown>> => {
  write.signal?.throwIfAborted();
  if (
    write.inputProvenance.type === "stored" &&
    write.inputProvenance.replacement !== undefined
  ) {
    return await writeRowInTurn(graphTurn, scopedDb, write);
  }
  const claim = await stageCorpusBeforeRow({ ...write, corpusBatch, corpus });
  write.stagedCorpus = claim;
  const rowWrite = await Result.tryPromise({
    try: async () => await writeRowInTurn(graphTurn, scopedDb, write),
    catch: (cause) => cause,
  }).then((attempt) => attempt.andThen((outcome) => outcome));
  if (
    claim !== undefined &&
    !(
      Result.isOk(rowWrite) &&
      rowWrite.value === DECISION_ROW_WRITE_STATUS.APPLIED
    )
  ) {
    // The insert that claimed it did not commit, so neither did the claim.
    claim.settledAtInsert = false;
  }
  await releaseUnclaimedCorpusStage(scopedDb, claim);
  return rowWrite;
};

const provenanceDecisionId = (
  input: ProcessDecisionAttemptOptions["inputProvenance"],
) => {
  switch (input.type) {
    case "observation":
      return undefined;
    case "stored":
      return input.decisionId;
    case "recovery":
      return input.fence.decisionId;
    default:
      input satisfies never;
      return panic("Unhandled decision input provenance");
  }
};

/**
 * A decision without a publisher id whose docket, court and evidence do not
 * form a storable fallback identity. The same input never forms one, so a
 * fresh observation is refused into the failure ledger and the cursor moves
 * on; a stored re-parse is held, since its row already exists.
 */
const unresolvedFallbackIdentity = (
  observation: ObservedDecision,
  {
    sourceId,
    inputProvenance,
    languageIdentity,
  }: ProcessDecisionAttemptOptions,
): Result<ProcessResult, UnpersistableDecisionFieldError> | null => {
  if (observation.storageIdentity.type !== "unkeyable") {
    return null;
  }
  logger.warn("case_law.ingestion.fallback_identity_unresolved", {
    sourceId,
    identityType: observation.storageIdentity.type,
  });
  if (inputProvenance.type === "observation") {
    // An oversized field is the cause the ledger names, as the write plan
    // would have named it.
    return Result.err(
      fitsDecisionSearchCandidateRow(observation.observed, languageIdentity)
        ? new UnpersistableDecisionFieldError({
            message: "Decision has no storable fallback identity",
            field: UNPERSISTABLE_DECISION_FIELDS.FALLBACK_IDENTITY,
          })
        : new UnpersistableDecisionFieldError({
            message: "Decision search candidate exceeds storage byte limits",
            field: UNPERSISTABLE_DECISION_FIELDS.SEARCH_CANDIDATE_BYTES,
          }),
    );
  }
  return Result.ok({
    status: PROCESS_DECISION_STATUS.RETRYABLE,
    inserted: false,
    reason: PROCESS_DECISION_RETRY_REASON.FALLBACK_IDENTITY,
  });
};

/**
 * A record of a source that enriches decisions other sources hold is
 * settled before identity resolution would give it a row of its own: the
 * attempt's step, or null when the record is a decision of its own. A stored
 * re-parse names its own row, so it is one already.
 */
const settleHeldDecisionRecord = async (
  {
    heldDecisionAttachment,
    heldDecisionPayloadWriter,
    inputProvenance,
    sourceId,
    scopedDb,
    observedAt,
    observationOrder,
    signal,
    s3Policy,
  }: ProcessDecisionAttemptOptions,
  observation: ObservedDecision,
): Promise<Result<AttemptStep, unknown> | null> => {
  if (
    heldDecisionAttachment === null ||
    inputProvenance.type !== "observation"
  ) {
    return null;
  }
  const attached = await attachToHeldDecision({
    ...(heldDecisionPayloadWriter === undefined
      ? {}
      : { rawPayloadWriter: heldDecisionPayloadWriter }),
    ...(signal === undefined ? {} : { signal }),
    ...(s3Policy === undefined ? {} : { s3Policy }),
    declaration: heldDecisionAttachment,
    observation,
    sourceId,
    scopedDb,
    observedAt,
    observationOrder,
    // Opened before the read that proves the host is not erased.
    rawWindow: openRawSourceWriteWindow(),
  });
  if (Result.isError(attached)) {
    return attached;
  }
  return attached.value.type === "settled"
    ? Result.ok(attached.value.step)
    : null;
};

type StageOwnPartForAttemptOptions = {
  raw: Parameters<typeof acquireSourceRawArtifact>[0];
  declaration: ProcessDecisionAttemptOptions["heldDecisionAttachment"];
  observation: ObservedDecision;
  payloadWriter: ProcessDecisionAttemptOptions["heldDecisionPayloadWriter"];
};

const stageOwnPartForAttempt = async ({
  raw,
  declaration,
  observation,
  payloadWriter,
}: StageOwnPartForAttemptOptions) => {
  if (raw.existing !== undefined || declaration === null) {
    return Result.ok({ type: "not-declared" } as const);
  }
  return await stageOwnCollectionPart({
    declaration,
    observation,
    sourceId: raw.sourceId,
    decisionId: raw.decisionId,
    rawWindow: raw.rawWrites.window,
    onWriteStart: () => {
      raw.rawWrites.attempted = true;
    },
    ...(raw.signal === undefined ? {} : { signal: raw.signal }),
    ...(raw.s3Policy === undefined ? {} : { s3Policy: raw.s3Policy }),
    ...(payloadWriter === undefined ? {} : { rawPayloadWriter: payloadWriter }),
  });
};

type FinishAppliedDecisionOptions = Pick<
  ProcessDecisionAttemptOptions,
  "scopedDb" | "retention" | "corpus" | "corpusBatch" | "corpusDb" | "signal"
> & {
  write: DecisionRowWrite;
  writeStatus: SettleRowWriteStatusOptions["writeStatus"];
  observation: ObservedDecision;
};

const finishAppliedDecision = async ({
  scopedDb,
  retention,
  corpus,
  corpusBatch,
  corpusDb,
  signal,
  write,
  observation,
  writeStatus,
}: FinishAppliedDecisionOptions) => {
  if (
    writeStatus === DECISION_ROW_WRITE_STATUS.APPLIED &&
    !write.shape.preservesExistingDetail &&
    !write.rawArtifact.s3UploadFailed &&
    write.rawArtifact.sourceRawS3Key !== null
  ) {
    write.rawWrites.window.admission?.onAttached?.();
  }
  const settled = await settleRowWriteStatus({
    scopedDb,
    sourceId: write.sourceId,
    decisionId: write.decisionId,
    existing: write.existing,
    composedSupplements: write.composedSupplements,
    observationOrder: write.observationOrder,
    writeStatus,
  });
  if (settled !== null) {
    return Result.ok(settled);
  }
  // The row is committed. Its retention check starts now, off this write:
  // it reads the adapter's own observation, before any supplement joined it,
  // since the projection reads what this decision's publisher served. It
  // runs once per applied write, so an unchanged decision or a retried
  // contention is not reported again. PDF parsing runs in a subprocess;
  // check failures and this write's abort never reject the write.
  if (write.shape.incomingCarriesDocument) {
    // loss-ok: the check only reports; the stored decision stays as it is and
    // is checked again on its next applied write
    detached(
      async () =>
        startDecisionRetentionCheck({
          ...retention,
          result: observation.observed,
        }),
      "case-law.retention-check",
    );
  }

  signal?.throwIfAborted();
  return await enqueueCorpusMirror({
    scopedDb,
    corpusDb: corpusDb ?? scopedDb,
    write,
    corpus,
    corpusBatch,
  });
};

type ResolveAttemptIdentityOptions = Pick<
  ProcessDecisionAttemptOptions,
  | "scopedDb"
  | "sourceId"
  | "statedEcliIdentity"
  | "inputProvenance"
  | "endsWithdrawal"
  | "datePolicy"
  | "heldDecisionAttachment"
>;

const SETTLED_BEFORE_WRITE = "settled-before-write";

/**
 * How a foreign-owner step settles: a fresh observation is parked for
 * review; a stored re-parse or a recovery names its own row, so another
 * source's decision is the input mismatch `storedInputMatchesDecision`
 * answers, reconciled as contention.
 */
const FOREIGN_OWNER_SETTLEMENT = {
  PARK: "park",
  CONTENTION: "contention",
} as const;

const foreignOwnerSettlement = (
  input: ProcessDecisionAttemptOptions["inputProvenance"],
) => {
  switch (input.type) {
    case "observation":
      return FOREIGN_OWNER_SETTLEMENT.PARK;
    case "stored":
    case "recovery":
      return FOREIGN_OWNER_SETTLEMENT.CONTENTION;
    default:
      input satisfies never;
      return panic("Unhandled decision input provenance");
  }
};

/**
 * How an absorbed twin's input settles: there is nothing to write, so an
 * observation or a stored re-parse is complete. A recovery names the one row
 * it must replace, which this input does not reach.
 */
const absorbedStep = (
  input: ProcessDecisionAttemptOptions["inputProvenance"],
): AttemptStep => {
  switch (input.type) {
    case "observation":
    case "stored":
      return COMPLETE_WITHOUT_DECISION_WRITE;
    case "recovery":
      return RECONCILE_CONTENTION;
    default:
      input satisfies never;
      return panic("Unhandled decision input provenance");
  }
};

/** The input names another ruling than the attached decision it reached. */
type HeldRulingConflict = {
  type: typeof DECISION_IDENTITY_OUTCOME.HELD_CONFLICT;
  decisionId: SafeId<"caseLawDecision">;
};

type AttemptIdentityResolver<
  TConflict extends StoredIdentityConflictResult = never,
> = (
  options: ResolveAttemptIdentityOptions,
  observation: ObservedDecision,
) => Promise<
  Result<
    | DecisionIdentity
    | HeldRulingConflict
    | { type: typeof SETTLED_BEFORE_WRITE; step: AttemptStep | TConflict },
    unknown
  >
>;

const settleResolvedIdentity = (
  identity: Awaited<ReturnType<typeof resolveDecisionIdentityTx>>,
  inputProvenance: ProcessDecisionAttemptOptions["inputProvenance"],
):
  | DecisionIdentity
  | HeldRulingConflict
  | { type: typeof SETTLED_BEFORE_WRITE; step: AttemptStep } => {
  switch (identity.type) {
    case DECISION_IDENTITY_OUTCOME.FOREIGN_OWNER:
      return {
        type: SETTLED_BEFORE_WRITE,
        step:
          identity.redactedAt === null
            ? {
                status: FOREIGN_OWNER,
                decisionId: identity.decisionId,
                ownerSourceId: identity.ownerSourceId,
              }
            : COMPLETE_TAKEN_DOWN,
      };
    case DECISION_IDENTITY_OUTCOME.ABSORBED:
      return {
        type: SETTLED_BEFORE_WRITE,
        step: absorbedStep(inputProvenance),
      };
    case DECISION_IDENTITY_OUTCOME.HELD_CONFLICT:
    case DECISION_IDENTITY_OUTCOME.RESOLVED:
      return identity;
    default:
      identity satisfies never;
      return panic("Unhandled decision identity outcome");
  }
};

/**
 * The decision the attempt writes, or the step that ends it before any raw
 * payload or row is written: the identity names a decision another source
 * owns, which completes quietly when that decision was erased, or the
 * document is a retired twin.
 */
const resolveAttemptIdentity: AttemptIdentityResolver = async (
  {
    scopedDb,
    sourceId,
    statedEcliIdentity,
    inputProvenance,
    endsWithdrawal,
    datePolicy,
    heldDecisionAttachment,
  },
  observation,
) => {
  const proposedDecisionId = createSafeId<"caseLawDecision">();
  const identity = await scopedDb(
    async (tx) =>
      await resolveDecisionIdentityTx(tx, {
        ...observation,
        hostCheck: heldDecisionAttachment
          ? { declaration: heldDecisionAttachment, isSolePublisherHostTx }
          : undefined,
        dateContext: { policy: datePolicy, provenance: inputProvenance },
        endsWithdrawal,
        sourceId,
        statedEcliIdentity,
        proposedDecisionId,
        storedDecisionId: provenanceDecisionId(inputProvenance),
      }),
  );
  return Result.ok(settleResolvedIdentity(identity, inputProvenance));
};

const resolveStoredAttemptIdentity: AttemptIdentityResolver<
  StoredIdentityConflictResult
> = async (
  {
    scopedDb,
    sourceId,
    statedEcliIdentity,
    inputProvenance,
    endsWithdrawal,
    datePolicy,
    heldDecisionAttachment,
  },
  observation,
) => {
  if (inputProvenance.type !== "stored") {
    return panic("Stored identity resolver requires stored input provenance");
  }
  const proposedDecisionId = createSafeId<"caseLawDecision">();
  const resolved = await Result.tryPromise({
    try: async () =>
      await scopedDb(
        async (tx) =>
          await resolveStoredDecisionIdentityTx(tx, {
            ...observation,
            hostCheck: heldDecisionAttachment
              ? { declaration: heldDecisionAttachment, isSolePublisherHostTx }
              : undefined,
            dateContext: { policy: datePolicy, provenance: inputProvenance },
            endsWithdrawal,
            sourceId,
            statedEcliIdentity,
            proposedDecisionId,
            storedFence: inputProvenance,
          }),
      ),
    catch: (cause: unknown) => cause,
  });
  if (resolved.isErr()) {
    if (
      observation.observed.sourceDocumentId !== undefined &&
      isPgConstraintError(
        resolved.error,
        PG_ERROR.UNIQUE_VIOLATION,
        CASE_LAW_DECISIONS_SOURCE_DOCUMENT_IDX,
      )
    ) {
      return Result.ok({
        type: SETTLED_BEFORE_WRITE,
        step: {
          status: PROCESS_DECISION_STATUS.IDENTITY_CONFLICT,
          inserted: false,
          sourceDocumentId: observation.observed.sourceDocumentId,
        },
      });
    }
    return resolved;
  }
  const identity = resolved.value;
  if (identity.type === DECISION_IDENTITY_OUTCOME.IDENTITY_CONFLICT) {
    return Result.ok({
      type: SETTLED_BEFORE_WRITE,
      step: {
        status: PROCESS_DECISION_STATUS.IDENTITY_CONFLICT,
        inserted: false,
        sourceDocumentId: identity.sourceDocumentId,
        ...(identity.conflict.type === "retired"
          ? { retired: true }
          : { ownerDecisionId: identity.conflict.ownerDecisionId }),
      },
    });
  }
  return Result.ok(settleResolvedIdentity(identity, inputProvenance));
};

/** Prepare the source's date projection before any payload or metadata plan. */
const prepareAttemptObservation = (
  {
    datePolicy,
    metadataUrlSchema,
    refresh,
    inputProvenance,
  }: Pick<
    ProcessDecisionAttemptOptions,
    "datePolicy" | "metadataUrlSchema" | "refresh" | "inputProvenance"
  >,
  { existing, composition, ruling }: DecisionIdentity,
  incoming: ObservedDecision,
) => {
  const observation = applySourceDatePolicy({
    policy: datePolicy,
    storedDate: existing?.decisionDate ?? null,
    observation: incoming,
    provenance: inputProvenance,
  });
  const composedSupplements =
    composition === null ? [] : composition.supplements;
  const result = composeDecisionWithSupplements({
    judgment: observation.observed,
    supplements: composedSupplements,
    metadataUrlSchema,
  });
  const shape = classifyObservation({ result, existing, refresh });
  return {
    observation,
    composedSupplements,
    result,
    shape,
    refreshPolicy:
      ruling === "correct-court" ||
      sourceDatePolicyNeedsWrite({
        metadataKeys: datePolicy?.metadataKeys,
        incomingMetadata: observation.observed.metadata,
        storedMetadata: existing?.metadata ?? null,
      })
        ? DECISION_REFRESH.ALWAYS
        : refresh,
    datePolicyWrite:
      datePolicy === undefined || shape.preservesExistingDetail
        ? {}
        : {
            datePolicyBasis: {
              storedDate: existing?.decisionDate ?? null,
              metadataKeys: datePolicy.metadataKeys,
            },
          },
  };
};

type PrepareAttemptRawOptions = Pick<
  ProcessDecisionAttemptOptions,
  "sourceId" | "inputProvenance" | "scopedDb"
> & {
  signal: AbortSignal | undefined;
  s3Policy: ProcessDecisionAttemptOptions["s3Policy"] | undefined;
};

const prepareAttemptRawOptions = (
  {
    signal,
    s3Policy,
    sourceId,
    inputProvenance,
    scopedDb,
  }: PrepareAttemptRawOptions,
  prepared: ReturnType<typeof prepareAttemptObservation>,
  { existing, decisionId }: DecisionIdentity,
  rawWrites: RawWriteState,
) => ({
  ...(signal === undefined ? {} : { signal }),
  ...(s3Policy === undefined ? {} : { s3Policy }),
  result: prepared.result,
  existing,
  sourceId,
  decisionId,
  rawWrites,
  preservesExistingDetail: prepared.shape.preservesExistingDetail,
  inputProvenance,
  scopedDb,
});

/**
 * The attempt's step when the existing row settles it before its raw
 * payload is stored: a preserved observation's archived raw, or the
 * existing row's policy. Null when the attempt goes on to write the row.
 */
const settleOnExistingDecision = async (
  rawOptions: ReturnType<typeof prepareAttemptRawOptions>,
  prepared: ReturnType<typeof prepareAttemptObservation>,
  options: Pick<
    Parameters<typeof resolveExistingDecisionPolicy>[0],
    | "observedAt"
    | "observationOrder"
    | "retainedEvidenceClaim"
    | "sourceFingerprintVersion"
    | "sourceFingerprintFromStoredRaw"
    | "graphTurn"
    | "storedRederivation"
    | "endsWithdrawal"
  >,
): Promise<AttemptStep | null> => {
  const { existing, inputProvenance } = rawOptions;
  if (
    existing !== undefined &&
    existing.textWithdrawnToken !== null &&
    (existing.metadata?.["italianArchive"] !== undefined ||
      prepared.result.metadata["italianArchive"] !== undefined)
  ) {
    // An archive snapshot carries no explicit instruction to end withdrawal.
    return COMPLETE_WITHOUT_DECISION_WRITE;
  }
  const delivery = compareItalianDelivery(
    existing?.metadata?.["italianArchive"],
    prepared.result.metadata["italianArchive"],
  );
  if (delivery === "refuse") {
    logger.warn("case_law.ingestion.italian_archive_order_refused", {
      decisionId: rawOptions.decisionId,
    });
    return COMPLETE_WITHOUT_DECISION_WRITE;
  }
  if (
    inputProvenance.type === "stored" &&
    inputProvenance.replacement !== undefined
  ) {
    return existing === undefined ||
      !prepared.shape.incomingCarriesDocument ||
      prepared.shape.preservesExistingDetail ||
      prepared.composedSupplements.length > 0
      ? COMPLETE_WITHOUT_DECISION_WRITE
      : null;
  }
  const settled =
    (await archivePreservedObservationRaw(rawOptions)) ??
    (await resolveExistingDecisionPolicy({
      ...rawOptions,
      ...prepared.datePolicyWrite,
      shape: prepared.shape,
      refresh:
        delivery === "advance"
          ? DECISION_REFRESH.ALWAYS
          : prepared.refreshPolicy,
      ...options,
    }));
  // A plan to derive citations from a retained document cannot turn into a body replacement.
  return settled === null &&
    options.storedRederivation !== undefined &&
    !prepared.shape.preservesExistingDetail
    ? RECONCILE_CONTENTION
    : settled;
};

const attemptRawArtifact = async (
  raw: ReturnType<typeof prepareAttemptRawOptions>,
) => {
  const { existing, inputProvenance } = raw;
  if (
    inputProvenance.type === "stored" &&
    inputProvenance.replacement !== undefined
  ) {
    // A replacement may only reuse the original the decision owns.
    if (existing === undefined) {
      return panic("A replacement requires an existing decision");
    }
    return {
      type: "acquired",
      artifact: {
        s3UploadFailed: false,
        sourceRawS3Key: existing.sourceRawS3Key,
        sourceRawContentType: existing.sourceRawContentType,
      },
    } as const;
  }
  return await acquireSourceRawArtifact(raw);
};

const abandonsStagedRaw = (status: DecisionRowWriteStatus): boolean =>
  status === DECISION_ROW_WRITE_STATUS.IDENTITY_MOVED ||
  status === DECISION_ROW_WRITE_STATUS.PROCEEDING_STRUCK_OFF;

const admitAttemptIdentity = async <
  TConflict extends StoredIdentityConflictResult,
>(
  options: ProcessDecisionAttemptOptions,
  incomingObservation: ObservedDecision,
  resolveIdentity: AttemptIdentityResolver<TConflict>,
  rawWrites: RawWriteState,
): Promise<
  Result<
    | { type: "settled"; step: AttemptStep | TConflict }
    | HeldRulingConflict
    | {
        type: "admitted";
        identity: DecisionIdentity;
        prepared: ReturnType<typeof prepareAttemptObservation>;
        rawOptions: ReturnType<typeof prepareAttemptRawOptions>;
      },
    unknown
  >
> => {
  const identityResult = await resolveIdentity(options, incomingObservation);
  if (identityResult.isErr()) {
    return identityResult;
  }
  if (identityResult.value.type === SETTLED_BEFORE_WRITE) {
    return Result.ok({ type: "settled", step: identityResult.value.step });
  }
  if (identityResult.value.type === DECISION_IDENTITY_OUTCOME.HELD_CONFLICT) {
    return Result.ok(identityResult.value);
  }
  const identity = identityResult.value;
  const refused = rowRefusesInput(
    identity.existing,
    options.inputProvenance,
    options.endsWithdrawal,
  );
  if (refused !== null) {
    return Result.ok({ type: "settled", step: refused });
  }
  const prepared = prepareAttemptObservation(
    options,
    identity,
    incomingObservation,
  );
  const rawOptions = prepareAttemptRawOptions(
    {
      signal: options.signal,
      s3Policy: options.s3Policy,
      sourceId: options.sourceId,
      inputProvenance: options.inputProvenance,
      scopedDb: options.scopedDb,
    },
    prepared,
    identity,
    rawWrites,
  );
  return Result.ok({ type: "admitted", identity, prepared, rawOptions });
};

/**
 * One pass over a decision: resolve its identity, settle what an existing
 * row makes of it, store its raw payload, plan and write its row, then queue
 * its corpus mirror. Each phase answers the attempt's outcome, a contention
 * the caller reconciles by running the attempt again, or a decision another
 * source owns, which the caller settles by the input's provenance.
 */
const dbSourceKey = (key: string, id: string) =>
  parseDatabaseCitationSourceKey(key, "processDecision", id);

const runDecisionAttempt = async <
  TConflict extends StoredIdentityConflictResult = never,
>(
  options: ProcessDecisionAttemptOptions,
  incomingObservation: ObservedDecision,
  resolveIdentity: AttemptIdentityResolver<TConflict>,
): Promise<Result<AttemptStep | TConflict, unknown>> => {
  const {
    adapterKey,
    metadataUrlSchema,
    heldDecisionAttachment,
    heldDecisionPayloadWriter,
    languageIdentity,
    inputProvenance,
    endsWithdrawal,
    judges,
    sourceId,
    scopedDb,
    observedAt,
    observationOrder,
    sourceFingerprintVersion,
    sourceFingerprintFromStoredRaw,
    corpus,
    corpusBatch,
    polarityRules,
    graphTurn = takeGraphTurnAlone,
    signal,
    s3Policy,
    rawUploadAdmission,
    retainedEvidenceClaim,
    storedRederivation,
  } = options;
  // Opened before the read below that proves the decision is not erased, so
  // every raw write this attempt makes starts within the window of that
  // read, and an erasure's settled sweep comes after all of them.
  const rawWrites: RawWriteState = {
    window: openRawSourceWriteWindow(rawUploadAdmission),
    attempted: false,
  };

  const admitted = await admitAttemptIdentity(
    options,
    incomingObservation,
    resolveIdentity,
    rawWrites,
  );
  if (admitted.isErr()) {
    return admitted;
  }
  if (admitted.value.type === "settled") {
    return Result.ok(admitted.value.step);
  }
  if (admitted.value.type === DECISION_IDENTITY_OUTCOME.HELD_CONFLICT) {
    return await parkHeldConflict(options, admitted.value.decisionId);
  }
  const { identity, prepared, rawOptions } = admitted.value;
  const { existing, decisionId, composition } = identity;

  const abandonRawWrite = async () => await recordAbandonedRawWrite(rawOptions);
  const protectedWrite =
    inputProvenance.type === "stored" &&
    inputProvenance.replacement !== undefined;
  const settled = await settleOnExistingDecision(rawOptions, prepared, {
    observedAt,
    observationOrder,
    retainedEvidenceClaim,
    sourceFingerprintVersion,
    sourceFingerprintFromStoredRaw,
    endsWithdrawal,
    graphTurn,
    storedRederivation,
  });
  if (settled !== null) {
    return Result.ok(settled);
  }
  signal?.throwIfAborted();
  const sourceRawArtifact = await attemptRawArtifact(rawOptions);
  if (sourceRawArtifact.type === "retry") {
    await abandonRawWrite();
    return Result.ok(sourceRawArtifact.outcome);
  }
  const rawArtifact = sourceRawArtifact.artifact;
  if (rawArtifact.s3UploadFailed) {
    // Do not pair newly derived output with a retained older raw object.
    return Result.ok({
      ...RETRY_SOURCE_RAW_WRITE,
      rawWriteFailure: rawArtifact.failure,
    });
  }

  const attempted = await Result.tryPromise({
    try: async () => {
      const planned = await planDecisionWrite({
        ...(signal === undefined ? {} : { signal }),
        ...(s3Policy === undefined ? {} : { s3Policy }),
        adapterKey: dbSourceKey(adapterKey, decisionId),
        languageIdentity,
        metadataUrlSchema,
        result: prepared.result,
        existing,
        decisionId,
        sourceId,
        scopedDb,
        corpus,
        incomingCarriesDocument: prepared.shape.incomingCarriesDocument,
        polarityRules,
        endsWithdrawal,
      });
      if (planned.isErr()) {
        return Result.err(planned.error);
      }
      const plan = planned.value;
      if ("status" in plan) {
        return Result.ok(RECONCILE_CONTENTION);
      }
      signal?.throwIfAborted();
      const ownPart = await stageOwnPartForAttempt({
        raw: rawOptions,
        declaration: protectedWrite ? null : heldDecisionAttachment,
        observation: prepared.observation,
        payloadWriter: heldDecisionPayloadWriter,
      });
      if (Result.isError(ownPart)) {
        return ownPart;
      }
      if (ownPart.value.type === "unavailable") {
        return Result.ok(RETRY_SOURCE_RAW_WRITE);
      }
      const write: DecisionRowWrite = {
        retainedEvidenceClaim,
        ownCollectionPart:
          ownPart.value.type === "stored" ? ownPart.value.part : undefined,
        heldDecisionCheck:
          heldDecisionAttachment === null
            ? undefined
            : {
                declaration: heldDecisionAttachment,
                observation: prepared.observation,
              },
        ...(signal === undefined ? {} : { signal }),
        ...(s3Policy === undefined ? {} : { s3Policy }),
        existing,
        composition,
        persistedSourceDocumentId: identity.persistedSourceDocumentId,
        ecliIdentity: identity.ecliIdentity,
        printedCaseNumber: prepared.observation.printedCaseNumber,
        persistedDecisionDate: prepared.observation.persistedDecisionDate,
        unreadDetailIdentities: prepared.observation.sourceIdentityCandidates,
        ...prepared.datePolicyWrite,
        storageIdentity: prepared.observation.storageIdentity,
        sourceId,
        decisionId,
        result: plan.preparedResult,
        composedSupplements: prepared.composedSupplements,
        observedAt,
        observationOrder,
        sourceFingerprintVersion,
        inputProvenance,
        endsWithdrawal,
        shape: prepared.shape,
        plan,
        rawArtifact,
        rawWrites,
        judges,
      };
      const rowWrite = await writeStagedRowInTurn(graphTurn, scopedDb, write, {
        corpusBatch,
        corpus,
      });
      return rowWrite.map((writeStatus) => ({ write, writeStatus }));
    },
    catch: (cause) => cause,
  });
  const rowWrite = attempted.andThen((outcome) => outcome);

  if (Result.isError(rowWrite)) {
    await abandonRawWrite();
    if (isPgError(rowWrite.error, PG_ERROR.CASE_LAW_MARKED_DECISION)) {
      return Result.ok(COMPLETE_TAKEN_DOWN);
    }
    if (
      isPgError(rowWrite.error, PG_ERROR.LOCK_NOT_AVAILABLE) ||
      isConcurrentIdentityInsert(rowWrite.error)
    ) {
      return Result.ok(RECONCILE_CONTENTION);
    }
    return Result.err(rowWrite.error);
  }

  if ("status" in rowWrite.value) {
    await abandonRawWrite();
    return Result.ok(rowWrite.value);
  }
  const { write, writeStatus } = rowWrite.value;
  if (writeStatus === DECISION_ROW_WRITE_STATUS.HELD_IDENTITY_CONFLICT) {
    await abandonRawWrite();
    return await parkHeldConflict(options, decisionId);
  }
  if (abandonsStagedRaw(writeStatus)) {
    await abandonRawWrite();
  }

  return await finishAppliedDecision({
    ...options,
    writeStatus,
    write,
    observation: prepared.observation,
  });
};

/**
 * Park an observation whose identity reached a decision another source owns.
 * Nothing is written to that decision; the ledger keeps one row per linked
 * decision and document, and its latest input. Nothing consumes the park
 * automatically: an operator resolves it, for example by linking the pair
 * again with this source's row canonical. The publisher identity is left as
 * it was, so a later observation resolves the same way.
 */
const parkForeignOwnedObservation = async (
  {
    scopedDb,
    sourceId,
    input,
    observationOrder,
    observedAt,
  }: ProcessDecisionAttemptOptions,
  { decisionId, ownerSourceId }: ForeignOwnerStep,
): Promise<Result<ProcessResult, IngestionFailureEvidenceError>> => {
  logger.warn(DECISION_FOREIGN_OWNER_PARKED, {
    sourceId,
    decisionId,
    ownerSourceId,
  });
  const parked = await scopedDb(
    async (tx) =>
      await parkIngestionFailureTx(tx, {
        sourceId,
        input,
        observation: { order: observationOrder, observedAt },
        errorType: INGESTION_PARK_KIND.FOREIGN_OWNER,
        errorMessage:
          "Publisher identity resolves to a decision another source owns",
        // Keyed by the decision, not the payload: a keyless record would
        // otherwise park again each time its payload changes.
        recordIdentity: decisionParkIdentity({
          kind: INGESTION_PARK_KIND.FOREIGN_OWNER,
          decisionId,
          sourceDocumentId: input.sourceDocumentId,
        }),
        evidenceRetention: FAILURE_EVIDENCE_RETENTION.LATEST,
      }),
  );
  return parked.map(() => COMPLETE_WITHOUT_DECISION_WRITE);
};

const unstatedUnreadCourt = (input: ProcessDecisionAttemptOptions["input"]) => {
  const outcome = input.metadata[READ_OUTCOME_METADATA_KEY];
  return input.sourceDocumentId !== undefined &&
    input.isListingOnly === true &&
    input.court.trim() === "" &&
    (isStoredReadUnavailable(outcome) || isReadRefusal(outcome))
    ? outcome.scope
    : undefined;
};

const UNREAD_COURT_PARK = {
  errorType: INGESTION_PARK_KIND.UNREAD_DETAIL,
  errorMessage: "Listed decision detail is unread",
};

/**
 * The conflict was read in an earlier transaction, and the parked input may
 * name an id nothing links to the decision. So the decision is locked and read
 * again here, which leaves nothing of the input after an erasure that came
 * between, and the park is filed under the decision, which lets a later
 * erasure find it.
 */
const parkHeldConflict = async (
  options: ProcessDecisionAttemptOptions,
  decisionId: SafeId<"caseLawDecision">,
): Promise<Result<AttemptStep, IngestionFailureEvidenceError>> => {
  const { sourceId, input, inputProvenance, endsWithdrawal } = options;
  const parked = await parkDecisionInput(
    options,
    {
      errorType: INGESTION_PARK_KIND.HELD_IDENTITY_CONFLICT,
      errorMessage:
        "Ruling identity differs from a decision with an attachment",
      recordIdentity: decisionParkIdentity({
        kind: INGESTION_PARK_KIND.HELD_IDENTITY_CONFLICT,
        decisionId,
        sourceDocumentId: input.sourceDocumentId,
      }),
    },
    async (tx) => {
      await lockParkedDecisionTx(tx, {
        sourceId,
        sourceDocumentId: input.sourceDocumentId,
        decisionId,
      });
      const host = await readLockedRowClosureTx(tx, decisionId);
      return host === undefined
        ? RECONCILE_CONTENTION
        : closedRowStep(host, inputProvenance, endsWithdrawal);
    },
  );
  return parked.map((settled) => settled ?? KEPT_RULING_IDENTITY);
};

type ParkDiagnostic = {
  errorType: string;
  errorMessage: string;
  /** The record the input is parked as, where the park names its own. */
  recordIdentity?: string;
};

/** Park an input whose court cannot be read: it reached no decision. */
const parkUnreadCourt = async (
  options: ProcessDecisionAttemptOptions,
  diagnostic: ParkDiagnostic,
) => {
  const parked = await parkDecisionInput(
    options,
    diagnostic,
    async () => await Promise.resolve(null),
  );
  return parked.map(() => COMPLETE_WITHOUT_DECISION_WRITE);
};

const parkDecisionInput = async (
  options: ProcessDecisionAttemptOptions,
  diagnostic: ParkDiagnostic,
  /** What settles the input without a park, read in the park's transaction. */
  settleTx: (tx: Transaction) => Promise<AttemptStep | null>,
): Promise<Result<AttemptStep | null, IngestionFailureEvidenceError>> => {
  const { scopedDb, sourceId, input } = options;
  const proceeding = czIsirProceedingFromMetadata(input.metadata);
  return await isirProceedingWriteDb(
    scopedDb,
    sourceId,
    proceeding,
  )<Result<AttemptStep | null, IngestionFailureEvidenceError>>(async (tx) => {
    if (await isIsirProceedingStruckOffTx(tx, sourceId, proceeding)) {
      return Result.ok(null);
    }
    const settled = await settleTx(tx);
    if (settled !== null) {
      return Result.ok(settled);
    }
    const parked = await parkIngestionFailureTx(tx, {
      sourceId: options.sourceId,
      input: options.input,
      observation: {
        order: options.observationOrder,
        observedAt: options.observedAt,
      },
      ...(options.recordIdentity === undefined
        ? {}
        : { recordIdentity: options.recordIdentity }),
      ...diagnostic,
    });
    return parked.map(() => null);
  });
};

/**
 * Insert a single decision and its citations into the database.
 * Skips duplicates based on sourceHash.
 *
 * A contention a phase reports is reconciled once, by running the attempt
 * again; on that retry it holds the page's cursor instead.
 */
const processDecisionAttempt = async <
  TConflict extends StoredIdentityConflictResult = never,
>(
  options: ProcessDecisionAttemptOptions,
  resolveIdentity: AttemptIdentityResolver<TConflict>,
): Promise<Result<ProcessResult | TConflict, unknown>> => {
  options.signal?.throwIfAborted();
  if (options.adapterKey === ADAPTER_KEYS.CZ_ISIR) {
    const proceeding = czIsirProceedingFromMetadata(options.input.metadata);
    if (
      proceeding !== null &&
      (await isIsirProceedingStruckOff({
        scopedDb: options.scopedDb,
        sourceId: options.sourceId,
        proceeding,
      }))
    ) {
      return Result.ok(COMPLETE_TAKEN_DOWN);
    }
  }
  const unreadCourt = unstatedUnreadCourt(options.input);
  if (
    options.inputProvenance.type === "observation" &&
    options.adapterKey === ADAPTER_KEYS.EU_ECJ &&
    unreadCourt === "part"
  ) {
    return await parkUnreadCourt(options, UNREAD_COURT_PARK);
  }
  const reread =
    options.inputProvenance.type === "stored" &&
    options.inputProvenance.replacement !== undefined;
  const observed = reread
    ? readObservedDecision(options)
    : observeDecision(options);
  if (observed.isErr()) {
    const error = observed.error;
    if (
      options.retainedEvidenceClaim === undefined &&
      options.inputProvenance.type === "observation" &&
      error instanceof DecisionCourtUnrecognizedError
    ) {
      return await parkUnreadCourt(
        options,
        unreadCourt === "document"
          ? UNREAD_COURT_PARK
          : { errorType: error._tag, errorMessage: error.message },
      );
    }
    return observed;
  }
  const observation = observed.value;
  // A new row is keyed by what its source declares groups language versions.
  assertDecisionLanguageIdentity({
    languageIdentity: options.languageIdentity,
    sourceDocumentId: observation.observed.sourceDocumentId,
  });
  const fallbackFailure = unresolvedFallbackIdentity(observation, options);
  if (fallbackFailure !== null) {
    return fallbackFailure;
  }
  const attempted =
    (reread ? null : await settleHeldDecisionRecord(options, observation)) ??
    (await runDecisionAttempt(options, observation, resolveIdentity));
  if (attempted.isErr()) {
    return attempted;
  }
  const step = attempted.value;
  switch (step.status) {
    case PROCESS_DECISION_STATUS.COMPLETE:
    case PROCESS_DECISION_STATUS.RETRYABLE:
    case PROCESS_DECISION_STATUS.IDENTITY_CONFLICT:
      return Result.ok(step);
    case FOREIGN_OWNER:
      if (
        options.retainedEvidenceClaim === undefined &&
        foreignOwnerSettlement(options.inputProvenance) ===
          FOREIGN_OWNER_SETTLEMENT.PARK
      ) {
        return await parkForeignOwnedObservation(options, step);
      }
      break;
    case RECONCILE_CONTENTION.status:
      break;
    default:
      step satisfies never;
      return panic("Unhandled decision attempt step");
  }
  if (options.contentionReconciliation === CONTENTION_RECONCILIATION.RETRY) {
    return Result.ok({
      status: PROCESS_DECISION_STATUS.RETRYABLE,
      inserted: false,
      reason: PROCESS_DECISION_RETRY_REASON.CONTENTION,
    });
  }
  return await processDecisionAttempt(
    {
      ...options,
      contentionReconciliation: CONTENTION_RECONCILIATION.RETRY,
    },
    resolveIdentity,
  );
};

const processDecisionFromInput = async <
  TConflict extends StoredIdentityConflictResult = never,
>(
  {
    refresh = DECISION_REFRESH.WHEN_SOURCE_CHANGED,
    corpus = caseLawCorpusDependencies(),
    judges = CASE_LAW_JUDGE_DEPENDENCIES,
    sourceFingerprintFromStoredRaw: readTestFingerprint,
    citationArrivals = CITATION_ARRIVAL_DRAIN_OWNER.DECISION,
    ...options
  }: ProcessDecisionOptions & {
    inputProvenance: ProcessDecisionAttemptOptions["inputProvenance"];
  },
  resolveIdentity: AttemptIdentityResolver<TConflict>,
  resolveSourceContract: SourceContractResolver = createSourceContractResolver(
    options.scopedDb,
  ),
): Promise<Result<ProcessResult | TConflict, unknown>> => {
  const {
    adapterKey,
    metadataUrlSchema,
    retention,
    sourceFingerprintVersion,
    statedEcliIdentity,
    languageIdentity,
    heldDecisionAttachment,
    datePolicy,
  } = await resolveSourceContract(options.sourceId);
  const readStoredFingerprint: ProcessDecisionAttemptOptions["sourceFingerprintFromStoredRaw"] =
    readTestFingerprint === undefined
      ? readSourceFingerprintFromStoredRaw
      : async (key, owner) =>
          await Result.tryPromise({
            try: async () => await readTestFingerprint(key, owner),
            catch: (cause) => cause,
          });
  const attempted = await processDecisionAttempt(
    {
      ...options,
      adapterKey,
      metadataUrlSchema,
      retention,
      sourceFingerprintVersion,
      sourceFingerprintFromStoredRaw: readStoredFingerprint,
      statedEcliIdentity,
      languageIdentity,
      heldDecisionAttachment,
      ...(datePolicy === undefined ? {} : { datePolicy }),
      contentionReconciliation: CONTENTION_RECONCILIATION.INITIAL,
      refresh,
      corpus,
      judges,
    },
    resolveIdentity,
  );
  if (citationArrivals === CITATION_ARRIVAL_DRAIN_OWNER.DECISION) {
    // Whatever the outcome: a write that committed enqueued its arrivals,
    // and the queue is empty otherwise, which the drain reads without the
    // graph lock.
    await drainCitationArrivalsAfterWrite(options.scopedDb, {
      step: "pipeline.processDecision.citation_arrivals",
      attributes: { sourceId: options.sourceId },
    });
  }
  if (
    Result.isError(attempted) &&
    attempted.error instanceof IngestionFailureEvidenceError &&
    attempted.error.reason === "owner-unavailable"
  ) {
    return Result.ok({
      status: PROCESS_DECISION_STATUS.RETRYABLE,
      inserted: false,
      reason: PROCESS_DECISION_RETRY_REASON.CONTENTION,
    });
  }
  return attempted;
};

export const processDecision = async (
  options: ProcessDecisionOptions,
  resolveSourceContract?: SourceContractResolver,
): Promise<Result<ProcessResult, unknown>> =>
  await processDecisionFromInput(
    {
      ...options,
      inputProvenance: { type: "observation" },
    },
    resolveAttemptIdentity,
    resolveSourceContract,
  );

type ProcessStoredDecisionOptions = Omit<ProcessDecisionOptions, "refresh"> & {
  sourceRawS3Key: string;
  decisionId: SafeId<"caseLawDecision">;
} & (
    | {
        mode?: "refresh";
        replayCaseNumber?: string | undefined;
        gate?: never;
        prior?: never;
        item?: never;
        original?: never;
      }
    | (ProtectedReplacement & {
        storedRederivation?: never;
        endsWithdrawal?: never;
        retainedEvidenceClaim?: never;
      })
  );

/** A stored input that ends on the same conflict every time is final. */
const storedOutcome = (
  outcome: ProcessResult | StoredIdentityConflictResult,
  sourceDocumentId: string | undefined,
): StoredProcessResult =>
  outcome.status === PROCESS_DECISION_STATUS.COMPLETE &&
  !outcome.inserted &&
  outcome.kept === PROCESS_DECISION_KEPT.RULING_IDENTITY
    ? {
        status: PROCESS_DECISION_STATUS.IDENTITY_CONFLICT,
        inserted: false,
        sourceDocumentId: sourceDocumentId ?? "",
        attached: true,
      }
    : outcome;

export const processStoredDecision = async (
  options: ProcessStoredDecisionOptions,
  resolveSourceContract?: SourceContractResolver,
): Promise<Result<StoredProcessResult, unknown>> => {
  const { sourceRawS3Key, decisionId, sourceId, scopedDb } = options;
  const stored = { type: "stored", sourceRawS3Key, decisionId } as const;
  if (options.mode !== "reread") {
    const refreshed = await processDecisionFromInput(
      {
        ...options,
        refresh: DECISION_REFRESH.ALWAYS,
        inputProvenance: {
          ...stored,
          replayCaseNumber: options.replayCaseNumber,
        },
      },
      resolveStoredAttemptIdentity,
      resolveSourceContract,
    );
    return refreshed.map((outcome) =>
      storedOutcome(outcome, options.input.sourceDocumentId),
    );
  }
  const { item, original, prior, gate, mode, ...attempt } = options;
  const owner = { decisionId, sourceId, item: { ...item } };
  let settle = item.leaseUntil === undefined;
  try {
    const replacement = verifyReplacementInput(
      { item, original, prior, gate, mode },
      options,
    );
    if (replacement === null) {
      settle = true;
      return Result.ok(COMPLETE_WITHOUT_DECISION_WRITE);
    }
    const result = await processDecisionFromInput(
      {
        ...attempt,
        refresh: DECISION_REFRESH.ALWAYS,
        inputProvenance: { ...stored, replacement },
      },
      resolveStoredAttemptIdentity,
      resolveSourceContract,
    );
    // A leased attempt must remain retryable after a technical failure.
    settle ||=
      result.isOk() &&
      (result.value.status !== PROCESS_DECISION_STATUS.RETRYABLE ||
        (result.value.reason !== PROCESS_DECISION_RETRY_REASON.CORPUS_WRITE &&
          result.value.reason !==
            PROCESS_DECISION_RETRY_REASON.SOURCE_RAW_WRITE));
    return result.map((outcome) =>
      storedOutcome(outcome, options.input.sourceDocumentId),
    );
  } finally {
    if (settle) {
      await finishPendingReplacement(scopedDb, owner);
    }
  }
};

/** A recovery observation admitted only by the selected row's atomic fence. */
export const processRecoveredDecision = async (
  {
    fence,
    ...options
  }: Omit<ProcessDecisionOptions, "refresh"> & {
    fence: DecisionRecoveryFence;
  },
  resolveSourceContract?: SourceContractResolver,
): Promise<Result<ProcessResult, unknown>> =>
  await processDecisionFromInput(
    {
      ...options,
      refresh: DECISION_REFRESH.ALWAYS,
      inputProvenance: { type: "recovery", fence },
    },
    resolveAttemptIdentity,
    resolveSourceContract,
  );
