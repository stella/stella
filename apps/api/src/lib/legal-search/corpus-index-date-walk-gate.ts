/**
 * Which routes a generation walks by decision date, and whether each walk has
 * completed: the gate every id-ordered seeding page passes
 * (`corpus-index-projection-bootstrap.ts`), so the seed command, Plane's
 * rewalk and any later caller seed such a route in id order only after its
 * date walk (`corpus-index-route-date-walk.ts`) has completed.
 */
import { and, eq, inArray, sql } from "drizzle-orm";

import { corpusIndexRouteDateWalks } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import {
  corpusIndexDateWalkedJurisdictions,
  corpusIndexIdFromManifest,
  type CorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";

/** The operator command that runs the walks; a refusal names it. */
export const CORPUS_INDEX_DATE_WALK_COMMAND =
  "bun run src/scripts/corpus-generation.ts walk-dates";

/**
 * The routes the generation walks by date, by index id in code-unit order:
 * the route of each jurisdiction it declares walked by date.
 */
export const corpusIndexDateWalkedRoutes = (
  manifest: CorpusIndexManifest,
): string[] =>
  [
    ...new Set(
      corpusIndexDateWalkedJurisdictions(manifest).map((jurisdiction) =>
        corpusIndexIdFromManifest(manifest, jurisdiction),
      ),
    ),
  ].toSorted();

/** A route walked by date whose walk has not completed. */
export type CorpusIndexDateWalkPending = {
  indexId: string;
  state: "not_begun" | "under_way";
};

type GateTarget = { family: CorpusFamily; generation: string };

/**
 * Each route of the generation walked by date whose walk has not completed,
 * read in the caller's transaction. A completed walk changes only by its
 * deletion, which a status change makes, and that takes the generation out
 * of the active set its pages write to.
 */
export const readPendingCorpusIndexDateWalksTx = async (
  tx: Transaction,
  { family, generation }: GateTarget,
  manifest: CorpusIndexManifest,
): Promise<CorpusIndexDateWalkPending[]> => {
  const routes = corpusIndexDateWalkedRoutes(manifest);
  if (routes.length === 0) {
    return [];
  }
  const rows = await tx
    .select({
      indexId: corpusIndexRouteDateWalks.indexId,
      afterEntityId: corpusIndexRouteDateWalks.afterEntityId,
      completedAt: corpusIndexRouteDateWalks.completedAt,
    })
    .from(corpusIndexRouteDateWalks)
    .where(
      and(
        eq(corpusIndexRouteDateWalks.family, family),
        eq(corpusIndexRouteDateWalks.generation, generation),
        inArray(corpusIndexRouteDateWalks.indexId, routes),
      ),
    )
    .limit(routes.length);
  const byIndex = new Map(rows.map((row) => [row.indexId, row]));
  return routes.flatMap((indexId): CorpusIndexDateWalkPending[] => {
    const walk = byIndex.get(indexId);
    if (
      walk === undefined ||
      (walk.completedAt === null && walk.afterEntityId === null)
    ) {
      // No walk, or one registration began that has walked no page.
      return [{ indexId, state: "not_begun" }];
    }
    return walk.completedAt === null ? [{ indexId, state: "under_way" }] : [];
  });
};

/**
 * Begin each listed route's walk at its first decision, leaving one already
 * begun as it is. Registration begins every walk of a new generation in the
 * transaction that registers it, before any writer can give one of its
 * decisions a state, so a walk never meets a state that predates it.
 */
export const beginCorpusIndexDateWalksTx = async (
  tx: Transaction,
  { family, generation }: GateTarget,
  indexIds: readonly string[],
): Promise<void> => {
  if (indexIds.length === 0) {
    return;
  }
  // audit: skip - derived public corpus seeding bookkeeping
  await tx
    .insert(corpusIndexRouteDateWalks)
    .values(
      indexIds.map((indexId) => ({
        family,
        generation,
        indexId,
        startedAt: sql`clock_timestamp()`,
      })),
    )
    .onConflictDoNothing({
      target: [
        corpusIndexRouteDateWalks.family,
        corpusIndexRouteDateWalks.generation,
        corpusIndexRouteDateWalks.indexId,
      ],
    });
};

/** Why id-ordered seeding is refused, and the command that clears the way. */
export const corpusIndexDateWalkPendingMessage = (
  { family, generation }: GateTarget,
  walks: readonly CorpusIndexDateWalkPending[],
): string =>
  `${family}/${generation} seeds ${walks.map(({ indexId, state }) => `${indexId} (${state.replace("_", " ")})`).join(", ")} in decision-date order first; run \`${CORPUS_INDEX_DATE_WALK_COMMAND} --family ${family} --generation ${generation}\` until every walk has completed, then seed again`;
