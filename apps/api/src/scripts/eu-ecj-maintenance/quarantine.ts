import { panic, Result } from "better-result";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import * as v from "valibot";

import { isPlainTextQuarantineSourceDocumentId } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { TimeoutError } from "@stll/concurrency/with-timeout";
import { sha256Hex } from "@stll/sha256/bun";

import type { Transaction } from "@/api/db/root";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
} from "@/api/db/schema";
import {
  ECJ_LANGUAGES,
  type EcjCelexVariant,
  ecjSourceDocumentId,
  isValidCelex,
  reparseEcjQuarantine,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { processRecoveredDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { PROCESS_DECISION_RETRY_REASON } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { decisionRecoveryRowFingerprint } from "@/api/handlers/case-law/ingestion/pipeline/recovery-fence";
import { createSourceContractResolver } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import type { DecisionRecoveryFence } from "@/api/handlers/case-law/ingestion/pipeline/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  checkedPayloadReader,
  isStoredPayloadMismatch,
} from "@/api/lib/case-law/checked-payload-reader";
import { loadableDecisionSql } from "@/api/lib/case-law/loadable-decision";
import type { CaseLawIngestionHandle } from "@/api/lib/case-law/maintenance-lane";
import {
  type AdmittedPayloadReaders,
  caseLawPayloadOwnerFromSelection,
  readAdmittedCaseLawPayload,
} from "@/api/lib/case-law/payload-read-admission";
import { publishedCaseLawDecisionFor } from "@/api/lib/case-law/published-decisions-sql";
import { rowHoldsDocumentFor } from "@/api/lib/case-law/stored-payload";
import { ConcurrentModificationError } from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { storedObservationIsListingOnly } from "@/api/lib/legal-search/partial-observation-sql";
import { logger } from "@/api/lib/observability/logger";
import {
  fenceCaseLawSourceTransactions,
  maintenanceRawUploadAdmission,
  runTipDecisionStep,
  withTipAttemptJournal,
  writtenForTipSettlement,
} from "@/api/scripts/eu-ecj-maintenance/journal";
import {
  type Journal,
  MaintenanceJournalError,
} from "@/api/scripts/eu-ecj-maintenance/journal-file";

const digest = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u));
const quarantineCandidate = v.strictObject({
  id: v.pipe(v.string(), v.uuid()),
  identity: v.string(),
  rawDigest: digest,
  contentHash: digest,
  rowFingerprint: digest,
});
const quarantineReparseFailure = v.strictObject({
  identity: v.string(),
  type: v.literal("reparse-failed"),
  errorClass: v.string(),
});

export const quarantinePlanSchema = v.pipe(
  v.strictObject({
    version: v.literal(1),
    celex: v.pipe(v.string(), v.check(isValidCelex)),
    maxVariants: v.pipe(
      v.number(),
      v.safeInteger(),
      v.minValue(1),
      v.maxValue(ECJ_LANGUAGES.length),
    ),
    candidates: v.array(quarantineCandidate),
    notApplicable: v.array(quarantineReparseFailure),
  }),
  v.check(({ candidates, notApplicable, maxVariants }) => {
    const rows = [...candidates, ...notApplicable];
    return (
      rows.length <= maxVariants &&
      new Set(rows.map(({ identity }) => identity)).size === rows.length
    );
  }),
);

export type QuarantinePlan = v.InferOutput<typeof quarantinePlanSchema>;
type QuarantineCandidate = QuarantinePlan["candidates"][number];
type QuarantineReparseFailure = QuarantinePlan["notApplicable"][number];
export type QuarantineMirrorReport = {
  pendingMirrors: number;
  pendingMirrorsUnknown: number;
  pendingMirrorReadError?: string;
};
export const quarantinePlanDigest = (plan: QuarantinePlan) =>
  sha256Hex(
    JSON.stringify([
      plan.version,
      plan.celex,
      plan.maxVariants,
      plan.candidates.map(
        ({ id, identity, rawDigest, contentHash, rowFingerprint }) => [
          id,
          identity,
          rawDigest,
          contentHash,
          rowFingerprint,
        ],
      ),
      plan.notApplicable.map(({ identity, type, errorClass }) => [
        identity,
        type,
        errorClass,
      ]),
    ]),
  );

type QuarantineOptions = {
  celex: string;
  sourceId: SafeId<"caseLawSource">;
  ingestionDb: CaseLawIngestionHandle;
  maxVariants: number;
  signal: AbortSignal;
  healthy: () => Promise<boolean>;
  journal: Journal;
  readStoredRaw?: AdmittedPayloadReaders["readStoredRawFromS3"];
} & (
  | { mode: "plan" }
  | {
      mode: "apply";
      plan: QuarantinePlan;
      lease: CaseLawSourceIngestionLease;
      cleanupDb: CaseLawIngestionHandle;
      onSettlementFailure: (error: MaintenanceJournalError) => void;
      recoverDecision?: typeof processRecoveredDecision;
      resume?: boolean;
      onMirrorReport?: (report: QuarantineMirrorReport) => void;
    }
);

const attemptQuarantineWrite = async (
  options: Extract<QuarantineOptions, { mode: "apply" }>,
  variant: EcjCelexVariant,
  {
    input,
    fence,
    recordAttemptedOrder,
  }: {
    input: Parameters<typeof processRecoveredDecision>[0]["input"];
    fence: DecisionRecoveryFence;
    recordAttemptedOrder: (observationOrder: bigint) => void;
  },
) => {
  const { ingestionDb, journal, lease, signal, sourceId } = options;
  const recover = options.recoverDecision ?? processRecoveredDecision;
  const resolveSource = createSourceContractResolver(ingestionDb);
  const readWritten = writtenForTipSettlement(options.cleanupDb, lease);
  let written = false;
  const outcome = await withTipAttemptJournal({
    journal,
    onSettlementFailure: options.onSettlementFailure,
    readWritten: async (target, order) => {
      written = await readWritten(target, order);
      return written;
    },
    ingest: async (_variant, identifyWrite, evidence) => {
      await lease.beforeDatabaseMark();
      signal.throwIfAborted();
      const observationOrder = await allocateSourceObservationOrder({
        sourceId,
        scopedDb: ingestionDb,
        leaseToken: lease.leaseToken,
      });
      identifyWrite(observationOrder);
      // The pipeline can commit and throw before returning, so retain every
      // submitted order independently of its return and journal settlement.
      recordAttemptedOrder(observationOrder);
      return await runTipDecisionStep(
        signal,
        async () =>
          await recover(
            {
              input,
              sourceId,
              scopedDb: fenceCaseLawSourceTransactions(
                ingestionDb,
                lease,
                evidence.recordLeaseRefusal,
              ),
              rawUploadAdmission: maintenanceRawUploadAdmission(
                lease,
                evidence,
              ),
              observedAt: new Date(),
              observationOrder,
              signal,
              s3Policy: { mode: "maintenance-strict", signal },
              fence,
            },
            resolveSource,
          ),
      );
    },
    work: async (attempt) => await attempt(variant),
  });
  return { outcome, written };
};

const quarantinedWithinScope = () =>
  and(
    sql`${caseLawDecisions.caseNumber} ~ '^plaintext-quarantine:[0-9a-f]{64}$'`,
    storedObservationIsListingOnly(caseLawDecisions.metadata),
  );

const readQuarantineRows = async (
  ingestionDb: CaseLawIngestionHandle,
  sourceId: SafeId<"caseLawSource">,
  identities: string[],
  scope: { maxVariants: number; quarantinedOnly: boolean },
) =>
  await ingestionDb(
    async (tx) => await selectQuarantineRows(tx, sourceId, identities, scope),
  );

const selectQuarantineRows = (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
  identities: string[],
  scope: { maxVariants: number; quarantinedOnly: boolean },
) =>
  // sql-perf-allow: bounded by one source and at most 24 exact indexed source document IDs
  tx
    .select({
      id: caseLawDecisions.id,
      sourceDocumentId: caseLawDecisions.sourceDocumentId,
      language: caseLawDecisions.language,
      caseNumber: caseLawDecisions.caseNumber,
      court: caseLawDecisions.court,
      ecli: caseLawDecisions.ecli,
      decisionDate: caseLawDecisions.decisionDate,
      decisionType: caseLawDecisions.decisionType,
      sourceUrl: caseLawDecisions.sourceUrl,
      documentUrl: caseLawDecisions.documentUrl,
      sourceRaw: caseLawDecisions.sourceRaw,
      sourceRawContentType: caseLawDecisions.sourceRawContentType,
      sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
      sourceHash: caseLawDecisions.sourceHash,
      sourceHashVersion: caseLawDecisions.sourceHashVersion,
      sourceObservationOrder: caseLawDecisions.sourceObservationOrder,
      rowFingerprint: decisionRecoveryRowFingerprint(),
      published: publishedCaseLawDecisionFor(caseLawDecisions),
      holdsDocument: rowHoldsDocumentFor(caseLawDecisions),
      quarantined: storedObservationIsListingOnly(caseLawDecisions.metadata),
      matchingCount: sql<number>`(count(*) over ())::int`,
    })
    .from(caseLawDecisions)
    .where(
      and(
        eq(caseLawDecisions.sourceId, sourceId),
        inArray(caseLawDecisions.sourceDocumentId, identities),
        isNull(caseLawDecisions.redactedAt),
        isNull(caseLawDecisions.textWithdrawnAt),
        loadableDecisionSql(),
        scope.quarantinedOnly ? quarantinedWithinScope() : undefined,
      ),
    )
    .orderBy(caseLawDecisions.sourceDocumentId)
    .limit(scope.maxVariants);

type QuarantineRow = Awaited<ReturnType<typeof readQuarantineRows>>[number];

const matchesQuarantine = (
  row: QuarantineRow,
  candidate: QuarantineCandidate,
) =>
  row.id === candidate.id &&
  row.rowFingerprint === candidate.rowFingerprint &&
  row.quarantined === true &&
  isPlainTextQuarantineSourceDocumentId(row.caseNumber);

const atPlannedTarget = (row: QuarantineRow, candidate: QuarantineCandidate) =>
  row.published === true &&
  row.holdsDocument &&
  row.sourceHash === candidate.contentHash;

const parseRetainedQuarantine = (
  row: QuarantineRow,
  identity: string,
  raw: Uint8Array,
) => {
  const replay = reparseEcjQuarantine({
    raw,
    contentType: row.sourceRawContentType,
    sourceDocumentId: identity,
    caseNumber: row.caseNumber,
    language: row.language,
    court: row.court,
    ecli: row.ecli,
    decisionDate: row.decisionDate,
    decisionType: row.decisionType,
    sourceUrl: row.sourceUrl,
    documentUrl: row.documentUrl,
    metadata: {},
  });
  if (replay.type === "rejected") {
    return Result.err(replay.rejection);
  }
  const decision = replay.result;
  if (decision.plainTextOutcome.type === "item_build_failed") {
    return Result.err(decision.plainTextOutcome.error.reason);
  }
  return decision.sourceDocumentId === identity &&
    decision.isListingOnly !== true
    ? Result.ok(decision)
    : Result.err("document-or-identity");
};

const readQuarantineRaw = async (
  row: QuarantineRow,
  { signal, readStoredRaw }: QuarantineOptions,
) => {
  const owner = caseLawPayloadOwnerFromSelection({
    decisionId: row.id,
    generation: row.rowFingerprint,
  });
  const { sourceRawS3Key, sourceRaw } = row;
  const policy = { mode: "maintenance-strict", signal } as const;
  const raw = await readAdmittedCaseLawPayload(
    owner,
    async ({ readStoredRawFromS3 }) => {
      if (sourceRawS3Key === null) {
        return Result.ok(
          sourceRaw === null ? null : new TextEncoder().encode(sourceRaw),
        );
      }
      return await checkedPayloadReader(
        readStoredRaw ?? readStoredRawFromS3,
      ).read(sourceRawS3Key, undefined, signal, policy);
    },
  );
  signal.throwIfAborted();
  if (raw.isErr() && isStoredPayloadMismatch(raw.error)) {
    logger.warn("case_law.eu_ecj_quarantine.payload_mismatched", {
      decisionId: row.id,
      sourceDocumentId: row.sourceDocumentId,
      key: sourceRawS3Key,
    });
    return Result.err("payload-mismatch");
  }
  if (raw.isErr()) {
    return Result.err(
      TimeoutError.is(raw.error.cause) ? "raw-read-timeout" : "raw-read-failed",
    );
  }
  return raw.value === null ? Result.err("raw-missing") : Result.ok(raw.value);
};

type QuarantinePlanOptions = Extract<QuarantineOptions, { mode: "plan" }>;
type QuarantineApplyOptions = Extract<QuarantineOptions, { mode: "apply" }>;

const planQuarantine = async (
  options: QuarantinePlanOptions,
  identities: string[],
) => {
  const { celex, ingestionDb, sourceId, maxVariants, signal, healthy } =
    options;
  const rows = await readQuarantineRows(ingestionDb, sourceId, identities, {
    maxVariants,
    quarantinedOnly: true,
  });
  signal.throwIfAborted();
  // The window count is evaluated before LIMIT in the same statement.
  const count = rows[0]?.matchingCount ?? 0;
  if (count > maxVariants) {
    return { type: "quarantine-plan-over-cap", count, maxVariants } as const;
  }
  const candidates: QuarantineCandidate[] = [];
  const notApplicable: QuarantineReparseFailure[] = [];
  const failures: { identity: string; reason: string }[] = [];
  for (const row of rows) {
    const identity = row.sourceDocumentId;
    if (identity === null) {
      continue;
    }
    signal.throwIfAborted();
    if (!(await healthy())) {
      return { type: "held", reason: "load" } as const;
    }
    const raw = await readQuarantineRaw(row, options);
    if (raw.isErr()) {
      failures.push({ identity, reason: raw.error });
      continue;
    }
    const parsing = Result.try({
      try: () => parseRetainedQuarantine(row, identity, raw.value),
      catch: (error) => errorTag(error),
    });
    signal.throwIfAborted();
    if (parsing.isErr()) {
      notApplicable.push({
        identity,
        type: "reparse-failed",
        errorClass: parsing.error,
      });
      continue;
    }
    const parsed = parsing.value;
    if (parsed.isErr()) {
      failures.push({ identity, reason: parsed.error });
      continue;
    }
    candidates.push({
      id: row.id,
      identity,
      rawDigest: sha256Hex(raw.value),
      contentHash: parsed.value.rawHash,
      rowFingerprint: row.rowFingerprint,
    });
  }
  if (failures.length > 0) {
    return {
      type: "quarantine-plan-incomplete",
      attempted: rows.length,
      failures,
    } as const;
  }
  return {
    type: "quarantine-planned",
    plan: { version: 1, celex, maxVariants, candidates, notApplicable },
    attempted: rows.length,
    failures,
  } as const;
};

const alreadyAtTarget = {
  type: "already-at-target",
  reason: "readable-with-same-content-hash",
} as const;

const planChanged = (reason: string) =>
  ({ type: "plan-changed", reason }) as const;

const readCandidateState = async (
  { ingestionDb, sourceId, lease }: QuarantineApplyOptions,
  candidate: QuarantineCandidate,
) =>
  await fenceCaseLawSourceTransactions(
    ingestionDb,
    lease,
  )(async (tx) => {
    const [row] = await selectQuarantineRows(
      tx,
      sourceId,
      [candidate.identity],
      {
        maxVariants: 1,
        quarantinedOnly: false,
      },
    );
    if (row === undefined) {
      return planChanged("row-missing");
    }
    if (atPlannedTarget(row, candidate)) {
      return alreadyAtTarget;
    }
    return matchesQuarantine(row, candidate)
      ? ({ type: "reviewed-quarantine", row } as const)
      : planChanged("row-changed");
  });

const applyCandidate = async ({
  options,
  candidate,
  variant,
  recordAttemptedOrder,
}: {
  options: QuarantineApplyOptions;
  candidate: QuarantineCandidate;
  variant: EcjCelexVariant;
  recordAttemptedOrder: (observationOrder: bigint) => void;
}) => {
  const { signal } = options;
  const state = await readCandidateState(options, candidate);
  if (state.type !== "reviewed-quarantine") {
    return state;
  }
  const { row } = state;
  const raw = await readQuarantineRaw(row, options);
  if (raw.isErr()) {
    return { type: "failed", reason: raw.error } as const;
  }
  if (sha256Hex(raw.value) !== candidate.rawDigest) {
    return planChanged("stored-payload-changed");
  }
  const decision = parseRetainedQuarantine(row, candidate.identity, raw.value);
  if (decision.isErr() || decision.value.rawHash !== candidate.contentHash) {
    return planChanged("planned-content-changed");
  }
  if (!(await options.healthy())) {
    return { type: "held" } as const;
  }
  const { outcome, written } = await attemptQuarantineWrite(options, variant, {
    input: { ...decision.value, sourceRawBytes: raw.value },
    fence: {
      decisionId: row.id,
      sourceDocumentId: candidate.identity,
      sourceHash: row.sourceHash,
      sourceHashVersion: row.sourceHashVersion,
      sourceRawS3Key: row.sourceRawS3Key,
      sourceObservationOrder: row.sourceObservationOrder,
      rowFingerprint: row.rowFingerprint,
      quarantineCaseNumber: row.caseNumber,
    },
    recordAttemptedOrder,
  });
  signal.throwIfAborted();
  const reason =
    outcome.type === "pipeline-failed" ? outcome.reason : outcome.type;
  if (
    written &&
    outcome.type === "pipeline-failed" &&
    reason !== PROCESS_DECISION_RETRY_REASON.CONTENTION
  ) {
    return {
      type: "promoted",
      postCommitFailure: { step: "process-decision", errorClass: reason },
    } as const;
  }
  if (reason === "ConcurrentModificationError") {
    await options.lease.beforeDatabaseMark();
  }
  if (
    outcome.type !== "processed" &&
    reason !== PROCESS_DECISION_RETRY_REASON.CONTENTION
  ) {
    return { type: "failed", reason } as const;
  }

  const current = await readCandidateState(options, candidate);
  if (current.type === "already-at-target") {
    return written ? ({ type: "promoted" } as const) : alreadyAtTarget;
  }
  if (outcome.type !== "processed" && current.type === "plan-changed") {
    return planChanged("row-changed-during-apply");
  }
  return {
    type: "failed",
    reason: outcome.type === "processed" ? "promotion-unverified" : reason,
  } as const;
};

const readFencedQuarantineScope = async (
  options: QuarantineApplyOptions,
  identities: string[],
) =>
  await fenceCaseLawSourceTransactions(
    options.ingestionDb,
    options.lease,
  )((tx) =>
    tx
      .select({ identity: caseLawDecisions.sourceDocumentId })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.sourceId, options.sourceId),
          inArray(caseLawDecisions.sourceDocumentId, identities),
          isNull(caseLawDecisions.redactedAt),
          isNull(caseLawDecisions.textWithdrawnAt),
          loadableDecisionSql(),
          quarantinedWithinScope(),
        ),
      )
      .limit(ECJ_LANGUAGES.length),
  );

const attemptCandidate = async (
  input: Parameters<typeof applyCandidate>[0],
): Promise<Awaited<ReturnType<typeof applyCandidate>>> => {
  const journalState = { failed: false };
  const result = await Result.tryPromise({
    try: async () =>
      await applyCandidate({
        ...input,
        options: {
          ...input.options,
          journal: async (record) => {
            try {
              await input.options.journal(record);
            } catch (error) {
              journalState.failed = true;
              throw error;
            }
          },
        },
      }),
    catch: (error) => error,
  });
  if (journalState.failed) {
    if (result.isErr()) {
      throw result.error;
    }
    throw new MaintenanceJournalError({
      message: "Could not record the quarantine attempt",
    });
  }
  if (result.isOk()) {
    return result.value;
  }
  input.options.signal.throwIfAborted();
  if (
    MaintenanceJournalError.is(result.error) ||
    ConcurrentModificationError.is(result.error)
  ) {
    throw result.error;
  }
  return { type: "failed", reason: errorTag(result.error) };
};

const applyQuarantine = async (
  options: QuarantineApplyOptions,
  identities: ReadonlyMap<string, EcjCelexVariant["language"]>,
  attempted: Map<string, bigint>,
) => {
  const { celex, maxVariants, signal, plan, journal, resume } = options;
  const planned = plan.candidates.length;
  const reviewed = planned + plan.notApplicable.length;
  if (maxVariants !== plan.maxVariants) {
    return {
      type: "quarantine-plan-cap-changed",
      plannedCap: plan.maxVariants,
      maxVariants,
    } as const;
  }
  if (reviewed > maxVariants) {
    return {
      type: "quarantine-plan-over-cap",
      count: reviewed,
      maxVariants,
    } as const;
  }
  const allIdentities = [...identities.keys()];
  const quarantined = await readFencedQuarantineScope(options, allIdentities);
  const plannedIdentities = [...plan.candidates, ...plan.notApplicable].map(
    ({ identity }) => identity,
  );
  const knownPlanned = new Set(
    plannedIdentities.filter((identity) => identities.has(identity)),
  );
  const unplanned = quarantined.filter(
    ({ identity }) => identity === null || !knownPlanned.has(identity),
  ).length;
  if (unplanned > 0 && resume !== true) {
    return { type: "quarantine-plan-changed", unplanned, writes: 0 } as const;
  }
  await journal({ type: "quarantine-apply-admitted", unplanned });
  const counts = {
    planned,
    promotedThisRun: 0,
    postCommitFailures: 0,
    alreadyAtTarget: 0,
    planChanged: 0,
    failed: 0,
  };
  let held = false;
  // Each language has its own row and transaction. A different payload in one
  // language cannot authorize a write to it or invalidate the other languages.
  for (const candidate of plan.candidates) {
    signal.throwIfAborted();
    held ||= !(await options.healthy());
    const { identity } = candidate;
    const language = identities.get(identity);
    let outcome: Awaited<ReturnType<typeof attemptCandidate>>;
    if (held) {
      outcome = { type: "held" };
    } else if (language === undefined) {
      outcome = planChanged("identity-outside-scope");
    } else {
      outcome = await attemptCandidate({
        options,
        candidate,
        variant: { celex, language },
        recordAttemptedOrder: (observationOrder) => {
          attempted.set(identity, observationOrder);
        },
      });
    }
    await journal({ type: "quarantine-candidate", identity, outcome });
    switch (outcome.type) {
      case "promoted":
        counts.promotedThisRun++;
        if ("postCommitFailure" in outcome) {
          counts.postCommitFailures++;
        }
        break;
      case "already-at-target":
        counts.alreadyAtTarget++;
        break;
      case "plan-changed":
        counts.planChanged++;
        break;
      case "held":
        held = true;
        counts.failed++;
        break;
      case "failed":
        counts.failed++;
        break;
    }
  }
  if (
    counts.promotedThisRun +
      counts.alreadyAtTarget +
      counts.planChanged +
      counts.failed !==
    planned
  ) {
    panic("Quarantine outcomes must account for every planned language");
  }
  if (held) {
    return { type: "held", reason: "load", ...counts } as const;
  }
  // The final whole-document count is separate from the planned outcomes.
  // It can include failed planned versions and versions outside the plan.
  const remaining = (await readFencedQuarantineScope(options, allIdentities))
    .length;
  if (remaining > 0) {
    return { type: "quarantine-remaining", remaining, ...counts } as const;
  }
  return {
    type:
      counts.postCommitFailures > 0 ||
      counts.planChanged > 0 ||
      counts.failed > 0 ||
      plan.notApplicable.length > 0
        ? "quarantine-incomplete"
        : "quarantine-complete",
    remaining,
    ...counts,
  } as const;
};

const readPendingMirrors = async (
  { cleanupDb, sourceId }: QuarantineApplyOptions,
  attempted: ReadonlyMap<string, bigint>,
): Promise<QuarantineMirrorReport> => {
  if (attempted.size === 0) {
    return { pendingMirrors: 0, pendingMirrorsUnknown: 0 };
  }
  const pending = await Result.tryPromise({
    try: async () =>
      await cleanupDb(
        async (tx) =>
          await tx
            .select({
              identity: caseLawDecisions.sourceDocumentId,
              order: caseLawDecisions.sourceObservationOrder,
            })
            .from(caseLawDecisions)
            .where(
              and(
                eq(caseLawDecisions.sourceId, sourceId),
                inArray(caseLawDecisions.sourceDocumentId, [
                  ...attempted.keys(),
                ]),
                eq(
                  caseLawDecisions.corpusMirrorStatus,
                  CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
                ),
                isNull(caseLawDecisions.redactedAt),
              ),
            ),
      ),
    catch: (error) => errorTag(error),
  });
  if (pending.isErr()) {
    return {
      pendingMirrors: 0,
      pendingMirrorsUnknown: attempted.size,
      pendingMirrorReadError: pending.error,
    };
  }
  return {
    pendingMirrors: pending.value.filter(
      ({ identity, order }) =>
        identity !== null && attempted.get(identity) === order,
    ).length,
    pendingMirrorsUnknown: 0,
  };
};

export const runQuarantineReplay = async (options: QuarantineOptions) => {
  const { celex, signal } = options;
  signal.throwIfAborted();
  const identities = new Map(
    ECJ_LANGUAGES.flatMap((language) => {
      const identity = ecjSourceDocumentId(celex, language.toLowerCase());
      return identity === undefined ? [] : [[identity, language] as const];
    }),
  );
  if (options.mode === "plan") {
    return await planQuarantine(options, [...identities.keys()]);
  }
  const attempted = new Map<string, bigint>();
  const result = await Result.tryPromise({
    try: async () => await applyQuarantine(options, identities, attempted),
    catch: (error) => error,
  });
  // The cleanup reader is bounded independently so an abort after commit
  // still leaves mirror evidence in the operator summary.
  const mirror = await readPendingMirrors(options, attempted);
  options.onMirrorReport?.(mirror);
  if (result.isErr()) {
    throw result.error;
  }
  return { ...result.value, ...mirror };
};
