import { panic, Result } from "better-result";
import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";

import {
  ADAPTER_KEYS,
  IMPORT_SOURCE_KEYS,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  SHARED_TEXT_RULE_BASELINE_EPOCH,
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
  sharedTextRuleEpoch,
  type SharedTextRuleVersionVector,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import { backoffDelay } from "@stll/concurrency/backoff-delay";
import {
  type BatchState,
  initialBatchState,
  type Verdict,
} from "@stll/db-load-gate/health";
import { sha256Hex } from "@stll/sha256/bun";
import { DAY_IN_MS } from "@stll/time";

import { decodeCheckpoint } from "@/api/db/backfill-runtime";
import {
  CASE_LAW_EVIDENCE_RETRY_DUE_INDEX,
  CASE_LAW_LEGACY_REFUSAL_UNCHECKED_INDEX,
  CASE_LAW_REPLAY_PENDING_INDEX,
  CASE_LAW_SHARED_TEXT_RULE_EPOCH_INDEX,
  storedDecisionSharedTextRuleEpoch,
} from "@/api/db/case-law-parsed-input-state";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
  caseLawReplayAuditEvents,
  caseLawReplayBatches,
  caseLawReplayBlocked,
  caseLawReplayDailyRows,
  caseLawReplayEvidenceDailyRows,
  caseLawReplaySourceProgress,
  caseLawSources,
  databaseBackfillStates,
  REPLAY_KEPT_OBSERVATION_REASON,
  type ReplayMaintenanceAuditDetails,
} from "@/api/db/schema";
import {
  setSharedLockTimeout,
  setSharedStatementTimeout,
} from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import type { CaseLawRootHandle } from "@/api/lib/case-law/maintenance-lane";
import {
  BACKGROUND_REPLAY_LIMITS,
  isReplayCrawlerKey,
  REPLAY_ENROLMENT,
  type ReplayEnrolmentBySource,
  type ReplaySourceKey,
  validateReplayEnrolment,
} from "@/api/lib/case-law/replay-policy";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  buildCaseLawReplayCompactionQuery,
  buildCaseLawReplayPendingBatchQuery,
  lockCaseLawDecisionRows,
  lockCaseLawReplayBatch,
  lockCaseLawReplayDailyBudget,
  lockCaseLawReplayPendingBatch,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { readOnlineIndexesReady } from "@/api/lib/db/online-index-readiness";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionLifecycle } from "@/api/lib/db/transitions";
import { escapeLike } from "@/api/lib/escape-like";
import { recordReplayMaintenanceAuditEvent } from "@/api/lib/legal-search/case-law-replay-audit";
import { logger } from "@/api/lib/observability/logger";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

import { getAdapter } from "./adapters/adapter-registry";
import { IMPORT_PARSER_VERSIONS } from "./adapters/import-parser-versions";
import type {
  BackgroundReplayBatch,
  BackgroundReplayPreview,
  BackgroundReplayReservation,
  BackgroundReplaySource,
  BackgroundReplayTickReport,
} from "./background-replay";
import {
  backfillLegacyFailureEvidenceRefusals,
  hasDueFailureEvidenceRetry,
  hasPendingLegacyFailureEvidenceClassification,
  pickUpFailureEvidenceRetry,
  reserveFailureEvidenceRetry,
  settleFailureEvidenceRetry,
} from "./failure-evidence-retry-store";
import type {
  FailureEvidenceClaim,
  FailureEvidenceDispatchStop,
  FailureEvidenceReservation,
  FailureEvidenceSettlement,
} from "./failure-evidence-retry-types";
import {
  BACKGROUND_REPLAY_PREVIEW_SUFFIX,
  buildBackgroundReplayProbe,
  buildReplayPageQuery,
  canReadmitReplayBatch,
  CASE_LAW_REPLAY_SCOPE,
  parsedReplayInputPredicate,
  REPLAY_ROW_OUTCOME,
  replayBlockedRawGeneration,
  replayCapability,
  type ReplayDecisionRow,
  replayReadmissionInputPredicate,
  type ReplayReadmissionTarget,
  replayReceiptRejected,
  type ReplayRowReport,
  type ReplayRowResult,
  replayRowResult,
  selectScopeEnd,
} from "./replay";
import {
  REPLAY_PREVIEW_FAILURE,
  type ReplayFailure,
  replayFailure,
  replayFailurePgLogFields,
} from "./replay-failure";
import { replayInputOpen } from "./replay-input";
import {
  advanceStoredSharedTextRuleMetadata,
  sharedRuleMetadataAdmissible,
} from "./shared-text-rule-replay";

/** Every statement of a replay transaction, the lag probe included. */
export const REPLAY_STATEMENT_TIMEOUT_MS = 5000;

const withReplayTransaction = async <T>(
  db: CaseLawRootHandle,
  work: (tx: Transaction) => Promise<T>,
) =>
  await withAggregateTransaction(db, async (tx) => {
    await setSharedStatementTimeout(tx, REPLAY_STATEMENT_TIMEOUT_MS);
    await setSharedLockTimeout(tx, 1000);
    return await work(tx);
  });

const REPLAY_SYSTEMIC_ISOLATION_THRESHOLD = 3;
const PREFLIGHT_CHECKPOINT = "case-law-replay:preflight";

const replayGeneration = (
  source: Pick<BackgroundReplaySource, "id" | "currentParserVersion">,
) => `${source.id}:${source.currentParserVersion}`;

const checkpointName = (
  source: Pick<BackgroundReplaySource, "id" | "currentParserVersion">,
) => `case-law-replay:${replayGeneration(source)}`;

const reservationBatch = (
  source: BackgroundReplaySource,
  row: typeof caseLawReplayBatches.$inferSelect,
): BackgroundReplayBatch => ({
  id: row.id,
  source,
  decisionId: row.firstDecisionId,
  parserVersionFrom: row.parserVersionFrom,
  targetParserVersion: row.parserVersionTo,
  targetSharedTextRuleEpoch: row.sharedTextRuleEpoch,
  sourceRawS3Key: row.sourceRawS3Key,
  claimReadmission: row.readmissions,
});

const replayReservationPredicate = (batch: BackgroundReplayBatch) =>
  and(
    eq(caseLawReplayBatches.id, batch.id),
    eq(caseLawReplayBatches.sourceId, batch.source.id),
    eq(caseLawReplayBatches.readmissions, batch.claimReadmission),
    eq(
      caseLawReplayBatches.sharedTextRuleEpoch,
      batch.targetSharedTextRuleEpoch,
    ),
    batch.sourceRawS3Key === null
      ? isNull(caseLawReplayBatches.sourceRawS3Key)
      : eq(caseLawReplayBatches.sourceRawS3Key, batch.sourceRawS3Key),
  );

const generationBatchId = (
  source: BackgroundReplaySource,
  row: Pick<ReplayDecisionRow, "id" | "sourceRawS3Key">,
) => `${replayGeneration(source)}:${row.id}:${sha256Hex(row.sourceRawS3Key)}`;

type ReplayDecisionInputOptions = Pick<
  BackgroundReplayBatch,
  "decisionId" | "source" | "targetParserVersion"
>;

const lockReplayDecisionInput = async (
  tx: Transaction,
  batch: ReplayDecisionInputOptions,
  target?: ReplayReadmissionTarget,
) => {
  await lockCaseLawDecisionRows({ tx, decisionIds: [batch.decisionId] });
  return await readReplayDecisionInput(tx, batch, target);
};

/** The decision's replay input, as the locked reservation reads it. */
const readReplayDecisionInput = async (
  tx: Transaction,
  batch: ReplayDecisionInputOptions,
  target?: ReplayReadmissionTarget,
) =>
  (
    await tx
      .select({
        parserVersion: caseLawDecisions.parserVersion,
        sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
        // Redacted or withdrawn: either way closed to a replay, which never
        // puts text back on it (a withdrawal ends only by its owner's rebuild).
        closed: sql<boolean>`NOT ${replayInputOpen()}`,
        corpusMirrorStatus: caseLawDecisions.corpusMirrorStatus,
        parsedInputCurrent: parsedReplayInputPredicate(
          batch.targetParserVersion,
          target?.versions,
        ),
        readmissionEligible: replayReadmissionInputPredicate(
          batch.targetParserVersion,
          target,
        ),
      })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.id, batch.decisionId),
          eq(caseLawDecisions.sourceId, batch.source.id),
        ),
      )
      .limit(1)
  ).at(0);

type ReplayStoreOptions = {
  db: CaseLawRootHandle;
  now: () => number;
  targetSharedTextRuleVersions?: SharedTextRuleVersionVector;
  enrolment?: ReplayEnrolmentBySource;
  onLag?: (source: BackgroundReplaySource) => void;
  onBudgetExhausted?: (source: BackgroundReplaySource) => void;
  sourceEnabled?: (key: ReplaySourceKey) => boolean;
  beforeCheckpoint?: (tx: Transaction) => Promise<void>;
  beforeComplete?: () => Promise<void>;
  gate?: () => Promise<Verdict>;
  onHeld?: (source: BackgroundReplaySource, state: BatchState) => void;
};

type ReplayStoreContext = {
  db: CaseLawRootHandle;
  now: () => number;
  targetSharedTextRuleVersions: SharedTextRuleVersionVector;
  targetSharedTextRuleEpoch: number;
  enrolment: ReplayEnrolmentBySource;
  onLag: ReplayStoreOptions["onLag"];
  onBudgetExhausted: ReplayStoreOptions["onBudgetExhausted"];
  beforeCheckpoint: ReplayStoreOptions["beforeCheckpoint"];
  sourceEnabled: ReplayStoreOptions["sourceEnabled"];
  beforeComplete: ReplayStoreOptions["beforeComplete"];
  gate: ReplayStoreOptions["gate"];
  onHeld: ReplayStoreOptions["onHeld"];
};

const readReplayDailyUsage = async (
  tx: Transaction,
  sourceId: BackgroundReplaySource["id"],
  utcDay: string,
) => {
  const sums = await tx
    .select({
      total: sql<number>`(
      (SELECT count(*) FROM ${caseLawReplayDailyRows}
        WHERE ${caseLawReplayDailyRows.sourceId} = ${sourceId}
          AND ${caseLawReplayDailyRows.budgetDay} = ${utcDay})
      + (SELECT count(*) FROM ${caseLawReplayEvidenceDailyRows}
        WHERE ${caseLawReplayEvidenceDailyRows.sourceId} = ${sourceId}
          AND ${caseLawReplayEvidenceDailyRows.budgetDay} = ${utcDay})
    )::int`,
    })
    .from(caseLawSources)
    .where(eq(caseLawSources.id, sourceId))
    .limit(1);
  return sums.at(0)?.total ?? panic("Replay budget source no longer exists");
};

const replayNativeVersion = (sourceKey: ReplaySourceKey) =>
  isReplayCrawlerKey(sourceKey)
    ? PARSER_VERSIONS[sourceKey]
    : IMPORT_PARSER_VERSIONS[sourceKey];

const retainedEvidenceEnabled = (
  policy: ReplayEnrolmentBySource[ReplaySourceKey],
) => policy?.mode === "enrolled" && policy.retainedEvidence === "enrolled";

/** Whether the batch's row is already charged to the day's budget. */
const chargedOnDay = async (
  tx: Transaction,
  { batchId, utcDay }: Pick<AdmitDailyRowOptions, "batchId" | "utcDay">,
) =>
  (
    await tx
      .select({ id: caseLawReplayDailyRows.batchId })
      .from(caseLawReplayDailyRows)
      .where(
        and(
          eq(caseLawReplayDailyRows.batchId, batchId),
          eq(caseLawReplayDailyRows.budgetDay, utcDay),
        ),
      )
      .limit(1)
  ).length > 0;

type ReplayBatchReceipt = Parameters<typeof reservationBatch>[1];

type PendingDispositionOptions = {
  source: BackgroundReplaySource;
  row: ReplayBatchReceipt;
  cursor: string | null;
  targetSharedTextRuleEpoch: number;
  targetSharedTextRuleVersions: SharedTextRuleVersionVector;
  readInput: typeof readReplayDecisionInput;
};

/**
 * What the reservation does with the first due pending batch: leaves it for
 * the sweep's next row, stops on a newer identity, supersedes a replaced
 * input, or admits it against the day's budget. The one verdict the
 * reservation acts on under its locks and the allowance probe asks ahead.
 */
const pendingDisposition = async (
  tx: Transaction,
  {
    source,
    row,
    cursor,
    targetSharedTextRuleEpoch,
    targetSharedTextRuleVersions,
    readInput,
  }: PendingDispositionOptions,
) => {
  if (
    row.status === "reserved" &&
    (row.systemicFailures > 0 ||
      row.failureCode === "tick-deadline" ||
      row.failureCode === "tick-cancelled") &&
    (await selectNext(tx, {
      source,
      after: await cursorDecisionId(tx, cursor),
      targetSharedTextRuleVersions,
    })) !== null
  ) {
    return "deferred" as const;
  }
  if (
    row.parserVersionTo > source.currentParserVersion ||
    row.sharedTextRuleEpoch > targetSharedTextRuleEpoch
  ) {
    return "newer" as const;
  }
  const decision = await readInput(tx, reservationBatch(source, row), {
    versions: targetSharedTextRuleVersions,
  });
  return row.parserVersionTo < source.currentParserVersion ||
    row.sourceRawS3Key === null ||
    decision === undefined ||
    decision.closed ||
    (decision.parserVersion !== null &&
      decision.parserVersion > row.parserVersionTo &&
      !decision.parsedInputCurrent) ||
    decision.sourceRawS3Key !== row.sourceRawS3Key
    ? ("superseded" as const)
    : ("admitted" as const);
};

/** The input a receipt's readmission is read against. */
const readmissionTarget = (
  previous: ReplayBatchReceipt,
  versions: SharedTextRuleVersionVector,
): ReplayReadmissionTarget => ({
  versions,
  ...(replayReceiptRejected(previous)
    ? { rejectionEpoch: previous.sharedTextRuleEpoch }
    : {}),
});

type ReadmitsSweptRowOptions = {
  previous: ReplayBatchReceipt;
  current: Awaited<ReturnType<typeof readReplayDecisionInput>>;
  row: Pick<ReplayDecisionRow, "sourceRawS3Key">;
  targetSharedTextRuleEpoch: number;
};

/**
 * Whether the sweep's next row readmits its earlier receipt. The one
 * verdict the reservation acts on under its locks and the allowance probe
 * asks ahead of it, so a spent budget reopens only for the row the sweep
 * reaches next.
 */
const readmitsSweptRow = ({
  previous,
  current,
  row,
  targetSharedTextRuleEpoch,
}: ReadmitsSweptRowOptions) =>
  canReadmitReplayBatch(previous, targetSharedTextRuleEpoch) &&
  previous.sourceRawS3Key === row.sourceRawS3Key &&
  current !== undefined &&
  current.sourceRawS3Key === row.sourceRawS3Key &&
  current.readmissionEligible;

type SpentDayOptions = {
  source: BackgroundReplaySource;
  utcDay: string;
  currentTime: number;
  targetSharedTextRuleVersions: SharedTextRuleVersionVector;
  targetSharedTextRuleEpoch: number;
  dueEvidence: () => Promise<boolean>;
};

/**
 * Whether a day whose budget is spent still admits the reservation's next
 * work, asked with its steps in its order: work already charged today runs
 * free of the budget, anything else waits for the next day.
 */
const spentDayAdmitsReservation = async (
  tx: Transaction,
  {
    source,
    utcDay,
    currentTime,
    targetSharedTextRuleVersions,
    targetSharedTextRuleEpoch,
    dueEvidence,
  }: SpentDayOptions,
) => {
  const cursor =
    (
      await tx
        .select({ cursor: databaseBackfillStates.cursor })
        .from(databaseBackfillStates)
        .where(eq(databaseBackfillStates.name, checkpointName(source)))
        .limit(1)
    ).at(0)?.cursor ?? null;
  const pending = (
    await buildCaseLawReplayPendingBatchQuery({
      tx,
      sourceId: source.id,
      now: new Date(currentTime),
      cursor,
    })
  ).at(0);
  if (pending !== undefined) {
    const disposition = await pendingDisposition(tx, {
      source,
      row: pending,
      cursor,
      targetSharedTextRuleEpoch,
      targetSharedTextRuleVersions,
      readInput: readReplayDecisionInput,
    });
    if (disposition === "newer") {
      // The reservation stops this worker on it.
      return true;
    }
    if (disposition === "admitted") {
      return await chargedOnDay(tx, { batchId: pending.id, utcDay });
    }
  }
  if (await dueEvidence()) {
    return true;
  }
  const row = await nextSweptRow(tx, {
    source,
    cursor,
    targetSharedTextRuleVersions,
  });
  if (row === null) {
    return false;
  }
  const previous = (
    await tx
      .select()
      .from(caseLawReplayBatches)
      .where(eq(caseLawReplayBatches.id, generationBatchId(source, row)))
      .limit(1)
  ).at(0);
  if (previous === undefined) {
    return false;
  }
  if (previous.sharedTextRuleEpoch > targetSharedTextRuleEpoch) {
    // The reservation stops this worker on it.
    return true;
  }
  if (
    // A capped receipt ends, admitting no row.
    previous.readmissions >= BACKGROUND_REPLAY_LIMITS.maxRowReadmissions ||
    !(await chargedOnDay(tx, { batchId: previous.id, utcDay }))
  ) {
    return false;
  }
  return readmitsSweptRow({
    previous,
    current: await readReplayDecisionInput(
      tx,
      reservationBatch(source, previous),
      readmissionTarget(previous, targetSharedTextRuleVersions),
    ),
    row,
    targetSharedTextRuleEpoch,
  });
};

type DailyAllowanceOptions = {
  db: CaseLawRootHandle;
  source: BackgroundReplaySource;
  utcDay: string;
  currentTime: number;
  targetSharedTextRuleVersions: SharedTextRuleVersionVector;
  targetSharedTextRuleEpoch: number;
};
const hasDailyAllowance = async ({
  db,
  source,
  utcDay,
  currentTime,
  targetSharedTextRuleVersions,
  targetSharedTextRuleEpoch,
}: DailyAllowanceOptions) =>
  await withReplayTransaction(db, async (tx) => {
    const usage = await readReplayDailyUsage(tx, source.id, utcDay);
    if (usage < source.dailyBudget) {
      return true;
    }
    const dueEvidence = async () =>
      source.retainedEvidence === "enrolled" &&
      (await hasDueFailureEvidenceRetry(tx, {
        sourceId: source.id,
        now: currentTime,
        utcDay,
        versions: targetSharedTextRuleVersions,
      }));
    if (source.mode !== "dry-run") {
      // Asked in the reservation's own order: its first due pending batch,
      // then retained evidence, then the sweep's next row.
      return await spentDayAdmitsReservation(tx, {
        source,
        utcDay,
        currentTime,
        targetSharedTextRuleVersions,
        targetSharedTextRuleEpoch,
        dueEvidence,
      });
    }
    if (await dueEvidence()) {
      return true;
    }
    const recoverable = await tx
      .select({ id: caseLawReplayBatches.id })
      .from(caseLawReplayBatches)
      .innerJoin(
        caseLawReplayDailyRows,
        eq(caseLawReplayBatches.id, caseLawReplayDailyRows.batchId),
      )
      .where(
        and(
          eq(caseLawReplayBatches.sourceId, source.id),
          eq(caseLawReplayBatches.status, "completed"),
          eq(caseLawReplayBatches.failed, 1),
          or(
            isNull(caseLawReplayBatches.outcome),
            ne(
              caseLawReplayBatches.outcome,
              REPLAY_PREVIEW_FAILURE.RETRY_EXHAUSTED,
            ),
          ),
          sql`${caseLawReplayBatches.id} LIKE ${`${escapeLike(`${replayGeneration(source)}:`)}%${escapeLike(BACKGROUND_REPLAY_PREVIEW_SUFFIX)}`}`,
          or(
            isNull(caseLawReplayBatches.retryAt),
            lte(
              caseLawReplayBatches.retryAt,
              sql`${new Date(currentTime)}::timestamptz`,
            ),
          ),
          eq(caseLawReplayBatches.parserVersionTo, source.currentParserVersion),
          eq(caseLawReplayDailyRows.budgetDay, utcDay),
        ),
      )
      .limit(1);
    return recoverable.length > 0;
  });

const ROUND_ROBIN_CHECKPOINT = "case-law-replay:round-robin";
const previewCheckpointName = (
  source: Pick<BackgroundReplaySource, "id" | "currentParserVersion">,
) => `${checkpointName(source)}:dry-run`;

/** Dry-run and blocked progress is retained for the native parser generation. */
export const readSharedRuleReplayProgress = async (
  tx: Pick<Transaction, "select">,
  {
    sourceId,
    sourceKey,
  }: { sourceId: BackgroundReplaySource["id"]; sourceKey: string },
) => {
  const key = [
    ...Object.values(ADAPTER_KEYS),
    ...Object.values(IMPORT_SOURCE_KEYS),
  ].find((candidate) => candidate === sourceKey);
  if (key === undefined) {
    return panic("Replay progress requires a registered source");
  }
  const currentParserVersion = replayNativeVersion(key);
  const dryRun = (
    await tx
      .select({
        reviewed: sql<string>`count(*) FILTER (WHERE ${caseLawReplayBatches.failed} = 0)::text`,
        exhausted: sql<string>`count(*) FILTER (WHERE ${caseLawReplayBatches.outcome} = ${REPLAY_PREVIEW_FAILURE.RETRY_EXHAUSTED})::text`,
        pending: sql<string>`count(*) FILTER (WHERE ${caseLawReplayBatches.failed} = 1 AND ${caseLawReplayBatches.outcome} IS DISTINCT FROM ${REPLAY_PREVIEW_FAILURE.RETRY_EXHAUSTED})::text`,
      })
      .from(caseLawReplayBatches)
      .where(
        and(
          eq(caseLawReplayBatches.sourceId, sourceId),
          eq(caseLawReplayBatches.parserVersionTo, currentParserVersion),
          sql`right(${caseLawReplayBatches.id}, length(${BACKGROUND_REPLAY_PREVIEW_SUFFIX})) = ${BACKGROUND_REPLAY_PREVIEW_SUFFIX}`,
        ),
      )
  ).at(0);
  // A kept observation was written, not refused: counted on its own.
  const keptObservation = sql`${caseLawReplayBlocked.reason} = ${REPLAY_KEPT_OBSERVATION_REASON}`;
  const blocked = (
    await tx
      .select({
        rejected: sql<string>`count(*) FILTER (WHERE NOT (${keptObservation}))::text`,
        keptObservation: sql<string>`count(*) FILTER (WHERE ${keptObservation})::text`,
      })
      .from(caseLawReplayBlocked)
      .innerJoin(
        caseLawDecisions,
        replayBlockedRawGeneration(currentParserVersion),
      )
      .where(
        and(
          eq(caseLawReplayBlocked.sourceId, sourceId),
          eq(caseLawReplayBlocked.parserVersionTo, currentParserVersion),
          eq(caseLawReplayBlocked.outcome, REPLAY_ROW_OUTCOME.REJECTED),
          replayInputOpen(),
        ),
      )
  ).at(0);
  const cursor = (
    await tx
      .select({
        resumed: sql<boolean>`${databaseBackfillStates.cursor} IS NOT NULL`,
      })
      .from(databaseBackfillStates)
      .where(
        eq(
          databaseBackfillStates.name,
          previewCheckpointName({
            id: sourceId,
            currentParserVersion,
          }),
        ),
      )
      .limit(1)
  ).at(0);
  if (!dryRun || !blocked) {
    return panic("Replay progress aggregate did not return a row");
  }
  return {
    dryRun: { ...dryRun, hasProgress: cursor?.resumed ?? false },
    blocked: blocked.rejected,
    keptObservation: blocked.keptObservation,
  };
};

const sourceHasReplayCandidate = async (
  db: CaseLawRootHandle,
  source: BackgroundReplaySource,
  {
    now,
    probeIndexReady,
    targetSharedTextRuleVersions,
  }: {
    now: number;
    probeIndexReady: boolean;
    targetSharedTextRuleVersions: SharedTextRuleVersionVector;
  },
) =>
  await withReplayTransaction(db, async (tx) => {
    if (
      source.retainedEvidence === "enrolled" &&
      ((await hasDueFailureEvidenceRetry(tx, {
        sourceId: source.id,
        now,
        versions: targetSharedTextRuleVersions,
      })) ||
        (await hasPendingLegacyFailureEvidenceClassification(tx, source.id)))
    ) {
      return true;
    }
    if (!probeIndexReady || !isReplayCrawlerKey(source.adapterKey)) {
      return false;
    }
    const nativeOrShared = await buildBackgroundReplayProbe(tx, {
      sourceId: source.id,
      adapterKey: source.adapterKey,
      currentParserVersion: source.currentParserVersion,
      targetSharedTextRuleVersions,
      mode: source.mode,
    });
    if (nativeOrShared.length > 0) {
      return true;
    }
    return (
      sharedTextRuleEpoch(targetSharedTextRuleVersions) >
        SHARED_TEXT_RULE_BASELINE_EPOCH &&
      source.mode === "enrolled" &&
      (
        await sharedRuleMetadataRows(
          tx,
          source.id,
          targetSharedTextRuleVersions,
        )
      ).length > 0
    );
  });

const readReplaySchedulingState = async ({
  db,
  now,
  gateNames,
  sourceIds,
  includeEvidenceIndex,
  targetSharedTextRuleEpoch,
}: Pick<ReplayStoreContext, "db" | "now" | "targetSharedTextRuleEpoch"> & {
  gateNames: string[];
  sourceIds: SafeId<"caseLawSource">[];
  includeEvidenceIndex: boolean;
}) =>
  await withReplayTransaction(db, async (tx) => {
    const gateRows =
      gateNames.length === 0
        ? []
        : await tx
            .select()
            .from(databaseBackfillStates)
            .where(inArray(databaseBackfillStates.name, gateNames));
    const pendingRows =
      sourceIds.length === 0
        ? []
        : await tx
            .selectDistinct({ sourceId: caseLawReplayBatches.sourceId })
            .from(caseLawReplayBatches)
            .where(
              and(
                inArray(caseLawReplayBatches.sourceId, sourceIds),
                inArray(caseLawReplayBatches.status, [
                  "reserved",
                  "retry-exhausted",
                ]),
                or(
                  isNull(caseLawReplayBatches.retryAt),
                  lte(
                    caseLawReplayBatches.retryAt,
                    sql`${new Date(now())}::timestamptz`,
                  ),
                ),
              ),
            );
    return {
      gateStates: new Map(
        gateRows.map((row) => [row.name, decodeCheckpoint(row).batch]),
      ),
      pendingSourceIds: new Set(pendingRows.map((row) => row.sourceId)),
      // The lag probe is an index-only existence read. Until the online
      // migrator has built the replay-pending index, the same read scans the
      // source and outlasts the statement budget on every tick.
      probeIndexReady: await readOnlineIndexesReady(tx, [
        CASE_LAW_REPLAY_PENDING_INDEX,
        ...(targetSharedTextRuleEpoch > SHARED_TEXT_RULE_BASELINE_EPOCH
          ? [CASE_LAW_SHARED_TEXT_RULE_EPOCH_INDEX]
          : []),
      ]),
      evidenceIndexReady:
        includeEvidenceIndex &&
        (await readOnlineIndexesReady(tx, [
          CASE_LAW_EVIDENCE_RETRY_DUE_INDEX,
          CASE_LAW_LEGACY_REFUSAL_UNCHECKED_INDEX,
        ])),
    };
  });

const logSourceProbeFailure = (
  fields: { adapterKey: ReplaySourceKey } & ReturnType<
    typeof replayFailurePgLogFields
  >,
) => {
  logger.warn("case_law_replay.source_probe_failed", fields);
};

const chooseSource = async (
  context: ReplayStoreContext,
): Promise<BackgroundReplaySource | null> => {
  const {
    db,
    now,
    enrolment,
    onLag,
    onBudgetExhausted,
    sourceEnabled,
    gate,
    targetSharedTextRuleVersions,
    targetSharedTextRuleEpoch,
  } = context;
  if (gate && (await gate()).kind !== "normal") {
    return null;
  }
  const previous = await withReplayTransaction(
    db,
    async (tx) =>
      (
        await tx
          .select({ cursor: databaseBackfillStates.cursor })
          .from(databaseBackfillStates)
          .where(eq(databaseBackfillStates.name, ROUND_ROBIN_CHECKPOINT))
          .limit(1)
      ).at(0)?.cursor ?? null,
  );
  const keys = [
    ...Object.values(ADAPTER_KEYS),
    ...Object.values(IMPORT_SOURCE_KEYS),
  ];
  const previousKey = keys.find((key) => key === previous);
  const previousIndex =
    previousKey === undefined ? -1 : keys.indexOf(previousKey);
  const ordered = [
    ...keys.slice(previousIndex + 1),
    ...keys.slice(0, previousIndex + 1),
  ];
  const availableSources = await withReplayTransaction(
    db,
    async (tx) =>
      await tx
        .select({
          id: caseLawSources.id,
          adapterKey: caseLawSources.adapterKey,
        })
        .from(caseLawSources)
        .where(inArray(caseLawSources.adapterKey, ordered)),
  );
  const sourceByAdapter = new Map(
    availableSources.map((source) => [source.adapterKey, source]),
  );
  // The cheap per-source reads run once for every source; only the lag probe
  // and the budget check stay lazy, per candidate, in the walk below.
  const gateNames = ordered.flatMap((adapterKey) => {
    const source = sourceByAdapter.get(adapterKey);
    return source === undefined
      ? []
      : [
          checkpointName({
            id: source.id,
            currentParserVersion: replayNativeVersion(adapterKey),
          }),
        ];
  });
  const { gateStates, pendingSourceIds, probeIndexReady, evidenceIndexReady } =
    await readReplaySchedulingState({
      db,
      now,
      gateNames,
      targetSharedTextRuleEpoch,
      sourceIds: availableSources.map((source) => source.id),
      includeEvidenceIndex: Object.values(enrolment).some(
        retainedEvidenceEnabled,
      ),
    });
  if (!probeIndexReady) {
    logger.info("case_law_replay.lag_probe_index_not_ready", {
      index: CASE_LAW_REPLAY_PENDING_INDEX.name,
    });
  }
  for (const adapterKey of ordered) {
    const policy = enrolment[adapterKey];
    if (
      policy === undefined ||
      policy.mode === "off" ||
      sourceEnabled?.(adapterKey) === false
    ) {
      continue;
    }
    validateReplayEnrolment(policy);
    const canReplayEvidence =
      evidenceIndexReady && retainedEvidenceEnabled(policy);
    if (!isReplayCrawlerKey(adapterKey)) {
      if (!canReplayEvidence) {
        continue;
      }
    } else {
      const adapter = getAdapter(adapterKey);
      if (!adapter || replayCapability(adapter).type === "unsupported") {
        panic("Enrolled adapter cannot replay stored raw");
      }
    }
    // Each source is an independent failure boundary. Timeout or contention in
    // one source must not prevent the next source's bounded probe.
    const result = await Result.tryPromise(async () => {
      const source = sourceByAdapter.get(adapterKey);
      if (!source) {
        return null;
      }
      const candidate: BackgroundReplaySource = {
        id: source.id,
        adapterKey,
        currentParserVersion: replayNativeVersion(adapterKey),
        dailyBudget: policy.dailyBudget,
        mode: policy.mode,
        ...(canReplayEvidence ? { retainedEvidence: "enrolled" } : {}),
        // A bounded existence probe supplies a lower bound, not a corpus census.
        rowsBehind: 1,
      };
      const state = gateStates.get(checkpointName(candidate)) ?? {
        ...initialBatchState(),
        size: 1,
      };
      if (state.holdUntil !== null && state.holdUntil > now()) {
        context.onHeld?.(candidate, state);
        return null;
      }
      if (
        !pendingSourceIds.has(source.id) &&
        // db-await-in-loop: Only probe lag after this source has no pending receipt, before advancing to the next source in round-robin order.
        !(await sourceHasReplayCandidate(db, candidate, {
          now: now(),
          probeIndexReady,
          targetSharedTextRuleVersions,
        }))
      ) {
        return null;
      }
      onLag?.(candidate);
      if (
        // db-await-in-loop: Check allowance only for a lagging candidate, stopping the ordered source walk immediately when one is eligible.
        !(await hasDailyAllowance({
          db,
          source: candidate,
          utcDay: new Date(now()).toISOString().slice(0, 10),
          currentTime: now(),
          targetSharedTextRuleVersions,
          targetSharedTextRuleEpoch,
        }))
      ) {
        onBudgetExhausted?.(candidate);
        return null;
      }
      return candidate;
    });
    if (result.isErr()) {
      logSourceProbeFailure({
        adapterKey,
        ...replayFailurePgLogFields(result.error),
      });
      continue;
    }
    const selected = result.value;
    if (selected === null) {
      continue;
    }
    // persists fairness across independent scheduled ticks
    await withReplayTransaction(db, async (tx) => {
      await tx
        .insert(databaseBackfillStates)
        .values({
          name: ROUND_ROBIN_CHECKPOINT,
          cursor: adapterKey,
          batch: initialBatchState(),
        })
        .onConflictDoUpdate({
          target: databaseBackfillStates.name,
          set: { cursor: adapterKey, updatedAt: new Date(now()) },
        });
      await recordReplayMaintenanceAuditEvent(tx, {
        sourceId: selected.id,
        action: "source-scheduled",
        resourceId: selected.id,
        details: {},
        createdAt: new Date(now()),
      });
    });
    return selected;
  }
  return null;
};
type SelectNextOptions = {
  source: BackgroundReplaySource;
  after: BackgroundReplayBatch["decisionId"] | null;
  targetSharedTextRuleVersions: SharedTextRuleVersionVector;
};

const selectNext = async (
  tx: Transaction,
  { source, after, targetSharedTextRuleVersions }: SelectNextOptions,
) => {
  if (!isReplayCrawlerKey(source.adapterKey)) {
    return null;
  }
  const scopedDb = async <T>(work: (tx: Transaction) => Promise<T>) =>
    await work(tx);
  const selection = {
    type: "background",
    adapterKey: source.adapterKey,
    currentParserVersion: source.currentParserVersion,
    targetSharedTextRuleVersions,
    mode: source.mode,
  } as const;
  const until = await selectScopeEnd({
    scopedDb,
    sourceId: source.id,
    scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
    selection,
  });
  if (until === null) {
    return null;
  }
  // The reservation needs the row's place in the walk, not what it holds:
  // the page's identifier read is the reading's, which runs after it.
  const [row] = await buildReplayPageQuery(tx, {
    sourceId: source.id,
    scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
    selection,
    after,
    until,
    limit: 1,
  });
  const sourceRawS3Key = row?.sourceRawS3Key ?? null;
  return row === undefined || sourceRawS3Key === null
    ? null
    : { ...row, sourceRawS3Key };
};

/** The decision the sweep's cursor names, while it still exists. */
const cursorDecisionId = async (tx: Transaction, cursor: string | null) =>
  cursor === null
    ? null
    : ((
        await tx
          .select({ id: caseLawDecisions.id })
          .from(caseLawDecisions)
          // Cursor strings originate from branded database IDs, never
          // external input.
          .where(eq(caseLawDecisions.id, sql`${cursor}::uuid`))
          .limit(1)
      ).at(0)?.id ?? null);

type NextSweptRowOptions = Omit<SelectNextOptions, "after"> & {
  cursor: string | null;
};

/** The row the sweep reserves next: past its cursor, wrapping to the first. */
const nextSweptRow = async (
  tx: Transaction,
  { source, cursor, targetSharedTextRuleVersions }: NextSweptRowOptions,
) => {
  const selection = { source, targetSharedTextRuleVersions };
  const row = await selectNext(tx, {
    ...selection,
    after: await cursorDecisionId(tx, cursor),
  });
  if (row === null && cursor !== null) {
    return await selectNext(tx, { ...selection, after: null });
  }
  return row;
};

type ExhaustUnreportedPreviewOptions = {
  source: BackgroundReplaySource;
  receipt: typeof caseLawReplayBatches.$inferSelect;
  completedAt: Date;
};

/**
 * Closes a preview whose attempts are all spent, the last without a report.
 * Its receipt names the decision as failed, never as reviewed, and the cursor
 * moves past it so later rows are still inspected.
 */
const exhaustUnreportedPreview = async (
  tx: Transaction,
  { source, receipt, completedAt }: ExhaustUnreportedPreviewOptions,
) => {
  const { id, attempts, firstDecisionId } = receipt;
  const failureCode = receipt.failureCode ?? "unexpected";
  const exhaustion = replayWrite(caseLawReplayBatches, {
    failureCode,
    outcome: REPLAY_PREVIEW_FAILURE.RETRY_EXHAUSTED,
    retryAt: null,
    completedAt,
  });
  const closed = await tx
    .update(caseLawReplayBatches)
    .set(exhaustion.set)
    .where(and(eq(caseLawReplayBatches.id, id), exhaustion.setWhere))
    .returning({ id: caseLawReplayBatches.id });
  if (closed.length === 0) {
    panic("The locked preview receipt disappeared before it was closed");
  }
  await recordReplayMaintenanceAuditEvent(tx, {
    sourceId: source.id,
    action: "receipt-failed",
    resourceId: id,
    details: { mode: "dry-run", attempts, failureCode },
    createdAt: completedAt,
  });
  await advancePreviewCursor(tx, {
    batch: { source, decisionId: firstDecisionId },
    completedAt,
    kind: "retry-exhausted",
  });
  logger.warn("case_law_replay.preview_retry_exhausted", {
    batchId: id,
    attempts,
    failureCode,
  });
};

type PreviewBatchOptions = {
  source: BackgroundReplaySource;
  after: BackgroundReplayBatch["decisionId"] | null;
};

const previewBatch = async (
  {
    db,
    now,
    targetSharedTextRuleEpoch,
    targetSharedTextRuleVersions,
  }: ReplayStoreContext,
  { source, after }: PreviewBatchOptions,
): Promise<BackgroundReplayPreview> =>
  await withReplayTransaction(db, async (tx) => {
    await lockCheckpoint(tx, source);
    // A reset or another preview may have taken the lane since our last
    // row. Only the locked checkpoint can say where to resume.
    const persisted =
      (
        await tx
          .select({ cursor: databaseBackfillStates.cursor })
          .from(databaseBackfillStates)
          .where(eq(databaseBackfillStates.name, previewCheckpointName(source)))
          .limit(1)
      ).at(0)?.cursor ?? null;
    const cursorRow = await cursorDecisionId(tx, persisted);
    const selection = { source, targetSharedTextRuleVersions };
    let row = await selectNext(tx, { ...selection, after: cursorRow });
    if (!row && after === null && cursorRow !== null) {
      row = await selectNext(tx, { ...selection, after: null });
    }
    if (row === null) {
      return { type: "empty" };
    }
    const utcDay = new Date(now()).toISOString().slice(0, 10);
    await lockCaseLawReplayDailyBudget(tx, { sourceId: source.id, utcDay });
    const id = `${generationBatchId(source, row)}${BACKGROUND_REPLAY_PREVIEW_SUFFIX}`;
    const receipt = (
      await tx
        .select()
        .from(caseLawReplayBatches)
        .where(eq(caseLawReplayBatches.id, id))
        .for("update")
        .limit(1)
    ).at(0);
    if (
      receipt !== undefined &&
      receipt.sharedTextRuleEpoch > targetSharedTextRuleEpoch
    ) {
      return { type: "waiting" };
    }
    if (receipt?.retryAt && receipt.retryAt.getTime() > now()) {
      return { type: "waiting" };
    }
    if (receipt?.failed === 0 && receipt.budgetDay === utcDay) {
      // Wrapping or resetting the cursor cannot repeat successful inspection
      // on an already charged row during the same UTC day.
      return { type: "empty" };
    }
    // Admission spends the attempt, so an inspection that never reported back
    // counts too. Reported row failures are closed where they are recorded.
    if (
      receipt?.failed === 1 &&
      receipt.attempts >= BACKGROUND_REPLAY_LIMITS.maxRowAttempts
    ) {
      await exhaustUnreportedPreview(tx, {
        source,
        receipt,
        completedAt: new Date(now()),
      });
      return { type: "preview-exhausted", decisionId: row.id };
    }
    const attempts = receipt?.failed === 1 ? receipt.attempts + 1 : 1;
    const retryDelay = backoffDelay(attempts - 1, {
      baseMs: BACKGROUND_REPLAY_LIMITS.rowRetryBaseMs,
      maxMs: BACKGROUND_REPLAY_LIMITS.rowRetryMaxMs,
    });
    const usage = await readReplayDailyUsage(tx, source.id, utcDay);
    const charged =
      (
        await tx
          .select({ id: caseLawReplayDailyRows.batchId })
          .from(caseLawReplayDailyRows)
          .where(
            and(
              eq(caseLawReplayDailyRows.batchId, id),
              eq(caseLawReplayDailyRows.budgetDay, utcDay),
            ),
          )
          .limit(1)
      ).length > 0;
    if (!charged && usage >= source.dailyBudget) {
      return { type: "budget-exhausted" };
    }
    // Preview bookkeeping has a separate identity and stays terminal in the
    // apply receipt lifecycle, including for workers deployed before this code.
    // Its attempt/retry fields recover failed or interrupted inspections.
    await tx
      .insert(caseLawReplayBatches)
      .values({
        id,
        sourceId: source.id,
        firstDecisionId: row.id,
        lastDecisionId: row.id,
        parserVersionFrom: row.parserVersion,
        parserVersionTo: source.currentParserVersion,
        sharedTextRuleEpoch: targetSharedTextRuleEpoch,
        sourceRawS3Key: row.sourceRawS3Key,
        budgetDay: utcDay,
        status: "completed",
        attempted: 1,
        failed: 1,
        attempts,
        retryAt: new Date(now() + retryDelay),
        failureCode: "tick-cancelled",
        failureMessageClass: "cancelled",
        gateVerdict: { kind: "normal", signals: [] },
        completedAt: new Date(now()),
      })
      .onConflictDoUpdate({
        target: caseLawReplayBatches.id,
        set: {
          sharedTextRuleEpoch: targetSharedTextRuleEpoch,
          budgetDay: utcDay,
          failed: 1,
          attempts,
          retryAt: new Date(now() + retryDelay),
          failureCode: "tick-cancelled",
          failureMessageClass: "cancelled",
          outcome: null,
          completedAt: new Date(now()),
        },
      });
    if (!(await admitDailyRow(tx, { source, batchId: id, utcDay }))) {
      return panic("Preview budget changed under checkpoint lock");
    }
    await recordReplayMaintenanceAuditEvent(tx, {
      sourceId: source.id,
      action: "receipt-reserved",
      resourceId: id,
      details: { mode: "dry-run", attempts },
      createdAt: new Date(now()),
    });
    return {
      type: "reserved",
      batch: {
        id,
        source,
        decisionId: row.id,
        parserVersionFrom: row.parserVersion,
        targetParserVersion: source.currentParserVersion,
        targetSharedTextRuleEpoch,
        sourceRawS3Key: row.sourceRawS3Key,
        claimReadmission: receipt?.readmissions ?? 0,
      },
    };
  });
type AdmitDailyRowOptions = {
  source: BackgroundReplaySource;
  batchId: string;
  utcDay: string;
};

const admitDailyRow = async (
  tx: Transaction,
  { source, batchId, utcDay }: AdmitDailyRowOptions,
) => {
  if (await chargedOnDay(tx, { batchId, utcDay })) {
    return true;
  }
  const usage = await readReplayDailyUsage(tx, source.id, utcDay);
  if (usage >= source.dailyBudget) {
    return false;
  }
  // accounts for one maintenance row per UTC day, including recovery
  await tx
    .insert(caseLawReplayDailyRows)
    .values({ batchId, sourceId: source.id, budgetDay: utcDay })
    .onConflictDoNothing();
  await recordReplayMaintenanceAuditEvent(tx, {
    sourceId: source.id,
    action: "daily-row-charged",
    resourceId: batchId,
    details: {},
  });
  return true;
};
type PendingInTransactionOptions = {
  source: BackgroundReplaySource;
  utcDay: string;
  now: number;
  cursor: string | null;
  targetSharedTextRuleEpoch: number;
  targetSharedTextRuleVersions: SharedTextRuleVersionVector;
};

const pendingInTransaction = async (
  tx: Transaction,
  {
    source,
    utcDay,
    now,
    cursor,
    targetSharedTextRuleEpoch,
    targetSharedTextRuleVersions,
  }: PendingInTransactionOptions,
) => {
  const row = await lockCaseLawReplayPendingBatch({
    tx,
    sourceId: source.id,
    now: new Date(now),
    cursor,
  });
  if (!row) {
    return { type: "empty" } as const;
  }
  const disposition = await pendingDisposition(tx, {
    source,
    row,
    cursor,
    targetSharedTextRuleEpoch,
    targetSharedTextRuleVersions,
    readInput: lockReplayDecisionInput,
  });
  if (disposition === "deferred") {
    return { type: "empty" } as const;
  }
  if (disposition === "newer") {
    panic(
      "Pending replay targets a newer parser identity; this worker must stop",
    );
  }
  if (disposition === "superseded") {
    // Unknown or replaced inputs cannot borrow the current input's completion.
    await tx
      .update(caseLawReplayBatches)
      .set({ status: "superseded", completedAt: sql`now()` })
      .where(eq(caseLawReplayBatches.id, row.id));
    await recordReplayMaintenanceAuditEvent(tx, {
      sourceId: source.id,
      action: "receipt-superseded",
      resourceId: row.id,
      details: { parserVersion: row.parserVersionTo },
      createdAt: new Date(now),
    });
    return { type: "empty" } as const;
  }
  if (!(await admitDailyRow(tx, { source, batchId: row.id, utcDay }))) {
    return { type: "budget-exhausted" } as const;
  }
  let reserved = row;
  if (row.status === "retry-exhausted") {
    // The checkpoint lock serializes readmission and daily budget admission.
    const updated = (
      await tx
        .update(caseLawReplayBatches)
        .set({
          status: "reserved",
          sharedTextRuleEpoch: targetSharedTextRuleEpoch,
          readmissions: row.readmissions + 1,
          attempts: 0,
          systemicFailures: 0,
          systemicProgress: 0,
          attemptState: "idle",
          failed: 0,
          retryAt: null,
          completedAt: null,
        })
        .where(eq(caseLawReplayBatches.id, row.id))
        .returning()
    ).at(0);
    if (updated === undefined) {
      panic("The locked replay reservation disappeared during readmission");
    }
    reserved = updated;
    await recordReplayMaintenanceAuditEvent(tx, {
      sourceId: source.id,
      action: "receipt-reserved",
      resourceId: row.id,
      details: {
        readmissions: row.readmissions + 1,
        failureCode:
          row.failureCode ?? panic("Exhausted replay has no failure code"),
      },
      createdAt: new Date(now),
    });
  } else if (row.sharedTextRuleEpoch < targetSharedTextRuleEpoch) {
    // Keep this raw object's attempts and charges, and fence the older worker.
    const epochWrite = replayWrite(caseLawReplayBatches, {
      sharedTextRuleEpoch: targetSharedTextRuleEpoch,
    });
    const updated = (
      await tx
        .update(caseLawReplayBatches)
        .set(epochWrite.set)
        .where(and(eq(caseLawReplayBatches.id, row.id), epochWrite.setWhere))
        .returning()
    ).at(0);
    if (updated === undefined) {
      panic("The locked replay reservation disappeared during epoch advance");
    }
    reserved = updated;
    await recordReplayMaintenanceAuditEvent(tx, {
      sourceId: source.id,
      action: "receipt-reserved",
      resourceId: row.id,
      details: { parserVersion: row.parserVersionTo, attempts: row.attempts },
      createdAt: new Date(now),
    });
  }
  return {
    type: "reserved",
    batch: reservationBatch(source, reserved),
  } as const;
};
const lockCheckpoint = async (
  tx: Transaction,
  source: BackgroundReplaySource,
) => {
  const name = checkpointName(source);
  // initializes owner-only maintenance checkpoint
  const initialized = await tx
    .insert(databaseBackfillStates)
    .values({ name, batch: { ...initialBatchState(), size: 1 } })
    .onConflictDoNothing()
    .returning({ name: databaseBackfillStates.name });
  if (initialized.length > 0) {
    await recordReplayMaintenanceAuditEvent(tx, {
      sourceId: source.id,
      action: "checkpoint-created",
      resourceId: name,
      details: {},
    });
  }
  const state = (
    await tx
      .select()
      .from(databaseBackfillStates)
      .where(eq(databaseBackfillStates.name, name))
      .for("update")
      .limit(1)
  ).at(0);
  if (state === undefined) {
    panic("Replay checkpoint was not created");
  }
  return { ...state, batch: decodeCheckpoint(state).batch };
};
type PendingBatchOptions = {
  source: BackgroundReplaySource;
  utcDay: string;
};

const reserveRetainedEvidence = async (
  tx: Transaction,
  {
    source,
    utcDay,
    now,
    budgetAvailable,
    versions,
  }: PendingBatchOptions & {
    now: number;
    budgetAvailable: boolean;
    versions: SharedTextRuleVersionVector;
  },
  phase: "any" | "reserved",
): Promise<BackgroundReplayReservation> => {
  if (source.retainedEvidence !== "enrolled") {
    return { type: "empty" };
  }
  if (phase === "any" && budgetAvailable) {
    const legacy = await backfillLegacyFailureEvidenceRefusals(tx, {
      sourceId: source.id,
      now,
    });
    if (legacy.checked !== 0) {
      return { type: "advanced-rule-metadata" };
    }
  }
  const reserved = await reserveFailureEvidenceRetry(tx, {
    sourceId: source.id,
    utcDay,
    now,
    budgetAvailable,
    versions,
    phase,
  });
  switch (reserved.type) {
    case "reserved":
      return { type: "reserved-evidence", reservation: reserved.reservation };
    case "budget-exhausted":
    case "empty":
      return reserved;
    default:
      reserved satisfies never;
      return panic("Unhandled retained evidence admission");
  }
};

const pendingBatch = async (
  {
    db,
    now,
    targetSharedTextRuleEpoch,
    targetSharedTextRuleVersions,
  }: ReplayStoreContext,
  { source, utcDay }: PendingBatchOptions,
) =>
  await withReplayTransaction(db, async (tx) => {
    const state = await lockCheckpoint(tx, source);
    await lockCaseLawReplayDailyBudget(tx, { sourceId: source.id, utcDay });
    const pending = await pendingInTransaction(tx, {
      source,
      utcDay,
      now: now(),
      cursor: state.cursor,
      targetSharedTextRuleEpoch,
      targetSharedTextRuleVersions,
    });
    if (pending.type !== "empty" || source.retainedEvidence !== "enrolled") {
      return pending;
    }
    const usage = await readReplayDailyUsage(tx, source.id, utcDay);
    const resumed = await reserveRetainedEvidence(
      tx,
      {
        source,
        utcDay,
        now: now(),
        budgetAvailable: usage < source.dailyBudget,
        versions: targetSharedTextRuleVersions,
      },
      "reserved",
    );
    return resumed.type === "budget-exhausted"
      ? ({ type: "empty" } as const)
      : resumed;
  });
const loadGateState = async (
  { db }: ReplayStoreContext,
  source: BackgroundReplaySource,
): Promise<BatchState> =>
  await withReplayTransaction(db, async (tx) => {
    const row = (
      await tx
        .select()
        .from(databaseBackfillStates)
        .where(eq(databaseBackfillStates.name, checkpointName(source)))
        .limit(1)
    ).at(0);
    return row === undefined
      ? { ...initialBatchState(), size: 1 }
      : decodeCheckpoint(row).batch;
  });
type SaveGateStateOptions = {
  source: BackgroundReplaySource | null;
  batch: BatchState;
};

const saveGateState = async (
  { db, now }: ReplayStoreContext,
  { source, batch }: SaveGateStateOptions,
) =>
  await withReplayTransaction(db, async (tx) => {
    const name =
      source === null ? PREFLIGHT_CHECKPOINT : checkpointName(source);
    // maintenance pacing state has no tenant or document mutation
    await tx
      .insert(databaseBackfillStates)
      .values({ name, batch })
      .onConflictDoUpdate({
        target: databaseBackfillStates.name,
        set: { batch, updatedAt: new Date(now()) },
      });
    await recordReplayMaintenanceAuditEvent(tx, {
      sourceId: source?.id,
      action: "gate-state-saved",
      resourceId: name,
      details: {},
      createdAt: new Date(now()),
    });
  });
type ReserveBatchOptions = PendingBatchOptions & { verdict: Verdict };

type ReadmitReplayBatchOptions = {
  source: BackgroundReplaySource;
  previous: typeof caseLawReplayBatches.$inferSelect;
  utcDay: string;
  now: () => number;
  targetSharedTextRuleEpoch: number;
};

// The caller retains checkpoint, reservation and input locks through readmission.
const readmitReplayBatch = async (
  tx: Transaction,
  {
    source,
    previous,
    utcDay,
    now,
    targetSharedTextRuleEpoch,
  }: ReadmitReplayBatchOptions,
) => {
  const id = previous.id;
  if (previous.readmissions >= BACKGROUND_REPLAY_LIMITS.maxRowReadmissions) {
    const transition = await transitionLifecycle({
      tx,
      spec: TRANSITIONS.caseLawReplayBatches,
      id,
      moves: {
        status: {
          from: ["completed", "superseded", "blocked"],
          to: "retry-terminal",
        },
        attemptState: { from: [previous.attemptState], to: "idle" },
      },
      set: {
        outcome: REPLAY_ROW_OUTCOME.RETRYABLE,
        applied: 0,
        blocked: 0,
        failed: 1,
        failureCode: "writer-retryable",
        failureMessageClass: replayFailure("writer-retryable").messageClass,
        retryAt: null,
        completedAt: new Date(now()),
      },
      recordTransitionAuditEvent: async (auditTx) =>
        await recordReplayMaintenanceAuditEvent(auditTx, {
          sourceId: source.id,
          action: "receipt-failed",
          resourceId: id,
          details: {
            status: "retry-terminal",
            readmissions: previous.readmissions,
          },
          createdAt: new Date(now()),
        }),
    });
    switch (transition.type) {
      case "transitioned":
        break;
      case "stale":
        return panic(
          "The locked replay reservation changed before terminal readmission",
        );
      default:
        transition satisfies never;
        return panic("Unhandled replay batch transition");
    }
    return { type: "empty" } as const;
  }
  if (!(await admitDailyRow(tx, { source, batchId: id, utcDay }))) {
    return { type: "budget-exhausted" } as const;
  }
  const readmissions = previous.readmissions + 1;
  const transition = await transitionLifecycle({
    tx,
    spec: TRANSITIONS.caseLawReplayBatches,
    id,
    moves: {
      status: { from: ["completed", "superseded", "blocked"], to: "reserved" },
      attemptState: { from: [previous.attemptState], to: "idle" },
    },
    set: {
      outcome: null,
      sharedTextRuleEpoch: targetSharedTextRuleEpoch,
      readmissions,
      attempts: 0,
      systemicFailures: 0,
      systemicProgress: 0,
      applied: 0,
      blocked: 0,
      failed: 0,
      retryAt: null,
      completedAt: null,
    },
    recordTransitionAuditEvent: async (auditTx) =>
      await recordReplayMaintenanceAuditEvent(auditTx, {
        sourceId: source.id,
        action: "receipt-reserved",
        resourceId: id,
        details: { readmissions },
        createdAt: new Date(now()),
      }),
  });
  switch (transition.type) {
    case "transitioned":
      break;
    case "stale":
      return panic("The locked replay reservation changed before readmission");
    default:
      transition satisfies never;
      return panic("Unhandled replay batch transition");
  }
  return {
    type: "reserved",
    batch: {
      ...reservationBatch(source, previous),
      claimReadmission: readmissions,
      targetSharedTextRuleEpoch,
    },
  } as const;
};

const sharedRuleMetadataRows = (
  tx: Pick<Transaction, "select">,
  sourceId: BackgroundReplaySource["id"],
  target: SharedTextRuleVersionVector,
) =>
  tx
    .select({
      id: caseLawDecisions.id,
      parserVersion: caseLawDecisions.parserVersion,
      sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
    })
    .from(caseLawDecisions)
    .where(
      and(
        eq(caseLawDecisions.sourceId, sourceId),
        sharedRuleMetadataAdmissible(target),
      ),
    )
    .orderBy(
      asc(
        storedDecisionSharedTextRuleEpoch(caseLawDecisions.sharedTextRuleEpoch),
      ),
      asc(caseLawDecisions.id),
    )
    .limit(1);

const advanceSharedRuleMetadata = async (
  tx: Transaction,
  {
    source,
    utcDay,
    verdict,
    now,
    target,
    budgetAvailable,
  }: ReserveBatchOptions & {
    now: number;
    target: SharedTextRuleVersionVector;
    budgetAvailable: boolean;
  },
): Promise<BackgroundReplayReservation> => {
  const row = (await sharedRuleMetadataRows(tx, source.id, target)).at(0);
  if (!row) {
    return { type: "empty" };
  }
  if (!budgetAvailable) {
    return { type: "budget-exhausted" };
  }
  await lockCaseLawDecisionRows({ tx, decisionIds: [row.id] });
  const id = `${replayGeneration(source)}:${row.id}:rule-metadata`;
  const completedAt = new Date(now);
  const advanced = await advanceStoredSharedTextRuleMetadata(tx, {
    decisionId: row.id,
    sourceId: source.id,
    receiptId: id,
    completedAt,
    target,
  });
  const updated = advanced.at(0);
  if (!updated) {
    return { type: "empty" };
  }
  const receipt = {
    parserVersionFrom: updated.parserVersion,
    sharedTextRuleEpoch: sharedTextRuleEpoch(target),
    sourceRawS3Key: updated.sourceRawS3Key,
    budgetDay: utcDay,
    gateVerdict: verdict,
    completedAt,
  };
  const receiptWrite = replayWrite(caseLawReplayBatches, {
    parserVersionFrom: receipt.parserVersionFrom,
    sharedTextRuleEpoch: receipt.sharedTextRuleEpoch,
    sourceRawS3Key: receipt.sourceRawS3Key,
    budgetDay: receipt.budgetDay,
    gateVerdict: receipt.gateVerdict,
    completedAt: receipt.completedAt,
  });
  await tx
    .insert(caseLawReplayBatches)
    .values({
      ...receipt,
      id,
      sourceId: source.id,
      firstDecisionId: row.id,
      lastDecisionId: row.id,
      parserVersionTo: source.currentParserVersion,
      status: "completed",
      attempted: 1,
      outcome: REPLAY_ROW_OUTCOME.UNCHANGED,
    })
    .onConflictDoUpdate({
      target: caseLawReplayBatches.id,
      set: receiptWrite.set,
      setWhere: receiptWrite.setWhere,
    });
  if (!(await admitDailyRow(tx, { source, batchId: id, utcDay }))) {
    return panic(
      "Shared-rule metadata work exceeded its granted replay budget",
    );
  }
  await recordVerifiedProgress(tx, { sourceId: source.id, completedAt });
  return { type: "advanced-rule-metadata" };
};

const reserveBatch = async (
  {
    db,
    now,
    targetSharedTextRuleEpoch,
    targetSharedTextRuleVersions,
  }: ReplayStoreContext,
  { source, utcDay, verdict }: ReserveBatchOptions,
) =>
  await withReplayTransaction(db, async (tx) => {
    const state = await lockCheckpoint(tx, source);
    await lockCaseLawReplayDailyBudget(tx, { sourceId: source.id, utcDay });
    const pending = await pendingInTransaction(tx, {
      source,
      utcDay,
      now: now(),
      cursor: state.cursor,
      targetSharedTextRuleEpoch,
      targetSharedTextRuleVersions,
    });
    if (pending.type !== "empty") {
      return pending;
    }
    const usage = await readReplayDailyUsage(tx, source.id, utcDay);
    const evidence = await reserveRetainedEvidence(
      tx,
      {
        source,
        utcDay,
        now: now(),
        budgetAvailable: usage < source.dailyBudget,
        versions: targetSharedTextRuleVersions,
      },
      "any",
    );
    if (
      !isReplayCrawlerKey(source.adapterKey) ||
      (evidence.type !== "empty" && evidence.type !== "budget-exhausted")
    ) {
      return evidence;
    }
    const row = await nextSweptRow(tx, {
      source,
      cursor: state.cursor,
      targetSharedTextRuleVersions,
    });
    if (!row) {
      if (targetSharedTextRuleEpoch === SHARED_TEXT_RULE_BASELINE_EPOCH) {
        return { type: "empty" } as const;
      }
      return await advanceSharedRuleMetadata(tx, {
        source,
        utcDay,
        verdict,
        now: now(),
        target: targetSharedTextRuleVersions,
        budgetAvailable: usage < source.dailyBudget,
      });
    }
    const id = generationBatchId(source, row);
    const previous = await lockCaseLawReplayBatch({
      tx,
      id,
      predicate: undefined,
    });
    if (previous !== undefined) {
      if (previous.sharedTextRuleEpoch > targetSharedTextRuleEpoch) {
        return panic(
          "Replay reservation targets a newer shared text rule epoch",
        );
      }
      const batch = reservationBatch(source, previous);
      const current = await lockReplayDecisionInput(
        tx,
        batch,
        readmissionTarget(previous, targetSharedTextRuleVersions),
      );
      if (
        !readmitsSweptRow({
          previous,
          current,
          row,
          targetSharedTextRuleEpoch,
        })
      ) {
        return { type: "empty" } as const;
      }
      return await readmitReplayBatch(tx, {
        source,
        previous,
        utcDay,
        now,
        targetSharedTextRuleEpoch,
      });
    }
    if (usage >= source.dailyBudget) {
      return { type: "budget-exhausted" } as const;
    }
    // deterministic maintenance reservation and daily budget charge
    const reserved = (
      await tx
        .insert(caseLawReplayBatches)
        .values({
          id,
          sourceId: source.id,
          firstDecisionId: row.id,
          lastDecisionId: row.id,
          parserVersionFrom: row.parserVersion,
          parserVersionTo: source.currentParserVersion,
          sharedTextRuleEpoch: targetSharedTextRuleEpoch,
          sourceRawS3Key: row.sourceRawS3Key,
          budgetDay: utcDay,
          status: "reserved",
          attempted: 1,
          gateVerdict: verdict,
        })
        .onConflictDoNothing()
        .returning()
    ).at(0);
    if (!reserved) {
      logger.warn("case_law_replay.reservation_contended", {
        adapterKey: source.adapterKey,
      });
      return { type: "empty" } as const;
    }
    const current = await lockReplayDecisionInput(
      tx,
      reservationBatch(source, reserved),
    );
    if (
      current === undefined ||
      current.closed ||
      current.sourceRawS3Key !== reserved.sourceRawS3Key
    ) {
      await tx
        .update(caseLawReplayBatches)
        .set({
          status: "superseded",
          completedAt: new Date(now()),
        })
        .where(eq(caseLawReplayBatches.id, id));
      await recordReplayMaintenanceAuditEvent(tx, {
        sourceId: source.id,
        action: "receipt-superseded",
        resourceId: id,
        details: { parserVersion: source.currentParserVersion },
        createdAt: new Date(now()),
      });
      return { type: "empty" } as const;
    }
    await recordReplayMaintenanceAuditEvent(tx, {
      sourceId: source.id,
      action: "receipt-reserved",
      resourceId: id,
      details: { parserVersion: source.currentParserVersion },
      createdAt: new Date(now()),
    });
    if (!(await admitDailyRow(tx, { source, batchId: id, utcDay }))) {
      return panic("Replay budget changed under checkpoint lock");
    }
    return {
      type: "reserved",
      batch: reservationBatch(source, reserved),
    } as const;
  });
type ExhaustedRetryStateOptions = { readmissions: number; now: number };

const exhaustedRetryState = ({
  readmissions,
  now,
}: ExhaustedRetryStateOptions) =>
  readmissions >= BACKGROUND_REPLAY_LIMITS.maxRowReadmissions
    ? ({
        status: "retry-terminal",
        retryAt: null,
        completedAt: new Date(now),
      } as const)
    : ({
        status: "retry-exhausted",
        retryAt: new Date(now + BACKGROUND_REPLAY_LIMITS.rowReadmissionDelayMs),
        completedAt: null,
      } as const);

const pickUpBatch = async (
  { db, now }: ReplayStoreContext,
  batch: BackgroundReplayBatch,
): Promise<"ready" | "retry-exhausted" | "retry-terminal" | "waiting"> =>
  await withReplayTransaction(db, async (tx) => {
    await lockCheckpoint(tx, batch.source);
    const receipt = await lockCaseLawReplayBatch({
      tx,
      id: batch.id,
      predicate: replayReservationPredicate(batch),
    });
    if (receipt === undefined) {
      return "waiting";
    }
    if (
      receipt.status !== "reserved" ||
      (receipt.retryAt !== null && receipt.retryAt.getTime() > now())
    ) {
      return "waiting";
    }
    if (receipt.attempts >= BACKGROUND_REPLAY_LIMITS.maxRowAttempts) {
      const decision = await lockReplayDecisionInput(tx, batch);
      // Only this reservation's completely parsed input can recover a write.
      if (
        decision?.closed === false &&
        batch.sourceRawS3Key !== null &&
        decision.sourceRawS3Key === batch.sourceRawS3Key &&
        decision.parsedInputCurrent &&
        decision.corpusMirrorStatus === CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED
      ) {
        return "ready";
      }
      const retryState = exhaustedRetryState({
        readmissions: receipt.readmissions,
        now: now(),
      });
      const failureCode = receipt.failureCode ?? "unexpected";
      await tx
        .update(caseLawReplayBatches)
        .set({
          ...retryState,
          attemptState: "idle",
          failureCode,
          failed: 1,
        })
        .where(replayReservationPredicate(batch));

      const { status } = retryState;
      await recordReplayMaintenanceAuditEvent(tx, {
        sourceId: batch.source.id,
        action: "receipt-failed",
        resourceId: batch.id,
        details: {
          status,
          readmissions: receipt.readmissions,
          failureCode,
        },
        createdAt: new Date(now()),
      });
      logger.warn("case_law_replay.retry_exhausted", {
        batchId: batch.id,
        status,
        readmissions: receipt.readmissions,
        failureCode,
      });
      return status;
    }
    const attempts = receipt.attempts + 1;
    const delay = backoffDelay(attempts - 1, {
      baseMs: BACKGROUND_REPLAY_LIMITS.rowRetryBaseMs,
      maxMs: BACKGROUND_REPLAY_LIMITS.rowRetryMaxMs,
    });
    await tx
      .update(caseLawReplayBatches)
      .set({
        attempts,
        attemptState: "picked-up",
        retryAt: new Date(now() + delay),
      })
      .where(replayReservationPredicate(batch));
    return "ready";
  });

type CompleteBatchOptions = {
  batch: BackgroundReplayBatch;
  report: ReplayRowReport;
  durationMs: number;
  verdict: Verdict;
  healthyEvidence?: "adjacent-row" | "none";
};

type ReplayBlockedReceipt = typeof caseLawReplayBlocked.$inferInsert;

/** Writes the generation-specific terminal receipt inside its caller's transaction. */
const recordReplayBlockedReceipt = async (
  tx: Pick<Transaction, "insert">,
  receipt: ReplayBlockedReceipt,
) => {
  if (receipt.sourceRawS3Key === null || receipt.sourceRawS3Key === undefined) {
    return;
  }
  const write = replayWrite(caseLawReplayBlocked, {
    sourceRawS3Key: receipt.sourceRawS3Key,
    parserVersionFrom: receipt.parserVersionFrom,
    sharedTextRuleEpoch: receipt.sharedTextRuleEpoch,
    outcome: receipt.outcome,
    reason: receipt.reason,
    detail: receipt.detail,
  });
  await tx
    .insert(caseLawReplayBlocked)
    .values(receipt)
    .onConflictDoUpdate({
      target: [
        caseLawReplayBlocked.decisionId,
        caseLawReplayBlocked.parserVersionTo,
      ],
      set: write.set,
      setWhere:
        and(
          write.setWhere,
          lte(
            caseLawReplayBlocked.sharedTextRuleEpoch,
            receipt.sharedTextRuleEpoch ?? SHARED_TEXT_RULE_BASELINE_EPOCH,
          ),
        ) ?? panic("A blocked replay receipt requires its epoch fence"),
    });
};

type VerifiedProgressOptions = {
  sourceId: BackgroundReplaySource["id"];
  completedAt: Date;
};
const recordVerifiedProgress = async (
  tx: Transaction,
  { sourceId, completedAt }: VerifiedProgressOptions,
) => {
  // source progress and the verified receipt commit atomically
  await tx
    .insert(caseLawReplaySourceProgress)
    .values({
      sourceId,
      ticksWithoutProgress: 0,
      lastCompletedAt: completedAt,
      completedRows: 1,
    })
    .onConflictDoUpdate({
      target: caseLawReplaySourceProgress.sourceId,
      set: {
        ticksWithoutProgress: 0,
        lastCompletedAt: completedAt,
        completedRows: sql`${caseLawReplaySourceProgress.completedRows} + 1`,
      },
    });
  await recordReplayMaintenanceAuditEvent(tx, {
    sourceId,
    action: "progress-completed",
    resourceId: sourceId,
    details: { ticksWithoutProgress: 0 },
    createdAt: completedAt,
  });
};

type ReplayFailureOptions = {
  code: ReplayFailure["code"];
  scope: ReplayFailure["scope"];
  healthyEvidence: "adjacent-row" | "none";
  messageClass: ReplayFailure["messageClass"];
  haltReason?: string;
  durationMs: number;
  verdict: Verdict;
  replayedSourceRawS3Key?: string;
};

type ClassifyReplayFailureOptions = {
  receipt: Pick<
    typeof caseLawReplayBatches.$inferSelect,
    "attemptState" | "attempts" | "systemicFailures" | "systemicProgress"
  >;
  failure: Pick<ReplayFailureOptions, "scope" | "code" | "healthyEvidence">;
  progress: number;
};

const classifyReplayFailure = ({
  receipt,
  failure,
  progress,
}: ClassifyReplayFailureOptions) => {
  // Fresh verified progress distinguishes an isolated row from an outage.
  // Each conversion resets its baseline, so old success cannot spend later
  // outage attempts; cancellation and duplicate persistence never count.
  const countSystemic =
    failure.scope === "systemic" &&
    receipt.attemptState === "picked-up" &&
    failure.code !== "tick-deadline" &&
    failure.code !== "tick-cancelled";
  const baseline =
    receipt.systemicFailures === 0 ? progress : receipt.systemicProgress;
  const systemicFailures = countSystemic
    ? Math.min(
        REPLAY_SYSTEMIC_ISOLATION_THRESHOLD,
        receipt.systemicFailures + 1,
      )
    : receipt.systemicFailures;
  const isolated =
    countSystemic &&
    systemicFailures >= REPLAY_SYSTEMIC_ISOLATION_THRESHOLD &&
    (progress > baseline || failure.healthyEvidence === "adjacent-row");
  const effectiveScope = isolated ? "row" : failure.scope;
  const attempts =
    effectiveScope === "systemic" && receipt.attemptState === "picked-up"
      ? Math.max(0, receipt.attempts - 1)
      : receipt.attempts;
  return {
    isolated,
    effectiveScope,
    attempts,
    systemicFailures: isolated ? 0 : systemicFailures,
    systemicProgress: isolated ? progress : baseline,
  };
};

const recordPreviewFailure = async (
  { db, now }: ReplayStoreContext,
  batch: BackgroundReplayBatch,
  failure: ReplayFailureOptions,
): Promise<"retryable" | "failed"> =>
  await withReplayTransaction(db, async (tx) => {
    await lockCheckpoint(tx, batch.source);
    const receipt = await lockCaseLawReplayBatch({
      tx,
      id: batch.id,
      predicate: replayReservationPredicate(batch),
    });
    if (receipt === undefined || receipt.failed === 0) {
      return "retryable";
    }
    // Admission spends an attempt before inspection; outages cannot spend
    // the row's bounded failure allowance.
    const attempts =
      failure.scope === "systemic"
        ? Math.max(0, receipt.attempts - 1)
        : receipt.attempts;
    const exhausted =
      failure.scope === "row" &&
      attempts >= BACKGROUND_REPLAY_LIMITS.maxRowAttempts;
    const delay = backoffDelay(Math.max(0, attempts - 1), {
      baseMs: BACKGROUND_REPLAY_LIMITS.rowRetryBaseMs,
      maxMs: BACKGROUND_REPLAY_LIMITS.rowRetryMaxMs,
    });
    await tx
      .update(caseLawReplayBatches)
      .set({
        attempts,
        failed: 1,
        retryAt: exhausted ? null : new Date(now() + delay),
        failureCode: failure.code,
        failureMessageClass: failure.messageClass,
        outcome: exhausted
          ? REPLAY_PREVIEW_FAILURE.RETRY_EXHAUSTED
          : REPLAY_ROW_OUTCOME.RETRYABLE,
        durationMs: Math.ceil(failure.durationMs),
        gateVerdict: failure.verdict,
        completedAt: new Date(now()),
      })
      .where(replayReservationPredicate(batch));
    await recordReplayMaintenanceAuditEvent(tx, {
      sourceId: batch.source.id,
      action: "receipt-failed",
      resourceId: batch.id,
      details: {
        mode: "dry-run",
        attempts,
        failureCode: failure.code,
      },
      createdAt: new Date(now()),
    });
    if (exhausted) {
      await advancePreviewCursor(tx, {
        batch,
        completedAt: new Date(now()),
        kind: "retry-exhausted",
      });
    }
    return exhausted ? "failed" : "retryable";
  });

const recordFailure = async (
  { db, now, beforeComplete }: ReplayStoreContext,
  batch: BackgroundReplayBatch,
  failure: ReplayFailureOptions,
): Promise<
  | "retryable"
  | "failed"
  | "applied"
  | "isolated"
  | "retry-exhausted"
  | "retry-terminal"
> => {
  await beforeComplete?.();
  return await withReplayTransaction(db, async (tx) => {
    const checkpoint = await lockCheckpoint(tx, batch.source);
    const receipt = await lockCaseLawReplayBatch({
      tx,
      id: batch.id,
      predicate: replayReservationPredicate(batch),
    });
    if (receipt === undefined) {
      return "retryable";
    }
    if (receipt.status !== "reserved") {
      return receipt.applied > 0 ? "applied" : "failed";
    }
    const progress =
      (
        await tx
          .select({ completedRows: caseLawReplaySourceProgress.completedRows })
          .from(caseLawReplaySourceProgress)
          .where(eq(caseLawReplaySourceProgress.sourceId, batch.source.id))
          .limit(1)
      ).at(0)?.completedRows ?? 0;
    const {
      isolated,
      effectiveScope,
      attempts,
      systemicFailures,
      systemicProgress,
    } = classifyReplayFailure({ receipt, failure, progress });
    const decision = await lockReplayDecisionInput(tx, batch);
    if (
      decision?.closed === false &&
      batch.sourceRawS3Key !== null &&
      decision.sourceRawS3Key === batch.sourceRawS3Key &&
      decision.parsedInputCurrent &&
      decision.corpusMirrorStatus === CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED &&
      (failure.replayedSourceRawS3Key === undefined ||
        failure.replayedSourceRawS3Key === batch.sourceRawS3Key)
    ) {
      // A failed receipt write can follow a successful canonical decision write.
      // The database stamp wins over retry exhaustion, including the last attempt.
      const transition = await transitionLifecycle({
        tx,
        spec: TRANSITIONS.caseLawReplayBatches,
        id: batch.id,
        moves: {
          status: { from: ["reserved"], to: "completed" },
          attemptState: { from: [receipt.attemptState], to: "idle" },
        },
        set: {
          outcome: REPLAY_ROW_OUTCOME.APPLIED,
          attempts,
          applied: 1,
          blocked: 0,
          failed: 0,
          retryAt: null,
          failureCode: failure.code,
          failureMessageClass: failure.messageClass,
          durationMs: Math.ceil(failure.durationMs),
          gateVerdict: failure.verdict,
          completedAt: new Date(now()),
        },
        recordTransitionAuditEvent: async (auditTx) =>
          await recordReplayMaintenanceAuditEvent(auditTx, {
            sourceId: batch.source.id,
            action: "receipt-applied",
            resourceId: batch.id,
            details: {
              attempts,
              status: "completed",
              failureCode: failure.code,
            },
            createdAt: new Date(now()),
          }),
      });
      switch (transition.type) {
        case "transitioned":
          break;
        case "stale":
          return panic("The locked replay reservation changed before recovery");
        default:
          transition satisfies never;
          return panic("Unhandled replay batch transition");
      }
      await recordReplayBlockedReceipt(tx, {
        sourceId: batch.source.id,
        decisionId: batch.decisionId,
        sourceRawS3Key: batch.sourceRawS3Key,
        parserVersionFrom: batch.parserVersionFrom,
        parserVersionTo: batch.targetParserVersion,
        sharedTextRuleEpoch: batch.targetSharedTextRuleEpoch,
        outcome: "changed",
        reason: null,
      });
      await recordVerifiedProgress(tx, {
        sourceId: batch.source.id,
        completedAt: new Date(now()),
      });
      // a verified completion precedes cursor advancement atomically
      await tx
        .update(databaseBackfillStates)
        .set({ cursor: batch.decisionId, updatedAt: new Date(now()) })
        .where(eq(databaseBackfillStates.name, checkpointName(batch.source)));
      return "applied";
    }
    const exhausted =
      effectiveScope === "row" &&
      attempts >= BACKGROUND_REPLAY_LIMITS.maxRowAttempts;
    const retryDelay = backoffDelay(Math.max(0, attempts - 1), {
      baseMs: BACKGROUND_REPLAY_LIMITS.rowRetryBaseMs,
      maxMs: BACKGROUND_REPLAY_LIMITS.rowRetryMaxMs,
    });
    const retryState = exhausted
      ? exhaustedRetryState({ readmissions: receipt.readmissions, now: now() })
      : ({
          status: "reserved",
          retryAt: new Date(now() + retryDelay),
          completedAt: null,
        } as const);
    // persists bounded owner-only retry state before advancing the sweep
    await tx
      .update(caseLawReplayBatches)
      .set({
        attempts,
        systemicFailures,
        systemicProgress,
        attemptState: "idle",
        failed: 1,
        ...retryState,
        failureCode: failure.code,
        failureMessageClass: failure.messageClass,
        outcome: REPLAY_ROW_OUTCOME.RETRYABLE,
        durationMs: Math.ceil(failure.durationMs),
        gateVerdict: failure.verdict,
      })
      .where(replayReservationPredicate(batch));
    const systemicHoldCount = checkpoint.batch.holdCount + 1;
    const sourceDelay = backoffDelay(Math.min(16, systemicHoldCount - 1), {
      baseMs: BACKGROUND_REPLAY_LIMITS.rowRetryBaseMs,
      maxMs: BACKGROUND_REPLAY_LIMITS.rowRetryMaxMs,
    });
    const sourceBatch =
      effectiveScope === "systemic"
        ? {
            ...checkpoint.batch,
            holdCount: systemicHoldCount,
            heldSince: checkpoint.batch.heldSince ?? now(),
            holdCause: "other" as const,
            holdUntil: now() + sourceDelay,
          }
        : checkpoint.batch;
    // failed row is durably queued or excluded before later work
    await tx
      .update(databaseBackfillStates)
      .set({
        cursor: batch.decisionId,
        batch: sourceBatch,
        updatedAt: new Date(now()),
      })
      .where(eq(databaseBackfillStates.name, checkpointName(batch.source)));
    await recordReplayMaintenanceAuditEvent(tx, {
      sourceId: batch.source.id,
      action: "receipt-failed",
      resourceId: batch.id,
      details: {
        attempts,
        readmissions: receipt.readmissions,
        status: retryState.status,
        failureCode: failure.code,
      },
      createdAt: new Date(now()),
    });
    if (exhausted) {
      const { status } = exhaustedRetryState({
        readmissions: receipt.readmissions,
        now: now(),
      });
      logger.warn("case_law_replay.retry_exhausted", {
        batchId: batch.id,
        status,
        readmissions: receipt.readmissions,
        failureCode: failure.code,
      });
      return status;
    }
    return isolated ? "isolated" : "retryable";
  });
};

/**
 * Why a reservation ends blocked without a terminal receipt: its decision
 * was taken down (`rejected`), or its derivations are behind and no write of
 * this observation derives them (`held-until-complete`). Neither is retried:
 * a retry reads the same row and observation again.
 */
type BlockedReplayOutcome =
  | typeof REPLAY_ROW_OUTCOME.REJECTED
  | typeof REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE;
type CheckedReplayCompletion =
  | {
      type: "terminal";
      receipt: ReplayRowResult;
      /**
       * The write recorded only an observation over the decision it keeps:
       * terminal without the parsed-input proof, which only a parse of this
       * raw input into the kept document could give.
       */
      keptObservation?: true;
    }
  | { type: "retryable" }
  | { type: "blocked"; outcome: BlockedReplayOutcome };
type CheckReplayCompletionOptions = {
  batch: BackgroundReplayBatch;
  report: ReplayRowReport;
  decision: Awaited<ReturnType<typeof lockReplayDecisionInput>>;
};
const checkReplayCompletion = ({
  batch,
  report,
  decision,
}: CheckReplayCompletionOptions): CheckedReplayCompletion => {
  if (decision === undefined || decision.closed) {
    return { type: "blocked", outcome: REPLAY_ROW_OUTCOME.REJECTED };
  }
  if (
    batch.sourceRawS3Key === null ||
    decision.sourceRawS3Key !== batch.sourceRawS3Key ||
    report.replayedSourceRawS3Key !== batch.sourceRawS3Key
  ) {
    return { type: "retryable" };
  }
  // Held on the observation the reservation names: only a complete
  // observation, or a re-derivation, clears it, never a retry.
  if (report.outcome === REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE) {
    return { type: "blocked", outcome: REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE };
  }
  const moved = decision.parsedInputCurrent;
  const receipt = replayRowResult(report, batch.targetParserVersion);
  if (receipt === null) {
    return { type: "retryable" };
  }
  // An observation written over the decision it keeps, its derivations
  // current: the row's parser provenance stays, so no parsed-input proof
  // follows, and a retry would read the same observation again.
  if (
    report.keptObservation === true &&
    !moved &&
    receipt.outcome !== "rejected"
  ) {
    return decision.corpusMirrorStatus === CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED
      ? { type: "terminal", receipt, keptObservation: true }
      : { type: "retryable" };
  }
  // A success requires the complete parsed-input proof, including equal output.
  if (receipt.outcome !== "rejected" && !moved) {
    return { type: "retryable" };
  }
  if (
    receipt.outcome !== "rejected" &&
    decision.corpusMirrorStatus !== CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED
  ) {
    return { type: "retryable" };
  }
  return { type: "terminal", receipt };
};

type CompleteReplayReceiptOptions = CheckReplayCompletionOptions & {
  recordReceipt: (receipt: ReplayBlockedReceipt) => Promise<void>;
};

/** Checks and records one terminal receipt against the raw generation replayed. */
export const completeReplayReceipt = async ({
  recordReceipt,
  batch,
  report,
  decision,
}: CompleteReplayReceiptOptions): Promise<CheckedReplayCompletion> => {
  const completion = checkReplayCompletion({ batch, report, decision });
  const terminal = completion.type === "terminal" ? completion.receipt : null;
  if (terminal === null) {
    return completion;
  }
  const reason = terminal.outcome === "rejected" ? terminal.reason : null;
  await recordReceipt({
    sourceId: batch.source.id,
    decisionId: terminal.decisionId,
    sourceRawS3Key: report.replayedSourceRawS3Key ?? null,
    parserVersionFrom: batch.parserVersionFrom,
    parserVersionTo: terminal.targetParserVersion,
    sharedTextRuleEpoch: batch.targetSharedTextRuleEpoch,
    // Excludes the raw input from this parser's replay as a rejection does,
    // while the batch completes with what the write did.
    ...(completion.type === "terminal" && completion.keptObservation === true
      ? ({
          outcome: "rejected",
          reason: REPLAY_KEPT_OBSERVATION_REASON,
          detail: "kept observation",
        } as const)
      : {
          outcome: terminal.outcome,
          reason,
          // The reason column has no value of its own for these bytes.
          detail:
            report.outcome === REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH
              ? `${report.outcome}: ${report.detail ?? report.replayedSourceRawS3Key ?? ""}`
              : reason,
        }),
  });
  return completion;
};
const completionDisposition = (receipt: ReplayRowResult | null) => {
  switch (receipt?.outcome) {
    case "changed":
      return "applied";
    case "unchanged":
      return "unchanged";
    case "rejected":
    case undefined:
      return "blocked";
    default:
      receipt satisfies never;
      return panic("Unknown replay receipt outcome");
  }
};
const COMPLETION_REPORT_OUTCOME = {
  applied: REPLAY_ROW_OUTCOME.APPLIED,
  unchanged: REPLAY_ROW_OUTCOME.UNCHANGED,
  blocked: REPLAY_ROW_OUTCOME.REJECTED,
} as const satisfies Record<
  ReturnType<typeof completionDisposition>,
  ReplayRowReport["outcome"]
>;

/**
 * Which apply outcome a batch completes on. A row its write did not write
 * completes as the decision's own state says: blocked once taken down,
 * retried otherwise, since its receipt reads the stored row again. A row
 * held until a complete observation completes blocked.
 */
const completesBackgroundApply = (
  outcome: ReplayRowReport["outcome"],
): boolean => {
  switch (outcome) {
    case REPLAY_ROW_OUTCOME.APPLIED:
    case REPLAY_ROW_OUTCOME.REDERIVED:
    case REPLAY_ROW_OUTCOME.UNCHANGED:
    case REPLAY_ROW_OUTCOME.NOT_WRITTEN:
    case REPLAY_ROW_OUTCOME.REJECTED:
    case REPLAY_ROW_OUTCOME.MISSING_PAYLOAD:
    case REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH:
    case REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE:
      return true;
    case REPLAY_ROW_OUTCOME.WOULD_APPLY:
    case REPLAY_ROW_OUTCOME.WOULD_REDERIVE:
    case REPLAY_ROW_OUTCOME.WOULD_WITHDRAW:
    case REPLAY_ROW_OUTCOME.RETRYABLE:
    case REPLAY_ROW_OUTCOME.FAILED:
    case REPLAY_ROW_OUTCOME.HELD_LOST_CITATIONS:
    case REPLAY_ROW_OUTCOME.WITHDRAWN:
    case REPLAY_ROW_OUTCOME.WITHDRAW_INCOMPLETE:
      return false;
    default:
      outcome satisfies never;
      return panic("Unhandled background replay outcome");
  }
};

const completeBatch = async (
  context: ReplayStoreContext,
  {
    batch,
    report,
    durationMs,
    verdict,
    healthyEvidence = "none",
  }: CompleteBatchOptions,
): Promise<
  | "applied"
  | "blocked"
  | "unchanged"
  | "retryable"
  | "isolated"
  | "failed"
  | "retry-exhausted"
  | "retry-terminal"
> => {
  const { db, now, beforeCheckpoint, beforeComplete } = context;
  if (report.id !== batch.decisionId) {
    panic("Replay report does not match its reservation");
  }
  if (report.outcome === REPLAY_ROW_OUTCOME.RETRYABLE) {
    const failure = await recordFailure(context, batch, {
      ...replayFailure("writer-retryable"),
      healthyEvidence,
      durationMs,
      verdict,
    });
    return failure;
  }
  if (!completesBackgroundApply(report.outcome)) {
    panic("Background replay cannot complete a non-terminal apply outcome");
  }
  await beforeComplete?.();
  const disposition = await withReplayTransaction(db, async (tx) => {
    await lockCheckpoint(tx, batch.source);
    const receipt = await lockCaseLawReplayBatch({
      tx,
      id: batch.id,
      predicate: replayReservationPredicate(batch),
    });
    if (receipt === undefined) {
      return "retryable-completion";
    }
    if (receipt.status !== "reserved") {
      if (receipt.outcome === REPLAY_ROW_OUTCOME.UNCHANGED) {
        return "unchanged";
      }
      return receipt.applied > 0 ? "applied" : "blocked";
    }
    const decision = await lockReplayDecisionInput(tx, batch);
    const completion = await completeReplayReceipt({
      recordReceipt: async (blocked) =>
        await recordReplayBlockedReceipt(tx, blocked),
      batch,
      report,
      decision,
    });
    if (completion.type === "retryable") {
      return "retryable-completion";
    }
    const terminal = completion.type === "terminal" ? completion.receipt : null;
    const rowDisposition = completionDisposition(terminal);
    const successful = rowDisposition !== "blocked";
    // Both changed and equal-output parses require the current-input stamp.
    await tx
      .update(caseLawReplayBatches)
      .set({
        status: successful ? "completed" : "blocked",
        outcome:
          completion.type === "blocked"
            ? completion.outcome
            : COMPLETION_REPORT_OUTCOME[rowDisposition],
        applied: Number(rowDisposition === "applied"),
        blocked: Number(!successful),
        failed: 0,
        attempts: receipt.attempts,
        attemptState: "idle",
        retryAt: null,
        durationMs: Math.ceil(durationMs),
        gateVerdict: verdict,
        completedAt: new Date(now()),
      })
      .where(replayReservationPredicate(batch));
    if (successful) {
      await recordVerifiedProgress(tx, {
        sourceId: batch.source.id,
        completedAt: new Date(now()),
      });
    }
    await beforeCheckpoint?.(tx);
    // advances only after a verified terminal receipt or exclusion
    await tx
      .update(databaseBackfillStates)
      .set({ cursor: batch.decisionId, updatedAt: new Date(now()) })
      .where(eq(databaseBackfillStates.name, checkpointName(batch.source)));
    await recordReplayMaintenanceAuditEvent(tx, {
      sourceId: batch.source.id,
      action: successful ? "receipt-applied" : "receipt-blocked",
      resourceId: batch.id,
      details: {
        attempts: receipt.attempts,
        status: successful ? "completed" : "blocked",
      },
      createdAt: new Date(now()),
    });
    return rowDisposition;
  });
  if (disposition === "retryable-completion") {
    const failure = await recordFailure(context, batch, {
      ...replayFailure("writer-retryable"),
      healthyEvidence,
      durationMs,
      verdict,
    });
    return failure;
  }
  return disposition;
};

type AdvancePreviewCursorOptions = {
  batch: Pick<BackgroundReplayBatch, "decisionId" | "source">;
  completedAt: Date;
  kind: NonNullable<ReplayMaintenanceAuditDetails["kind"]>;
};

const advancePreviewCursor = async (
  tx: Transaction,
  { batch, completedAt, kind }: AdvancePreviewCursorOptions,
) => {
  // dry-run cursor is separate from apply and never mutates decisions
  await tx
    .insert(databaseBackfillStates)
    .values({
      name: previewCheckpointName(batch.source),
      cursor: batch.decisionId,
      batch: initialBatchState(),
    })
    .onConflictDoUpdate({
      target: databaseBackfillStates.name,
      set: { cursor: batch.decisionId, updatedAt: completedAt },
    });
  await recordReplayMaintenanceAuditEvent(tx, {
    sourceId: batch.source.id,
    action: "dry-run-advanced",
    resourceId: previewCheckpointName(batch.source),
    details: { kind },
    createdAt: completedAt,
  });
};

const advancePreview = async (
  { db, now }: ReplayStoreContext,
  batch: BackgroundReplayBatch,
) =>
  await withReplayTransaction(db, async (tx) => {
    await lockCheckpoint(tx, batch.source);
    const completedAt = new Date(now());
    const completion = replayWrite(caseLawReplayBatches, {
      failed: 0,
      failureCode: null,
      failureMessageClass: null,
      outcome: null,
      retryAt: null,
      completedAt,
    });
    const updated = await tx
      .update(caseLawReplayBatches)
      .set(completion.set)
      .where(
        and(
          completion.setWhere,
          replayReservationPredicate(batch),
          eq(caseLawReplayBatches.failed, 1),
        ),
      )
      .returning({ id: caseLawReplayBatches.id });
    if (updated.length === 0) {
      return;
    }
    await advancePreviewCursor(tx, {
      batch,
      completedAt,
      kind: "reviewed",
    });
  });

const resetDryRunCursor = async (
  { db, now }: ReplayStoreContext,
  source: BackgroundReplaySource,
) =>
  await withReplayTransaction(db, async (tx) => {
    await lockCheckpoint(tx, source);
    // Keep daily charges and receipt identity while re-admitting exhausted
    // previews for this source and parser version.
    await tx
      .update(caseLawReplayBatches)
      .set({
        attempts: 0,
        outcome: null,
        retryAt: null,
        failureCode: null,
        failureMessageClass: null,
      })
      .where(
        and(
          eq(caseLawReplayBatches.sourceId, source.id),
          eq(caseLawReplayBatches.parserVersionTo, source.currentParserVersion),
          eq(
            caseLawReplayBatches.outcome,
            REPLAY_PREVIEW_FAILURE.RETRY_EXHAUSTED,
          ),
          sql`${caseLawReplayBatches.id} LIKE ${`${escapeLike(`${replayGeneration(source)}:`)}%${escapeLike(BACKGROUND_REPLAY_PREVIEW_SUFFIX)}`}`,
        ),
      );
    // explicit reset of owner-only dry-run progress
    await tx
      .update(databaseBackfillStates)
      .set({ cursor: null, updatedAt: new Date(now()) })
      .where(eq(databaseBackfillStates.name, previewCheckpointName(source)));
    await recordReplayMaintenanceAuditEvent(tx, {
      sourceId: source.id,
      action: "dry-run-reset",
      resourceId: previewCheckpointName(source),
      details: {},
      createdAt: new Date(now()),
    });
  });

export const buildReplayRetirementQuery = (tx: Transaction, limit: number) => {
  const staleReceipts = tx
    .select({ id: caseLawReplayBatches.id })
    .from(caseLawReplayBatches)
    .where(
      and(
        eq(caseLawReplayBatches.sourceId, caseLawSources.id),
        lt(
          caseLawReplayBatches.parserVersionTo,
          sql`current_parsers.parser_version`,
        ),
        isNull(caseLawReplayBatches.supersededAt),
        inArray(caseLawReplayBatches.status, [
          "completed",
          "superseded",
          "failed",
          "retry-exhausted",
          "retry-terminal",
          "blocked",
        ]),
      ),
    )
    .orderBy(
      asc(caseLawReplayBatches.parserVersionTo),
      asc(caseLawReplayBatches.id),
    )
    .limit(limit)
    .as("stale_receipts");
  return tx
    .select({ id: staleReceipts.id })
    .from(caseLawSources)
    .innerJoin(
      sql`jsonb_to_recordset(${JSON.stringify(
        Object.entries(PARSER_VERSIONS).map(([key, version]) => ({
          adapter_key: key,
          parser_version: version,
        })),
      )}::text::jsonb) AS current_parsers(adapter_key text, parser_version int)`,
      eq(caseLawSources.adapterKey, sql`current_parsers.adapter_key`),
    )
    .innerJoinLateral(staleReceipts, sql`true`)
    .limit(limit);
};

const compactEvidenceCharges = async (
  tx: Transaction,
  cutoffDay: string,
  limit: number,
) => {
  const charged = caseLawReplayEvidenceDailyRows;
  const sourcePage = tx
    .select({
      sourceId: charged.sourceId,
      budgetDay: charged.budgetDay,
      claimId: charged.claimId,
    })
    .from(charged)
    .where(
      and(
        eq(charged.sourceId, caseLawSources.id),
        lt(charged.budgetDay, cutoffDay),
      ),
    )
    .orderBy(asc(charged.budgetDay), asc(charged.claimId))
    .limit(limit)
    .as("old_evidence_charges");
  const expired = tx
    .select({
      sourceId: sourcePage.sourceId,
      budgetDay: sourcePage.budgetDay,
      claimId: sourcePage.claimId,
    })
    .from(caseLawSources)
    .innerJoinLateral(sourcePage, sql`true`)
    .limit(limit);
  return (
    await tx
      .delete(charged)
      .where(
        sql`(${charged.sourceId}, ${charged.budgetDay}, ${charged.claimId}) IN (${expired})`,
      )
      .returning({ id: charged.claimId })
  ).length;
};

const compact = async ({ db, now }: ReplayStoreContext, limit: number) => {
  if (
    !Number.isSafeInteger(limit) ||
    limit <= 0 ||
    limit > BACKGROUND_REPLAY_LIMITS.maxCompactRows
  ) {
    panic("Replay compaction limit must be a bounded positive integer");
  }
  return await withReplayTransaction(db, async (tx) => {
    const stale = buildReplayRetirementQuery(tx, limit);
    // Discover older terminal generations independently of new reservations.
    await tx
      .update(caseLawReplayBatches)
      .set({
        supersededAt: sql`coalesce(${caseLawReplayBatches.completedAt}, now())`,
      })
      .where(inArray(caseLawReplayBatches.id, stale));
    const cutoff = new Date(
      now() - BACKGROUND_REPLAY_LIMITS.receiptRetentionDays * DAY_IN_MS,
    );
    const old = await buildCaseLawReplayCompactionQuery(tx, { cutoff, limit });
    const compactedEvidenceCharges = await compactEvidenceCharges(
      tx,
      cutoff.toISOString().slice(0, 10),
      limit,
    );
    const auditPage = await tx
      .select({ id: caseLawReplayAuditEvents.id })
      .from(caseLawReplayAuditEvents)
      .where(
        lte(
          caseLawReplayAuditEvents.createdAt,
          sql`${new Date(now() - BACKGROUND_REPLAY_LIMITS.receiptRetentionDays * DAY_IN_MS)}::timestamptz`,
        ),
      )
      .orderBy(
        asc(caseLawReplayAuditEvents.createdAt),
        asc(caseLawReplayAuditEvents.id),
      )
      .limit(limit)
      .for("update");
    if (
      old.length === 0 &&
      auditPage.length === 0 &&
      compactedEvidenceCharges === 0
    ) {
      return 0;
    }
    if (auditPage.length > 0) {
      await tx.delete(caseLawReplayAuditEvents).where(
        inArray(
          caseLawReplayAuditEvents.id,
          auditPage.map(({ id }) => id),
        ),
      );
    }
    if (old.length === 0) {
      await recordReplayMaintenanceAuditEvent(tx, {
        action: "receipts-compacted",
        resourceId: "case-law-replay:retention",
        details: {
          compactedReceipts: 0,
          compactedAuditEvents: auditPage.length,
          compactedEvidenceCharges,
        },
        createdAt: new Date(now()),
      });
      return 0;
    }
    const ids = old.map(({ id }) => id);
    // daily charges precede parent deletion because their FK restricts deletion
    await tx
      .delete(caseLawReplayDailyRows)
      .where(inArray(caseLawReplayDailyRows.batchId, ids));
    // Compact bounded batch history, never the current decision/parser receipt.
    const compacted = (
      await tx
        .delete(caseLawReplayBatches)
        .where(inArray(caseLawReplayBatches.id, ids))
        .returning({ id: caseLawReplayBatches.id })
    ).length;
    await recordReplayMaintenanceAuditEvent(tx, {
      action: "receipts-compacted",
      resourceId: "case-law-replay:retention",
      details: {
        compactedReceipts: compacted,
        compactedAuditEvents: auditPage.length,
        compactedEvidenceCharges,
      },
      createdAt: new Date(now()),
    });
    return compacted;
  });
};

const recordTick = async (
  { db, now }: ReplayStoreContext,
  report: BackgroundReplayTickReport,
) => {
  // One system audit row per tick that changed anything, dry runs included:
  // this module's writes are attributed to the replay actor's run.
  await withReplayTransaction(db, async (tx) => {
    await recordSystemAudit(tx, "system:case-law-background-replay", {
      subject: createSafeId<"systemScriptRun">(),
      counts: {
        attempted: report.attempted,
        applied: report.applied,
        blocked: report.blocked,
        failed: report.failed,
      },
    });
  });
  if (report.source === null || report.source.mode === "dry-run") {
    return null;
  }
  const sourceId = report.source.id;
  const madeProgress = report.applied > 0;
  const intentionallyHeld =
    report.attempted === 0 &&
    [
      "held",
      "killed",
      "budget-exhausted",
      "lease-unavailable",
      "slot-unavailable",
      "empty",
    ].some((status) => status === report.status);
  const increment = intentionallyHeld ? 0 : 1;
  return await withReplayTransaction(db, async (tx) => {
    // owner-only progress signal resets only for verified completed rows
    const row = (
      await tx
        .insert(caseLawReplaySourceProgress)
        .values({
          sourceId,
          ticksWithoutProgress: madeProgress || intentionallyHeld ? 0 : 1,
          lastCompletedAt: madeProgress ? new Date(now()) : null,
        })
        .onConflictDoUpdate({
          target: caseLawReplaySourceProgress.sourceId,
          set: {
            ticksWithoutProgress: madeProgress
              ? 0
              : sql`${caseLawReplaySourceProgress.ticksWithoutProgress} + ${increment}`,
            lastCompletedAt: madeProgress
              ? new Date(now())
              : sql`${caseLawReplaySourceProgress.lastCompletedAt}`,
          },
        })
        .returning({
          ticksWithoutProgress:
            caseLawReplaySourceProgress.ticksWithoutProgress,
          lastCompletedAt: caseLawReplaySourceProgress.lastCompletedAt,
        })
    ).at(0);
    if (!row) {
      panic("Replay source progress upsert returned no row");
    }
    await recordReplayMaintenanceAuditEvent(tx, {
      sourceId,
      action: "tick-recorded",
      resourceId: sourceId,
      details: {
        ticksWithoutProgress: row.ticksWithoutProgress,
        retryExhausted: report.retryExhausted,
        retryTerminal: report.retryTerminal,
      },
      createdAt: new Date(now()),
    });
    return row;
  });
};

/** Owner-only state for a public-corpus maintenance task; no tenant data. */
export const createBackgroundReplayStore = ({
  db,
  now,
  targetSharedTextRuleVersions = SHARED_TEXT_RULE_CURRENT_VERSIONS,
  enrolment = REPLAY_ENROLMENT,
  onLag,
  beforeCheckpoint,
  sourceEnabled,
  onBudgetExhausted,
  beforeComplete,
  gate,
  onHeld,
}: ReplayStoreOptions) => {
  const context = {
    db,
    now,
    targetSharedTextRuleEpoch: sharedTextRuleEpoch(
      targetSharedTextRuleVersions,
    ),
    targetSharedTextRuleVersions,
    enrolment,
    onLag,
    beforeCheckpoint,
    sourceEnabled,
    onBudgetExhausted,
    beforeComplete,
    gate,
    onHeld,
  };
  return {
    chooseSource: async () => await chooseSource(context),
    pickUpBatch: async (batch: BackgroundReplayBatch) =>
      await pickUpBatch(context, batch),
    loadPreflightGateState: async (): Promise<BatchState> =>
      await withReplayTransaction(db, async (tx) => {
        const row = (
          await tx
            .select()
            .from(databaseBackfillStates)
            .where(eq(databaseBackfillStates.name, PREFLIGHT_CHECKPOINT))
            .limit(1)
        ).at(0);
        return row === undefined
          ? initialBatchState()
          : decodeCheckpoint(row).batch;
      }),
    savePreflightGateState: async (batch: BatchState) =>
      await saveGateState(context, { source: null, batch }),
    recordTick: async (report: BackgroundReplayTickReport) =>
      await recordTick(context, report),
    recordFailure: async (
      batch: BackgroundReplayBatch,
      failure: ReplayFailureOptions,
    ) =>
      batch.source.mode === "dry-run"
        ? await recordPreviewFailure(context, batch, failure)
        : await recordFailure(context, batch, failure),
    advancePreview: async (batch: BackgroundReplayBatch) =>
      await advancePreview(context, batch),
    resetDryRunCursor: async (source: BackgroundReplaySource) =>
      await resetDryRunCursor(context, source),
    compact: async (limit: number = BACKGROUND_REPLAY_LIMITS.maxCompactRows) =>
      await compact(context, limit),
    previewBatch: async (
      source: BackgroundReplaySource,
      after: BackgroundReplayBatch["decisionId"] | null,
    ) => await previewBatch(context, { source, after }),
    pendingBatch: async (source: BackgroundReplaySource, utcDay: string) =>
      await pendingBatch(context, { source, utcDay }),
    loadGateState: async (source: BackgroundReplaySource) =>
      await loadGateState(context, source),
    saveGateState: async (source: BackgroundReplaySource, batch: BatchState) =>
      await saveGateState(context, { source, batch }),
    reserveBatch: async (
      source: BackgroundReplaySource,
      utcDay: string,
      verdict: Verdict,
    ) => await reserveBatch(context, { source, utcDay, verdict }),
    pickUpFailureEvidence: async (
      source: BackgroundReplaySource,
      reservation: FailureEvidenceReservation,
      beforeDispatch: () => Promise<FailureEvidenceDispatchStop | null>,
    ) =>
      await withReplayTransaction(db, async (tx) => {
        if (
          source.id !== reservation.sourceId ||
          source.mode !== "enrolled" ||
          source.retainedEvidence !== "enrolled"
        ) {
          return panic("Retained evidence pickup requires the reserved source");
        }
        await lockCheckpoint(tx, source);
        return await pickUpFailureEvidenceRetry(tx, {
          reservation,
          now,
          versions: targetSharedTextRuleVersions,
          beforeDispatch,
        });
      }),
    settleFailureEvidence: async (
      claim: FailureEvidenceClaim,
      settlement: FailureEvidenceSettlement,
    ) =>
      await withReplayTransaction(
        db,
        async (tx) =>
          await settleFailureEvidenceRetry(tx, {
            claim,
            settlement,
            now: now(),
          }),
      ),
    completeBatch: async (
      batch: BackgroundReplayBatch,
      options: Omit<CompleteBatchOptions, "batch">,
    ) => await completeBatch(context, { batch, ...options }),
  };
};
