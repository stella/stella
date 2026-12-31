/**
 * The routes (physical indexes) a generation's own projection states name:
 * the index of every applied upsert, and the index of every upsert still
 * owed. A generation that routes any country (`corpusIndexRouteSetIsOpen`)
 * declares none in code, so these are the routes its proofs and its flip are
 * judged on.
 *
 * Complete by the states table's shape: a state that wants an upsert either
 * still needs work, or is blocked, or has applied exactly what it wants, so
 * its desired index is then its applied one. Each of the three reads a
 * partial index: the first two step from one index id to the next (one probe
 * per route), the blocked states are read through theirs.
 */
import { panic } from "better-result";
import { inArray, type SQL, sql, type SQLWrapper } from "drizzle-orm";

import { lifecycleIs } from "@/api/db/literal-comparison";
import { corpusIndexProjectionStates } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { executedRows } from "@/api/lib/db/executed-rows";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import {
  corpusIndexProjectionIsBlocked,
  corpusIndexProjectionNeedsWork,
} from "@/api/lib/legal-search/corpus-index-projection-sql";
import { isRecord } from "@/api/lib/type-guards";

type NamedRoutesTarget = { family: CorpusFamily; generation: string };

const states = corpusIndexProjectionStates;

/** More routes than any generation has; the read fails rather than truncates. */
const NAMED_ROUTES_MAX = 500;

const ofGeneration = ({ family, generation }: NamedRoutesTarget): SQL =>
  sql`${states.family} = ${family} AND ${states.generation} = ${generation}`;

/** The states naming an applied copy, as the applied-census index holds them. */
const namesAppliedCopy = sql`${lifecycleIs(states.appliedAction, "upsert")}
        AND ${states.appliedRevision} IS NOT NULL`;

/** Each distinct value of `indexId` among the rows of `among`, one probe each. */
const steppedIndexIds = (
  name: "applied_routes" | "owed_routes",
  indexId: SQLWrapper,
  among: SQL,
): SQL => {
  const steps = sql.raw(name);
  return sql`${steps}(index_id) AS (
      (
        SELECT ${indexId} FROM ${states}
        WHERE ${among} AND ${indexId} IS NOT NULL
        ORDER BY ${indexId} LIMIT 1
      )
      UNION ALL
      SELECT (
        SELECT ${indexId} FROM ${states}
        WHERE ${among} AND ${indexId} > ${steps}.index_id
        ORDER BY ${indexId} LIMIT 1
      )
      FROM ${steps}
      WHERE ${steps}.index_id IS NOT NULL
    )`;
};

export const corpusIndexNamedRoutesQuery = (target: NamedRoutesTarget): SQL => {
  const generation = ofGeneration(target);
  return sql`
    WITH RECURSIVE ${steppedIndexIds(
      "applied_routes",
      states.appliedIndexId,
      sql`${generation} AND ${namesAppliedCopy}`,
    )},
    ${steppedIndexIds(
      "owed_routes",
      states.desiredIndexId,
      sql`${generation} AND ${corpusIndexProjectionNeedsWork(states)}`,
    )}
    SELECT named.index_id
    FROM (
      SELECT index_id FROM applied_routes
      UNION SELECT index_id FROM owed_routes
      UNION SELECT ${states.desiredIndexId} FROM ${states}
        WHERE ${generation} AND ${corpusIndexProjectionIsBlocked(states.workStatus)}
    ) AS named(index_id)
    WHERE named.index_id IS NOT NULL
    ORDER BY named.index_id
    LIMIT ${NAMED_ROUTES_MAX + 1}`;
};

export const readCorpusIndexNamedRoutesTx = async (
  tx: Transaction,
  target: NamedRoutesTarget,
): Promise<string[]> => {
  const routes = executedRows(
    await tx.execute(corpusIndexNamedRoutesQuery(target)),
  ).map((row) =>
    isRecord(row) && typeof row["index_id"] === "string"
      ? row["index_id"]
      : panic("Malformed named route row"),
  );
  return routes.length > NAMED_ROUTES_MAX
    ? panic(`${target.generation} names more than ${NAMED_ROUTES_MAX} routes`)
    : routes;
};

/** How many entities the generation's states name an applied copy of, per index. */
export const corpusIndexNamedCopyCountsQuery = (
  target: NamedRoutesTarget & { indexIds: readonly string[] },
): SQL => sql`
    SELECT ${states.appliedIndexId} AS index_id, count(*)::int AS named
    FROM ${states}
    WHERE ${ofGeneration(target)}
        AND ${inArray(states.appliedIndexId, [...target.indexIds])}
        AND ${namesAppliedCopy}
    GROUP BY ${states.appliedIndexId}`;

/** The counts by index id; an index no state names a copy on has no entry. */
export const countCorpusIndexNamedCopiesTx = async (
  tx: Transaction,
  target: NamedRoutesTarget & { indexIds: readonly string[] },
): Promise<ReadonlyMap<string, number>> => {
  if (target.indexIds.length === 0) {
    return new Map();
  }
  return new Map(
    executedRows(await tx.execute(corpusIndexNamedCopyCountsQuery(target))).map(
      (row) =>
        isRecord(row) &&
        typeof row["index_id"] === "string" &&
        typeof row["named"] === "number"
          ? [row["index_id"], row["named"]]
          : panic("Malformed named copy count"),
    ),
  );
};
