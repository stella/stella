import { panic } from "better-result";
import { and, asc, eq } from "drizzle-orm";

import { corpusIndexProjectionStates } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { lockRequeueableQuarantinedCorpusProjectionStates } from "@/api/lib/db/aggregate-lock";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import { requireCorpusIndexManifest } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  type CorpusProjectionCanonicalInvalid,
  corpusProjectionCurrentQuarantineStarts,
  type CorpusProjectionDerivation,
  type CorpusProjectionQuarantine,
  corpusProjectionQuarantineMessage,
  CURRENT_CORPUS_PROJECTION_DERIVATION,
  parseCorpusProjectionQuarantineMessage,
} from "@/api/lib/legal-search/corpus-index-projection-canonical-invalid";
import {
  type CaseLawProjectionBatchDerivation,
  deriveLockedCaseLawProjectionBatchTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { logCorpusProjectionQuarantined } from "@/api/lib/legal-search/corpus-index-projection-quarantine-log";
import { lockCorpusIndexProjectionMutationsTx } from "@/api/lib/legal-search/corpus-index-projection-revision";
import {
  CORPUS_PROJECTION_GENERATION_SCOPE,
  type CorpusProjectionAppendScopedWorkOptions,
  entityIdsForCorpusProjectionWorkScope,
  indexIdForCorpusProjectionWorkScope,
} from "@/api/lib/legal-search/corpus-index-projection-scope";
import { corpusIndexProjectionIsBlocked } from "@/api/lib/legal-search/corpus-index-projection-sql";
import { moveCorpusProjectionStatesWorkTx } from "@/api/lib/legal-search/corpus-index-projection-store";
import { logger } from "@/api/lib/observability/logger";
import type { IngestionTransactionRunner } from "@/api/lib/replay-safe-ingestion";

/**
 * Quarantine the upsert states, in `generations`, of entities whose
 * canonical rows cannot become projection input, as the material read's
 * settlement does for a reservation: blocked as `canonical_invalid` under
 * the running derivation's message, logged, and counted. Their desired states
 * stay as they were: the caller wrote them, as the bootstrap page writes its
 * seeds (`corpusProjectionSeedDescriptor`) in the generation it seeds. A
 * canonical writer quarantines through its own write instead
 * (`deriveLockedCaseLawProjectionBatchTx`). Returns how many entities had a
 * state quarantined.
 */
export const quarantineCanonicalInvalidCorpusProjectionStatesTx = async (
  tx: Transaction,
  {
    family,
    generations,
    invalid,
  }: {
    family: CorpusFamily;
    generations: readonly string[];
    invalid: ReadonlyMap<string, CorpusProjectionCanonicalInvalid>;
  },
): Promise<number> => {
  const moved = await moveCorpusProjectionStatesWorkTx(tx, {
    family,
    generations,
    move: {
      type: "quarantine",
      messages: new Map(
        Array.from(invalid, ([entityId, { code, reason }]) => [
          entityId,
          corpusProjectionQuarantineMessage({ reason: code, detail: reason }),
        ]),
      ),
    },
    // Each quarantined state is logged below; the derived public corpus
    // projection holds no tenant data and the move has no actor.
    recordStateWorkAuditEvent: () => undefined,
  });
  for (const { entityId, generation, indexId } of moved) {
    logCorpusProjectionQuarantined({
      generation,
      indexId,
      entityId,
      reason:
        invalid.get(entityId)?.code ??
        panic(
          `Quarantined an entity the derivation did not refuse: ${entityId}`,
        ),
    });
  }
  return new Set(moved.map(({ entityId }) => entityId)).size;
};

/**
 * `deriveLockedCaseLawProjectionBatchTx`, which quarantines each generation
 * whose upsert a decision's row cannot become, that generation alone: one
 * such decision holds back only itself, and the rest of the batch is
 * written. A state that names a copy whose cleanup stalled is held, the
 * rest written. Every caller that re-derives a source batch goes through
 * here, so none of them fails on one row. Returns how many decisions it
 * quarantined and how many states it held.
 */
export const synchronizeLockedCaseLawProjectionBatchTx = async (
  tx: Transaction,
  options: Parameters<typeof deriveLockedCaseLawProjectionBatchTx>[1],
): Promise<CaseLawProjectionBatchDerivation> =>
  await deriveLockedCaseLawProjectionBatchTx(tx, options);

/**
 * Quarantined states one requeue returns at most. A new derivation requeues
 * the whole quarantine over successive cycles, never in one statement.
 */
const CORPUS_PROJECTION_QUARANTINE_REQUEUE_LIMIT = 64;

type RequeueQuarantinedCorpusProjectionStatesOptions<
  Family extends CorpusFamily,
> = CorpusProjectionAppendScopedWorkOptions<Family> & {
  generation: string;
  limit?: number;
  /** The running derivation; database tests name another. */
  derivation?: CorpusProjectionDerivation;
  /** Deterministic database-test clock; production reads PostgreSQL. */
  testNow?: Date | undefined;
};

/**
 * Return to the queue the quarantined states the running derivation might
 * judge otherwise: those recorded under another derivation revision or
 * another identifier cap. Each becomes a fresh eligible state, and the next
 * reservation takes it at its unchanged desired state, under a new revision
 * of its own; the revision that was refused stays cancelled. A canonical
 * writer quarantines on a seed no derivation produces
 * (`owedQuarantineSeedsTx`), so a state it quarantined is left with work
 * even when it names a copy: the reservation's material read finds the row's
 * current derivation and settlement re-derives it, while the copy is served
 * until a new one replaces it. A state naming a copy whose cleanup stalled is
 * passed by (`corpusProjectionStateNamesStalledCopy`). Reads the
 * blocked states' index, skips a row another transaction holds, and takes at
 * most `limit`.
 */
const requeueQuarantinedCorpusProjectionStatesTx = async <
  Family extends CorpusFamily,
>(
  tx: Transaction,
  {
    family,
    generation,
    scope = CORPUS_PROJECTION_GENERATION_SCOPE,
    limit = CORPUS_PROJECTION_QUARANTINE_REQUEUE_LIMIT,
    derivation = CURRENT_CORPUS_PROJECTION_DERIVATION,
    testNow,
  }: RequeueQuarantinedCorpusProjectionStatesOptions<Family>,
): Promise<string[]> => {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > CORPUS_PROJECTION_QUARANTINE_REQUEUE_LIMIT
  ) {
    return panic(
      `Corpus projection quarantine requeue limit must be an integer from 1 to ${CORPUS_PROJECTION_QUARANTINE_REQUEUE_LIMIT}`,
    );
  }
  await lockCorpusIndexProjectionMutationsTx(tx, [{ family, generation }]);
  const due = await lockRequeueableQuarantinedCorpusProjectionStates(tx, {
    family,
    generation,
    currentStarts: corpusProjectionCurrentQuarantineStarts(derivation),
    entityIds: entityIdsForCorpusProjectionWorkScope(scope),
    indexId: indexIdForCorpusProjectionWorkScope(
      scope,
      requireCorpusIndexManifest(family, generation),
    ),
    limit,
  });
  const requeued = await moveCorpusProjectionStatesWorkTx(tx, {
    family,
    generations: [generation],
    move: { type: "requeue", entityIds: due.map(({ entityId }) => entityId) },
    testNow,
    // Queue bookkeeping on the derived public corpus projection: no tenant
    // data and no actor.
    recordStateWorkAuditEvent: () => undefined,
  });
  return requeued.map(({ entityId }) => entityId);
};

type RequeueQuarantinedCorpusProjectionStatesRunOptions<
  Family extends CorpusFamily,
> = RequeueQuarantinedCorpusProjectionStatesOptions<Family> & {
  runInTransaction: IngestionTransactionRunner<Transaction>;
};

/** One bounded requeue in its own transaction; how many states it requeued. */
export const requeueQuarantinedCorpusProjectionStates = async <
  Family extends CorpusFamily,
>({
  runInTransaction,
  ...options
}: RequeueQuarantinedCorpusProjectionStatesRunOptions<Family>): Promise<number> => {
  const requeued = await runInTransaction(
    async (tx) => await requeueQuarantinedCorpusProjectionStatesTx(tx, options),
  );
  if (requeued.length > 0) {
    logger.info("corpus_projection.quarantine_requeued", {
      family: options.family,
      generation: options.generation,
      count: requeued.length,
      ...(options.derivation ?? CURRENT_CORPUS_PROJECTION_DERIVATION),
    });
  }
  return requeued.length;
};

export type QuarantinedCorpusProjectionState = {
  entityId: string;
  indexId: string | null;
  /** Null for a message in another form, which the next requeue takes. */
  quarantine: CorpusProjectionQuarantine | null;
  message: string;
  since: Date;
};

/** The generation's quarantined states, first `limit` by entity id. Reads only. */
export const readQuarantinedCorpusProjectionStatesTx = async (
  tx: Transaction,
  {
    family,
    generation,
    limit,
  }: { family: CorpusFamily; generation: string; limit: number },
): Promise<QuarantinedCorpusProjectionState[]> => {
  const states = corpusIndexProjectionStates;
  const rows = await tx
    .select({
      entityId: states.entityId,
      indexId: states.desiredIndexId,
      message: states.lastFailureMessage,
      since: states.updatedAt,
    })
    .from(states)
    .where(
      and(
        eq(states.family, family),
        eq(states.generation, generation),
        corpusIndexProjectionIsBlocked(states.workStatus),
        eq(states.lastFailureKind, "canonical_invalid"),
      ),
    )
    .orderBy(asc(states.entityId))
    .limit(limit);
  return rows.map(({ entityId, indexId, message, since }) => {
    const recorded =
      message ??
      panic(`Blocked projection has no failure message: ${entityId}`);
    return {
      entityId,
      indexId,
      quarantine: parseCorpusProjectionQuarantineMessage(recorded),
      message: recorded,
      since,
    };
  });
};
