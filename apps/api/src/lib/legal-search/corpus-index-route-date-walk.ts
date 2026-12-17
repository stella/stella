/**
 * The decision-date walk of a route: the seeding that numbers a route's
 * desired states by decision date.
 *
 * A build reserves states in insert order (`created_seq`), so the order the
 * states are created in is the order the shards are built in. The id pass
 * (`corpus-index-route-seeding.ts`) creates them in id order, which says
 * nothing about dates. For a route a generation declares walked by date
 * (`corpusIndexDateWalkedJurisdictions`), this walk runs first: it reads the
 * route's decisions by `coalesce(decision_date, '-infinity'), id` (the order
 * of `case_law_decisions_corpus_generation_date_cursor_idx`), undated first,
 * and creates each missing state through the bootstrap page in that order.
 * The id pass refuses the generation until every such walk has completed,
 * then finds almost every state present and alone marks the routes seeded.
 *
 * Each page seeds and records its cursor, its counts and the `created_seq`
 * range it made (`corpus_index_route_date_walks`) in one transaction, so the
 * row never claims more than was seeded. A walk resumes only from its stored
 * cursor: a restart at another place would number later dates before
 * earlier ones. A decision written once the walk has begun gets its state
 * from its writer, outside date order: a build finds it later, never not at
 * all. A status change that takes the
 * generation out of the active set, or back into it, deletes the walk, as it
 * deletes the seeding pass. Registration begins the walk, before any writer
 * can give the route a state; a walk begun later begins only on a route the
 * generation holds no state of, so a completed walk never vouches for states
 * an id-ordered page made.
 */
import { panic } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";

import {
  caseLawDecisions,
  corpusIndexProjectionStates,
  corpusIndexRouteDateWalks,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  lockCorpusIndexGenerationShared,
  lockCorpusIndexRouteDateWalk,
} from "@/api/lib/db/aggregate-lock/corpus-projection";
import {
  type CorpusFamily,
  isActiveCorpusIndexGenerationStatus,
} from "@/api/lib/legal-search/corpus-generation-contract";
import {
  beginCorpusIndexDateWalksTx,
  corpusIndexDateWalkedRoutes,
} from "@/api/lib/legal-search/corpus-index-date-walk-gate";
import { requireRegisteredCorpusIndexManifest } from "@/api/lib/legal-search/corpus-index-generation-store";
import { corpusIndexCaseLawRouteJurisdictions } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  bootstrapCorpusProjectionDesiredStateBatchTx,
  type CaseLawDecisionDateCursor,
} from "@/api/lib/legal-search/corpus-index-projection-bootstrap";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

export type CorpusIndexDateWalkTarget = {
  family: CorpusFamily;
  generation: string;
  indexId: string;
};

/** Where one route's walk stands. */
export type CorpusIndexDateWalk = {
  indexId: string;
  startedAt: Date;
  /** The last decision the walk accounted for; null before its first page. */
  after: CaseLawDecisionDateCursor | null;
  walked: number;
  seeded: number;
  /** Decisions passed over as not projectable and held by no generation. */
  deferred: number;
  /** The `created_seq` range of the states it wrote; null before one. */
  createdSeqs: { first: number; last: number } | null;
  completedAt: Date | null;
};

export type CorpusIndexDateWalkAdvance =
  /** The page seeded what it found; the walk goes on. */
  | {
      type: "advanced";
      walk: CorpusIndexDateWalk;
      walked: number;
      seeded: number;
    }
  /** This call walked the last page. */
  | { type: "completed"; walk: CorpusIndexDateWalk }
  /** The walk had completed already; nothing moved. */
  | { type: "complete"; walk: CorpusIndexDateWalk }
  /** Another transaction holds the next decision; nothing moved. */
  | { type: "busy"; walk: CorpusIndexDateWalk }
  /** The generation does not take every change, so it cannot be seeded. */
  | { type: "inactive"; status: string | null }
  /** The generation does not walk this route by date. */
  | { type: "undeclared"; routes: readonly string[] }
  /**
   * No walk had begun and the generation already holds states for the
   * route's decisions, which no walk can put in date order; nothing moved.
   */
  | { type: "states_predate_walk"; entityId: string; message: string };

type LockedWalk = NonNullable<
  Awaited<ReturnType<typeof lockCorpusIndexRouteDateWalk>>
>;

const walkView = (indexId: string, row: LockedWalk): CorpusIndexDateWalk => {
  const { afterDate, afterEntityId, firstSeq, lastSeq } = row;
  if ((afterDate === null) !== (afterEntityId === null)) {
    return panic(`Date walk of ${indexId} has half a cursor`);
  }
  if ((firstSeq === null) !== (lastSeq === null)) {
    return panic(`Date walk of ${indexId} has half a created_seq range`);
  }
  return {
    indexId,
    startedAt: row.startedAt,
    after:
      afterDate === null || afterEntityId === null
        ? null
        : {
            date: afterDate,
            entityId: brandPersistedCaseLawDecisionId(afterEntityId),
          },
    walked: row.walkedCount,
    seeded: row.seededCount,
    deferred: row.deferredCount,
    createdSeqs:
      firstSeq === null || lastSeq === null
        ? null
        : { first: firstSeq, last: lastSeq },
    completedAt: row.completedAt,
  };
};

const isTarget = ({ family, generation, indexId }: CorpusIndexDateWalkTarget) =>
  and(
    eq(corpusIndexRouteDateWalks.family, family),
    eq(corpusIndexRouteDateWalks.generation, generation),
    eq(corpusIndexRouteDateWalks.indexId, indexId),
  );

/**
 * A decision of the route's jurisdictions the generation already holds a
 * state for, or undefined when it holds none.
 */
const readStateOfRouteTx = async (
  tx: Transaction,
  { family, generation }: CorpusIndexDateWalkTarget,
  jurisdictions: readonly string[],
): Promise<string | undefined> =>
  (
    await tx
      .select({ entityId: corpusIndexProjectionStates.entityId })
      .from(corpusIndexProjectionStates)
      .innerJoin(
        caseLawDecisions,
        eq(caseLawDecisions.id, corpusIndexProjectionStates.entityId),
      )
      .where(
        and(
          eq(corpusIndexProjectionStates.family, family),
          eq(corpusIndexProjectionStates.generation, generation),
          inArray(caseLawDecisions.country, [...jurisdictions]),
        ),
      )
      .limit(1)
  ).at(0)?.entityId;

/**
 * The route's walk, locked for update. Registration begins it; with none (a
 * generation registered before its route was walked by date, or a status
 * change that deleted the walk), it begins here only on a route the
 * generation holds no state of: such a state has a `created_seq` the walk
 * cannot place in date order, and the walk would pass it as seeded.
 */
const lockOrBeginWalkTx = async (
  tx: Transaction,
  target: CorpusIndexDateWalkTarget,
  jurisdictions: readonly string[],
): Promise<
  | { type: "walk"; row: LockedWalk }
  | { type: "states_predate_walk"; entityId: string }
> => {
  const locked = await lockCorpusIndexRouteDateWalk(tx, target);
  if (locked !== undefined) {
    return { type: "walk", row: locked };
  }
  const predating = await readStateOfRouteTx(tx, target, jurisdictions);
  if (predating !== undefined) {
    // A walker that began the walk and committed its first page after the
    // lock above made those states; its walk row is visible now.
    const begunMeanwhile = await lockCorpusIndexRouteDateWalk(tx, target);
    return begunMeanwhile === undefined
      ? { type: "states_predate_walk", entityId: predating }
      : { type: "walk", row: begunMeanwhile };
  }
  // A walker that began it meanwhile wins; this one then waits on its lock.
  await beginCorpusIndexDateWalksTx(tx, target, [target.indexId]);
  return {
    type: "walk",
    row:
      (await lockCorpusIndexRouteDateWalk(tx, target)) ??
      panic(`Date walk of ${target.generation}/${target.indexId} not begun`),
  };
};

/**
 * Record what a page moved on the walk row, in the page's transaction, and
 * return the walk as it now stands.
 */
const recordWalkTx = async (
  tx: Transaction,
  target: CorpusIndexDateWalkTarget,
  values: PgUpdateSetSource<typeof corpusIndexRouteDateWalks>,
): Promise<CorpusIndexDateWalk> => {
  // audit: skip - derived public corpus seeding bookkeeping
  await tx
    .update(corpusIndexRouteDateWalks)
    .set(values)
    .where(isTarget(target));
  return walkView(
    target.indexId,
    (await lockCorpusIndexRouteDateWalk(tx, target)) ??
      panic(`Date walk of ${target.generation}/${target.indexId} lost`),
  );
};

/**
 * Advance the route's decision-date walk by one page of at most `limit`
 * decisions, seeding at most `seedLimit` of them, and record the new cursor,
 * its counts and the `created_seq` range it made, or the walk's completion,
 * in the same transaction. With no walk, it begins one at the first
 * decision. A busy page (the next decision is locked by a writer) moves
 * nothing. The registry row is share-locked first, so the generation cannot
 * leave the active set under the page, and the walk row is locked for
 * update, so two callers never walk one route at once.
 */
export const advanceCorpusIndexRouteDateWalkTx = async (
  tx: Transaction,
  target: CorpusIndexDateWalkTarget,
  { limit, seedLimit }: { limit: number; seedLimit?: number },
): Promise<CorpusIndexDateWalkAdvance> => {
  const registered = await lockCorpusIndexGenerationShared(tx, target);
  if (
    registered === undefined ||
    !isActiveCorpusIndexGenerationStatus(registered.status)
  ) {
    return { type: "inactive", status: registered?.status ?? null };
  }
  const manifest = requireRegisteredCorpusIndexManifest(registered);
  const routes = corpusIndexDateWalkedRoutes(manifest);
  if (manifest.family !== "case_law" || !routes.includes(target.indexId)) {
    return { type: "undeclared", routes };
  }
  // Every jurisdiction the manifest routes to the index; the page narrows
  // them to those the generation upserts now (its route modes).
  const jurisdictions = corpusIndexCaseLawRouteJurisdictions(
    manifest,
    target.indexId,
  );
  const begun = await lockOrBeginWalkTx(tx, target, jurisdictions);
  if (begun.type === "states_predate_walk") {
    return {
      type: "states_predate_walk",
      entityId: begun.entityId,
      message: `${target.family}/${target.generation} already holds desired states for ${target.indexId} (decision ${begun.entityId} among them), made before a date walk began, so the walk cannot number them by date; a route is walked by date only from a generation registered without states for it, so retire this generation and build the next one`,
    };
  }
  const walk = walkView(target.indexId, begun.row);
  if (walk.completedAt !== null) {
    return { type: "complete", walk };
  }
  const page = await bootstrapCorpusProjectionDesiredStateBatchTx(tx, {
    family: "case_law",
    order: "decision_date",
    jurisdictions,
    generation: target.generation,
    limit,
    ...(seedLimit === undefined ? {} : { seedLimit }),
    ...(walk.after === null ? {} : { after: walk.after }),
  });
  switch (page.status) {
    case "busy":
      return { type: "busy", walk };
    case "complete":
    case "range_complete":
      return {
        type: "completed",
        walk: await recordWalkTx(tx, target, {
          completedAt: sql`clock_timestamp()`,
        }),
      };
    case "advanced": {
      if (page.family !== "case_law") {
        return panic(
          `Date walk of ${target.indexId} read a ${page.family} page`,
        );
      }
      const seqs = page.createdSeqs;
      return {
        type: "advanced",
        walk: await recordWalkTx(tx, target, {
          afterDate: sql`${page.nextAfterDecisionDate}::date`,
          afterEntityId: page.nextAfterEntityId,
          walkedCount: sql`${corpusIndexRouteDateWalks.walkedCount} + ${page.walkedCount}`,
          seededCount: sql`${corpusIndexRouteDateWalks.seededCount} + ${page.seededCount}`,
          deferredCount: sql`${corpusIndexRouteDateWalks.deferredCount} + ${page.deferredCount}`,
          ...(seqs === null
            ? {}
            : {
                firstSeq: sql`coalesce(${corpusIndexRouteDateWalks.firstSeq}, ${seqs.first})`,
                lastSeq: sql`greatest(${corpusIndexRouteDateWalks.lastSeq}, ${seqs.last})`,
              }),
        }),
        walked: page.walkedCount,
        seeded: page.seededCount,
      };
    }
    case "date_walk_pending":
      // Only an id-ordered page passes the gate.
      return panic(`Date walk of ${target.indexId} was refused as id order`);
    default:
      page satisfies never;
      return panic(`Unhandled page: ${String(page)}`);
  }
};
