import { panic } from "better-result";

import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import type {
  CorpusIndexClient,
  CorpusIndexError,
} from "@/api/lib/legal-search/corpus-index-client";
import { requireCorpusIndexManifest } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  censusCorpusProjectionRevisions,
  CORPUS_PROJECTION_DELETE_MAX_REVISIONS,
  corpusIndexAppendPublishDelayMs,
  proveCorpusProjectionRevisionsPresent,
} from "@/api/lib/legal-search/corpus-index-projection-engine";
import {
  CORPUS_PROJECTION_PUBLICATION_UNOBSERVED,
  type CorpusProjectionPublication,
  type CorpusProjectionPublicationLog,
  type CorpusProjectionPublicationReadings,
  observeCorpusProjectionPublication,
  observeCorpusProjectionPublications,
} from "@/api/lib/legal-search/corpus-index-projection-publication";
import type { CorpusProjectionAppendWorkScope } from "@/api/lib/legal-search/corpus-index-projection-scope";
import {
  type AcceptedCorpusProjectionAppendProof,
  proveAcceptedCorpusProjectionAppendsTx,
  readCommittedCorpusProjectionIndexIdsTx,
  readCommittedCorpusProjectionRevisionsTx,
  readProvableCorpusProjectionAppendPageTx,
  readProvableCorpusProjectionAppendsTx,
  readUnresolvedUnknownCorpusProjectionAppendPageTx,
  readUnresolvedUnknownCorpusProjectionAppendsTx,
  readUnresolvedUnknownCorpusProjectionIndexIdsTx,
  resolveUnknownCorpusProjectionAppendsTx,
  type UnknownCorpusProjectionAppendResolution,
} from "@/api/lib/legal-search/corpus-index-projection-store";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { IngestionTransactionRunner } from "@/api/lib/replay-safe-ingestion";

type ProjectionTransactionRunner = IngestionTransactionRunner<Transaction>;

/** Committed revisions one proof cycle censuses: one exact aggregate. */
export const CORPUS_PROJECTION_PROOF_CYCLE_MAX_REVISIONS =
  CORPUS_PROJECTION_DELETE_MAX_REVISIONS;

type CorpusProjectionProofCounts = {
  /** Committed revisions whose barrier had passed, read for this cycle. */
  claimed: number;
  applied: number;
  /**
   * Counted in excess, or not exactly present once the engine had published
   * past it; queued for cleanup.
   */
  retired: number;
  /** Offline, and empty once its indexer had ended; no cleanup owed. */
  withdrawn: number;
  /** Not exactly present yet; a later cycle censuses them again. */
  waiting: number;
  staleCleanupPending: number;
  blocked: number;
  /** Another prover or an erasure acted on them first. */
  superseded: number;
};

/**
 * `afterIndexId` is the cursor the next pass takes: the index this pass took,
 * or the one it was given when nothing was provable.
 */
type CorpusProjectionProofCycleResult =
  | { status: "idle"; afterIndexId: string | null }
  | ({
      status: "proved";
      indexId: string;
      afterIndexId: string;
    } & CorpusProjectionProofCounts)
  | {
      status: "census_failed";
      indexId: string;
      afterIndexId: string;
      claimed: number;
      error: CorpusIndexError;
    };

const countProofOutcomes = (
  outcomes: readonly AcceptedCorpusProjectionAppendProof[],
): Omit<CorpusProjectionProofCounts, "claimed"> => {
  const counts = {
    applied: 0,
    retired: 0,
    withdrawn: 0,
    waiting: 0,
    staleCleanupPending: 0,
    blocked: 0,
    superseded: 0,
  };
  for (const outcome of outcomes) {
    switch (outcome.status) {
      case "applied":
        counts.applied += 1;
        break;
      case "unproven_cleanup_pending":
        counts.retired += 1;
        break;
      case "withdrawn":
        counts.withdrawn += 1;
        break;
      case "awaiting_publication":
        counts.waiting += 1;
        break;
      case "stale_cleanup_pending":
        counts.staleCleanupPending += 1;
        break;
      case "blocked":
        counts.blocked += 1;
        break;
      case "already_applied":
      case "not_accepted":
        counts.superseded += 1;
        break;
      default:
        outcome satisfies never;
        return panic(`Unhandled proof outcome: ${String(outcome)}`);
    }
  }
  return counts;
};

type ExecuteCorpusProjectionProofCycleOptions<Family extends CorpusFamily> = {
  runInTransaction: ProjectionTransactionRunner;
  client: Pick<CorpusIndexClient, "aggregate" | "readIngestShardPositions">;
  /** The caller's readings of written positions, kept across passes. */
  log: CorpusProjectionPublicationLog;
  family: Family;
  generation: string;
  scope: CorpusProjectionAppendWorkScope<NoInfer<Family>>;
  /** The previous pass's `afterIndexId`, or null for the first index. */
  afterIndexId: string | null;
  /** Deterministic database-test clock; production reads PostgreSQL. */
  testNow?: Date | undefined;
};

/** What censuses of unknown ingest revisions did, by resolution. */
type CorpusProjectionUnknownResolutionCounts = Record<
  UnknownCorpusProjectionAppendResolution["status"],
  number
>;

const emptyUnknownResolutionCounts =
  (): CorpusProjectionUnknownResolutionCounts => ({
    withdrawn: 0,
    cleanup_due: 0,
    waiting: 0,
    superseded: 0,
  });

/** A census of unknown revisions the engine did not answer; they wait. */
const UNKNOWN_APPEND_CENSUS_FAILURE = failureSink({
  event: "corpus_projection.unknown_append_census_failed",
  expected: [],
});

/** One page of unknown revisions, with the instant its read started. */
type UnknownPage = Awaited<
  ReturnType<typeof readUnresolvedUnknownCorpusProjectionAppendPageTx>
>;

type UnknownPageOutcome =
  | { type: "resolved"; counts: CorpusProjectionUnknownResolutionCounts }
  | { type: "census_failed"; failure: CorpusProjectionProofCensusFailure };

/**
 * Census one page of an index's ingest revisions whose request never
 * answered, and resolve them against the evidence observed before it
 * (`resolveUnknownCorpusProjectionAppendsTx`): absent with publication final
 * past the barrier withdraws, present brings the cleanup forward, anything
 * else waits. A failed census resolves nothing; their cleanup comes when due.
 */
const resolveUnknownCorpusProjectionPage = async ({
  runInTransaction,
  client,
  indexId,
  revisions,
  censusStart,
  publication,
  testNow,
}: UnknownPage & {
  runInTransaction: ProjectionTransactionRunner;
  client: Pick<CorpusIndexClient, "aggregate">;
  indexId: string;
  publication: CorpusProjectionPublication;
  testNow?: Date | undefined;
}): Promise<UnknownPageOutcome> => {
  const counts = emptyUnknownResolutionCounts();
  if (revisions.length === 0) {
    return { type: "resolved", counts };
  }
  const census = await censusCorpusProjectionRevisions({
    client,
    indexId,
    revisions: [...revisions],
  });
  if (census.isErr()) {
    observeFailure(census.error, {
      sink: UNKNOWN_APPEND_CENSUS_FAILURE,
      ctx: { route: indexId },
    });
    return {
      type: "census_failed",
      failure: { indexId, claimed: revisions.length, error: census.error },
    };
  }
  const found = new Map(
    census.value.present.map(({ revision, documentCount }) => [
      revision,
      documentCount,
    ]),
  );
  const resolutions = await runInTransaction(
    async (tx) =>
      await resolveUnknownCorpusProjectionAppendsTx(tx, {
        indexId,
        counts: revisions.map((revision) => ({
          revision,
          documentCount: found.get(revision) ?? 0,
        })),
        censusStart,
        publication,
        testNow,
      }),
  );
  for (const { status } of resolutions) {
    counts[status] += 1;
  }
  logger.info("corpus_projection.unknown_appends_resolved", {
    indexId,
    ...counts,
  });
  return { type: "resolved", counts };
};

/**
 * The offline cycle's turn at unknown ingest revisions: the next index in
 * scope holding any, its evidence, then one page.
 */
const resolveUnknownCorpusProjectionAppends = async <
  Family extends CorpusFamily,
>({
  runInTransaction,
  client,
  log,
  family,
  generation,
  scope,
  afterIndexId,
  testNow,
}: ExecuteCorpusProjectionProofCycleOptions<Family>): Promise<void> => {
  const unresolved = await runInTransaction(
    async (tx) =>
      await readUnresolvedUnknownCorpusProjectionAppendsTx(tx, {
        family,
        generation,
        scope,
        afterIndexId,
        limit: CORPUS_PROJECTION_PROOF_CYCLE_MAX_REVISIONS,
        testNow,
      }),
  );
  if (unresolved === null) {
    return;
  }
  const { indexId } = unresolved;
  await resolveUnknownCorpusProjectionPage({
    runInTransaction,
    client,
    ...unresolved,
    publication: await observeCorpusProjectionPublication({
      runInTransaction,
      client,
      log,
      indexId,
      publishDelayMs: corpusIndexAppendPublishDelayMs(
        requireCorpusIndexManifest(family, generation),
      ),
      testNow,
    }),
    testNow,
  });
};

/**
 * One bounded proof cycle. It first resolves one index's unknown ingest
 * revisions by census (`resolveUnknownCorpusProjectionAppends`). It holds no
 * lease: it takes the next index in
 * scope after `afterIndexId` that holds committed revisions past their
 * barrier, at most one census of them, and settles them in one transaction. A
 * crash between the census and that transaction writes nothing, so a later
 * cycle censuses again. A failed census settles nothing either: the documents
 * may well be published, so the revisions wait for a census that answers. The
 * offline build runs it between its runs; the online appender drains instead
 * (`drainCorpusProjectionProofs`). The read dates the census by the database
 * clock, so an offline revision's count counts as final only when its indexer
 * had certainly ended before the census looked.
 */
export const executeCorpusProjectionProofCycle = async <
  Family extends CorpusFamily,
>({
  runInTransaction,
  client,
  log,
  family,
  generation,
  scope,
  afterIndexId,
  testNow,
}: ExecuteCorpusProjectionProofCycleOptions<Family>): Promise<CorpusProjectionProofCycleResult> => {
  await resolveUnknownCorpusProjectionAppends({
    runInTransaction,
    client,
    log,
    family,
    generation,
    scope,
    afterIndexId,
    testNow,
  });
  const provable = await runInTransaction(
    async (tx) =>
      await readProvableCorpusProjectionAppendsTx(tx, {
        family,
        generation,
        scope,
        afterIndexId,
        limit: CORPUS_PROJECTION_PROOF_CYCLE_MAX_REVISIONS,
        testNow,
      }),
  );
  if (provable === null) {
    return { status: "idle", afterIndexId };
  }
  const { indexId, revisions, censusStart } = provable;
  // Read before the census, so what it proves published the census sees.
  const publication = await observeCorpusProjectionPublication({
    runInTransaction,
    client,
    log,
    indexId,
    publishDelayMs: corpusIndexAppendPublishDelayMs(
      requireCorpusIndexManifest(family, generation),
    ),
    testNow,
  });
  const census = await proveCorpusProjectionRevisionsPresent({
    client,
    indexId,
    expected: revisions,
  });
  if (census.isErr()) {
    return {
      status: "census_failed",
      indexId,
      afterIndexId: indexId,
      claimed: revisions.length,
      error: census.error,
    };
  }
  const outcomes = await runInTransaction(
    async (tx) =>
      await proveAcceptedCorpusProjectionAppendsTx(tx, {
        indexId,
        census: census.value,
        timing: { type: "after_barrier", censusStart, publication },
        testNow,
      }),
  );
  return {
    status: "proved",
    indexId,
    afterIndexId: indexId,
    claimed: revisions.length,
    ...countProofOutcomes(outcomes),
  };
};

type ProjectionRevision = SafeId<"corpusIndexProjectionIntent">;

/**
 * The most census passes one drain makes, over every index in its scope: at
 * 128 revisions a pass, 8192 revisions. A drain that reaches it leaves the
 * rest to the next one, so its caller's turn stays bounded however large a
 * backlog of accepted revisions grew.
 */
const CORPUS_PROJECTION_PROOF_DRAIN_MAX_PASSES = 64;

type CorpusProjectionProofCensusFailure = {
  indexId: string;
  /** Revisions the failed census would have decided; they wait for a later drain. */
  claimed: number;
  error: CorpusIndexError;
};

/**
 * What one drain did, summed over its passes.
 *
 * - `idle`: every index in scope was paged to its end, so nothing provable at
 *   the drain's start is left behind except revisions still awaiting
 *   publication and those of an index whose census failed.
 * - `pass_limit`: the drain stopped at `CORPUS_PROJECTION_PROOF_DRAIN_MAX_PASSES`
 *   with pages still unread.
 */
export type CorpusProjectionProofDrainResult = CorpusProjectionProofCounts & {
  status: "idle" | "pass_limit";
  passes: number;
  /** Indexes whose census failed in this drain; each stopped its own walk only. */
  censusFailures: CorpusProjectionProofCensusFailure[];
  /**
   * Indexes whose shard positions could not be read whole. Until a read
   * succeeds, an exact revision applies only once its barrier has passed, and
   * an absent or partial one does not retire; an excess count still retires.
   */
  publicationUnknown: string[];
  /**
   * What each readable index's kept readings span: whether evidence keeps
   * up with the commit window (`CorpusProjectionPublicationReadings`).
   */
  publicationReadings: (CorpusProjectionPublicationReadings & {
    indexId: string;
  })[];
  /** Ingest revisions whose request never answered, as this drain resolved them. */
  unknown: CorpusProjectionUnknownResolutionCounts;
};

type DrainCorpusProjectionProofsOptions<Family extends CorpusFamily> = Omit<
  ExecuteCorpusProjectionProofCycleOptions<Family>,
  "afterIndexId"
>;

type ProofPassOutcome =
  | {
      type: "page";
      counts: CorpusProjectionProofCounts;
      last: ProjectionRevision | null;
      full: boolean;
    }
  | { type: "census_failed"; failure: CorpusProjectionProofCensusFailure };

const emptyProofCounts = (): CorpusProjectionProofCounts => ({
  claimed: 0,
  applied: 0,
  retired: 0,
  withdrawn: 0,
  waiting: 0,
  staleCleanupPending: 0,
  blocked: 0,
  superseded: 0,
});

const addProofCounts = (
  into: CorpusProjectionProofCounts,
  from: CorpusProjectionProofCounts,
): void => {
  into.claimed += from.claimed;
  into.applied += from.applied;
  into.retired += from.retired;
  into.withdrawn += from.withdrawn;
  into.waiting += from.waiting;
  into.staleCleanupPending += from.staleCleanupPending;
  into.blocked += from.blocked;
  into.superseded += from.superseded;
};

/** Where one index's walk stands: its evidence and the last revision read. */
type IndexWalk = {
  indexId: string;
  publication: CorpusProjectionPublication;
  afterRevision: ProjectionRevision | null;
};

/** One page of one index's walk: one read, one exact census, one settlement. */
const proveCorpusProjectionPage = async <Family extends CorpusFamily>({
  runInTransaction,
  client,
  family,
  generation,
  scope,
  testNow,
  indexId,
  publication,
  afterRevision,
}: DrainCorpusProjectionProofsOptions<Family> &
  IndexWalk): Promise<ProofPassOutcome> => {
  const page = await runInTransaction(
    async (tx) =>
      await readProvableCorpusProjectionAppendPageTx(tx, {
        family,
        generation,
        scope,
        testNow,
        indexId,
        publication,
        afterRevision,
        limit: CORPUS_PROJECTION_PROOF_CYCLE_MAX_REVISIONS,
      }),
  );
  const last = page.revisions.at(-1)?.revision ?? null;
  const full =
    page.revisions.length === CORPUS_PROJECTION_PROOF_CYCLE_MAX_REVISIONS;
  if (page.revisions.length === 0) {
    return { type: "page", counts: emptyProofCounts(), last, full };
  }
  const census = await proveCorpusProjectionRevisionsPresent({
    client,
    indexId,
    expected: page.revisions,
  });
  if (census.isErr()) {
    return {
      type: "census_failed",
      failure: { indexId, claimed: page.revisions.length, error: census.error },
    };
  }
  const outcomes = await runInTransaction(
    async (tx) =>
      await proveAcceptedCorpusProjectionAppendsTx(tx, {
        indexId,
        census: census.value,
        timing: {
          type: "after_barrier",
          censusStart: page.censusStart,
          publication,
        },
        testNow,
      }),
  );
  return {
    type: "page",
    counts: { claimed: page.revisions.length, ...countProofOutcomes(outcomes) },
    last,
    full,
  };
};

/**
 * Prove every committed revision in scope a census may decide, until none is
 * left or the pass limit is reached. It holds no lease and is the only path
 * that applies an ingest revision. Each index's shard positions are read
 * first (`observeCorpusProjectionPublication`): revisions accepted before the
 * instant through which the index has published are final, so an exact count
 * applies them before their barrier and an absent or partial one retires
 * them; others are censused once past their barrier, applied when exact, and
 * otherwise wait. No clock retires a revision. A crash at any point leaves
 * the revision committed for the next drain.
 *
 * Each index is walked in barrier order past the revisions still awaiting
 * publication, so a backlog behind an unpublished head is reached in the
 * same drain. Indexes take turns, one page each per round, so one route's
 * backlog cannot hold another's proofs back, and a census that fails stops
 * only its own index's walk. Run it once per scope per turn, beside the
 * append cycles of that scope; concurrent drains of the same revisions are
 * correct (each settlement is a compare-and-set) but census twice.
 */
export const drainCorpusProjectionProofs = async <Family extends CorpusFamily>(
  options: DrainCorpusProjectionProofsOptions<Family>,
): Promise<CorpusProjectionProofDrainResult> => {
  const { runInTransaction, client, log, family, generation, scope, testNow } =
    options;
  const { committed, unknown } = await runInTransaction(async (tx) => ({
    committed: await readCommittedCorpusProjectionIndexIdsTx(tx, {
      family,
      generation,
      scope,
      testNow,
    }),
    unknown: await readUnresolvedUnknownCorpusProjectionIndexIdsTx(tx, {
      family,
      generation,
      scope,
      testNow,
    }),
  }));
  const indexIds = [...new Set([...committed, ...unknown])].toSorted();
  const result: CorpusProjectionProofDrainResult = {
    ...emptyProofCounts(),
    status: "idle",
    passes: 0,
    censusFailures: [],
    publicationUnknown: [],
    publicationReadings: [],
    unknown: emptyUnknownResolutionCounts(),
  };
  const publications = await observeCorpusProjectionPublications({
    runInTransaction,
    client,
    log,
    indexIds,
    publishDelayMs: corpusIndexAppendPublishDelayMs(
      requireCorpusIndexManifest(family, generation),
    ),
    testNow,
  });
  const observed = indexIds.map((indexId): IndexWalk => {
    const publication =
      publications.get(indexId) ??
      panic(`No publication evidence read for ${indexId}`);
    if (publication.type === "unknown") {
      result.publicationUnknown.push(indexId);
    } else {
      const readings = log.readings.get(indexId);
      if (readings !== undefined) {
        result.publicationReadings.push({ indexId, ...readings });
      }
    }
    return { indexId, publication, afterRevision: null };
  });
  // One page of unknown revisions per index per drain, before its proofs:
  // a page that only waits would read the same rows again, so the rest wait
  // for the next drain. Indexes in turn, like the proof walk.
  const unknownIndexIds = new Set(unknown);
  const resolveUnknown = async (open: readonly IndexWalk[]): Promise<void> => {
    const [next, ...rest] = open;
    if (next === undefined) {
      return;
    }
    const page = await runInTransaction(
      async (tx) =>
        await readUnresolvedUnknownCorpusProjectionAppendPageTx(tx, {
          family,
          generation,
          scope,
          indexId: next.indexId,
          limit: CORPUS_PROJECTION_PROOF_CYCLE_MAX_REVISIONS,
          testNow,
        }),
    );
    const outcome = await resolveUnknownCorpusProjectionPage({
      runInTransaction,
      client,
      indexId: next.indexId,
      ...page,
      publication: next.publication,
      testNow,
    });
    result.passes += 1;
    switch (outcome.type) {
      case "census_failed":
        result.censusFailures.push(outcome.failure);
        break;
      case "resolved":
        result.unknown = {
          withdrawn: result.unknown.withdrawn + outcome.counts.withdrawn,
          cleanup_due: result.unknown.cleanup_due + outcome.counts.cleanup_due,
          waiting: result.unknown.waiting + outcome.counts.waiting,
          superseded: result.unknown.superseded + outcome.counts.superseded,
        };
        break;
      default:
        outcome satisfies never;
        panic(`Unhandled unknown page: ${String(outcome)}`);
    }
    await resolveUnknown(rest);
  };
  await resolveUnknown(
    observed.filter(({ indexId }) => unknownIndexIds.has(indexId)),
  );
  const committedIndexIds = new Set(committed);
  const walk = async (open: readonly IndexWalk[]): Promise<void> => {
    const [next, ...rest] = open;
    if (next === undefined) {
      return;
    }
    if (result.passes >= CORPUS_PROJECTION_PROOF_DRAIN_MAX_PASSES) {
      result.status = "pass_limit";
      return;
    }
    result.passes += 1;
    const pass = await proveCorpusProjectionPage({ ...options, ...next });
    switch (pass.type) {
      case "census_failed":
        result.censusFailures.push(pass.failure);
        await walk(rest);
        return;
      case "page":
        addProofCounts(result, pass.counts);
        // A full page may have more behind it; the index goes to the back
        // of the round, so every other index takes its next page first.
        await walk(
          pass.full && pass.last !== null
            ? [...rest, { ...next, afterRevision: pass.last }]
            : rest,
        );
        return;
      default:
        pass satisfies never;
        return panic(`Unhandled proof pass: ${String(pass)}`);
    }
  };
  await walk(observed.filter(({ indexId }) => committedIndexIds.has(indexId)));
  return result;
};

/**
 * Where each named revision stands after one proof of them. `outcomes` are
 * the proof's decisions over the revisions that were past their barrier; a
 * census that failed decided nothing, so they wait like `unpublished` ones.
 */
export type CorpusProjectionRevisionProofResult = {
  outcomes: AcceptedCorpusProjectionAppendProof[];
  /** Committed, with a barrier still ahead: not censused. */
  unpublished: ProjectionRevision[];
  /** Committed and past their barrier, but the census did not answer. */
  censusFailed: ProjectionRevision[];
  censusError: CorpusIndexError | null;
  /** No longer committed: decided, erased or recovered by another actor. */
  settled: ProjectionRevision[];
};

type ProveCorpusProjectionRevisionsOptions = {
  runInTransaction: ProjectionTransactionRunner;
  client: Pick<CorpusIndexClient, "aggregate">;
  family: CorpusFamily;
  generation: string;
  indexId: string;
  /** At most one census of revisions, all of `indexId`. */
  revisions: readonly ProjectionRevision[];
  /** Deterministic database-test clock; production reads PostgreSQL. */
  testNow?: Date | undefined;
};

/**
 * One proof of the revisions a caller names: the same census and the same
 * settling transaction as the proof cycle, over a set the caller chose
 * instead of the index's oldest barriers. The read dates the census by the
 * database clock, so an offline revision's inexact count is final only when
 * its indexer had certainly ended before the census looked.
 */
export const proveCorpusProjectionRevisions = async ({
  runInTransaction,
  client,
  family,
  generation,
  indexId,
  revisions,
  testNow,
}: ProveCorpusProjectionRevisionsOptions): Promise<CorpusProjectionRevisionProofResult> => {
  const committed = await runInTransaction(
    async (tx) =>
      await readCommittedCorpusProjectionRevisionsTx(tx, {
        family,
        generation,
        indexId,
        revisions,
        testNow,
      }),
  );
  const result: CorpusProjectionRevisionProofResult = {
    outcomes: [],
    unpublished: committed.unpublished,
    censusFailed: [],
    censusError: null,
    settled: committed.settled,
  };
  if (committed.provable.length === 0) {
    return result;
  }
  const census = await proveCorpusProjectionRevisionsPresent({
    client,
    indexId,
    expected: committed.provable,
  });
  if (census.isErr()) {
    return {
      ...result,
      censusFailed: committed.provable.map(({ revision }) => revision),
      censusError: census.error,
    };
  }
  const outcomes = await runInTransaction(
    async (tx) =>
      await proveAcceptedCorpusProjectionAppendsTx(tx, {
        indexId,
        census: census.value,
        timing: {
          type: "after_barrier",
          censusStart: committed.censusStart,
          publication: CORPUS_PROJECTION_PUBLICATION_UNOBSERVED,
        },
        testNow,
      }),
  );
  return { ...result, outcomes };
};
