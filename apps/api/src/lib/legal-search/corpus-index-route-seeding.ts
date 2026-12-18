/**
 * Whether every route (physical index) of a corpus generation is seeded.
 *
 * Definition. A route of generation G is seeded when, for every canonical row
 * the route holds, EITHER G has a desired state for it, OR the row is not
 * projectable (its text has not settled, `corpus-projectability.ts`) and NO
 * generation of the family has a desired state for it. Put the other way:
 * each row has a desired state in every active generation that routes it, or
 * in none, and "none" happens only to a row whose text has not settled. A
 * generation routes a row when it upserts the row's jurisdiction
 * (`corpusIndexGenerationUpserts`): an erase-only route takes no new rows, so
 * a row it does not hold is not missing from it.
 *
 * What a flip reads from it (F4). A row with no state in any generation is
 * shown by no generation, so a flip can neither lose nor age it. Every row
 * the serving generation S shows has a state in S, so it is not such a row:
 * when the candidate N is seeded, N has a state for it too. The parity read's
 * coverage walk (`corpus-index-flip-parity.ts`) then compares S's states
 * with N's one by one, and its regression read compares what N would show.
 * Together, "N seeded on every route" plus a complete coverage walk with no
 * regression cover every decision S shows. Seeding alone says nothing about
 * what N shows; the coverage walk alone cannot see a row S shows that has no
 * state in S. F4 refuses a flip unless both hold, for both generations.
 *
 * How it is filled. One walk over the whole generation in id order
 * (`corpus_index_generation_seeding_passes`), since a per-route walk would
 * read the whole corpus once per route: case-law decisions have no index on
 * (country, id). The walk seeds every row missing a state in G except a row
 * that is not projectable and has a state in no generation; it counts those
 * as deferred and passes them without marking anything (their settle
 * transaction seeds every active generation at once). A pass records the
 * routes and the jurisdictions routed as it begins, and when it completes it
 * marks exactly those routes seeded (`corpus_index_route_seedings`). A route
 * that did not exist when the pass began has no row and stays unseeded until
 * a pass that saw it completes, so a group declared later (decisions routable
 * with no canonical write, which no writer would seed) is never inherited
 * silently.
 *
 * Why it stays true after the pass. Every desired writer projects a changed
 * row into every active generation in the writing transaction, and the
 * ingestion writers seed a new row in all of them in the transaction that
 * settles its text (`corpus-index-projection-desired-state.ts`; the test
 * databases check the all-or-none rule at commit,
 * `tests/helpers/corpus-projection-seeding-guard.ts`). Rows created after the
 * walk passed their id are seeded by their writer; rows created before are
 * walked. A generation that leaves the active set stops receiving those
 * writes, so a trigger on the registry's status deletes its pass when it
 * leaves the active set or re-enters it, in the statement that changes the
 * status, under any release (migration
 * `20261116160000_corpus_index_route_seedings`); the route rows cascade.
 *
 * Each page seeds and records its cursor and counts in one transaction, so
 * the pass row never claims more than was seeded.
 */
import { panic } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";
import { compareCodeUnit } from "@stll/collation";

import {
  corpusIndexGenerations,
  corpusIndexGenerationSeedingPasses,
  corpusIndexRouteSeedings,
  legislationDocuments,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  lockCorpusIndexGenerationSeedingPass,
  lockCorpusIndexGenerationShared,
} from "@/api/lib/db/aggregate-lock/corpus-projection";
import { executedRows } from "@/api/lib/db/executed-rows";
import { readBounded } from "@/api/lib/db/read-bounded";
import {
  type CorpusFamily,
  isActiveCorpusIndexGenerationStatus,
} from "@/api/lib/legal-search/corpus-generation-contract";
import {
  type CorpusIndexDateWalkPending,
  corpusIndexDateWalkPendingMessage,
  readPendingCorpusIndexDateWalksTx,
} from "@/api/lib/legal-search/corpus-index-date-walk-gate";
import { requireRegisteredCorpusIndexManifest } from "@/api/lib/legal-search/corpus-index-generation-store";
import {
  corpusIndexIdFromManifest,
  type CorpusIndexManifest,
  corpusIndexOpenRouteJurisdiction,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { readCorpusIndexNamedRoutesTx } from "@/api/lib/legal-search/corpus-index-named-routes";
import {
  type CorpusIndexGenerationRouteModeRow,
  corpusIndexUpsertedCaseLawJurisdictions,
  corpusIndexUpsertedLegislationCountries,
  readCorpusIndexGenerationRouteModesTx,
} from "@/api/lib/legal-search/corpus-index-projected-generations";
import { bootstrapCorpusProjectionDesiredStateBatchTx } from "@/api/lib/legal-search/corpus-index-projection-bootstrap";
import type { CorpusIndexProjectionFlipFence } from "@/api/lib/legal-search/corpus-index-projection-revision";
import {
  brandPersistedCaseLawDecisionId,
  brandPersistedLegislationDocumentId,
} from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

export type CorpusIndexSeedingTarget = {
  family: CorpusFamily;
  generation: string;
};

/** Where a generation's seeding pass stands. */
export type CorpusIndexSeedingPass = {
  number: number;
  startedAt: Date;
  routes: readonly string[];
  afterEntityId: string | null;
  walked: number;
  seeded: number;
  /** Rows passed over as not yet projectable and held by no generation. */
  deferred: number;
  completedAt: Date | null;
};

/** One route of a generation and whether a completed pass covered it. */
export type CorpusIndexRouteSeeding =
  | {
      indexId: string;
      jurisdictions: readonly string[];
      state: "seeded";
      passNumber: number;
      seededAt: Date;
    }
  | {
      indexId: string;
      jurisdictions: readonly string[];
      state: "unseeded";
      /**
       * `never_walked`: no completed pass saw the route. `jurisdiction_added`:
       * one did, but a jurisdiction routed to it now was not routed then.
       */
      reason: "never_walked" | "jurisdiction_added";
    };

export type CorpusIndexSeedingAdvance =
  /** The page seeded what it found; the pass goes on. */
  | {
      type: "advanced";
      pass: CorpusIndexSeedingPass;
      walked: number;
      seeded: number;
    }
  /** This call walked the last page and marked the pass's routes seeded. */
  | { type: "completed"; pass: CorpusIndexSeedingPass }
  /** Every route the generation has now is seeded; nothing to walk. */
  | { type: "complete"; pass: CorpusIndexSeedingPass }
  /** Another transaction holds the next row; nothing moved. */
  | { type: "busy"; pass: CorpusIndexSeedingPass }
  /** The generation does not take every change, so it cannot be seeded. */
  | { type: "inactive"; status: string | null }
  /**
   * A route the generation walks by date has no completed walk yet; nothing
   * moved. `message` names the command that runs the walks.
   */
  | {
      type: "date_walk_pending";
      walks: readonly CorpusIndexDateWalkPending[];
      message: string;
    };

/**
 * More distinct legislation jurisdictions than any deployment holds; the
 * read fails rather than truncating the route set.
 */
const LEGISLATION_JURISDICTION_CAP = 500;

const passes = corpusIndexGenerationSeedingPasses;
const routeSeedings = corpusIndexRouteSeedings;

/**
 * The jurisdictions a generation routes now. Case law routes the declared
 * jurisdictions the generation upserts (its manifest covers them and no route
 * mode makes them erase-only, `corpusIndexUpsertedCaseLawJurisdictions`), so
 * its routes are code and the modes. An erase-only jurisdiction takes no new
 * rows, so its route is neither expected seeded nor walked. A legislation
 * generation that records its countries routes those, one without documents
 * included, so its seeded routes are the routes a flip needs proven. An open
 * one routes every jurisdiction its documents carry, so its routes are data:
 * a loose scan of the country index reads one entry per jurisdiction. It also
 * keeps the routes its states name (the ones a flip needs proven), so a route
 * whose last document left it is asked for until its last copy has too.
 */
const routedJurisdictionsTx = async (
  tx: Transaction,
  manifest: CorpusIndexManifest,
  modes: readonly CorpusIndexGenerationRouteModeRow[],
): Promise<string[]> => {
  switch (manifest.family) {
    case "case_law":
      return [
        ...(corpusIndexUpsertedCaseLawJurisdictions(manifest, modes) ??
          CASE_LAW_JURISDICTIONS),
      ];
    case "legislation": {
      const recorded = corpusIndexUpsertedLegislationCountries(manifest);
      if (recorded !== null) {
        return [...recorded];
      }
      const country = legislationDocuments.country;
      const rows = executedRows(
        await tx.execute(sql`
          WITH RECURSIVE countries(country) AS (
            (SELECT ${country} FROM ${legislationDocuments} ORDER BY ${country} LIMIT 1)
            UNION ALL
            SELECT (
              SELECT ${country} FROM ${legislationDocuments}
              WHERE ${country} > countries.country
              ORDER BY ${country} LIMIT 1
            )
            FROM countries
            WHERE countries.country IS NOT NULL
          )
          SELECT country FROM countries WHERE country IS NOT NULL
          LIMIT ${LEGISLATION_JURISDICTION_CAP + 1}
        `),
      ).map((row) =>
        isRecord(row) && typeof row["country"] === "string"
          ? row["country"]
          : panic("Malformed legislation jurisdiction row"),
      );
      if (rows.length > LEGISLATION_JURISDICTION_CAP) {
        return panic(
          `Legislation holds more than ${LEGISLATION_JURISDICTION_CAP} jurisdictions`,
        );
      }
      const routed = new Set(
        rows.map((row) => corpusIndexIdFromManifest(manifest, row)),
      );
      const named = await readCorpusIndexNamedRoutesTx(tx, manifest);
      return [
        ...rows,
        ...named.flatMap((indexId) =>
          routed.has(indexId)
            ? []
            : [corpusIndexOpenRouteJurisdiction(manifest, indexId)],
        ),
      ];
    }
    default:
      manifest satisfies never;
      return panic(`Unhandled manifest: ${String(manifest)}`);
  }
};

/** Each route of the generation with the jurisdictions it holds, by index id. */
const routesOf = (
  manifest: CorpusIndexManifest,
  jurisdictions: readonly string[],
): Map<string, string[]> => {
  const routes = new Map<string, string[]>();
  for (const jurisdiction of jurisdictions) {
    const indexId = corpusIndexIdFromManifest(manifest, jurisdiction);
    const held = routes.get(indexId);
    if (held === undefined) {
      routes.set(indexId, [jurisdiction]);
    } else {
      held.push(jurisdiction);
    }
  }
  return routes;
};

type PassRow = typeof passes.$inferSelect;

const passView = (row: PassRow): CorpusIndexSeedingPass => ({
  number: row.passNumber,
  startedAt: row.passStartedAt,
  routes: row.routeIndexIds,
  afterEntityId: row.afterEntityId,
  walked: row.walkedCount,
  seeded: row.seededCount,
  deferred: row.deferredCount,
  completedAt: row.completedAt,
});

const isTarget = ({ family, generation }: CorpusIndexSeedingTarget) =>
  and(eq(passes.family, family), eq(passes.generation, generation));

/**
 * The registry row, share-locked: every status transition locks it for
 * update first, so the generation cannot leave the active set (and delete
 * its pass) while this transaction seeds it.
 */
const lockActiveManifestTx = async (
  tx: Transaction,
  { family, generation }: CorpusIndexSeedingTarget,
): Promise<
  | { type: "active"; manifest: CorpusIndexManifest }
  | { type: "inactive"; status: string | null }
> => {
  const row = await lockCorpusIndexGenerationShared(tx, {
    family,
    generation,
  });
  if (row === undefined || !isActiveCorpusIndexGenerationStatus(row.status)) {
    return { type: "inactive", status: row?.status ?? null };
  }
  return {
    type: "active",
    manifest: requireRegisteredCorpusIndexManifest(row),
  };
};

/** Route rows one generation may hold: more than either family routes. */
const ROUTE_SEEDING_READ_CAP = 1000;

const readRouteRowsTx = async (
  tx: Transaction,
  { family, generation }: CorpusIndexSeedingTarget,
) => {
  const read = await readBounded(
    tx
      .select()
      .from(routeSeedings)
      .where(
        and(
          eq(routeSeedings.family, family),
          eq(routeSeedings.generation, generation),
        ),
      )
      .orderBy(routeSeedings.indexId),
    ROUTE_SEEDING_READ_CAP,
  );
  return read.type === "overflow"
    ? panic(`Route seedings of ${family}/${generation} exceed their routes`)
    : read.rows;
};

const judgeRoutes = (
  routes: ReadonlyMap<string, readonly string[]>,
  rows: readonly (typeof routeSeedings.$inferSelect)[],
): CorpusIndexRouteSeeding[] => {
  const byIndex = new Map(rows.map((row) => [row.indexId, row]));
  return (
    [...routes.entries()]
      // Index ids are ASCII identifiers, so code-unit order is their order.
      .toSorted(([left], [right]) => compareCodeUnit(left, right))
      .map(([indexId, jurisdictions]): CorpusIndexRouteSeeding => {
        const row = byIndex.get(indexId);
        if (row === undefined) {
          return {
            indexId,
            jurisdictions,
            state: "unseeded",
            reason: "never_walked",
          };
        }
        const covered = new Set(row.jurisdictions);
        return jurisdictions.every((jurisdiction) => covered.has(jurisdiction))
          ? {
              indexId,
              jurisdictions,
              state: "seeded",
              passNumber: row.passNumber,
              seededAt: row.seededAt,
            }
          : {
              indexId,
              jurisdictions,
              state: "unseeded",
              reason: "jurisdiction_added",
            };
      })
  );
};

/**
 * Every route the generation has now, and whether a completed pass covered
 * it. Null when the generation is not active: its seeding is not kept.
 */
export const readCorpusIndexRouteSeedingsTx = async (
  tx: Transaction,
  target: CorpusIndexSeedingTarget,
): Promise<{
  pass: CorpusIndexSeedingPass | null;
  routes: CorpusIndexRouteSeeding[];
} | null> =>
  await readRouteSeedingsTx(tx, target, await lockActiveManifestTx(tx, target));

/**
 * As `readCorpusIndexRouteSeedingsTx`, in a transaction holding the exclusive
 * mutation fence: no status transition can run under it, so the registry row
 * is read without a row lock, and the read writes nothing at all.
 */
export const readCorpusIndexRouteSeedingsUnderFlipFenceTx = async (
  tx: Transaction,
  _fence: CorpusIndexProjectionFlipFence,
  target: CorpusIndexSeedingTarget,
): Promise<{
  pass: CorpusIndexSeedingPass | null;
  routes: CorpusIndexRouteSeeding[];
} | null> => {
  const row = (
    await tx
      .select()
      .from(corpusIndexGenerations)
      .where(
        and(
          eq(corpusIndexGenerations.family, target.family),
          eq(corpusIndexGenerations.generation, target.generation),
        ),
      )
      .limit(1)
  ).at(0);
  return await readRouteSeedingsTx(
    tx,
    target,
    row === undefined || !isActiveCorpusIndexGenerationStatus(row.status)
      ? { type: "inactive", status: row?.status ?? null }
      : { type: "active", manifest: requireRegisteredCorpusIndexManifest(row) },
  );
};

type CorpusIndexRouteSeedings = {
  pass: CorpusIndexSeedingPass | null;
  routes: CorpusIndexRouteSeeding[];
};

const readRouteSeedingsTx = async (
  tx: Transaction,
  target: CorpusIndexSeedingTarget,
  active: Awaited<ReturnType<typeof lockActiveManifestTx>>,
): Promise<CorpusIndexRouteSeedings | null> => {
  if (active.type === "inactive") {
    return null;
  }
  const modes = await readCorpusIndexGenerationRouteModesTx(tx, target);
  const routes = routesOf(
    active.manifest,
    await routedJurisdictionsTx(tx, active.manifest, modes),
  );
  const passRow = (
    await tx.select().from(passes).where(isTarget(target)).limit(1)
  ).at(0);
  return {
    pass: passRow === undefined ? null : passView(passRow),
    routes: judgeRoutes(routes, await readRouteRowsTx(tx, target)),
  };
};

/** Begin a pass over the routes the generation has now. */
const startPassTx = async (
  tx: Transaction,
  target: CorpusIndexSeedingTarget,
  routes: ReadonlyMap<string, readonly string[]>,
  previous: PassRow | undefined,
): Promise<PassRow> => {
  const values = {
    passNumber: (previous?.passNumber ?? 0) + 1,
    passStartedAt: sql`clock_timestamp()`,
    routeIndexIds: [...routes.keys()].toSorted(),
    routeJurisdictions: [...routes.values()].flat().toSorted(),
    afterEntityId: null,
    walkedCount: 0,
    seededCount: 0,
    deferredCount: 0,
    completedAt: null,
  };
  // audit: skip - derived public corpus seeding bookkeeping
  const started = await tx
    .insert(passes)
    .values({ ...target, ...values })
    .onConflictDoUpdate({
      target: [passes.family, passes.generation],
      set: values,
    })
    .returning();
  return started.at(0) ?? panic("Seeding pass insert returned no row");
};

/** Mark every route the pass captured seeded, in the pass's last transaction. */
const completePassTx = async (
  tx: Transaction,
  target: CorpusIndexSeedingTarget,
  manifest: CorpusIndexManifest,
  pass: PassRow,
): Promise<PassRow> => {
  // audit: skip - derived public corpus seeding bookkeeping
  const completed =
    (
      await tx
        .update(passes)
        .set({ completedAt: sql`clock_timestamp()` })
        .where(and(isTarget(target), eq(passes.passNumber, pass.passNumber)))
        .returning()
    ).at(0) ??
    panic(`Seeding pass of ${target.family}/${target.generation} lost`);
  const seededAt =
    completed.completedAt ??
    panic(
      `Seeding pass of ${target.family}/${target.generation} not completed`,
    );
  // Every row of a captured jurisdiction was walked, so each index those
  // jurisdictions route to holds only rows the pass accounted for.
  const captured = [...routesOf(manifest, pass.routeJurisdictions)];
  if (captured.length > 0) {
    // audit: skip - derived public corpus seeding bookkeeping
    await tx
      .insert(routeSeedings)
      .values(
        captured.map(([indexId, jurisdictions]) => ({
          ...target,
          indexId,
          jurisdictions,
          passNumber: pass.passNumber,
          passStartedAt: pass.passStartedAt,
          seededAt,
        })),
      )
      .onConflictDoUpdate({
        target: [
          routeSeedings.family,
          routeSeedings.generation,
          routeSeedings.indexId,
        ],
        set: {
          jurisdictions: sql`excluded.jurisdictions`,
          passNumber: sql`excluded.pass_number`,
          passStartedAt: sql`excluded.pass_started_at`,
          seededAt: sql`excluded.seeded_at`,
        },
      });
  }
  return completed;
};

/**
 * Advance the generation's seeding pass by one page of at most `limit`
 * canonical ids, seeding at most `seedLimit` of them, and record the new
 * cursor, or the pass's completion and its routes, in the same transaction.
 *
 * With no pass, or a completed pass while some route the generation has now
 * is unseeded, it begins a new pass from the first id; routes already seeded
 * stay seeded while it runs. A busy page (the next row is locked by a
 * writer) moves nothing. The pass row is locked for update, so two callers
 * never walk one pass at once.
 *
 * A generation that walks a route by date (`corpus-index-route-date-walk.ts`)
 * is refused, in this transaction, until each such walk has completed: the
 * walk numbers the route's states by date, and this pass would number them
 * by id. There is no fallback to id order.
 */
export const advanceCorpusIndexGenerationSeedingTx = async (
  tx: Transaction,
  target: CorpusIndexSeedingTarget,
  { limit, seedLimit }: { limit: number; seedLimit?: number },
): Promise<CorpusIndexSeedingAdvance> => {
  const active = await lockActiveManifestTx(tx, target);
  if (active.type === "inactive") {
    return active;
  }
  const { manifest } = active;
  const pendingWalks = await readPendingCorpusIndexDateWalksTx(
    tx,
    target,
    manifest,
  );
  // Asked before a pass begins, so a refusal leaves no pass row; the page
  // asks again (`corpus-index-date-walk-gate.ts`).
  if (pendingWalks.length > 0) {
    return {
      type: "date_walk_pending",
      walks: pendingWalks,
      message: corpusIndexDateWalkPendingMessage(target, pendingWalks),
    };
  }
  const locked = await lockCorpusIndexGenerationSeedingPass(tx, target);
  let pass: PassRow;
  if (locked === undefined || locked.completedAt !== null) {
    // Read without the projection fence: an erase-only mode set after this
    // read only takes a jurisdiction out of the routes (the mode is final),
    // so these routes ask for no less than the walk owes, and the walk's
    // pages read the modes again under the fence.
    const modes = await readCorpusIndexGenerationRouteModesTx(tx, target);
    const routes = routesOf(
      manifest,
      await routedJurisdictionsTx(tx, manifest, modes),
    );
    if (locked !== undefined) {
      const judged = judgeRoutes(routes, await readRouteRowsTx(tx, target));
      if (judged.every(({ state }) => state === "seeded")) {
        return { type: "complete", pass: passView(locked) };
      }
    }
    pass = await startPassTx(tx, target, routes, locked);
  } else {
    pass = locked;
  }
  const after = pass.afterEntityId ?? undefined;
  const page = await bootstrapCorpusProjectionDesiredStateBatchTx(
    tx,
    target.family === "case_law"
      ? {
          family: "case_law",
          generation: target.generation,
          limit,
          ...(seedLimit === undefined ? {} : { seedLimit }),
          ...(after === undefined
            ? {}
            : { afterEntityId: brandPersistedCaseLawDecisionId(after) }),
        }
      : {
          family: "legislation",
          generation: target.generation,
          limit,
          ...(seedLimit === undefined ? {} : { seedLimit }),
          ...(after === undefined
            ? {}
            : { afterEntityId: brandPersistedLegislationDocumentId(after) }),
        },
  );
  switch (page.status) {
    case "busy":
      return { type: "busy", pass: passView(pass) };
    case "complete":
    case "range_complete":
      return {
        type: "completed",
        pass: passView(await completePassTx(tx, target, manifest, pass)),
      };
    case "advanced": {
      // audit: skip - derived public corpus seeding bookkeeping
      const moved = (
        await tx
          .update(passes)
          .set({
            afterEntityId: page.nextAfterEntityId,
            walkedCount: sql`${passes.walkedCount} + ${page.walkedCount}`,
            seededCount: sql`${passes.seededCount} + ${page.seededCount}`,
            deferredCount: sql`${passes.deferredCount} + ${page.deferredCount}`,
          })
          .where(and(isTarget(target), eq(passes.passNumber, pass.passNumber)))
          .returning()
      ).at(0);
      return moved === undefined
        ? panic(`Seeding pass of ${target.family}/${target.generation} lost`)
        : {
            type: "advanced",
            pass: passView(moved),
            walked: page.walkedCount,
            seeded: page.seededCount,
          };
    }
    case "date_walk_pending":
      return {
        type: "date_walk_pending",
        walks: page.walks,
        message: page.message,
      };
    default:
      page satisfies never;
      return panic(`Unhandled page: ${String(page)}`);
  }
};
