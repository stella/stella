import { panic, Result } from "better-result";
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  notInArray,
  sql,
} from "drizzle-orm";
import * as v from "valibot";

import { ownEntry } from "@stll/api-contract/own-key";
import { unreadPublisherError } from "@stll/case-law-adapters/publisher-read";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { createDocumentReadSequence } from "@stll/case-law-ingestion-core/publisher-page";
import {
  assertRegisteredPublisherGate,
  type RegisteredPublisherGate,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { DAY_IN_MS, Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisions,
  caseLawHeldDecisionAttachments,
  caseLawSources,
} from "@/api/db/schema";
import { setSharedTransactionTimeouts } from "@/api/db/shared-pool-timeouts";
import { probeCzIsirRemoval } from "@/api/handlers/case-law/ingestion/adapters/cz-isir-removal";
import { probeUkFclRemoval } from "@/api/handlers/case-law/ingestion/adapters/uk-fcl-removal";
import { removeHeldAttachmentAtPublisher } from "@/api/handlers/case-law/ingestion/pipeline/held-decision-attachment";
import {
  extendPublisherRefusalHold,
  settlePublisherRefusalHold,
} from "@/api/handlers/case-law/ingestion/publisher-refusal-hold";
import { removalReconciliationStatus } from "@/api/handlers/case-law/ingestion/source-controls";
import { removePublisherDecision } from "@/api/handlers/case-law/publisher-removal";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { lockCaseLawRemovalSource } from "@/api/lib/db/aggregate-lock";
import type {
  AbsenceEvidence,
  ReadOutcome,
  ReadRefusalScope,
} from "@/api/lib/errors/read-outcome";
import {
  AdapterFetchError,
  DatabaseError,
} from "@/api/lib/errors/tagged-errors";
import {
  databaseNowMs,
  openPublisherHoldUntilMs,
} from "@/api/lib/legal-search/publisher-refusal-hold-read";
import { eraseDecisionReconciliationPayloadsTx } from "@/api/lib/legal-search/reconciliation-store";
import {
  REMOVAL_SUPERSEDED_REASON,
  supersededRemovalEvidence,
} from "@/api/lib/legal-search/removal-evidence";
import type { RemovalEvidence } from "@/api/lib/legal-search/removal-evidence";
import {
  isClaimedErasureRetry,
  pauseRemovalCheckpoint,
  REMOVAL_PENDING_REASON,
  REMOVAL_RETRY_KIND,
  REMOVAL_UNPROBEABLE_REASON,
  removalCheckpointSchema,
} from "@/api/lib/legal-search/removal-reconciliation-state";
import type {
  RemovalCheckpoint,
  RemovalStepOutcome,
  UnprobeableRemovalRead,
} from "@/api/lib/legal-search/removal-reconciliation-state";
import {
  moveBackInvalidRetriesTx,
  nextRemovalRetryAt,
  persistRemovalOutcomeTx,
  selectDueRemovalRetries,
  startRemovalRetryTx,
} from "@/api/lib/legal-search/removal-reconciliation-store";
import type { RemovalRetryItem } from "@/api/lib/legal-search/removal-reconciliation-store";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { commitReplaySafeIngestionBatch } from "@/api/lib/replay-safe-ingestion";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

export const REMOVAL_SWEEP_INTERVAL_MS = 7 * DAY_IN_MS;
const REMOVAL_SWEEP_REQUEST_BUDGET = 100;
export const REMOVAL_SWEEP_TIME_BUDGET_MS = 60_000;
export const REMOVAL_RETRY_PER_KIND_BUDGET = 10;
const REMOVAL_RETRY_TIME_BUDGET_MS = 30_000;

export type PublisherRemovalRead =
  | Exclude<ReadOutcome<null>, { type: "absent" }>
  | {
      readonly type: "absent";
      readonly evidence: Exclude<AbsenceEvidence, "stated-zero">;
    }
  | UnprobeableRemovalRead;
type RemovalProbe = (
  identity: string,
  signal: AbortSignal,
) => Promise<Result<PublisherRemovalRead, AdapterFetchError>>;
const REMOVAL_SOURCE_PROBES = {
  [ADAPTER_KEYS.UK_FCL]: probeUkFclRemoval,
  [ADAPTER_KEYS.CZ_ISIR]: probeCzIsirRemoval,
} as const satisfies Record<string, RemovalProbe>;

type SweepOptions = {
  mode?: "publisher-discovery" | "claimed-erasures";
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  /** The gate this process registered; its publisher requests wait on it. */
  publisherGate: RegisteredPublisherGate;
  signal: AbortSignal;
  now?: () => Date;
  clock?: () => number;
  probe?: RemovalProbe;
  remove?: typeof removePublisherDecision;
  removeAttachment?: typeof removeHeldAttachmentAtPublisher;
};
/** The publisher refused the source, not this document. */
type SourceRefusedOutcome = { type: "source-refused"; error: unknown };
type DiscoveryOutcome =
  | { type: "paused"; checked: number; resumeAt: Date }
  | {
      type: "disabled" | "not-due" | "complete" | "budget" | "contended";
      checked: number;
    };
type SweepOutcome = DiscoveryOutcome & {
  retried: number;
  nextRetryAt: Date | null;
};
type RemovalSource = NonNullable<Awaited<ReturnType<typeof readSource>>>;
type StepOrigin =
  { type: "discovery" } | { type: "retry"; item: RemovalRetryItem };
type RemovalItemOutcome = {
  decisionId: SafeId<"caseLawDecision">;
  outcome: RemovalStepOutcome;
  origin: StepOrigin;
};

const readRemovalControl = (config: RemovalSource["config"]) => {
  const status = removalReconciliationStatus(config);
  return status === "invalid"
    ? panic("Invalid publisher removal control")
    : status;
};
const pausedUntilMs = sql`case when ${caseLawSources.removalCheckpoint} ->> 'status' = 'paused' then (extract(epoch from (${caseLawSources.removalCheckpoint} ->> 'resumeAt')::timestamptz) * 1000)::float8 end`;

/** The later of the source's publisher hold and this walk's own pause. */
const waitsUntilMs = sql<
  number | null
>`greatest(${openPublisherHoldUntilMs}, case when ${pausedUntilMs} > ${databaseNowMs} then ${pausedUntilMs} end)`;

const readSource = async (
  scopedDb: ScopedDb,
  sourceId: SafeId<"caseLawSource">,
) =>
  await scopedDb(async (tx) =>
    (
      await tx
        .select({
          config: caseLawSources.config,
          adapterKey: caseLawSources.adapterKey,
          removalCheckpoint: caseLawSources.removalCheckpoint,
          waitsUntilMs,
        })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
        .limit(1)
    ).at(0),
  );
// The retry phases and discovery share one sequence for the entire sweep.
const createRemovalReader = (probe: RemovalProbe | undefined) => {
  const sequences = new Map<
    string,
    ReturnType<typeof createDocumentReadSequence>
  >();
  return (source: RemovalSource): RemovalProbe | undefined => {
    const { adapterKey } = source;
    const reader = probe ?? ownEntry(REMOVAL_SOURCE_PROBES, adapterKey);
    if (readRemovalControl(source.config) === "disabled" || !reader) {
      return undefined;
    }
    const readDocument =
      sequences.get(adapterKey) ?? createDocumentReadSequence(adapterKey);
    sequences.set(adapterKey, readDocument);
    return async (identity, signal) => {
      const result = await Result.tryPromise({
        try: async () =>
          await readDocument(async () => await reader(identity, signal), {
            accepted: (read) => read.isOk() && read.value.type === "present",
          }),
        catch: (cause) =>
          cause instanceof AdapterFetchError
            ? cause
            : new AdapterFetchError({
                adapterKey,
                cursor: null,
                cause,
                message: "Publisher removal read failed",
              }),
      });
      return result.isOk() ? result.value : Result.err(result.error);
    };
  };
};

/** When the source's publisher may be asked again after a refusal any loop saw. */
const publisherHoldEnd = (source: RemovalSource): Date | null =>
  source.waitsUntilMs === null ? null : new Date(source.waitsUntilMs);

const expectedSource = (
  sourceId: SafeId<"caseLawSource">,
  source: RemovalSource,
) =>
  and(
    eq(caseLawSources.id, sourceId),
    eq(caseLawSources.config, source.config ?? {}),
    source.removalCheckpoint === null
      ? isNull(caseLawSources.removalCheckpoint)
      : eq(caseLawSources.removalCheckpoint, source.removalCheckpoint),
  );

/** What a refused source leaves for the document whose probe met the refusal. */
const REFUSED_PROBE = {
  type: "pending",
  operation: "probe",
  reason: REMOVAL_PENDING_REASON.PUBLISHER_REFUSED,
} as const satisfies RemovalStepOutcome;

type CommitRemovalProgressOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  source: RemovalSource;
  next: RemovalCheckpoint | null;
  items: readonly [] | readonly [RemovalItemOutcome];
  now: Date;
};
/** The outcome record and cursor commit together, after the source CAS is locked. */
const commitRemovalProgress = async ({
  scopedDb,
  sourceId,
  source,
  next,
  items,
  now,
}: CommitRemovalProgressOptions) => {
  let accepted = false;
  return await commitReplaySafeIngestionBatch({
    runInTransaction: scopedDb,
    checkpoint: next,
    items,
    persistItems: async (tx, entries) => {
      await lockCaseLawRemovalSource({ tx, sourceId });
      const held = (
        await tx
          .select({ id: caseLawSources.id })
          .from(caseLawSources)
          .where(expectedSource(sourceId, source))
          .limit(1)
      ).at(0);
      if (held === undefined) {
        return false;
      }
      for (const entry of entries) {
        // db-await-in-loop: a source step commits its fixed, bounded disposition set.
        if (!(await persistRemovalOutcomeTx(tx, { sourceId, ...entry, now }))) {
          return false;
        }
      }
      accepted = true;
      return true;
    },
    persistCheckpoint: async (tx, checkpoint) => {
      if (!accepted) {
        return;
      }
      // audit: skip — checkpoint and typed reconciliation records form one durable source step.
      const updated = await tx
        .update(caseLawSources)
        .set({ removalCheckpoint: checkpoint })
        .where(expectedSource(sourceId, source))
        .returning({ id: caseLawSources.id });
      if (updated.length !== 1) {
        panic("Locked removal checkpoint changed");
      }
    },
  });
};

type InitialCheckpointOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
};
const initialRemovalCheckpoint = async ({
  scopedDb,
  sourceId,
}: InitialCheckpointOptions): Promise<RemovalCheckpoint> => {
  const last = await scopedDb(async (tx) =>
    (
      await tx
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId))
        .orderBy(desc(caseLawDecisions.id))
        .limit(1)
    ).at(0),
  );
  // A source with no decisions of its own may still hold records as
  // attachments to other sources' decisions: the cycle starts with those.
  return last === undefined
    ? { status: "running-attachments", after: null }
    : { status: "running", cursor: null, ceiling: last.id };
};

const sourceRefusal = (error: unknown): SourceRefusedOutcome | null =>
  error instanceof AdapterFetchError &&
  error.stopKind === INGESTION_STOP_KIND.PUBLISHER_REFUSAL
    ? { type: "source-refused", error }
    : null;

type PauseRefusedSourceOptions = Omit<CommitRemovalProgressOptions, "next"> & {
  resume?: RemovalCheckpoint;
  error: unknown;
  /** A prior probe in this turn received a served answer from the publisher. */
  served?: boolean;
};
/**
 * Start the source's publisher hold, which every loop of the source reads,
 * and pause this walk until it ends. The pause commits against the config
 * the hold was written into, so it still meets the state the step read.
 * Undefined when another writer moved the source first.
 */
const pauseRefusedSource = async ({
  error,
  served = false,
  resume,
  source,
  ...progress
}: PauseRefusedSourceOptions): Promise<Date | undefined> => {
  if (served) {
    await settlePublisherRefusalHold({
      source: { id: progress.sourceId, adapterKey: source.adapterKey },
      config: source.config,
      scopedDb: progress.scopedDb,
    });
  }
  const held = await extendPublisherRefusalHold({
    error,
    source: { id: progress.sourceId, adapterKey: source.adapterKey },
    minimumHoldMs: undefined,
    scopedDb: progress.scopedDb,
  });
  if (held === undefined) {
    return undefined;
  }
  const resumeAt = new Date(held.untilMs);
  const paused = await commitRemovalProgress({
    ...progress,
    source: { ...source, config: held.config },
    next: pauseRemovalCheckpoint(
      resume ?? source.removalCheckpoint,
      resumeAt.toISOString(),
    ),
  });
  return paused ? resumeAt : undefined;
};

type RemovalObservation =
  | Exclude<PublisherRemovalRead, { type: "refused" }>
  | (Extract<PublisherRemovalRead, { type: "refused" }> & {
      scope: Exclude<ReadRefusalScope, "source">;
    });
const removalObservation = (
  outcome: PublisherRemovalRead,
): Result<RemovalObservation, AdapterFetchError> => {
  if (outcome.type !== "refused") {
    return Result.ok(outcome);
  }
  if (outcome.scope === "source") {
    return Result.err(
      unreadPublisherError({
        outcome,
        adapterKey: "publisher-removal",
        cursor: null,
        message: "Publisher removal source paused",
      }),
    );
  }
  return Result.ok({
    type: outcome.type,
    scope: outcome.scope,
    status: outcome.status,
    cause: outcome.cause,
  });
};

type ProcessRemovalDecisionOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  decisionId: SafeId<"caseLawDecision">;
  reader: RemovalProbe | undefined;
  remove: typeof removePublisherDecision;
  signal: AbortSignal;
  mode: { type: "discovery" } | { type: "retry"; item: RemovalRetryItem };
  now: () => Date;
};
const retryPayloadInvalid = failureSink({
  event: "case_law.removal_retry_invalid",
  expected: [],
});

/** The retry was settled, or taken by another worker, after it was read. */
const RETRY_NOT_DUE = { type: "retry-not-due" } as const;

/**
 * The decision as an attempt starts. A retry's own time moves on in the same
 * transaction, so it has moved before the attempt does anything.
 */
const readRemovalDecision = async ({
  scopedDb,
  sourceId,
  decisionId,
  mode,
  now,
}: Pick<
  ProcessRemovalDecisionOptions,
  "scopedDb" | "sourceId" | "decisionId" | "mode" | "now"
>) => {
  const read = await scopedDb(async (tx) => {
    if (
      mode.type === "retry" &&
      !(await startRemovalRetryTx(tx, { item: mode.item, now: now() }))
    ) {
      return RETRY_NOT_DUE;
    }
    const decision = (
      await tx
        .select({
          id: caseLawDecisions.id,
          sourceId: caseLawDecisions.sourceId,
          sourceDocumentId: caseLawDecisions.sourceDocumentId,
          redactedAt: caseLawDecisions.redactedAt,
          sourceObservedAt: caseLawDecisions.sourceObservedAt,
          sourceObservationOrder: caseLawDecisions.sourceObservationOrder,
        })
        .from(caseLawDecisions)
        .where(
          and(
            eq(caseLawDecisions.id, decisionId),
            eq(caseLawDecisions.sourceId, sourceId),
          ),
        )
        .limit(1)
    ).at(0);
    return { type: "read", decision } as const;
  });
  if (read.type === "retry-not-due") {
    return read;
  }
  const { decision } = read;
  return {
    type: "read",
    decision: decision && {
      ...decision,
      evidenceRevision: {
        decisionId: decision.id,
        sourceId: decision.sourceId,
        sourceObservationOrder:
          decision.sourceObservationOrder?.toString() ?? null,
        sourceObservedAt: decision.sourceObservedAt?.toISOString() ?? null,
      },
    },
  } as const;
};

/** Each listed decision's redaction state, read in one statement. */
const readRemovalRedactions = async ({
  scopedDb,
  sourceId,
  decisionIds,
}: Pick<ProcessRemovalDecisionOptions, "scopedDb" | "sourceId"> & {
  decisionIds: readonly SafeId<"caseLawDecision">[];
}): Promise<ReadonlyMap<SafeId<"caseLawDecision">, Date | null>> => {
  if (decisionIds.length === 0) {
    return new Map();
  }
  const rows = await scopedDb(
    async (tx) =>
      await tx
        .select({
          id: caseLawDecisions.id,
          redactedAt: caseLawDecisions.redactedAt,
        })
        .from(caseLawDecisions)
        .where(
          and(
            inArray(caseLawDecisions.id, [...decisionIds]),
            eq(caseLawDecisions.sourceId, sourceId),
          ),
        ),
  );
  return new Map(rows.map(({ id, redactedAt }) => [id, redactedAt]));
};

/** An attempt that failed keeps the evidence it had. */
const failedAttempt = (
  evidence: RemovalEvidence | undefined,
): RemovalStepOutcome =>
  evidence === undefined
    ? {
        type: "pending",
        operation: "probe",
        reason: REMOVAL_PENDING_REASON.OPERATION_FAILED,
      }
    : {
        type: "pending",
        operation: "erase",
        evidence,
        reason: REMOVAL_PENDING_REASON.OPERATION_FAILED,
      };

type RemovalAttemptOutcome =
  RemovalStepOutcome | SourceRefusedOutcome | typeof RETRY_NOT_DUE;

/** Every item-local failure is an explicit durable disposition, never an enumeration stop. */
const processRemovalDecision = async ({
  scopedDb,
  sourceId,
  decisionId,
  reader,
  remove,
  signal,
  mode,
  now,
}: ProcessRemovalDecisionOptions): Promise<RemovalAttemptOutcome> => {
  let evidence =
    mode.type === "retry" &&
    mode.item.payload.type === "pending" &&
    mode.item.payload.operation === "erase"
      ? mode.item.payload.evidence
      : undefined;
  const result = await Result.tryPromise({
    try: async (): Promise<RemovalAttemptOutcome> => {
      const read = await readRemovalDecision({
        scopedDb,
        sourceId,
        decisionId,
        mode,
        now,
      });
      if (read.type === "retry-not-due") {
        return read;
      }
      const { decision } = read;
      if (decision === undefined) {
        return { type: "settled" };
      }
      if (evidence !== undefined) {
        const acceptedRetry =
          mode.type === "retry" && isClaimedErasureRetry(mode.item.payload);
        const reason =
          supersededRemovalEvidence(evidence, decision) ??
          (acceptedRetry && decision.redactedAt === null
            ? REMOVAL_SUPERSEDED_REASON.RESTORED
            : null);
        if (reason !== null) {
          return { type: "superseded", reason, evidence };
        }
      }
      const revision = decision.evidenceRevision;
      const erasureRetry = evidence !== undefined;
      if (decision.redactedAt === null) {
        if (decision.sourceDocumentId === null) {
          return {
            type: "unprobeable",
            reason: REMOVAL_UNPROBEABLE_REASON.MISSING_IDENTITY,
          };
        }
        if (reader === undefined) {
          return evidence === undefined
            ? {
                type: "pending",
                operation: "probe",
                reason: REMOVAL_PENDING_REASON.OPERATION_FAILED,
              }
            : {
                type: "pending",
                operation: "erase",
                evidence,
                reason: REMOVAL_PENDING_REASON.STORES_PENDING,
              };
        }
        // A queued absence is rechecked before its first irreversible redaction.
        const observed = (
          await reader(decision.sourceDocumentId, signal)
        ).andThen(removalObservation);
        if (observed.isErr()) {
          const refused = sourceRefusal(observed.error);
          if (refused !== null) {
            return refused;
          }
          captureError(
            observed.error,
            handlerErrorContext("caseLaw.removal.probe_failed", { decisionId }),
          );
          return {
            type: "pending",
            operation: "probe",
            reason: REMOVAL_PENDING_REASON.OPERATION_FAILED,
          };
        }
        const observation = observed.value;
        switch (observation.type) {
          case "present":
            return evidence === undefined
              ? { type: "settled" }
              : {
                  type: "superseded",
                  evidence,
                  reason: REMOVAL_SUPERSEDED_REASON.RESTORED,
                };
          case "unprobeable":
            return observation;
          case "unavailable":
            return {
              type: "pending",
              operation: "probe",
              reason: REMOVAL_PENDING_REASON.PUBLISHER_UNAVAILABLE,
            };
          case "refused":
            return {
              type: "pending",
              operation: "probe",
              reason: REMOVAL_PENDING_REASON.PUBLISHER_REFUSED,
            };
          case "absent":
            evidence = {
              ...revision,
              type: "publisher-absence",
              sourceDocumentId: decision.sourceDocumentId,
              observedAt: now().toISOString(),
              absence: observation.evidence,
            };
            break;
          default:
            observation satisfies never;
            return panic("Unhandled removal observation");
        }
      } else {
        evidence ??= {
          ...revision,
          type: "existing-redaction",
          sourceDocumentId: decision.sourceDocumentId,
          observedAt: now().toISOString(),
        };
      }
      if (mode.type === "discovery" || !erasureRetry) {
        return {
          type: "pending",
          operation: "erase",
          evidence,
          reason:
            decision.redactedAt === null
              ? REMOVAL_PENDING_REASON.PUBLISHER_ABSENT
              : REMOVAL_PENDING_REASON.STORES_PENDING,
        };
      }
      const removed = await remove({
        scopedDb,
        decisionId,
        evidence,
        retryItem: mode.item,
      });
      if (removed.isErr()) {
        captureError(
          removed.error,
          handlerErrorContext("caseLaw.removal.operation_failed", {
            decisionId,
          }),
        );
        return {
          type: "pending",
          operation: "erase",
          evidence,
          reason: REMOVAL_PENDING_REASON.OPERATION_FAILED,
        };
      }
      switch (removed.value.type) {
        case "superseded":
          return { type: "superseded", reason: removed.value.reason, evidence };
        case "pending":
          return {
            type: "pending",
            operation: "erase",
            evidence,
            reason: REMOVAL_PENDING_REASON.STORES_PENDING,
          };
        case "removed":
          return { type: "settled" };
        default:
          removed.value satisfies never;
          return panic("Unhandled publisher removal outcome");
      }
    },
    catch: (cause) => cause,
  });
  if (result.isOk()) {
    return result.value;
  }
  const refused = sourceRefusal(result.error);
  if (refused !== null) {
    return refused;
  }
  captureError(
    result.error,
    handlerErrorContext("caseLaw.removal.operation_failed", { decisionId }),
  );
  return failedAttempt(evidence);
};

const decisionOutcomeServed = (outcome: RemovalStepOutcome): boolean =>
  outcome.type === "settled" || outcome.type === "superseded";

const createRemovalServedTracker = (
  scopedDb: ScopedDb,
  sourceId: SafeId<"caseLawSource">,
) => {
  let servedSource: RemovalSource | undefined;
  return {
    record: (served: boolean, source: RemovalSource) => {
      if (served) {
        servedSource ??= source;
      }
    },
    take: (): boolean => {
      const had = servedSource !== undefined;
      servedSource = undefined;
      return had;
    },
    settle: async () => {
      if (servedSource === undefined) {
        return;
      }
      await settlePublisherRefusalHold({
        source: { id: sourceId, adapterKey: servedSource.adapterKey },
        config: servedSource.config,
        scopedDb,
      });
    },
  };
};

type AttachmentPosition = { sourceDocumentId: string; ceiling: string };
type HeldAttachmentProbeStep =
  | { type: "done" }
  | ({ type: "probed"; served: boolean } & AttachmentPosition)
  | (SourceRefusedOutcome & AttachmentPosition);

/**
 * The next record this source holds as an attachment to another source's
 * decision, probed at its publisher: one the publisher confirms gone is
 * removed from its host. A probe that does not answer leaves it for the next
 * cycle; nothing is removed on a read that established nothing.
 */
const probeHeldAttachment = async ({
  scopedDb,
  sourceId,
  after,
  ceiling: pinned,
  reader,
  removeAttachment,
  signal,
}: {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  after: string | null;
  ceiling: string | undefined;
  reader: RemovalProbe;
  removeAttachment: typeof removeHeldAttachmentAtPublisher;
  signal: AbortSignal;
}): Promise<HeldAttachmentProbeStep> => {
  // Pin the source range once, even if the first probe pauses the sweep.
  const held = caseLawHeldDecisionAttachments;
  const ceiling =
    pinned ??
    (await scopedDb(
      async (tx) =>
        (
          await tx
            .select({ id: held.sourceDocumentId })
            .from(held)
            .where(eq(held.sourceId, sourceId))
            .orderBy(desc(held.sourceDocumentId))
            .limit(1)
        ).at(0)?.id,
    ));
  if (ceiling === undefined) {
    return { type: "done" };
  }
  const attachment = await scopedDb(async (tx) =>
    (
      await tx
        .select({
          sourceDocumentId: caseLawHeldDecisionAttachments.sourceDocumentId,
        })
        .from(caseLawHeldDecisionAttachments)
        .where(
          and(
            eq(caseLawHeldDecisionAttachments.sourceId, sourceId),
            isNotNull(caseLawHeldDecisionAttachments.hostDecisionId),
            isNull(caseLawHeldDecisionAttachments.hostWithdrawnAt),
            lte(caseLawHeldDecisionAttachments.sourceDocumentId, ceiling),
            after === null
              ? undefined
              : gt(caseLawHeldDecisionAttachments.sourceDocumentId, after),
          ),
        )
        .orderBy(caseLawHeldDecisionAttachments.sourceDocumentId)
        .limit(1)
    ).at(0),
  );
  if (attachment === undefined) {
    return { type: "done" };
  }
  const { sourceDocumentId } = attachment;
  const observed = (await reader(sourceDocumentId, signal)).andThen(
    removalObservation,
  );
  if (observed.isErr()) {
    const refused = sourceRefusal(observed.error);
    if (refused !== null) {
      return { ...refused, sourceDocumentId, ceiling };
    }
    captureError(
      observed.error,
      handlerErrorContext("caseLaw.removal.attachment_probe_failed", {
        sourceDocumentId,
      }),
    );
    return { type: "probed", sourceDocumentId, ceiling, served: false };
  }
  if (observed.value.type !== "absent") {
    return {
      type: "probed",
      sourceDocumentId,
      ceiling,
      served: observed.value.type === "present",
    };
  }
  const removed = await removeAttachment({
    scopedDb,
    sourceId,
    sourceDocumentId,
  });
  // Its stored objects stay under the host's prefix, which the host's
  // erasure deletes (`removeHeldAttachmentAtPublisher`).
  if (removed.type === "removed") {
    await scopedDb(
      async (tx) =>
        await eraseDecisionReconciliationPayloadsTx(tx, [
          { sourceId, sourceDocumentId },
        ]),
    );
  }
  return { type: "probed", sourceDocumentId, ceiling, served: true };
};

const selectNextRemovalDecision = async ({
  scopedDb,
  sourceId,
  ceiling,
  skipped,
  cursor,
}: {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  ceiling: string;
  skipped: ReadonlySet<SafeId<"caseLawDecision">>;
  cursor: string | null;
}) =>
  await scopedDb(async (tx) =>
    (
      await tx
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(
          and(
            eq(caseLawDecisions.sourceId, sourceId),
            lte(caseLawDecisions.id, brandPersistedCaseLawDecisionId(ceiling)),
            skipped.size
              ? notInArray(caseLawDecisions.id, [...skipped])
              : undefined,
            cursor === null
              ? undefined
              : gt(
                  caseLawDecisions.id,
                  brandPersistedCaseLawDecisionId(cursor),
                ),
          ),
        )
        .orderBy(caseLawDecisions.id)
        .limit(1)
    ).at(0),
  );

type DiscoveryOptions = Required<
  Pick<
    SweepOptions,
    "sourceId" | "signal" | "now" | "remove" | "removeAttachment"
  >
> & {
  readerForSource: ReturnType<typeof createRemovalReader>;
  skipped: Set<SafeId<"caseLawDecision">>;
  mode?: "publisher-discovery" | "claimed-erasures";
  scopedDb: ScopedDb;
  deadline: number;
  clock: () => number;
};

const discoverPublisherRemovals = async ({
  scopedDb,
  sourceId,
  signal,
  now,
  readerForSource,
  skipped,
  remove,
  removeAttachment,
  deadline,
  clock,
}: DiscoveryOptions): Promise<DiscoveryOutcome> => {
  let checked = 0;
  const served = createRemovalServedTracker(scopedDb, sourceId);
  try {
    while (checked < REMOVAL_SWEEP_REQUEST_BUDGET && clock() < deadline) {
      signal.throwIfAborted();
      // db-await-in-loop: source control and CAS state are read before each bounded discovery step.
      const source = await readSource(scopedDb, sourceId);
      if (source === undefined) {
        return { type: "disabled", checked };
      }
      const reader = readerForSource(source);
      if (reader === undefined) {
        return { type: "disabled", checked };
      }
      const heldUntil = publisherHoldEnd(source);
      if (heldUntil !== null) {
        return { type: "paused", checked, resumeAt: heldUntil };
      }
      const parsed = v.safeParse(
        v.nullable(removalCheckpointSchema),
        source.removalCheckpoint,
      );
      if (!parsed.success) {
        return panic("Invalid publisher removal checkpoint");
      }
      const state = parsed.output;
      const commit = async (
        next: RemovalCheckpoint | null,
        items: CommitRemovalProgressOptions["items"] = [],
      ) =>
        await commitRemovalProgress({
          scopedDb,
          sourceId,
          source,
          next,
          items,
          now: now(),
        });
      if (state?.status === "paused") {
        // db-await-in-loop: resume the exact saved discovery state after the durable publisher hold.
        if (!(await commit(state.resume))) {
          return { type: "contended", checked };
        }
        continue;
      }
      if (state === null) {
        // db-await-in-loop: initialization pins a finite source range before enumeration.
        const next = await initialRemovalCheckpoint({ scopedDb, sourceId });
        // db-await-in-loop: initialize the cycle under the same source CAS.
        if (!(await commit(next))) {
          return { type: "contended", checked };
        }
        if (next.status === "waiting") {
          return { type: "complete", checked };
        }
        continue;
      }
      if (state.status === "waiting") {
        if (
          Temporal.Instant.from(state.nextCycleAt).epochMilliseconds >
          now().getTime()
        ) {
          return { type: "not-due", checked };
        }
        // db-await-in-loop: reset only an elapsed discovery cycle, preserving its retry lane.
        if (!(await commit(null))) {
          return { type: "contended", checked };
        }
        continue;
      }
      if (state.status === "running-attachments") {
        // db-await-in-loop: one attachment is probed per discovery step.
        const step = await probeHeldAttachment({
          scopedDb,
          sourceId,
          after: state.after,
          ceiling: state.ceiling,
          reader,
          removeAttachment,
          signal,
        });
        if (step.type === "done") {
          const committed = await commit({
            status: "waiting",
            nextCycleAt: new Date(
              now().getTime() + REMOVAL_SWEEP_INTERVAL_MS,
            ).toISOString(),
          });
          return { type: committed ? "complete" : "contended", checked };
        }
        const next = {
          status: "running-attachments",
          after: step.sourceDocumentId,
          ceiling: step.ceiling,
        } as const;
        if (step.type === "source-refused") {
          const resumeAt = await pauseRefusedSource({
            scopedDb,
            sourceId,
            source,
            // The held row itself queues the next cycle, even after a refusal.
            resume: next,
            error: step.error,
            served: served.take(),
            items: [],
            now: now(),
          });
          return resumeAt === undefined
            ? { type: "contended", checked }
            : { type: "paused", checked: checked + 1, resumeAt };
        }
        // db-await-in-loop: the attachment cursor advances under the source CAS.
        if (!(await commit(next))) {
          return { type: "contended", checked };
        }
        served.record(step.served, source);
        checked++;
        continue;
      }
      // db-await-in-loop: one indexed identity is selected per discovery step.
      const decision = await selectNextRemovalDecision({
        scopedDb,
        sourceId,
        ceiling: state.ceiling,
        skipped,
        cursor: state.cursor,
      });
      if (decision === undefined) {
        // db-await-in-loop: the source's own decisions are done; its records
        // held by other sources' decisions follow in the same cycle.
        if (!(await commit({ status: "running-attachments", after: null }))) {
          return { type: "contended", checked };
        }
        continue;
      }
      // db-await-in-loop: every classified outcome flows through the single advancing commit below.
      const outcome = await processRemovalDecision({
        scopedDb,
        sourceId,
        decisionId: decision.id,
        reader,
        remove,
        signal,
        mode: { type: "discovery" },
        now,
      });
      if (outcome.type === "retry-not-due") {
        return panic("Removal discovery attempts no retry");
      }
      const next = {
        status: "running",
        cursor: decision.id,
        ceiling: state.ceiling,
      } as const;
      if (outcome.type === "source-refused") {
        const resumeAt = await pauseRefusedSource({
          scopedDb,
          sourceId,
          source,
          resume: next,
          error: outcome.error,
          served: served.take(),
          items: [
            {
              decisionId: decision.id,
              outcome: REFUSED_PROBE,
              origin: { type: "discovery" },
            },
          ],
          now: now(),
        });
        return resumeAt === undefined
          ? { type: "contended", checked }
          : { type: "paused", checked: checked + 1, resumeAt };
      }
      // db-await-in-loop: ordered per-item CAS records the disposition and advances atomically.
      const committed = await commit(next, [
        { decisionId: decision.id, outcome, origin: { type: "discovery" } },
      ]);
      if (!committed) {
        return { type: "contended", checked };
      }
      served.record(decisionOutcomeServed(outcome), source);
      checked++;
    }
    return { type: "budget", checked };
  } finally {
    await served.settle();
  }
};

const discoveryInProgress = (state: RemovalCheckpoint | null) =>
  state?.status === "running-attachments" || state?.status === "running";

const retryPublisherRemovals = async ({
  scopedDb,
  sourceId,
  signal,
  now,
  readerForSource,
  skipped,
  remove,
  deadline,
  clock,
  mode,
}: DiscoveryOptions): Promise<{ retried: number; pauseUntil: Date | null }> => {
  const { items, invalid } = await selectDueRemovalRetries({
    scopedDb,
    sourceId,
    now: now(),
    perKindLimit: REMOVAL_RETRY_PER_KIND_BUDGET,
    ...(mode === "claimed-erasures"
      ? { kinds: [REMOVAL_RETRY_KIND.ERASURE] }
      : {}),
    acceptedOnly: mode === "claimed-erasures",
  });
  if (invalid.length > 0) {
    const movedBack = await scopedDb(
      async (tx) =>
        await moveBackInvalidRetriesTx(tx, {
          items: invalid,
          now: now(),
        }),
    );
    logger.warn("case_law.removal_retries_invalid", {
      sourceId,
      "removalRetries.movedBack": movedBack,
    });
    for (const { decisionId } of invalid) {
      observeFailure(
        new DatabaseError({
          message: "A publisher-removal retry has an invalid payload",
        }),
        { sink: retryPayloadInvalid, ctx: { decisionId } },
      );
    }
  }
  // A paused publisher still settles accepted erasures; their redaction
  // state is read once for the whole due set.
  const redactions = await readRemovalRedactions({
    scopedDb,
    sourceId,
    decisionIds: items
      .filter(
        ({ payload }) =>
          payload.type === "pending" && payload.operation === "erase",
      )
      .map(({ decisionId }) => decisionId),
  });
  let retried = 0;
  const counts = { tried: 0, settled: 0 };
  const served = createRemovalServedTracker(scopedDb, sourceId);
  try {
    for (const item of items) {
      if (clock() >= deadline) {
        break;
      }
      signal.throwIfAborted();
      // db-await-in-loop: honor the current kill switch and source CAS before every retry.
      const source = await readSource(scopedDb, sourceId);
      if (source === undefined) {
        break;
      }
      // A refused pair could renew the hold before discovery moves again.
      if (
        item.payload.reason === REMOVAL_PENDING_REASON.PUBLISHER_REFUSED &&
        discoveryInProgress(source.removalCheckpoint)
      ) {
        continue;
      }
      const reader =
        mode === "claimed-erasures" ||
        source.removalCheckpoint?.status === "paused" ||
        publisherHoldEnd(source) !== null
          ? undefined
          : readerForSource(source);
      const isErasure =
        item.payload.type === "pending" && item.payload.operation === "erase";
      if (reader === undefined) {
        if (!isErasure) {
          continue;
        }
        // A publisher pause cannot prevent accepted cleanup, or authorize a new erasure.
        if (
          redactions.get(item.decisionId) === null &&
          !isClaimedErasureRetry(item.payload)
        ) {
          continue;
        }
      }
      // db-await-in-loop: each due item has one attempt, bounded by the lane's per-kind budget.
      const outcome = await processRemovalDecision({
        scopedDb,
        sourceId,
        decisionId: item.decisionId,
        reader,
        remove,
        signal,
        mode: { type: "retry", item },
        now,
      });
      if (outcome.type === "retry-not-due") {
        continue;
      }
      counts.tried += 1;
      if (outcome.type === "source-refused") {
        // db-await-in-loop: a refusal ends the lane after this write.
        const pauseUntil = await pauseRefusedSource({
          scopedDb,
          sourceId,
          source,
          error: outcome.error,
          served: served.take(),
          items: [
            {
              decisionId: item.decisionId,
              outcome: REFUSED_PROBE,
              origin: { type: "retry", item },
            },
          ],
          now: now(),
        });
        if (pauseUntil === undefined) {
          break;
        }
        return { retried: retried + 1, pauseUntil };
      }
      // db-await-in-loop: ordered per-item CAS settles retries without rewinding discovery.
      const committed = await commitRemovalProgress({
        scopedDb,
        sourceId,
        source,
        next: source.removalCheckpoint,
        items: [
          {
            decisionId: item.decisionId,
            outcome,
            origin: { type: "retry", item },
          },
        ],
        now: now(),
      });
      if (!committed) {
        break;
      }
      const settled = decisionOutcomeServed(outcome);
      counts.settled += settled ? 1 : 0;
      served.record(settled, source);
      skipped.add(item.decisionId);
      retried++;
    }
    return { retried, pauseUntil: null };
  } finally {
    if (items.length > 0) {
      logger.info("case_law.removal_retries", {
        sourceId,
        "removalRetries.settled": counts.settled,
        "removalRetries.movedBack": counts.tried - counts.settled,
        "removalRetries.notTried": items.length - counts.tried,
      });
    }
    await served.settle();
  }
};

/** An elapsed source hold resumes before the priority completion phase. */
const prepareRemovalRun = async ({
  scopedDb,
  sourceId,
  readerForSource,
  now,
}: DiscoveryOptions): Promise<{ type: "ready" } | DiscoveryOutcome> => {
  const source = await readSource(scopedDb, sourceId);
  if (source === undefined || readerForSource(source) === undefined) {
    return { type: "disabled", checked: 0 };
  }
  const heldUntil = publisherHoldEnd(source);
  if (heldUntil !== null) {
    return { type: "paused", checked: 0, resumeAt: heldUntil };
  }
  const state = v.parse(
    v.nullable(removalCheckpointSchema),
    source.removalCheckpoint,
  );
  if (state?.status !== "paused") {
    return { type: "ready" };
  }
  const resumed = await commitRemovalProgress({
    scopedDb,
    sourceId,
    source,
    next: state.resume,
    items: [],
    now: now(),
  });
  return resumed ? { type: "ready" } : { type: "contended", checked: 0 };
};

/** Weekly discovery and bounded durable completion share source control, not a cursor. */
export const reconcilePublisherRemovals = async ({
  scopedDb: database,
  sourceId,
  publisherGate,
  signal,
  now = () => new Date(),
  clock = () => performance.now(),
  probe,
  remove = removePublisherDecision,
  mode = "publisher-discovery",
  removeAttachment = removeHeldAttachmentAtPublisher,
}: SweepOptions): Promise<Result<SweepOutcome, DatabaseError>> => {
  assertRegisteredPublisherGate(publisherGate);
  return await Result.tryPromise({
    try: async () => {
      const wallDeadline = performance.now() + REMOVAL_SWEEP_TIME_BUDGET_MS;
      const deadline = clock() + REMOVAL_SWEEP_TIME_BUDGET_MS;
      const runSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(REMOVAL_SWEEP_TIME_BUDGET_MS),
      ]);
      const scopedDb: ScopedDb = async (run) =>
        await database(async (tx) => {
          runSignal.throwIfAborted();
          const remainingMs = Math.max(
            1,
            Math.ceil(wallDeadline - performance.now()),
          );
          await setSharedTransactionTimeouts(tx, {
            statementTimeoutMs: Math.min(30_000, remainingMs),
            lockTimeoutMs: Math.min(1000, remainingMs),
          });
          return await run(tx);
        });
      const context = {
        scopedDb,
        sourceId,
        signal: runSignal,
        now,
        readerForSource: createRemovalReader(probe),
        skipped: new Set<SafeId<"caseLawDecision">>(),
        remove,
        removeAttachment,
        deadline,
        clock,
        mode,
      };
      const prepared =
        mode === "claimed-erasures"
          ? { type: "ready" as const }
          : await prepareRemovalRun(context);
      // Due erasures have their own first phase; enumeration cannot spend its reservation.
      const first = await retryPublisherRemovals({
        ...context,
        deadline: Math.min(deadline, clock() + REMOVAL_RETRY_TIME_BUDGET_MS),
      });
      if (first.pauseUntil !== null) {
        return {
          type: "paused",
          checked: 0,
          retried: first.retried,
          resumeAt: first.pauseUntil,
          nextRetryAt: first.pauseUntil,
        };
      }
      if (mode === "claimed-erasures") {
        return {
          type: "complete",
          checked: 0,
          retried: first.retried,
          nextRetryAt: await nextRemovalRetryAt(scopedDb, sourceId, {
            kinds: [REMOVAL_RETRY_KIND.ERASURE],
            acceptedOnly: true,
          }),
        } as const;
      }
      if (prepared.type !== "ready") {
        const nextRetryAt = await nextRemovalRetryAt(scopedDb, sourceId, {
          kinds: [REMOVAL_RETRY_KIND.ERASURE],
          acceptedOnly: true,
        });
        return {
          ...prepared,
          retried: first.retried,
          nextRetryAt:
            prepared.type === "paused" &&
            (nextRetryAt === null || prepared.resumeAt < nextRetryAt)
              ? prepared.resumeAt
              : nextRetryAt,
        };
      }
      const discovered = await discoverPublisherRemovals(context);
      if (discovered.type === "paused") {
        return {
          ...discovered,
          retried: first.retried,
          nextRetryAt: discovered.resumeAt,
        };
      }
      if (discovered.type === "disabled" || clock() >= deadline) {
        return {
          ...discovered,
          retried: first.retried,
          nextRetryAt:
            discovered.type === "disabled"
              ? await nextRemovalRetryAt(scopedDb, sourceId, {
                  kinds: [REMOVAL_RETRY_KIND.ERASURE],
                  acceptedOnly: true,
                })
              : now(),
        };
      }
      // Fast discovery may also settle newly queued work, within the remaining run budget.
      const last =
        discovered.checked === 0
          ? { retried: 0, pauseUntil: null }
          : await retryPublisherRemovals(context);
      const retried = first.retried + last.retried;
      if (last.pauseUntil !== null) {
        return {
          type: "paused",
          checked: discovered.checked,
          retried,
          resumeAt: last.pauseUntil,
          nextRetryAt: last.pauseUntil,
        };
      }
      return {
        ...discovered,
        retried,
        nextRetryAt:
          clock() >= deadline
            ? now()
            : await nextRemovalRetryAt(scopedDb, sourceId),
      };
    },
    catch: (cause) =>
      new DatabaseError({
        message: "Publisher removal reconciliation did not complete",
        cause,
      }),
  });
};
