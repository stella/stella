import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { listingIdentityKey } from "@stll/case-law-ingestion-core/ingestion-types";

import { caseLawDecisions } from "@/api/db/schema";
import {
  type EcjCelexVariant,
  ecjListingIdentity,
  isValidCelex,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import type { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import type { CaseLawIngestionHandle } from "@/api/lib/case-law/maintenance-lane";
import { lockCaseLawSourceIngestionLease } from "@/api/lib/db/aggregate-lock";
import { fenceTransactions } from "@/api/lib/db/fenced-transaction";
import { ConcurrentModificationError } from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  appendJournal,
  type Journal,
  journalOwnerMayBeAlive,
  journalOwnerSchema,
  MaintenanceJournalError,
  openJournalForRecovery,
  openJournalForResume,
  readJournalRecords,
} from "@/api/scripts/eu-ecj-maintenance/journal-file";
import {
  tipVariantSchema,
  tipWindowSchema,
  type TipWriteOutcome,
} from "@/api/scripts/eu-ecj-maintenance/tip";

type AttemptOutcome = TipWriteOutcome | { type: "interrupted"; reason: string };
type HeldReader = (
  variants: readonly EcjCelexVariant[],
) => Promise<ReadonlySet<string>>;
type WrittenReader = (
  variant: EcjCelexVariant,
  observationOrder: bigint,
) => Promise<boolean>;

/** Hold the shared source fence until each transaction commits. */
export const fenceCaseLawSourceTransactions = (
  scopedDb: CaseLawIngestionHandle,
  lease: CaseLawSourceIngestionLease,
  onRefusal?: () => void,
): CaseLawIngestionHandle =>
  fenceTransactions({
    open: scopedDb,
    enter: async (tx) => {
      const owned = await lockCaseLawSourceIngestionLease({
        tx,
        sourceId: lease.source.id,
        leaseToken: lease.leaseToken,
        // Compatible with the graph writer's foreign-key KEY SHARE. A lease
        // takeover still updates this row and waits for this transaction.
        strength: "no key update",
      });
      if (!owned) {
        onRefusal?.();
        throw new ConcurrentModificationError({
          message: "Case-law source ingestion lease was lost before write",
        });
      }
    },
  });

/** A lease and the run's exact observation order attribute the committed row. */
export const writtenForTipSettlement =
  (
    cleanupDb: CaseLawIngestionHandle,
    lease: CaseLawSourceIngestionLease,
  ): WrittenReader =>
  async (variant, observationOrder) => {
    const identity = ecjListingIdentity(variant);
    if (identity.type !== "document") {
      return false;
    }
    const fencedDb = fenceCaseLawSourceTransactions(cleanupDb, lease);
    return await fencedDb(async (tx) => {
      const sourceId = lease.source.id;
      const found = await tx
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(
          and(
            eq(caseLawDecisions.sourceId, sourceId),
            eq(caseLawDecisions.sourceDocumentId, identity.sourceDocumentId),
            eq(caseLawDecisions.sourceObservationOrder, observationOrder),
          ),
        )
        .limit(1);
      return found.length === 1;
    });
  };

export type TipRawEvidence = {
  recordIntent: (key: string) => Promise<void>;
  recordCreated: (key: string) => void;
  recordAttached: () => void;
  recordLeaseRefusal: () => void;
};

export const maintenanceRawUploadAdmission = (
  lease: CaseLawSourceIngestionLease,
  evidence: TipRawEvidence,
) => ({
  beforeUpload: async (key: string) => {
    await evidence.recordIntent(key);
    const admitted = await Result.tryPromise({
      try: async () => await lease.beforeDatabaseMark(),
      catch: (error) => error,
    });
    if (admitted.isErr()) {
      if (ConcurrentModificationError.is(admitted.error)) {
        evidence.recordLeaseRefusal();
      }
      throw admitted.error;
    }
  },
  onCreated: evidence.recordCreated,
  onAttached: evidence.recordAttached,
});

export const runTipDecisionStep = async (
  signal: AbortSignal,
  process: () => ReturnType<typeof processDecision>,
): Promise<TipWriteOutcome> => {
  const attempted = await Result.tryPromise({
    try: process,
    catch: (error) => error,
  });
  if (attempted.isErr()) {
    signal.throwIfAborted();
    return { type: "pipeline-failed", reason: errorTag(attempted.error) };
  }
  const written = attempted.value;
  if (written.isErr()) {
    return { type: "pipeline-failed", reason: errorTag(written.error) };
  }
  const outcome = written.value;
  switch (outcome.status) {
    case PROCESS_DECISION_STATUS.COMPLETE:
      return { type: "processed" };
    case PROCESS_DECISION_STATUS.RETRYABLE:
      return { type: "pipeline-failed", reason: outcome.reason };
    default:
      outcome satisfies never;
      return panic("Unhandled decision write status");
  }
};

type TipAttemptJournal<T> = {
  journal: Journal;
  onSettlementFailure?: (error: MaintenanceJournalError) => void;
  readWritten: WrittenReader;
  ingest: (
    variant: EcjCelexVariant,
    identifyWrite: (order: bigint) => void,
    rawEvidence: TipRawEvidence,
  ) => Promise<TipWriteOutcome>;
  work: (
    attempt: (variant: EcjCelexVariant) => Promise<TipWriteOutcome>,
  ) => Promise<T>;
};

const settleAttempt = async (
  variant: EcjCelexVariant,
  readWritten: WrittenReader,
  observationOrder: bigint | undefined,
) => {
  if (observationOrder === undefined) {
    return { type: "not-written" } as const;
  }
  const result = await Result.tryPromise(
    async () => await readWritten(variant, observationOrder),
  );
  if (result.isErr()) {
    return { type: "unverified", reason: errorTag(result.error) } as const;
  }
  return result.value
    ? ({ type: "written" } as const)
    : ({ type: "unverified", reason: "observation-not-confirmed" } as const);
};

/** A durable intent precedes each attempt. Its settlement precedes the next. */
export const withTipAttemptJournal = async <T>({
  journal,
  onSettlementFailure,
  readWritten,
  ingest,
  work,
}: TipAttemptJournal<T>): Promise<T> =>
  await work(async (variant) => {
    const attemptId = Bun.randomUUIDv7();
    await journal({ type: "intent", variant, attemptId });
    let observationOrder: bigint | undefined;
    const created = new Set<string>();
    let leaseRefused = false;
    const rawEvidence: TipRawEvidence = {
      recordIntent: async (key) =>
        await journal({ type: "raw-upload-intent", variant, attemptId, key }),
      recordCreated: (key) => {
        created.add(key);
      },
      recordAttached: () => {
        created.clear();
      },
      recordLeaseRefusal: () => {
        leaseRefused = true;
      },
    };
    const result = await Result.tryPromise(
      async () =>
        await ingest(
          variant,
          (order) => {
            observationOrder = order;
          },
          rawEvidence,
        ),
    );
    const pipeline: AttemptOutcome = result.isErr()
      ? { type: "interrupted", reason: errorTag(result.error) }
      : result.value;
    const outcome = await settleAttempt(variant, readWritten, observationOrder);
    const settled = await Result.tryPromise(
      async () =>
        await journal({
          type: "settled",
          variant,
          attemptId,
          outcome,
          pipeline,
          observationOrder: observationOrder?.toString(),
          ...(leaseRefused && created.size > 0
            ? { orphanRawObjectKeys: [...created].toSorted() }
            : {}),
        }),
    );
    if (settled.isErr()) {
      const failure = new MaintenanceJournalError({
        reason: "settlement-write-failed",
        attemptId,
        ...(pipeline.type === "pipeline-failed"
          ? {
              pipelineFailure: {
                type: "failed",
                step: "process-decision",
                errorClass: pipeline.reason,
                attemptId,
              },
            }
          : {}),
        message: "Could not append the current attempt settlement",
        cause: settled.error,
      });
      onSettlementFailure?.(failure);
      throw failure;
    }
    if (result.isErr()) {
      throw result.error;
    }
    return result.value;
  });

const settleRecovery = async (
  variant: EcjCelexVariant,
  readHeld: HeldReader,
) => {
  const key = listingIdentityKey(ecjListingIdentity(variant));
  if (key === null) {
    return { type: "unverified", reason: "invalid-identity" } as const;
  }
  const held = await Result.tryPromise(async () => await readHeld([variant]));
  if (held.isErr()) {
    return { type: "unverified", reason: errorTag(held.error) } as const;
  }
  return held.value.has(key)
    ? ({ type: "held-at-recovery", writer: "unknown" } as const)
    : ({ type: "unverified", reason: "no-held-detail" } as const);
};

const MAX_JOURNAL_BYTES = 2 * 1024 * 1024;
const attemptRecord = v.object({
  variant: tipVariantSchema,
  attemptId: v.pipe(v.string(), v.uuid()),
});
const applyScope = v.variant("type", [
  v.object({
    type: v.literal("apply-scope"),
    window: tipWindowSchema,
    owner: journalOwnerSchema,
  }),
  v.object({
    type: v.literal("quarantine-apply-scope"),
    celex: v.pipe(v.string(), v.check(isValidCelex)),
    owner: journalOwnerSchema,
  }),
]);
const settlementType = v.object({
  type: v.picklist([
    "written",
    "not-written",
    "unverified",
    "held-at-recovery",
  ]),
});

const quarantineResumeScope = v.object({
  type: v.literal("quarantine-apply-scope"),
  celex: v.string(),
  planDigest: v.string(),
  owner: journalOwnerSchema,
});
const tornSegmentSchema = v.strictObject({
  offset: v.number(),
  length: v.number(),
  sha256: v.string(),
});

const readQuarantineResume = async (path: string) => {
  try {
    const file = await openJournalForResume(path);
    try {
      if ((await file.stat()).size > MAX_JOURNAL_BYTES) {
        throw new MaintenanceJournalError({
          message: "Expected a bounded maintenance results file",
        });
      }
      return readJournalRecords(await file.readFile());
    } finally {
      await file.close();
    }
  } catch (error) {
    if (MaintenanceJournalError.is(error)) {
      throw error;
    }
    throw new MaintenanceJournalError({
      reason: "resume-journal-unreadable",
      message: "Could not read the quarantine resume journal",
      cause: error,
    });
  }
};

const assertQuarantineJournalDamage = ({
  records,
  damage,
  tornTailLine,
  tornSegments,
}: ReturnType<typeof readJournalRecords>) => {
  const recordsByLine = new Map(
    records.map(({ line, record }) => [line, record]),
  );
  const invalid = damage.find(({ type, line }) => {
    if (type !== "damaged-record") {
      return true;
    }
    if (line === tornTailLine) {
      return false;
    }
    const segment = tornSegments.get(line);
    const next = recordsByLine.get(line + 1);
    if (
      segment === undefined ||
      next === undefined ||
      (next.type !== "journal-recovered" &&
        !(next.type === "settled" && next["recovered"] === true))
    ) {
      return true;
    }
    const acknowledgement = v.safeParse(
      tornSegmentSchema,
      next["recoveredTornSegment"],
    );
    return (
      !acknowledgement.success ||
      acknowledgement.output.offset !== segment.offset ||
      acknowledgement.output.length !== segment.length ||
      acknowledgement.output.sha256 !== segment.sha256
    );
  });
  if (invalid !== undefined) {
    throw new MaintenanceJournalError({
      reason: "resume-journal-damaged",
      message: `Quarantine journal has ${invalid.type} at line ${invalid.line}. It cannot be made resumable. Start a new plan and journal.`,
    });
  }
};

/** Validate continuity with an admitted run of this plan. */
export const validateQuarantineResume = async (
  path: string,
  scope: { celex: string; planDigest: string },
): Promise<void> => {
  const parsed = await readQuarantineResume(path);
  assertQuarantineJournalDamage(parsed);
  const { records } = parsed;
  const header = v.safeParse(quarantineResumeScope, records[0]?.record);
  if (
    !header.success ||
    header.output.celex !== scope.celex ||
    header.output.planDigest !== scope.planDigest ||
    !records.some(({ record }) => record.type === "quarantine-apply-admitted")
  ) {
    throw new MaintenanceJournalError({
      message: "Expected an admitted apply journal for this quarantine plan",
    });
  }
  if (
    !records.some(({ record }) => record.type === "journal-stop") &&
    journalOwnerMayBeAlive(header.output.owner)
  ) {
    throw new MaintenanceJournalError({
      reason: "owner-may-be-alive",
      message: "Cannot establish that the prior applying process has stopped",
    });
  }
};

const readRecoveryScope = (parsed: ReturnType<typeof readJournalRecords>) => {
  const first = parsed.records.at(0);
  if (
    first?.sequence === 1 &&
    (first.record.type === "plan-scope" ||
      first.record.type === "quarantine-plan-scope")
  ) {
    throw new MaintenanceJournalError({
      message: "Expected a maintenance apply results journal",
    });
  }
  const header = v.safeParse(
    applyScope,
    first?.sequence === 1 && first.linked ? first.record : undefined,
  );
  if (header.success && header.output.type === "quarantine-apply-scope") {
    assertQuarantineJournalDamage(parsed);
  }
  return header;
};

export const recoverJournal = async ({
  path,
  maxVariants,
  signal,
  readHeld,
}: {
  path: string;
  maxVariants: number;
  signal: AbortSignal;
  readHeld: HeldReader;
}) => {
  const file = await openJournalForRecovery(path);
  try {
    const stat = await file.stat();
    if (stat.size > MAX_JOURNAL_BYTES) {
      throw new MaintenanceJournalError({
        message: "Expected a bounded maintenance results file",
      });
    }
    const parsed = readJournalRecords(await file.readFile());
    const { records, damage, tail, tornTailLine, tornSegments } = parsed;
    const header = readRecoveryScope(parsed);
    const intents: v.InferOutput<typeof attemptRecord>[] = [];
    const pending = new Map<string, v.InferOutput<typeof attemptRecord>>();
    const settlements = new Map<
      string,
      v.InferOutput<typeof settlementType>["type"]
    >();
    for (const { line, record } of records) {
      if (record.type !== "intent" && record.type !== "settled") {
        continue;
      }
      const attempt = v.safeParse(attemptRecord, record);
      if (!attempt.success) {
        damage.push({ type: "damaged-record", line });
        continue;
      }
      const { attemptId, variant } = attempt.output;
      if (
        header.success &&
        header.output.type === "quarantine-apply-scope" &&
        header.output.celex !== variant.celex
      ) {
        damage.push({ type: "damaged-record", line });
        continue;
      }
      const key = listingIdentityKey(ecjListingIdentity(variant));
      if (key === null) {
        damage.push({ type: "damaged-record", line });
        continue;
      }
      if (record.type === "intent") {
        if (pending.has(attemptId) || settlements.has(attemptId)) {
          damage.push({ type: "damaged-record", line });
          continue;
        }
        intents.push(attempt.output);
        pending.set(attemptId, attempt.output);
        continue;
      }
      const outcome = v.safeParse(settlementType, record["outcome"]);
      if (!outcome.success) {
        damage.push({ type: "damaged-record", line });
        continue;
      }
      const intent = pending.get(attemptId);
      if (
        intent === undefined ||
        listingIdentityKey(ecjListingIdentity(intent.variant)) !== key
      ) {
        continue;
      }
      pending.delete(attemptId);
      settlements.set(attemptId, outcome.output.type);
    }
    const damageByLine = damage.toSorted((a, b) => a.line - b.line);
    if (!header.success) {
      return {
        type: "damaged-header",
        intents,
        settled: 0,
        damage: damageByLine,
        requests: 0,
      } as const;
    }
    const stopped = records.some(
      ({ record }) => record.type === "journal-stop",
    );
    if (!stopped && journalOwnerMayBeAlive(header.output.owner)) {
      throw new MaintenanceJournalError({
        reason: "owner-may-be-alive",
        message:
          "Cannot establish that the journal's applying process has stopped",
      });
    }
    if (pending.size > maxVariants) {
      throw new MaintenanceJournalError({
        message: "Unsettled intents exceed the recovery variant cap",
      });
    }
    signal.throwIfAborted();
    const append = appendJournal(file, tail);
    let tornAtEnd =
      tornTailLine === undefined ? undefined : tornSegments.get(tornTailLine);
    const appendRecovery = async (record: Record<string, unknown>) => {
      await append({
        ...record,
        ...(tornAtEnd === undefined ? {} : { recoveredTornSegment: tornAtEnd }),
      });
      tornAtEnd = undefined;
    };
    for (const { variant, attemptId } of pending.values()) {
      signal.throwIfAborted();
      const outcome = await settleRecovery(variant, readHeld);
      await appendRecovery({
        type: "settled",
        variant,
        attemptId,
        outcome,
        recovered: true,
      });
      settlements.set(attemptId, outcome.type);
    }
    const states = [...settlements.values()];
    const summary = {
      type: "journal-recovered" as const,
      settled: pending.size,
      written: states.filter((status) => status === "written").length,
      heldAtRecovery: states.filter((status) => status === "held-at-recovery")
        .length,
      unverified: states.filter((status) => status === "unverified").length,
      damage: damageByLine,
      requests: 0,
    };
    await appendRecovery(summary);
    return summary;
  } finally {
    await file.close();
  }
};
