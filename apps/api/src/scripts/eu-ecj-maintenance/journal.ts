import { Result } from "better-result";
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
export const fenceCaseLawSourceTransactions =
  (
    scopedDb: CaseLawIngestionHandle,
    lease: CaseLawSourceIngestionLease,
    onRefusal?: () => void,
  ): CaseLawIngestionHandle =>
  async (work) =>
    await scopedDb(async (tx) => {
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
      return await work(tx);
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
  return written.value.status === PROCESS_DECISION_STATUS.COMPLETE
    ? { type: "processed" }
    : { type: "pipeline-failed", reason: written.value.reason };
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
const inheritedQuarantineWrites = v.object({
  identities: v.pipe(v.array(v.string()), v.maxLength(24)),
});

export const readQuarantineResume = async (
  path: string,
  scope: { celex: string; planDigest: string; identities: ReadonlySet<string> },
) => {
  const file = await openJournalForRecovery(path);
  try {
    if ((await file.stat()).size > MAX_JOURNAL_BYTES) {
      throw new MaintenanceJournalError({
        message: "Expected a bounded maintenance results file",
      });
    }
    const { records } = readJournalRecords(await file.readFile("utf-8"));
    // Attribute only the contiguous, checksummed prefix. An interrupted tail
    // may lose attribution without preventing the separate target-state check.
    const broken = records.findIndex(
      ({ sequence, linked }, index) => !linked || sequence !== index + 1,
    );
    const prefix = broken === -1 ? records : records.slice(0, broken);
    const header = v.safeParse(quarantineResumeScope, prefix[0]?.record);
    if (
      !header.success ||
      header.output.celex !== scope.celex ||
      header.output.planDigest !== scope.planDigest ||
      !prefix.some(({ record }) => record.type === "quarantine-apply-admitted")
    ) {
      throw new MaintenanceJournalError({
        message: "Expected an admitted apply journal for this quarantine plan",
      });
    }
    if (
      !prefix.some(({ record }) => record.type === "journal-stop") &&
      journalOwnerMayBeAlive(header.output.owner)
    ) {
      throw new MaintenanceJournalError({
        reason: "owner-may-be-alive",
        message: "Cannot establish that the prior applying process has stopped",
      });
    }
    const written = new Set<string>();
    const intents = new Map<string, string>();
    for (const { record } of prefix) {
      if (record.type === "quarantine-prior-written") {
        const inherited = v.safeParse(inheritedQuarantineWrites, record);
        if (inherited.success) {
          for (const identity of inherited.output.identities) {
            if (scope.identities.has(identity)) {
              written.add(identity);
            }
          }
        }
      }
      if (record.type !== "intent" && record.type !== "settled") {
        continue;
      }
      const parsed = v.safeParse(attemptRecord, record);
      if (!parsed.success || parsed.output.variant.celex !== scope.celex) {
        continue;
      }
      const { attemptId, variant } = parsed.output;
      const identity = ecjListingIdentity(variant);
      if (
        identity.type !== "document" ||
        !scope.identities.has(identity.sourceDocumentId)
      ) {
        continue;
      }
      if (record.type === "intent") {
        intents.set(attemptId, identity.sourceDocumentId);
      } else if (intents.get(attemptId) === identity.sourceDocumentId) {
        intents.delete(attemptId);
        const outcome = v.safeParse(settlementType, record["outcome"]);
        if (
          outcome.success &&
          outcome.output.type === "written" &&
          record["recovered"] !== true
        ) {
          written.add(identity.sourceDocumentId);
        }
      }
    }
    return written;
  } finally {
    await file.close();
  }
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
    const { records, damage, tail } = readJournalRecords(
      await file.readFile("utf-8"),
    );
    const first = records.at(0);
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
    for (const { variant, attemptId } of pending.values()) {
      signal.throwIfAborted();
      const outcome = await settleRecovery(variant, readHeld);
      await append({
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
    await append(summary);
    return summary;
  } finally {
    await file.close();
  }
};
