import { panic } from "better-result";
import { and, asc, eq } from "drizzle-orm";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

import { corpusIndexProjectionStates } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { lockRequeueableQuarantinedCorpusProjectionStates } from "@/api/lib/db/aggregate-lock";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import { requireCorpusIndexManifest } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  CORPUS_PROJECTION_CANONICAL_INVALID_REASONS,
  CORPUS_PROJECTION_DERIVATION_REVISION,
  type CorpusProjectionCanonicalInvalidReason,
} from "@/api/lib/legal-search/corpus-index-projection-materials";
import { lockCorpusIndexProjectionMutationsTx } from "@/api/lib/legal-search/corpus-index-projection-revision";
import {
  CORPUS_PROJECTION_GENERATION_SCOPE,
  type CorpusProjectionAppendScopedWorkOptions,
  entityIdsForCorpusProjectionWorkScope,
  indexIdForCorpusProjectionWorkScope,
} from "@/api/lib/legal-search/corpus-index-projection-scope";
import { corpusIndexProjectionIsBlocked } from "@/api/lib/legal-search/corpus-index-projection-sql";
import { returnBlockedCorpusProjectionStatesToQueueTx } from "@/api/lib/legal-search/corpus-index-projection-store";
import { logger } from "@/api/lib/observability/logger";
import type { IngestionTransactionRunner } from "@/api/lib/replay-safe-ingestion";

/**
 * A quarantined projection state: blocked as `canonical_invalid`, its failure
 * message naming the derivation revision that rejected the row. The message
 * carries the revision rather than a column of its own, since every writer
 * that resets a state's failure already clears the message with it.
 */
const QUARANTINE_MESSAGE =
  /^derivation_revision=(?<revision>0|[1-9]\d{0,8}) (?<reason>[a-z_]+): (?<detail>.*)$/su;

const quarantinePrefix = (derivationRevision: number): string =>
  `derivation_revision=${String(derivationRevision)} `;

const requireDerivationRevision = (derivationRevision: number): number =>
  Number.isSafeInteger(derivationRevision) && derivationRevision >= 0
    ? derivationRevision
    : panic(
        `Corpus projection derivation revision must be a non-negative integer: ${String(derivationRevision)}`,
      );

/** The failure message a quarantined state records. */
export const corpusProjectionQuarantineMessage = ({
  reason,
  detail,
  derivationRevision = CORPUS_PROJECTION_DERIVATION_REVISION,
}: {
  reason: CorpusProjectionCanonicalInvalidReason;
  detail: string;
  derivationRevision?: number;
}): string =>
  `${quarantinePrefix(requireDerivationRevision(derivationRevision))}${reason}: ${detail}`;

export type CorpusProjectionQuarantine = {
  derivationRevision: number;
  reason: CorpusProjectionCanonicalInvalidReason;
  detail: string;
};

const isCanonicalInvalidReason = (
  value: string,
): value is CorpusProjectionCanonicalInvalidReason =>
  CORPUS_PROJECTION_CANONICAL_INVALID_REASONS.some(
    (reason) => reason === value,
  );

/** A quarantine message read back, or null for one in another form. */
export const parseCorpusProjectionQuarantineMessage = (
  message: string,
): CorpusProjectionQuarantine | null => {
  const groups = QUARANTINE_MESSAGE.exec(message)?.groups;
  const derivationRevision = parseIntegerToken(groups?.["revision"], {
    sign: "unsigned",
  }).unwrapOr(null);
  const reason = groups?.["reason"];
  const detail = groups?.["detail"];
  if (
    derivationRevision === null ||
    reason === undefined ||
    detail === undefined ||
    !isCanonicalInvalidReason(reason)
  ) {
    return null;
  }
  return { derivationRevision, reason, detail };
};

/**
 * Quarantined states one requeue returns at most. A revision bump requeues
 * the whole quarantine over successive cycles, never in one statement.
 */
export const CORPUS_PROJECTION_QUARANTINE_REQUEUE_LIMIT = 64;

type RequeueQuarantinedCorpusProjectionStatesOptions<
  Family extends CorpusFamily,
> = CorpusProjectionAppendScopedWorkOptions<Family> & {
  generation: string;
  limit?: number;
  /** The current derivation revision; database tests name another. */
  derivationRevision?: number;
  /** Deterministic database-test clock; production reads PostgreSQL. */
  testNow?: Date | undefined;
};

/**
 * Return to the queue the quarantined states a newer derivation might judge
 * otherwise: those recorded at a revision other than the current one. Each
 * becomes a fresh eligible state, and the next reservation takes it at its
 * unchanged desired state, under a new revision of its own; the revision
 * that was refused stays cancelled. Reads the blocked states' index, skips a
 * row another transaction holds, and takes at most `limit`.
 */
export const requeueQuarantinedCorpusProjectionStatesTx = async <
  Family extends CorpusFamily,
>(
  tx: Transaction,
  {
    family,
    generation,
    scope = CORPUS_PROJECTION_GENERATION_SCOPE,
    limit = CORPUS_PROJECTION_QUARANTINE_REQUEUE_LIMIT,
    derivationRevision = CORPUS_PROJECTION_DERIVATION_REVISION,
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
  const currentPrefix = quarantinePrefix(
    requireDerivationRevision(derivationRevision),
  );
  await lockCorpusIndexProjectionMutationsTx(tx, [{ family, generation }]);
  const due = await lockRequeueableQuarantinedCorpusProjectionStates(tx, {
    family,
    generation,
    currentPrefix,
    entityIds: entityIdsForCorpusProjectionWorkScope(scope),
    indexId: indexIdForCorpusProjectionWorkScope(
      scope,
      requireCorpusIndexManifest(family, generation),
    ),
    limit,
  });
  return await returnBlockedCorpusProjectionStatesToQueueTx(tx, {
    family,
    generation,
    entityIds: due.map(({ entityId }) => entityId),
    testNow,
  });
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
      derivationRevision:
        options.derivationRevision ?? CORPUS_PROJECTION_DERIVATION_REVISION,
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
