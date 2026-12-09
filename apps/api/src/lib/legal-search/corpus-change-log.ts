import { panic } from "better-result";
import { and, asc, gte, lt, sql } from "drizzle-orm";

import {
  corpusChangeLog,
  corpusGenerationRoutes,
  corpusIndexGenerations,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";

/** The most rows one prune page may delete. */
export const CORPUS_CHANGE_LOG_PRUNE_MAX_BATCH = 5000;

/** A transaction id as PostgreSQL prints an `xid8`: a decimal without sign. */
const XID_PATTERN = /^(?:0|[1-9][0-9]{0,19})$/u;

const xidOf = (value: unknown, what: string): string =>
  typeof value === "string" && XID_PATTERN.test(value)
    ? value
    : panic(`Corpus change log ${what} is not a transaction id`);

/**
 * The prune's position as its runtime stores it: every row below this xid
 * that was below the horizon when its page ran is deleted. Null before the
 * first page.
 */
export const parseCorpusChangeLogPrunedThrough = (
  cursor: string | null,
): string | null => (cursor === null ? null : xidOf(cursor, "prune cursor"));

/**
 * Where the log may be pruned: every row below the returned xid is proved by
 * every route of every generation that is not retired. Null when any such
 * route has proved nothing yet, or when there is no such route: then nothing
 * may be pruned. A route created later starts at its own snapshot's xmin,
 * which is at or above this horizon, so it needs nothing below it.
 */
export const corpusChangeLogHorizonTx = async (
  tx: Pick<Transaction, "execute">,
): Promise<string | null> => {
  const [row] = executedRows(
    await tx.execute(sql`
      SELECT CASE
        WHEN count(*) = 0 OR bool_or(${corpusGenerationRoutes.provedXid} IS NULL)
          THEN NULL
        ELSE min(${corpusGenerationRoutes.provedXid})::text
      END AS horizon
      FROM ${corpusGenerationRoutes}
      JOIN ${corpusIndexGenerations}
        ON ${corpusIndexGenerations.family} = ${corpusGenerationRoutes.family}
       AND ${corpusIndexGenerations.generation} = ${corpusGenerationRoutes.generation}
      WHERE ${corpusIndexGenerations.status} <> 'retired'
    `),
  );
  if (!isRecord(row)) {
    return panic("Corpus change log horizon read returned no row");
  }
  return row["horizon"] === null ? null : xidOf(row["horizon"], "horizon");
};

/**
 * The rows one prune page deletes: from the stored position up, below the
 * horizon, in key order, at most `limit`. It starts at the position, not at
 * the start of the index, so it never walks the entries earlier pages
 * deleted and vacuum has not reclaimed yet. `>=`, not `>`: a page can stop
 * inside one transaction's rows, and the rest stay at that xid.
 */
export const corpusChangeLogPruneWindowQuery = (
  tx: Pick<Transaction, "select">,
  {
    after,
    horizon,
    limit,
  }: { after: string | null; horizon: string; limit: number },
) =>
  tx
    .select({ xid: corpusChangeLog.xid, seq: corpusChangeLog.seq })
    .from(corpusChangeLog)
    .where(
      and(
        gte(corpusChangeLog.xid, after ?? "0"),
        lt(corpusChangeLog.xid, horizon),
      ),
    )
    .orderBy(asc(corpusChangeLog.xid), asc(corpusChangeLog.seq))
    .limit(
      Number.isInteger(limit) &&
        limit > 0 &&
        limit <= CORPUS_CHANGE_LOG_PRUNE_MAX_BATCH
        ? limit
        : panic(`Corpus change log prune page limit ${limit} is out of range`),
    );

export type CorpusChangeLogPrunePage = {
  /** Null when no route allows a prune: the page deleted nothing. */
  horizon: string | null;
  deleted: number;
  /** The position to store: the highest xid deleted, else the one given. */
  prunedThrough: string | null;
};

/**
 * One prune page in the caller's transaction: reads the horizon, then
 * deletes the window below it. Rows at or above the horizon are never read
 * or deleted.
 */
export const pruneCorpusChangeLogPageTx = async (
  tx: Pick<Transaction, "execute" | "select">,
  { after, limit }: { after: string | null; limit: number },
): Promise<CorpusChangeLogPrunePage> => {
  const horizon = await corpusChangeLogHorizonTx(tx);
  if (horizon === null) {
    return { horizon, deleted: 0, prunedThrough: after };
  }
  const window = corpusChangeLogPruneWindowQuery(tx, { after, horizon, limit });
  // audit: skip - the scheduler task records each prune page's audit row in this transaction
  const [row] = executedRows(
    await tx.execute(sql`
      WITH doomed AS (${window}),
      deleted AS (
        DELETE FROM ${corpusChangeLog} AS log
        USING doomed
        WHERE log.xid = doomed.xid AND log.seq = doomed.seq
        RETURNING log.xid
      )
      SELECT count(*)::int AS deleted, max(xid)::text AS through FROM deleted
    `),
  );
  if (!isRecord(row) || typeof row["deleted"] !== "number") {
    return panic("Corpus change log prune returned a malformed count");
  }
  return {
    horizon,
    deleted: row["deleted"],
    prunedThrough:
      row["through"] === null ? after : xidOf(row["through"], "pruned xid"),
  };
};
