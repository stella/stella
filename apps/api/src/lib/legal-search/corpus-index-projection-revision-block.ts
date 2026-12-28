import { type InferOk, panic, Result, UnhandledException } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import { chunk as chunkItems } from "@stll/concurrency/chunk";
import { loadOnce } from "@stll/concurrency/load-once";
import { CorpusDocumentLanguageUndeclaredError } from "@stll/legal-morphology/corpus-language";

import { corpusIndexProjectionStates } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  readAdmittedCaseLawSizedAst,
  readAdmittedCaseLawText,
} from "@/api/lib/case-law/payload-read-admission";
import type { UsProvisionKeys } from "@/api/lib/case-law/us-provision-keys";
import { PayloadBudgetError } from "@/api/lib/compression";
import type { ChunkBudgetError } from "@/api/lib/corpus-index/chunking";
import { settleBoth } from "@/api/lib/corpus-index/core";
import {
  MAX_TRANSPORT_WRAPPER_DEPTH,
  TRANSPORT_WRAPPERS,
} from "@/api/lib/errors/handler-error-resolution";
import type { StoredCorpusValidationError } from "@/api/lib/errors/tagged-errors";
import { corpusIndexDecisionTerms } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  buildCorpusProjection,
  type LegislationCut,
  legislationCutOf,
} from "@/api/lib/legal-search/corpus-index-projection-builder";
import {
  type CorpusProjectionCanonicalInvalid,
  corpusProjectionQuarantineMessage,
} from "@/api/lib/legal-search/corpus-index-projection-canonical-invalid";
import {
  CORPUS_PROJECTION_REPAIR_BATCH_SIZE,
  type CorpusIndexProjectionSubject,
  CorpusIndexProjectionSubjectMissingError,
  reconcileCorpusProjectionDesiredStatesTx,
  reconcileCorpusProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import {
  type CorpusProjectionAppendEntry,
  planCorpusProjectionAppendRequests,
} from "@/api/lib/legal-search/corpus-index-projection-engine";
import {
  type CorpusProjectionMaterial,
  type CorpusProjectionMaterialsResult,
  readReservedCorpusProjectionMaterialsTx,
} from "@/api/lib/legal-search/corpus-index-projection-materials";
import { quarantineCanonicalInvalidCorpusProjectionStatesTx } from "@/api/lib/legal-search/corpus-index-projection-state-work";
import {
  classifyCorpusProjectionReservationFailureTx,
  CORPUS_PROJECTION_RETRY_ATTEMPT_LIMIT_MAX,
  CORPUS_PROJECTION_RETRY_ATTEMPT_LIMIT_MIN,
  CORPUS_PROJECTION_RETRY_MAX_MS,
  CORPUS_PROJECTION_RETRY_MIN_MS,
  CORPUS_PROJECTION_STORE_MAX_BATCH_SIZE,
  type CorpusProjectionCancelDisposition,
  type CorpusProjectionIntentLease,
  type CorpusProjectionReservationFailure,
  type CorpusProjectionSettledReservations,
  releaseCorpusProjectionReservationForQuarantineTx,
  settleCorpusProjectionReservationsTx,
} from "@/api/lib/legal-search/corpus-index-projection-store";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { readCorpusTombstones } from "@/api/lib/legal-search/corpus-reads";
import {
  readCorpusAtAuthoritativePointer,
  readCorpusForRecovery,
  type SizedCorpusAst,
} from "@/api/lib/legal-search/corpus-storage";
import {
  type CorpusTombstoneReader,
  prefetchCorpusTombstones,
} from "@/api/lib/legal-search/corpus-tombstones";
import {
  readLegislationProjectionAst,
  readLegislationProjectionText,
} from "@/api/lib/legal-search/legislation-version-blocks";
import type { StoredAstOutcome } from "@/api/lib/legal-search/stored-ast-outcome";
import { logger } from "@/api/lib/observability/logger";
import type { IngestionTransactionRunner } from "@/api/lib/replay-safe-ingestion";
import { S3ObjectBudgetError } from "@/api/lib/s3";
import {
  brandPersistedCaseLawDecisionId,
  brandPersistedLegislationDocumentId,
} from "@/api/lib/safe-id-boundaries";

/**
 * What both delivery paths of a reserved revision share: reading its payload,
 * building its documents once, and settling a reservation that never reached
 * a start. The ingest-API executor and the offline build differ only in how a
 * started block travels to the engine.
 */
type ProjectionTransactionRunner = IngestionTransactionRunner<Transaction>;

export const mapSequentially = async <Input, Output>(
  values: readonly Input[],
  operation: (value: Input) => Promise<Output>,
  index = 0,
  outputs: Output[] = [],
): Promise<Output[]> => {
  const value = values.at(index);
  if (value === undefined) {
    return outputs;
  }
  outputs.push(await operation(value));
  return mapSequentially(values, operation, index + 1, outputs);
};

const CORPUS_PROJECTION_PAYLOAD_READ_CONCURRENCY_MAX = 32;

/** How payload reads may run, and how a failed one is retried. */
export type CorpusProjectionPayloadPolicy = {
  payloadReadConcurrency: number;
  retryDelayMs: number;
  payloadRetryLimit: number;
};

export const validateCorpusProjectionPayloadPolicy = ({
  payloadReadConcurrency,
  retryDelayMs,
  payloadRetryLimit,
}: CorpusProjectionPayloadPolicy): void => {
  if (
    !Number.isSafeInteger(payloadReadConcurrency) ||
    payloadReadConcurrency < 1 ||
    payloadReadConcurrency > CORPUS_PROJECTION_PAYLOAD_READ_CONCURRENCY_MAX
  ) {
    panic(
      `Corpus projection payload read concurrency must be an integer from 1 to ${CORPUS_PROJECTION_PAYLOAD_READ_CONCURRENCY_MAX}`,
    );
  }
  if (
    !Number.isSafeInteger(retryDelayMs) ||
    retryDelayMs < CORPUS_PROJECTION_RETRY_MIN_MS ||
    retryDelayMs > CORPUS_PROJECTION_RETRY_MAX_MS
  ) {
    panic(
      `Corpus projection retry delay must be an integer from ${CORPUS_PROJECTION_RETRY_MIN_MS} to ${CORPUS_PROJECTION_RETRY_MAX_MS} milliseconds`,
    );
  }
  if (
    !Number.isSafeInteger(payloadRetryLimit) ||
    payloadRetryLimit < CORPUS_PROJECTION_RETRY_ATTEMPT_LIMIT_MIN ||
    payloadRetryLimit > CORPUS_PROJECTION_RETRY_ATTEMPT_LIMIT_MAX
  ) {
    panic(
      `Corpus projection payload retry limit must be an integer from ${CORPUS_PROJECTION_RETRY_ATTEMPT_LIMIT_MIN} to ${CORPUS_PROJECTION_RETRY_ATTEMPT_LIMIT_MAX}`,
    );
  }
};

type SettleCorpusProjectionReservationsOptions = {
  runInTransaction: ProjectionTransactionRunner;
  leases: readonly CorpusProjectionIntentLease[];
  /** What the cancel does to each state it leaves behind. */
  disposition: CorpusProjectionCancelDisposition;
  /** Deterministic database-test clock; production reads PostgreSQL. */
  testNow?: Date | undefined;
};

/**
 * Cancel `leases` and settle each state they leave behind as `disposition`
 * says (`settleCorpusProjectionReservationsTx`).
 */
export const settleCorpusProjectionReservations = async ({
  runInTransaction,
  leases,
  disposition,
  testNow,
}: SettleCorpusProjectionReservationsOptions): Promise<CorpusProjectionSettledReservations> => {
  const settled: CorpusProjectionSettledReservations = {
    cancelled: 0,
    leaseLost: 0,
    backedOff: 0,
    notSuperseded: 0,
  };
  if (leases.length === 0) {
    return settled;
  }
  // One statement per store batch of each generation, each in its own short
  // transaction, never one statement per row.
  const batches = [
    ...Map.groupBy(
      leases,
      ({ family, generation }) => `${family}:${generation}`,
    ).values(),
  ].flatMap((sameGeneration) =>
    chunkItems(sameGeneration, CORPUS_PROJECTION_STORE_MAX_BATCH_SIZE),
  );
  for (const batch of batches) {
    // db-await-in-loop: one bounded settlement per store batch
    const outcome = await runInTransaction(
      async (tx) =>
        await settleCorpusProjectionReservationsTx(tx, {
          leases: batch,
          disposition,
          testNow,
        }),
    );
    settled.cancelled += outcome.cancelled;
    settled.leaseLost += outcome.leaseLost;
    settled.backedOff += outcome.backedOff;
    settled.notSuperseded += outcome.notSuperseded;
  }
  return settled;
};

export type CorpusProjectionReservationFailureOfLease = {
  lease: CorpusProjectionIntentLease;
  failure: CorpusProjectionReservationFailure;
};

export type CorpusProjectionReservationFailureCounts = {
  retryScheduled: number;
  blocked: number;
  staleCancelled: number;
  leaseLost: number;
};

type ClassifyCorpusProjectionReservationFailuresOptions = {
  runInTransaction: ProjectionTransactionRunner;
  failures: readonly CorpusProjectionReservationFailureOfLease[];
  /** Deterministic database-test clock; production reads PostgreSQL. */
  testNow?: Date | undefined;
};

export const classifyCorpusProjectionReservationFailures = async ({
  runInTransaction,
  failures,
  testNow,
}: ClassifyCorpusProjectionReservationFailuresOptions): Promise<
  CorpusProjectionReservationFailureCounts & {
    /** The leases whose state this classification blocked. */
    blockedLeases: CorpusProjectionIntentLease[];
  }
> => {
  if (failures.length === 0) {
    return {
      retryScheduled: 0,
      blocked: 0,
      staleCancelled: 0,
      leaseLost: 0,
      blockedLeases: [],
    };
  }
  const classified = await runInTransaction(async (tx) => {
    const outcomes = await mapSequentially(failures, async (failure) =>
      classifyCorpusProjectionReservationFailureTx(tx, {
        intentId: failure.lease.intentId,
        leaseToken: failure.lease.leaseToken,
        failure: failure.failure,
        ...(testNow === undefined ? {} : { testNow }),
      }),
    );
    const blockedLeases = failures.flatMap((failure, index) =>
      outcomes.at(index) === "blocked" ? [failure.lease] : [],
    );
    const firstBlockedLease = blockedLeases.at(0);
    const blockedStates =
      firstBlockedLease === undefined
        ? []
        : await tx
            .select({
              entityId: corpusIndexProjectionStates.entityId,
              failureAttempts: corpusIndexProjectionStates.failureAttempts,
              lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
            })
            .from(corpusIndexProjectionStates)
            .where(
              and(
                eq(
                  corpusIndexProjectionStates.family,
                  firstBlockedLease.family,
                ),
                eq(
                  corpusIndexProjectionStates.generation,
                  firstBlockedLease.generation,
                ),
                inArray(
                  corpusIndexProjectionStates.entityId,
                  blockedLeases.map(({ entityId }) => entityId),
                ),
              ),
            );
    return {
      retryScheduled: outcomes.filter(
        (outcome) => outcome === "retry_scheduled",
      ).length,
      blocked: outcomes.filter((outcome) => outcome === "blocked").length,
      staleCancelled: outcomes.filter(
        (outcome) => outcome === "stale_cancelled",
      ).length,
      leaseLost: outcomes.filter((outcome) => outcome === "lease_lost").length,
      blockedLeases,
      blockedStates,
    };
  });
  for (const state of classified.blockedStates) {
    logger.warn("corpus_projection.append_blocked", {
      entity: state.entityId,
      kind:
        state.lastFailureKind ??
        panic(`Blocked projection has no failure kind: ${state.entityId}`),
      attempts: state.failureAttempts,
    });
  }
  return {
    retryScheduled: classified.retryScheduled,
    blocked: classified.blocked,
    staleCancelled: classified.staleCancelled,
    leaseLost: classified.leaseLost,
    blockedLeases: classified.blockedLeases,
  };
};

/** What settling a material read's rejections did to its reservations. */
export type CorpusProjectionMaterialRejectionCounts = {
  /** Reservations whose material moved, cancelled for a later reservation. */
  cancelled: number;
  leaseLost: number;
  /** Unreadable material read again later, or blocked at its limit. */
  unread: number;
  retryScheduled: number;
  blocked: number;
  /**
   * Canonical rows that cannot become projection input, blocked at once as
   * `canonical_invalid`. They are also counted in `blocked`.
   */
  quarantined: number;
  /**
   * Canonical mismatches whose desired state still named the reservation
   * after it was re-derived, so they wait out a retry or are blocked. They
   * are also counted in `retryScheduled` or `blocked`.
   */
  mismatchHeld: number;
  /** Canonical mismatches whose desired state was re-derived and written. */
  rederived: number;
};

/** What re-deriving a page's mismatched leases did, per lease. */
type CorpusProjectionMismatchRederivationCounts = {
  /** Re-derived from the canonical row, and the desired state moved. */
  reconciled: number;
  /** Re-derived to the desired state it already holds. */
  unchanged: number;
  /** Held to keep a served copy; the desired state stays. */
  held: number;
  /** The canonical row is gone; the desired state stays. */
  missing: number;
  /**
   * The canonical row cannot become projection input; the desired state
   * stays, and settlement quarantines the lease
   * (`settleRejectedCorpusProjectionMaterials`). Keyed per lease by
   * `family:generation:entityId` (`corpusProjectionLeaseKey`): only the
   * generations that refused the row.
   */
  invalid: ReadonlyMap<string, CorpusProjectionCanonicalInvalid>;
};

/** Re-derive mismatched leases' desired states from their canonical rows. */
export type CorpusProjectionMismatchRederivation = (
  runInTransaction: ProjectionTransactionRunner,
  leases: readonly CorpusProjectionIntentLease[],
) => Promise<CorpusProjectionMismatchRederivationCounts>;

const subjectOfLease = ({
  family,
  entityId,
}: CorpusProjectionIntentLease): CorpusIndexProjectionSubject => {
  switch (family) {
    case "case_law":
      return { family, entityId: brandPersistedCaseLawDecisionId(entityId) };
    case "legislation":
      return {
        family,
        entityId: brandPersistedLegislationDocumentId(entityId),
      };
    default:
      family satisfies never;
      return panic(`Unhandled family: ${String(family)}`);
  }
};

/** Entity ids are canonical lowercase UUIDs: text order is the lock order. */
const compareEntityIds = (left: string, right: string): number => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

type MismatchRederivationOutcome =
  | { type: "reconciled" | "unchanged" | "held" | "missing" }
  | {
      type: "invalid";
      /** Each refusing generation's own refusal, keyed by generation. */
      refusals: ReadonlyMap<string, CorpusProjectionCanonicalInvalid>;
    };

/** A lease's `family:generation:entityId`, the rederivation's invalid key. */
const corpusProjectionLeaseKey = ({
  family,
  generation,
  entityId,
}: Pick<
  CorpusProjectionIntentLease,
  "family" | "generation" | "entityId"
>): string => `${family}:${generation}:${entityId}`;

const reconciledOutcome = ({
  changed,
}: {
  changed: boolean;
}): MismatchRederivationOutcome => ({
  type: changed ? "reconciled" : "unchanged",
});

/**
 * One family's mismatched leases re-derived as repairs: one subject per
 * entity, whatever generations leased it, sorted by entity id, in bounded
 * repair transactions of `CORPUS_PROJECTION_REPAIR_BATCH_SIZE` subjects.
 * Outcomes are keyed by `family:entityId`; a subject at risk is returned
 * for its own repair instead.
 */
const rederiveFamilyMismatches = async (
  runInTransaction: ProjectionTransactionRunner,
  family: CorpusIndexProjectionSubject["family"],
  leases: readonly CorpusProjectionIntentLease[],
): Promise<{
  outcomes: Map<string, MismatchRederivationOutcome>;
  atRisk: CorpusIndexProjectionSubject[];
}> => {
  const subjects = [
    ...new Map(
      leases.flatMap((lease) =>
        lease.family === family
          ? [[lease.entityId, subjectOfLease(lease)] as const]
          : [],
      ),
    ).entries(),
  ]
    .toSorted(([left], [right]) => compareEntityIds(left, right))
    .map(([, subject]) => subject);
  const outcomes = new Map<string, MismatchRederivationOutcome>();
  const atRisk: CorpusIndexProjectionSubject[] = [];
  for (const batch of chunkItems(
    subjects,
    CORPUS_PROJECTION_REPAIR_BATCH_SIZE,
  )) {
    const batchOutcomes = await runInTransaction(
      async (tx) => await reconcileCorpusProjectionDesiredStatesTx(tx, batch),
    );
    for (const subject of batch) {
      const outcome =
        batchOutcomes.get(subject.entityId) ??
        panic(`Repair batch has no outcome for ${subject.entityId}`);
      switch (outcome.type) {
        case "reconciled":
          outcomes.set(
            `${family}:${subject.entityId}`,
            reconciledOutcome(outcome.outcome),
          );
          break;
        case "missing":
          outcomes.set(`${family}:${subject.entityId}`, { type: "missing" });
          break;
        case "invalid":
          outcomes.set(`${family}:${subject.entityId}`, {
            type: "invalid",
            refusals: outcome.refusals,
          });
          break;
        case "at_risk":
          atRisk.push(subject);
          break;
        default:
          outcome satisfies never;
          return panic(`Unhandled repair outcome for ${subject.entityId}`);
      }
    }
  }
  return { outcomes, atRisk };
};

/**
 * The repair of one subject in its own transaction
 * (`reconcileCorpusProjectionDesiredStateTx`): a subject whose named copy is
 * at risk restores it or is held alone.
 */
const rederiveSubjectAlone = async (
  runInTransaction: ProjectionTransactionRunner,
  subject: CorpusIndexProjectionSubject,
): Promise<MismatchRederivationOutcome> => {
  const reconciled = await Result.tryPromise({
    try: async () =>
      await runInTransaction(
        async (tx) =>
          await reconcileCorpusProjectionDesiredStateTx(tx, subject),
      ),
    catch: (cause) =>
      cause instanceof Error ? cause : new UnhandledException({ cause }),
  });
  if (reconciled.isOk()) {
    if (reconciled.value.isErr()) {
      return { type: "held" };
    }
    const { refusals, ...outcome } = reconciled.value.value;
    return refusals === undefined
      ? reconciledOutcome(outcome)
      : { type: "invalid", refusals };
  }
  if (reconciled.error instanceof CorpusIndexProjectionSubjectMissingError) {
    return { type: "missing" };
  }
  return await Promise.reject(reconciled.error);
};

/**
 * Re-derive the desired state of each mismatched entity from its canonical
 * row, as a repair does: a batch of subjects per transaction, sorted by
 * entity id and locked in the canonical writers' order
 * (`reconcileCorpusProjectionDesiredStatesTx`). A subject whose write would
 * take a named copy away from readers then gets its own repair, one
 * transaction each, which restores the copy or holds the subject
 * (`reconcileCorpusProjectionDesiredStateTx`). A subject whose canonical row
 * is gone, or whose repair is held, keeps its desired state without holding
 * back the rest of its batch; the classification that follows then
 * schedules it a retry.
 */
export const rederiveMismatchedCorpusProjectionDesiredStates: CorpusProjectionMismatchRederivation =
  async (runInTransaction, leases) => {
    const caseLaw = await rederiveFamilyMismatches(
      runInTransaction,
      "case_law",
      leases,
    );
    const legislation = await rederiveFamilyMismatches(
      runInTransaction,
      "legislation",
      leases,
    );
    const alone = await mapSequentially(
      [...caseLaw.atRisk, ...legislation.atRisk],
      async (subject) =>
        [
          `${subject.family}:${subject.entityId}`,
          await rederiveSubjectAlone(runInTransaction, subject),
        ] as const,
    );
    const outcomes = new Map([
      ...caseLaw.outcomes,
      ...legislation.outcomes,
      ...alone,
    ]);
    const perLease = leases.map((lease) => {
      const outcome =
        outcomes.get(`${lease.family}:${lease.entityId}`) ??
        panic(`Repair batch has no outcome for ${lease.entityId}`);
      if (outcome.type === "held") {
        logger.warn("corpus_projection.mismatch_repair_held", {
          entity: lease.entityId,
          generation: lease.generation,
        });
      }
      return outcome;
    });
    const countOf = (type: MismatchRederivationOutcome["type"]) =>
      perLease.filter((outcome) => outcome.type === type).length;
    return {
      reconciled: countOf("reconciled"),
      unchanged: countOf("unchanged"),
      held: countOf("held"),
      missing: countOf("missing"),
      // Per lease, by the generation that leased it: a row one generation
      // refuses may still derive for another, whose lease is not invalid.
      invalid: new Map(
        leases.flatMap((lease, index) => {
          const outcome = perLease.at(index);
          const refusal =
            outcome?.type === "invalid"
              ? outcome.refusals.get(lease.generation)
              : undefined;
          return refusal === undefined
            ? []
            : [[corpusProjectionLeaseKey(lease), refusal] as const];
        }),
      ),
    };
  };

type SettleRejectedCorpusProjectionMaterialsOptions = {
  runInTransaction: ProjectionTransactionRunner;
  rejected: CorpusProjectionMaterialsResult["rejected"];
  policy: Pick<
    CorpusProjectionPayloadPolicy,
    "retryDelayMs" | "payloadRetryLimit"
  >;
  testNow?: Date | undefined;
  /**
   * Database-test seam: a re-derivation that leaves some states where they
   * are, standing in for one whose derivation agrees with the desired state
   * while the material read does not.
   */
  rederive?: CorpusProjectionMismatchRederivation | undefined;
};

/**
 * Quarantine the leases whose canonical row the re-derivation still found
 * cannot become projection input. Each revision is cancelled under its
 * lease; each state that still desires it is then blocked through the one
 * quarantine (`quarantineCanonicalInvalidCorpusProjectionStatesTx`), which
 * logs it. The row's invalidity blocks the state, as a canonical writer's
 * refusal does, so the lease only decides which states this pass reaches.
 */
const quarantineInvalidCorpusProjectionLeases = async ({
  runInTransaction,
  invalid,
  testNow,
}: {
  runInTransaction: ProjectionTransactionRunner;
  invalid: readonly {
    lease: CorpusProjectionIntentLease;
    invalid: CorpusProjectionCanonicalInvalid;
  }[];
  testNow: Date | undefined;
}): Promise<{ blocked: number; staleCancelled: number; leaseLost: number }> => {
  if (invalid.length === 0) {
    return { blocked: 0, staleCancelled: 0, leaseLost: 0 };
  }
  return await runInTransaction(async (tx) => {
    const released = await mapSequentially(invalid, async (entry) => ({
      entry,
      outcome: await releaseCorpusProjectionReservationForQuarantineTx(tx, {
        intentId: entry.lease.intentId,
        leaseToken: entry.lease.leaseToken,
        message: corpusProjectionQuarantineMessage({
          reason: entry.invalid.code,
          detail: entry.invalid.reason,
        }),
        testNow,
      }),
    }));
    const held = released.flatMap(({ entry, outcome }) =>
      outcome === "held" ? [entry] : [],
    );
    const stateKey = (family: string, generation: string, entityId: string) =>
      JSON.stringify([family, generation, entityId]);
    const quarantined = new Set(
      (
        await mapSequentially(
          [...Map.groupBy(held, ({ lease }) => lease.family)],
          async ([family, leases]) =>
            (
              await quarantineCanonicalInvalidCorpusProjectionStatesTx(tx, {
                family,
                refusals: leases.map(({ lease, invalid: refused }) => ({
                  generation: lease.generation,
                  entityId: lease.entityId,
                  invalid: refused,
                })),
                testNow,
              })
            ).map(({ generation, entityId }) =>
              stateKey(family, generation, entityId),
            ),
        )
      ).flat(),
    );
    // Each lease is its own state: two generations of one entity count apart.
    const blocked = held.filter(({ lease }) =>
      quarantined.has(stateKey(lease.family, lease.generation, lease.entityId)),
    ).length;
    return {
      blocked,
      staleCancelled:
        released.filter(({ outcome }) => outcome === "stale_cancelled").length +
        held.length -
        blocked,
      leaseLost: released.filter(({ outcome }) => outcome === "lease_lost")
        .length,
    };
  });
};

/**
 * Settle the reservations a material read refused. No refused reservation
 * leaves its desired state runnable at the same place with the same inputs,
 * so the next reservation never takes the same work again unchanged:
 * - a stale one is cancelled; its desired state already moved on and queues
 *   the newer work;
 * - a canonical mismatch has its desired state re-derived from the canonical
 *   row. Where that moved the state, the reservation is cancelled and the
 *   moved state is runnable at once. Where the state still names it, the
 *   state waits out a retry under the payload retry limit and is blocked at
 *   that limit, until a desired-state change resets it. One whose row the
 *   re-derivation finds cannot become projection input is canonically
 *   invalid, below;
 * - an unreadable one is scheduled for a retry under the same limit;
 * - a canonically invalid one has its row re-derived under the canonical
 *   locks first, as a mismatch has, since a canonical writer may have
 *   repaired the row after the read. One still invalid is blocked at once
 *   (quarantined): no retry changes its row. Its message records the
 *   derivation revision and identifier cap that refused it, so a derivation
 *   under either changed queues it again. One that derives again is held as
 *   a mismatch is;
 * - one whose lease is gone needs nothing.
 */
export const settleRejectedCorpusProjectionMaterials = async ({
  runInTransaction,
  rejected,
  policy,
  testNow,
  rederive = rederiveMismatchedCorpusProjectionDesiredStates,
}: SettleRejectedCorpusProjectionMaterialsOptions): Promise<CorpusProjectionMaterialRejectionCounts> => {
  const staleLeases = rejected
    .filter(({ status }) => status === "stale")
    .map(({ lease }) => lease);
  const mismatched = rejected.filter(
    ({ status }) => status === "canonical_input_mismatch",
  );
  const unreadable = rejected.filter(({ status }) => status === "unreadable");
  // The read found each stale lease's state had moved past it; a state that
  // still wants it after all is backed off, never left runnable at once.
  const cancellation = await settleCorpusProjectionReservations({
    runInTransaction,
    leases: staleLeases,
    disposition: {
      type: "superseded",
      message: "projection material is no longer current",
    },
    testNow,
  });
  if (cancellation.notSuperseded > 0) {
    logger.warn("corpus_projection.stale_cancel_not_superseded", {
      count: cancellation.notSuperseded,
    });
  }
  // A row the material read found canonically invalid may have been repaired
  // by a canonical writer since: it is re-derived under the canonical locks
  // with the mismatches, and quarantined only if it still cannot become
  // input. The re-derivation writes every erasure the row owes.
  const readInvalid = rejected.flatMap((entry) =>
    entry.status === "canonical_invalid" ? [entry] : [],
  );
  const rederived = await rederive(runInTransaction, [
    ...mismatched.map(({ lease }) => lease),
    ...readInvalid.map(({ lease }) => lease),
  ]);
  const stillInvalid = ({ lease }: { lease: CorpusProjectionIntentLease }) =>
    rederived.invalid.has(corpusProjectionLeaseKey(lease));
  // A lease whose re-derivation found the row cannot become projection
  // input in the lease's generation is that row's quarantine there, under
  // that generation's reason.
  const invalid = [...mismatched, ...readInvalid].flatMap(({ lease }) => {
    const found = rederived.invalid.get(corpusProjectionLeaseKey(lease));
    return found === undefined ? [] : [{ lease, invalid: found }];
  });
  // A repaired row's lease is held as a mismatch is: its desired state, moved
  // or not, is runnable again once the retry is due.
  const held = [
    ...mismatched.filter((entry) => !stillInvalid(entry)),
    ...readInvalid
      .filter((entry) => !stillInvalid(entry))
      .map(({ lease }) => ({
        lease,
        reason:
          "projection reservation rejected: its canonical row derives again",
      })),
  ];
  const mismatches = await classifyCorpusProjectionReservationFailures({
    runInTransaction,
    failures: held.map(({ lease, reason }) => ({
      lease,
      failure: {
        status: "retry_scheduled",
        kind: "canonical_input_mismatch",
        retryDelayMs: policy.retryDelayMs,
        maxAttempts: policy.payloadRetryLimit,
        message: reason,
      },
    })),
    testNow,
  });
  const retries = await classifyCorpusProjectionReservationFailures({
    runInTransaction,
    failures: unreadable.map(({ lease, reason }) => ({
      lease,
      failure: {
        status: "retry_scheduled",
        kind: "payload_unavailable",
        retryDelayMs: policy.retryDelayMs,
        maxAttempts: policy.payloadRetryLimit,
        message: reason,
      },
    })),
    testNow,
  });
  const quarantine = await quarantineInvalidCorpusProjectionLeases({
    runInTransaction,
    invalid,
    testNow,
  });
  return {
    cancelled:
      cancellation.cancelled +
      mismatches.staleCancelled +
      retries.staleCancelled +
      quarantine.staleCancelled,
    leaseLost:
      rejected.filter(({ status }) => status === "lease_lost").length +
      cancellation.leaseLost +
      mismatches.leaseLost +
      retries.leaseLost +
      quarantine.leaseLost,
    unread: unreadable.length,
    retryScheduled: mismatches.retryScheduled + retries.retryScheduled,
    blocked: mismatches.blocked + retries.blocked + quarantine.blocked,
    quarantined: quarantine.blocked,
    mismatchHeld: mismatches.retryScheduled + mismatches.blocked,
    rederived: rederived.reconciled,
  };
};

const rereadMaterial = async (
  runInTransaction: ProjectionTransactionRunner,
  lease: CorpusProjectionIntentLease,
): Promise<CorpusProjectionMaterial | null> => {
  const current = await runInTransaction(
    async (tx) =>
      await readReservedCorpusProjectionMaterialsTx(tx, { leases: [lease] }),
  );
  return current.ready.at(0) ?? null;
};

/** A revision's AST as indexing reads it, and what that read came to. */
export type ProjectionAst = {
  ast: SizedCorpusAst["ast"];
  storedAst: StoredAstOutcome;
};

/**
 * Indexing can recover structure only beside usable document text. A stored
 * AST the reader refuses then indexes the text alone, and the read is the
 * typed `unreadable` outcome, so the batch counts it rather than passing it.
 */
export const projectionAstOfRead = (
  astRead: Result<SizedCorpusAst, StoredCorpusValidationError>,
  text: string,
): Result<ProjectionAst, StoredCorpusValidationError> => {
  if (astRead.isOk()) {
    return Result.ok({
      ast: astRead.value.ast,
      storedAst: astRead.value.outcome,
    });
  }
  if (text.trim().length === 0) {
    return Result.err(astRead.error);
  }
  return Result.ok({
    ast: null,
    storedAst: { type: "unreadable", reason: "stored_ast_invalid" },
  });
};

const NO_STORED_AST = {
  ast: null,
  storedAst: { type: "absent" },
} as const satisfies ProjectionAst;

/** Start each lookup on the window's first packed read. The stream can
 * look ahead without aging later windows or waiting for the slowest read. */
export const projectionReadWindows = (
  page: readonly CorpusProjectionMaterial[],
  width: number,
) =>
  chunkItems(page, width).flatMap((window) => {
    const keys = window.flatMap(({ family, textS3Key, astS3Key }) => {
      if (family !== "case_law") {
        return [];
      }
      return astS3Key === null ? [textS3Key] : [textS3Key, astS3Key];
    });
    const prime = loadOnce(async () => {
      // Malformed pointers still fail their owning reads.
      const valid = keys.filter((key) =>
        Result.try(() => parseCorpusLocation(key)).isOk(),
      );
      // Cache the ordinary reader on failure so later members cannot retry the batch.
      const result = await Result.tryPromise(
        async () => await prefetchCorpusTombstones(valid, readCorpusTombstones),
      );
      return result.unwrapOr(readCorpusTombstones);
    });
    const readTombstones: CorpusTombstoneReader = async (locations) => {
      const primed = await prime();
      return await primed(locations);
    };
    return window.map((material) => ({ material, readTombstones }));
  });

export const loadCorpusProjectionPayload = async (
  runInTransaction: ProjectionTransactionRunner,
  material: CorpusProjectionMaterial,
  readTombstones: CorpusTombstoneReader,
) =>
  await Result.gen(async function* () {
    // oxlint-disable-next-line no-retained-promise/no-retained-promise -- one projection step's own reread, under that step's transaction
    let currentPromise: Promise<CorpusProjectionMaterial | null> | undefined;
    const current = async () => {
      currentPromise ??= rereadMaterial(runInTransaction, material.lease);
      return await currentPromise;
    };
    const materialFor = async (storedKey: string, initialKey: string) => {
      if (storedKey === initialKey) {
        return material;
      }
      return (
        (await current()) ??
        panic("Projection replacement has no admitted material")
      );
    };
    const textPromise = readCorpusAtAuthoritativePointer({
      storedKey: material.textS3Key,
      read: async (storedKey) => {
        const owner = await materialFor(storedKey, material.textS3Key);
        return owner.family === "case_law"
          ? await readAdmittedCaseLawText(owner.payloadOwner, storedKey, {
              readTombstones,
            })
          : await readLegislationProjectionText(storedKey);
      },
      rereadStoredKey: async () => (await current())?.textS3Key ?? null,
    });
    if (material.astS3Key === null) {
      return Result.ok({ text: await textPromise, ...NO_STORED_AST });
    }
    const storedAstPointer = material.astS3Key;
    const report = {
      documentId: material.input.documentId,
      jurisdiction: material.input.jurisdiction,
    };
    const loadAst = async () =>
      await readCorpusForRecovery({
        documentId: material.lease.entityId,
        read: async () =>
          await readCorpusAtAuthoritativePointer({
            storedKey: storedAstPointer,
            read: async (storedKey) => {
              const owner = await materialFor(storedKey, storedAstPointer);
              return owner.family === "case_law"
                ? await readAdmittedCaseLawSizedAst(
                    owner.payloadOwner,
                    storedKey,
                    { report, readTombstones },
                  )
                : await readLegislationProjectionAst(storedKey, report);
            },
            rereadStoredKey: async () => {
              const replacement = await current();
              return replacement?.astS3Key ?? null;
            },
          }),
      });
    if (material.family === "case_law") {
      const [text, astRead] = await settleBoth(textPromise, loadAst());
      const projected = yield* projectionAstOfRead(astRead, text);
      return Result.ok({ text, ...projected });
    }
    const text = await textPromise;
    if (
      legislationCutOf({
        manifest: material.manifest,
        input: material.input,
        projectionEpoch: material.projectionEpoch,
        text,
        revision: material.lease.intentId,
      }) === null
    ) {
      return Result.ok({ text, ...NO_STORED_AST });
    }
    const projected = yield* projectionAstOfRead(await loadAst(), text);
    return Result.ok({ text, ...projected });
  });

export type CorpusProjectionPayloadReader = typeof loadCorpusProjectionPayload;

type LoadedCorpusProjectionPayload = InferOk<
  Awaited<ReturnType<typeof loadCorpusProjectionPayload>>
>;

export type CorpusProjectionRevisionBuildFailure = {
  kind:
    | "payload_unavailable"
    | "revision_too_large"
    | "document_language_undeclared";
  message: string;
};

export const classifyCorpusProjectionPayloadReadFailure = (
  error: unknown,
): CorpusProjectionRevisionBuildFailure => {
  let cause = error;
  for (let depth = 0; depth <= MAX_TRANSPORT_WRAPPER_DEPTH; depth++) {
    const candidate = cause;
    if (
      candidate instanceof PayloadBudgetError ||
      candidate instanceof S3ObjectBudgetError
    ) {
      return {
        kind: "revision_too_large",
        message: "projection payload exceeds the transfer or decode ceiling",
      };
    }
    if (
      !(candidate instanceof Error) ||
      !TRANSPORT_WRAPPERS.some((wrapper) => wrapper.is(candidate))
    ) {
      break;
    }
    cause = candidate.cause;
  }
  return {
    kind: "payload_unavailable",
    message: "projection payload read failed before append",
  };
};

/**
 * The reservation failure a revision that could not be built records: an
 * unavailable payload retries under the payload retry limit, and one over a
 * ceiling blocks, as no retry can shrink it.
 */
export const corpusProjectionRevisionBuildFailure = (
  lease: CorpusProjectionIntentLease,
  failure: CorpusProjectionRevisionBuildFailure,
  policy: Pick<
    CorpusProjectionPayloadPolicy,
    "retryDelayMs" | "payloadRetryLimit"
  >,
): CorpusProjectionReservationFailureOfLease => {
  switch (failure.kind) {
    case "payload_unavailable":
      return {
        lease,
        failure: {
          status: "retry_scheduled",
          kind: failure.kind,
          retryDelayMs: policy.retryDelayMs,
          maxAttempts: policy.payloadRetryLimit,
          message: failure.message,
        },
      };
    // Neither shrinks nor changes language on a retry. A corrected row, or a
    // declaration of the language (which changes the decision's fingerprint,
    // see the descriptor), makes it eligible again.
    case "revision_too_large":
    case "document_language_undeclared":
      return {
        lease,
        failure: {
          status: "blocked",
          kind: failure.kind,
          message: failure.message,
        },
      };
    default:
      failure.kind satisfies never;
      return panic(`Unhandled revision build failure: ${String(failure.kind)}`);
  }
};

/**
 * One reserved revision's documents as NDJSON, independent of how the block
 * is delivered. `parts` split it at document boundaries within the ingest
 * request ceiling (one document alone may exceed it); joined with newlines
 * they are the whole block.
 */
export type CorpusProjectionRevisionBlock = {
  material: CorpusProjectionMaterial;
  documentCount: number;
  parts: readonly [string, ...string[]];
  /**
   * How the decision's terms were written, on a generation that maps them:
   * `prefix` when they did not fit the opening passage and were cut, which
   * the executor counts and reports, because a reader then learns the
   * decision's words from its passages rather than from the decision field.
   */
  decisionTerms: CorpusProjectionDecisionTermsWritten;
  /**
   * What the read of the revision's stored AST came to, already reported
   * per document; the batch counts it, so a degraded, structureless or
   * unreadable AST never passes a run silently.
   */
  storedAst: StoredAstOutcome;
  /** Why a statute version is in several documents, or null where it is not. */
  legislationCut: LegislationCut | null;
  /**
   * What the decision's text gave for its provision keys, null where the
   * group reads none from it. The batch counts it.
   */
  usProvisionKeys: UsProvisionKeys | null;
};

/**
 * Statute versions written in several documents, by what put them over the
 * cap on one. `stems` are those whose text alone would have fitted.
 */
export type LegislationCutCounts = Record<LegislationCut, number>;

export const emptyLegislationCutCounts = (): LegislationCutCounts => ({
  text: 0,
  stems: 0,
});

/** Count a built revision's cut and name the version, once per build. */
export const countLegislationCut = (
  counts: LegislationCutCounts,
  {
    lease: { entityId, generation, indexId },
    cut,
  }: {
    lease: CorpusProjectionIntentLease;
    cut: LegislationCut | null;
  },
): void => {
  if (cut === null) {
    return;
  }
  counts[cut] += 1;
  logger.info("corpus_projection.legislation_cut", {
    entity: entityId,
    generation,
    indexId,
    cut,
  });
};

/** A version in one document was not cut, so only the rest are judged again. */
const legislationCutWritten = (
  material: CorpusProjectionMaterial,
  text: string,
  documentCount: number,
): LegislationCut | null =>
  material.family === "legislation" && documentCount > 1
    ? legislationCutOf({
        manifest: material.manifest,
        input: material.input,
        projectionEpoch: material.projectionEpoch,
        text,
        revision: material.lease.intentId,
      })
    : null;

type CorpusProjectionDecisionTermsWritten = "not_mapped" | "whole" | "prefix";

/** Read off the documents as the engine receives them: the opening carries the mark. */
const decisionTermsWritten = (
  material: CorpusProjectionMaterial,
  documents: readonly Record<string, unknown>[],
): CorpusProjectionDecisionTermsWritten => {
  const field =
    material.family === "case_law"
      ? corpusIndexDecisionTerms(material.manifest)
      : null;
  if (field === null) {
    return "not_mapped";
  }
  return documents.some((document) => document[field.partialField] === true)
    ? "prefix"
    : "whole";
};

/** What each family calls one of its documents in a failure message. */
const CORPUS_DOCUMENT_NAMES = {
  case_law: "case-law decision",
  legislation: "legislation version",
} as const satisfies Record<CorpusProjectionMaterial["family"], string>;

/**
 * The failure a revision whose documents could not be built records. A
 * document in a language its jurisdiction does not declare names itself, its
 * jurisdiction and its language, so the blocked state says which row to
 * correct or which declaration to extend.
 */
const revisionBuildErrorFailure = (
  material: CorpusProjectionMaterial,
  error: ChunkBudgetError | CorpusDocumentLanguageUndeclaredError,
): CorpusProjectionRevisionBuildFailure =>
  CorpusDocumentLanguageUndeclaredError.is(error)
    ? {
        kind: "document_language_undeclared",
        message: `${CORPUS_DOCUMENT_NAMES[material.family]} ${material.input.documentId} of ${error.jurisdiction} is written in "${error.language}", a language its jurisdiction does not declare`,
      }
    : {
        kind: "revision_too_large",
        message: "projection payload exceeds the structural build ceiling",
      };

/** A revision's documents, serialized once and checked against the ceilings. */
const buildCorpusProjectionRevisionBlock = (
  material: CorpusProjectionMaterial,
  payload: LoadedCorpusProjectionPayload,
): Result<
  CorpusProjectionRevisionBlock,
  CorpusProjectionRevisionBuildFailure
> => {
  const built = (() => {
    switch (material.family) {
      case "case_law":
        return buildCorpusProjection({
          family: material.family,
          manifest: material.manifest,
          input: material.input,
          payload,
          revision: material.lease.intentId,
          projectionEpoch: material.projectionEpoch,
        });
      case "legislation":
        return buildCorpusProjection({
          family: material.family,
          manifest: material.manifest,
          input: material.input,
          payload,
          revision: material.lease.intentId,
          projectionEpoch: material.projectionEpoch,
        });
      default:
        material satisfies never;
        return panic(`Unhandled material: ${String(material)}`);
    }
  })();
  if (built.isErr()) {
    return Result.err(revisionBuildErrorFailure(material, built.error));
  }
  const entry = {
    revision: material.lease.intentId,
    documents: built.value.documents,
  } satisfies CorpusProjectionAppendEntry;
  const planned = planCorpusProjectionAppendRequests([entry]);
  if (planned.isErr()) {
    if (planned.error.code === "revision_too_large") {
      return Result.err({
        kind: "revision_too_large",
        message: "projection revision exceeds the append safety ceiling",
      });
    }
    return panic(planned.error.message);
  }
  const [first, ...rest] = planned.value.map(({ ndjson }) => ndjson);
  if (first === undefined) {
    return panic("Projection revision did not produce an append request");
  }
  return Result.ok({
    material,
    documentCount: entry.documents.length,
    parts: [first, ...rest],
    decisionTerms: decisionTermsWritten(material, entry.documents),
    storedAst: payload.storedAst,
    legislationCut: legislationCutWritten(
      material,
      payload.text,
      entry.documents.length,
    ),
    usProvisionKeys: built.value.usProvisionKeys,
  });
};

type LoadCorpusProjectionRevisionBlockOptions = {
  runInTransaction: ProjectionTransactionRunner;
  material: CorpusProjectionMaterial;
  /** The clock the caller times the payload window with. */
  nowMs: () => number;
  /** Records the synchronous build's share of the payload window. */
  recordBuildMs: (elapsedMs: number) => void;
  payloadReader: CorpusProjectionPayloadReader;
  readTombstones: CorpusTombstoneReader;
};

/** Read a reserved revision's payload and build its block. */
export const loadCorpusProjectionRevisionBlock = async ({
  runInTransaction,
  material,
  nowMs,
  recordBuildMs,
  payloadReader,
  readTombstones,
}: LoadCorpusProjectionRevisionBlockOptions): Promise<
  Result<CorpusProjectionRevisionBlock, CorpusProjectionRevisionBuildFailure>
> => {
  // Without the `catch` mapper the cause is wrapped, and every budget failure
  // would classify as a transient `payload_unavailable` and retry forever
  // instead of blocking.
  const payload = await Result.tryPromise({
    try: async () =>
      await payloadReader(runInTransaction, material, readTombstones),
    catch: (cause: unknown) => cause,
  });
  if (payload.isErr()) {
    return Result.err(
      classifyCorpusProjectionPayloadReadFailure(payload.error),
    );
  }
  if (payload.value.isErr()) {
    return Result.err(
      classifyCorpusProjectionPayloadReadFailure(payload.value.error),
    );
  }
  // The build is synchronous, so one span covers all of it and the spans of
  // concurrent revisions cannot overlap.
  const buildStartedAt = nowMs();
  const block = buildCorpusProjectionRevisionBlock(
    material,
    payload.value.value,
  );
  recordBuildMs(nowMs() - buildStartedAt);
  return block;
};
