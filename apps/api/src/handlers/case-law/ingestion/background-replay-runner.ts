import { panic } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import {
  type StoredRawReader,
  type StoredRawResultReader,
  storedRawResultReader,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { SHARED_TEXT_RULE_CURRENT_EPOCH } from "@stll/case-law-ingestion-core/shared-text-rule-identity";

import { storedDecisionSharedTextRuleEpoch } from "@/api/db/case-law-parsed-input-state";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { CaseLawRootHandle } from "@/api/lib/case-law/maintenance-lane";
import {
  type CaseLawPayloadOwner,
  caseLawPayloadOwnerFromSelection,
  readAdmittedCaseLawStoredRaw,
} from "@/api/lib/case-law/payload-read-admission";
import { BACKGROUND_REPLAY_LIMITS } from "@/api/lib/case-law/replay-policy";
import {
  lockCaseLawSourceIngestionLease,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import {
  assertCaseLawSourceLeaseOwned,
  type CaseLawSourceIngestionLease,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import type { CorpusTransfer } from "@/api/lib/legal-search/corpus-pack-batch";

import { getAdapter } from "./adapters/adapter-registry";
import type {
  BackgroundReplayBatch,
  BackgroundReplayDependencies,
} from "./background-replay";
import type { createBackgroundReplayStore } from "./background-replay-store";
import {
  guardRetainedFailureEvidenceCorpusDb,
  guardRetainedFailureEvidenceDb,
  readReservedFailureEvidence,
  runRetainedFailureEvidence,
} from "./failure-evidence-retry-runner";
import { processDecision } from "./pipeline/decision";
import { caseLawCorpusDependencies } from "./pipeline/dependencies";
import { DECISION_REFRESH } from "./pipeline/types";
import {
  parsedReplayInputPredicate,
  previewAdmitsWrite,
  REPLAY_NOT_COMPARED,
  REPLAY_REJECTION_POLICY,
  REPLAY_ROW_OUTCOME,
  replayCaseLawSource,
  type ReplayCaseLawSourceOptions,
  type ReplayRowReport,
  type ReplayRunReport,
  replaySingleRowReport,
  storedCitationsCurrent,
} from "./replay";
import {
  type ReplayAdapterFailureOrigin,
  replayRowFailureLogRecord,
} from "./replay-failure";
import { replayInputOpen } from "./replay-input";

type BackgroundReplayRunnerOptions = {
  rootDb: CaseLawRootHandle;
  ingestionDb: ScopedDb;
  getLease: () => CaseLawSourceIngestionLease | null;
  assertSlot: () => Promise<void>;
  store: ReturnType<typeof createBackgroundReplayStore>;
  log: (record: unknown) => void;
  adapterFor?: typeof getAdapter;
  readStoredRaw?: StoredRawReader;
  signal?: AbortSignal;
  recordFailure?: ReturnType<
    typeof createBackgroundReplayStore
  >["recordFailure"];
};

/**
 * One row's pass reads each stored object once: its preview and the write
 * the preview admits parse the object at the same key (a raw payload key
 * names its content, `rawSourcePayloadKey`), and the write still checks the
 * row names that key. The write parses exactly the bytes its preview read.
 * Made per `replay` call, which reaches one decision (its scope and bound
 * below), so it holds one row's objects, each within the read's byte cap,
 * until `release` at the call's end, however the call ends.
 */
const readEachObjectOnce = (read: StoredRawResultReader) => {
  const seen = new Map<string, Awaited<ReturnType<StoredRawResultReader>>>();
  const readStoredRawOnce: StoredRawResultReader = async (key) => {
    const cached = seen.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const result = await read(key);
    if (result.isOk()) {
      seen.set(key, result);
    }
    return result;
  };
  return { readStoredRawOnce, release: () => seen.clear() };
};

const readBackgroundStoredRaw = async (
  owner: CaseLawPayloadOwner,
  key: string,
  tickSignal?: AbortSignal,
) =>
  await readAdmittedCaseLawStoredRaw(owner, key, undefined, tickSignal, {
    mode: "replay-strict",
    timeoutMs: BACKGROUND_REPLAY_LIMITS.storedRawReadTimeoutMs,
  });

const readReservedReplayInput = async (
  rootDb: CaseLawRootHandle,
  batch: Parameters<BackgroundReplayDependencies["replay"]>[0],
) => {
  if (batch.targetSharedTextRuleEpoch !== SHARED_TEXT_RULE_CURRENT_EPOCH) {
    return panic("The reserved shared text rule identity is not current");
  }
  return (
    await withAggregateTransaction(
      rootDb,
      async (tx) =>
        await tx
          .select({
            id: caseLawDecisions.id,
            parserVersion: caseLawDecisions.parserVersion,
            sharedTextRuleEpoch: storedDecisionSharedTextRuleEpoch(
              caseLawDecisions.sharedTextRuleEpoch,
            ),
            // Redacted or withdrawn: either way closed to a replay, which never
            // puts text back on it (a withdrawal ends only by its owner's rebuild).
            closed: sql<boolean>`NOT ${replayInputOpen()}`,
            rawKey: caseLawDecisions.sourceRawS3Key,
            corpusMirrorStatus: caseLawDecisions.corpusMirrorStatus,
            country: caseLawDecisions.country,
            citationExtractionVersion:
              caseLawDecisions.citationExtractionVersion,
            parsedInputCurrent: parsedReplayInputPredicate(
              batch.targetParserVersion,
            ),
          })
          .from(caseLawDecisions)
          .where(
            and(
              eq(caseLawDecisions.id, batch.decisionId),
              eq(caseLawDecisions.sourceId, batch.source.id),
            ),
          )
          .limit(1),
    )
  ).at(0);
};

const supersededReplayInput = (
  row: NonNullable<Awaited<ReturnType<typeof readReservedReplayInput>>>,
  batch: Parameters<BackgroundReplayDependencies["replay"]>[0],
) =>
  row.rawKey !== batch.sourceRawS3Key ||
  row.sharedTextRuleEpoch > batch.targetSharedTextRuleEpoch ||
  (row.parserVersion !== null && row.parserVersion > batch.targetParserVersion);

/** The preview event states a row without a field preview as null. */
const fieldPreviewOf = (report: ReplayRowReport | undefined) =>
  report?.fieldPreview ?? null;

/** What the run could not check of its stored objects, and what it refused. */
const payloadChecksOf = ({ problems, unnamedPayloads }: ReplayRunReport) => ({
  unnamedPayloads,
  payloadMismatches: problems.flatMap(({ outcome, detail }) =>
    outcome === REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH ? [detail] : [],
  ),
});

type ReportedWriteOptions = Pick<BackgroundReplayRunnerOptions, "log"> & {
  batch: BackgroundReplayBatch;
  report: ReplayRunReport;
};

/** A write's report; the log says how many payloads it could not compare. */
const reportedWrite = ({
  log,
  batch,
  report,
}: ReportedWriteOptions): ReplayRunReport => {
  const { unnamedPayloads } = report;
  if (Object.values(unnamedPayloads).some((count) => count > 0)) {
    log({
      event: "case_law.replay.unnamed_payloads",
      sourceId: batch.source.id,
      decisionId: batch.decisionId,
      targetParserVersion: batch.targetParserVersion,
      unnamedPayloads,
    });
  }
  return report;
};

// The runner always forwards its own (possibly absent) signal.
type ForwardedReplaySignal = {
  signal: BackgroundReplayRunnerOptions["signal"];
};
type ReplayCompletionFenceOptions = Pick<
  BackgroundReplayRunnerOptions,
  "assertSlot" | "getLease"
> &
  ForwardedReplaySignal & {
    source?: Pick<CaseLawSourceIngestionLease["source"], "id" | "adapterKey">;
  };
const fenceReplayCompletion = async ({
  signal,
  assertSlot,
  getLease,
  source,
}: ReplayCompletionFenceOptions) => {
  signal?.throwIfAborted();
  await assertSlot();
  signal?.throwIfAborted();
  const lease = getLease();
  if (
    lease === null ||
    (source !== undefined &&
      (lease.source.id !== source.id ||
        lease.source.adapterKey !== source.adapterKey))
  ) {
    panic("Background replay completion lost its source lease");
  }
  await lease.beforeDatabaseMark();
  signal?.throwIfAborted();
};

type GuardedReplayLeaseOptions = Pick<
  BackgroundReplayRunnerOptions,
  "assertSlot"
> &
  ForwardedReplaySignal & { claimed: CaseLawSourceIngestionLease };
const guardReplaySourceLease = ({
  signal,
  assertSlot,
  claimed,
}: GuardedReplayLeaseOptions): CaseLawSourceIngestionLease => ({
  source: claimed.source,
  publisherHeldUntilMs: claimed.publisherHeldUntilMs,
  leaseToken: claimed.leaseToken,
  purpose: claimed.purpose,
  release: claimed.release,
  beforeDatabaseMark: async () => {
    signal?.throwIfAborted();
    await assertSlot();
    await claimed.beforeDatabaseMark();
    signal?.throwIfAborted();
  },
  beforeRemoteEffect: async (effect) => {
    signal?.throwIfAborted();
    await assertSlot();
    return await claimed.beforeRemoteEffect(async () => {
      await assertSlot();
      signal?.throwIfAborted();
      return await effect();
    });
  },
});

type RetainedEvidenceReplayOptions = Pick<
  BackgroundReplayRunnerOptions,
  "ingestionDb" | "assertSlot" | "getLease" | "store" | "log"
> &
  ForwardedReplaySignal;

const guardRetainedCorpusTransfer = (
  transfer: CorpusTransfer,
  withEffect: CaseLawSourceIngestionLease["beforeRemoteEffect"],
): CorpusTransfer => {
  switch (transfer.layout) {
    case "packs":
      return {
        layout: "packs",
        putPacks: async (options) =>
          await withEffect(async () => await transfer.putPacks(options)),
        writeObjects: async (input, options) =>
          await withEffect(
            async () => await transfer.writeObjects(input, options),
          ),
      };
    case "objects":
      return {
        layout: "objects",
        writeObjects: async (input, options) =>
          await withEffect(
            async () => await transfer.writeObjects(input, options),
          ),
      };
    default:
      transfer satisfies never;
      return panic("Unhandled retained evidence corpus transfer");
  }
};

const createRetainedEvidenceReplay =
  ({
    ingestionDb,
    signal,
    assertSlot,
    getLease,
    store,
    log,
  }: RetainedEvidenceReplayOptions): NonNullable<
    BackgroundReplayDependencies["replayFailureEvidence"]
  > =>
  async (source, reservation, beforeDispatch) => {
    const fence = async () =>
      await fenceReplayCompletion({ signal, assertSlot, getLease, source });
    await fence();
    const liveSlot = async () => {
      signal?.throwIfAborted();
      await assertSlot();
      signal?.throwIfAborted();
    };
    const pickedUp = await store.pickUpFailureEvidence(
      source,
      reservation,
      async () => {
        await assertSlot();
        return await beforeDispatch();
      },
    );
    if (pickedUp.type === "stopped") {
      return { stopped: pickedUp.status };
    }
    if (pickedUp.type !== "ready") {
      return {
        outcome: pickedUp.type === "held" ? pickedUp.outcome : "superseded",
      };
    }
    const { claim } = pickedUp;
    const claimed =
      getLease() ?? panic("Retained replay apply lost its source lease");
    const lease = guardReplaySourceLease({ signal, assertSlot, claimed });
    const guard = {
      assertSlot: liveSlot,
      lockSourceLease: async (tx: Transaction) => {
        const owned = await lockCaseLawSourceIngestionLease({
          tx,
          sourceId: source.id,
          leaseToken: claimed.leaseToken,
          strength: "no key update",
        });
        assertCaseLawSourceLeaseOwned(owned);
      },
    };
    const scopedDb = guardRetainedFailureEvidenceDb(ingestionDb, guard);
    const corpusDb = guardRetainedFailureEvidenceCorpusDb(ingestionDb, guard);
    return await runRetainedFailureEvidence(
      { source, claim, ...(signal === undefined ? {} : { signal }) },
      {
        read: async (reserved) =>
          await readReservedFailureEvidence(ingestionDb, reserved),
        apply: async ({ input, observedAt, claim: reserved }) => {
          const corpus = caseLawCorpusDependencies();
          return await processDecision({
            input,
            sourceId: reserved.sourceId,
            scopedDb,
            corpusDb,
            observedAt,
            observationOrder: reserved.observationOrder,
            recordIdentity: reserved.recordIdentity,
            refresh: DECISION_REFRESH.ALWAYS,
            retainedEvidenceClaim: reserved,
            rawUploadAdmission: {
              beforeUpload: async () => {
                await claimed.beforeDatabaseMark();
                await liveSlot();
              },
              onCreated: () => undefined,
            },
            corpus: {
              ...corpus,
              transfer: guardRetainedCorpusTransfer(
                corpus.transfer,
                lease.beforeRemoteEffect,
              ),
            },
            ...(signal === undefined
              ? {}
              : { signal, s3Policy: { mode: "replay-strict", signal } }),
          });
        },
        settle: store.settleFailureEvidence,
        fence,
        log,
      },
    );
  };

/**
 * Logs each row's failure with where its adapter failure arose, held by row
 * between the parse and its log line: the row's report never carries it.
 */
const createRowFailureLog = (log: BackgroundReplayRunnerOptions["log"]) => {
  const origins = new Map<string, ReplayAdapterFailureOrigin>();
  return {
    forget: (key: string) => {
      origins.delete(key);
    },
    note: (key: string, origin: ReplayAdapterFailureOrigin) => {
      origins.set(key, origin);
    },
    write: (
      key: string,
      row: Omit<Parameters<typeof replayRowFailureLogRecord>[0], "origin">,
    ) => {
      log(
        replayRowFailureLogRecord({ ...row, origin: origins.get(key) ?? null }),
      );
      origins.delete(key);
    },
  };
};

/** Every successful real parse reaches the canonical provenance writer in apply mode. */
export const createBackgroundReplayRunner = ({
  rootDb,
  ingestionDb,
  getLease,
  assertSlot,
  store,
  log,
  adapterFor = getAdapter,
  readStoredRaw,
  signal,
  recordFailure = store.recordFailure,
}: BackgroundReplayRunnerOptions) => {
  const reports = new Map<string, ReplayRowReport>();
  const rowFailures = createRowFailureLog(log);
  const reportKey = (
    batch: Parameters<BackgroundReplayDependencies["replay"]>[0],
  ) => `${batch.id}:${batch.claimReadmission}`;
  const runner = {
    assertBatchOwnership: async (source) =>
      await fenceReplayCompletion({ signal, assertSlot, getLease, source }),
    replay: async (batch, { apply }) => {
      signal?.throwIfAborted();
      reports.delete(reportKey(batch));
      rowFailures.forget(reportKey(batch));
      const expectedRawS3Key = batch.sourceRawS3Key;
      if (expectedRawS3Key === null) {
        const report: ReplayRowReport = {
          id: batch.decisionId,
          caseNumber: "",
          language: "",
          outcome: REPLAY_ROW_OUTCOME.RETRYABLE,
          detail: "The legacy reservation has no captured raw input",
        };
        reports.set(reportKey(batch), report);
        return replaySingleRowReport(report);
      }
      const row = await readReservedReplayInput(rootDb, batch);
      // Recorded without a parse only when the row proves the whole write,
      // its citations included; any other row replays as usual.
      const recovered =
        row?.closed === false &&
        row.rawKey === expectedRawS3Key &&
        row.parsedInputCurrent &&
        storedCitationsCurrent(row) &&
        row.corpusMirrorStatus === CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED;
      if (!row || row.closed || row.rawKey === null || recovered) {
        const report: ReplayRowReport = {
          id: batch.decisionId,
          caseNumber: "",
          language: "",
          outcome: recovered
            ? REPLAY_ROW_OUTCOME.APPLIED
            : REPLAY_ROW_OUTCOME.UNCHANGED,
          ...(recovered ? { replayedSourceRawS3Key: expectedRawS3Key } : {}),
        };
        if (!recovered && row?.closed === false && row.rawKey === null) {
          report.outcome = REPLAY_ROW_OUTCOME.MISSING_PAYLOAD;
        }
        reports.set(reportKey(batch), report);
        return replaySingleRowReport(report);
      }
      if (supersededReplayInput(row, batch)) {
        const report: ReplayRowReport = {
          id: batch.decisionId,
          caseNumber: "",
          language: "",
          outcome: REPLAY_ROW_OUTCOME.RETRYABLE,
          detail: "The reserved raw input or parser was superseded",
        };
        reports.set(reportKey(batch), report);
        return replaySingleRowReport(report);
      }
      // replayOneRow also checks the row selected for each pass and binds
      // referenced object reads to its admitted envelope before using this cache.
      const owner = caseLawPayloadOwnerFromSelection({
        decisionId: row.id,
        generation: row.rawKey,
      });
      const { readStoredRawOnce, release } = readEachObjectOnce(
        readStoredRaw === undefined
          ? async (key) => await readBackgroundStoredRaw(owner, key, signal)
          : storedRawResultReader(readStoredRaw),
      );
      try {
        const adapter = adapterFor(batch.source.adapterKey);
        if (!adapter) {
          return panic("Enrolled replay adapter is missing");
        }
        const options = {
          adapter,
          scopedDb: ingestionDb,
          sourceId: batch.source.id,
          ...(signal === undefined
            ? {}
            : { signal, s3Policy: { mode: "replay-strict" as const, signal } }),
          scope: { type: "decision", decisionId: batch.decisionId } as const,
          bound: { type: "at-most", limit: 1 } as const,
          pageSize: 1,
          readStoredRawResult: readStoredRawOnce,
          expectedRawS3Key,
          rejectionPolicy: REPLAY_REJECTION_POLICY.REPORT,
          // Only a source in dry-run reads the preview's parts back: the
          // inspection before an enrolled write, and the write, read whether
          // the row would change and stop at the first reason.
          fieldPreview: !apply,
          onRow: ({ report: rowReport }) => {
            reports.set(reportKey(batch), rowReport);
          },
          onAdapterFailure: (origin) => {
            rowFailures.note(reportKey(batch), origin);
          },
        } satisfies Omit<ReplayCaseLawSourceOptions, "sourceLease">;
        // Every apply is preceded by a preview; rejection never reaches the writer.
        const preview = await replayCaseLawSource({
          ...options,
          sourceLease: null,
        });
        if (preview.type !== "ran") {
          return panic("Reserved replay decision could not be inspected");
        }
        if (preview.report.haltReason !== null) {
          return preview.report;
        }
        if (!apply || !previewAdmitsWrite(preview.report.outcomes)) {
          log({
            event: "case_law.replay.preview",
            sourceId: batch.source.id,
            decisionId: batch.decisionId,
            targetParserVersion: batch.targetParserVersion,
            outcomes: preview.report.outcomes,
            keptObservation: preview.report.keptObservation,
            rejections: preview.report.rejections,
            ...payloadChecksOf(preview.report),
            // What the write would change: flags and lengths, never text.
            fieldPreview: fieldPreviewOf(reports.get(reportKey(batch))),
            // What the outcome does not cover, on every row.
            notCompared: REPLAY_NOT_COMPARED,
          });
          return preview.report;
        }
        const claimed = getLease();
        if (claimed === null) {
          return panic("Replay apply lost its source lease");
        }
        // A failed dedicated lock session must stop work before any new remote or DB effect.
        const guardedLease = guardReplaySourceLease({
          signal,
          assertSlot,
          claimed,
        });
        const replayed = await replayCaseLawSource({
          ...options,
          sourceLease: guardedLease,
        });
        if (replayed.type !== "ran") {
          return panic("Reserved replay decision could not be applied");
        }
        return reportedWrite({ log, batch, report: replayed.report });
      } finally {
        // Thrown, aborted or returned: the row's bytes go with its call.
        release();
      }
    },
    replayFailureEvidence: createRetainedEvidenceReplay({
      ingestionDb,
      signal,
      assertSlot,
      getLease,
      store,
      log,
    }),
    completeBatch: async (batch, completion) => {
      const rowReport = reports.get(reportKey(batch));
      if (!rowReport) {
        panic("Replay completed without a row outcome");
      }
      await fenceReplayCompletion({ signal, assertSlot, getLease });
      const disposition = await store.completeBatch(batch, {
        ...completion,
        report: rowReport,
      });
      reports.delete(reportKey(batch));
      return disposition;
    },
    recordFailure: async (batch, failure) => {
      rowFailures.write(reportKey(batch), {
        sourceId: batch.source.id,
        decisionId: batch.decisionId,
        failure,
      });
      const replayedSourceRawS3Key = reports.get(
        reportKey(batch),
      )?.replayedSourceRawS3Key;
      const disposition = await recordFailure(batch, {
        ...failure,
        ...(replayedSourceRawS3Key === undefined
          ? {}
          : { replayedSourceRawS3Key }),
      });
      reports.delete(reportKey(batch));
      return disposition;
    },
  } satisfies Pick<
    BackgroundReplayDependencies,
    | "assertBatchOwnership"
    | "replay"
    | "replayFailureEvidence"
    | "completeBatch"
    | "recordFailure"
  >;
  return runner;
};
