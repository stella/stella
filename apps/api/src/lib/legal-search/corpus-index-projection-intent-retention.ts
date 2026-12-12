/**
 * Retention of cancelled projection revisions: the one owner that deletes
 * them. A cancelled revision is terminal (it never left reserved), no state
 * names it as applied and every projection reader skips it, so a day after
 * its cancellation its row only takes space.
 *
 * The walk reads the intents heap by TID range, a page range at a time, and
 * the database deletes in each range only the revisions cancelled more than
 * 24 hours ago on its own clock
 * (`prune_cancelled_corpus_index_projection_intents`). No index is read, so
 * the walk costs one pass over the heap however the cancelled rows spread.
 * Once a pass reaches the end of the heap the walk rests for a day before
 * the next.
 */
import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";

import { DAY_IN_MS, Temporal } from "@stll/time";

import type { Transaction } from "@/api/db/types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";

/** Heap pages one call reads at most: the database function's ceiling. */
export const CORPUS_PROJECTION_INTENT_RETENTION_MAX_PAGES = 4096;

/** How long the walk rests after a pass reaches the end of the heap. */
export const CORPUS_PROJECTION_INTENT_RETENTION_REST_MS = DAY_IN_MS;

/**
 * Where the walk stands: the next heap page to read, and, after a finished
 * pass, the instant the next pass may start.
 */
export type CorpusProjectionIntentRetentionCursor = {
  page: number;
  restUntil: string | null;
};

const START: CorpusProjectionIntentRetentionCursor = {
  page: 0,
  restUntil: null,
};

const INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;

export const parseCorpusProjectionIntentRetentionCursor = (
  cursor: string | null,
): CorpusProjectionIntentRetentionCursor => {
  if (cursor === null) {
    return START;
  }
  const parsed = Result.try((): unknown => JSON.parse(cursor));
  if (Result.isError(parsed) || !isRecord(parsed.value)) {
    return panic("Intent retention cursor is not a JSON object");
  }
  const { page, restUntil } = parsed.value;
  if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 0) {
    return panic("Intent retention cursor page is malformed");
  }
  if (
    restUntil !== null &&
    (typeof restUntil !== "string" || !INSTANT_PATTERN.test(restUntil))
  ) {
    return panic("Intent retention cursor rest is malformed");
  }
  return { page, restUntil };
};

export const formatCorpusProjectionIntentRetentionCursor = ({
  page,
  restUntil,
}: CorpusProjectionIntentRetentionCursor): string =>
  JSON.stringify({ page, restUntil });

export type CorpusProjectionIntentRetentionPage = {
  deleted: number;
  /** The heap's size in pages when the page ran. */
  relationPages: number;
  /** Where the walk goes next. */
  next: CorpusProjectionIntentRetentionCursor;
};

/** The function's counts, cast to integer in the query so they arrive as numbers. */
const countOf = (row: Record<string, unknown>, column: string): number => {
  const count = row[column];
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 0
    ? count
    : panic(`Intent retention result ${column} is malformed`);
};

/**
 * Delete the cancelled revisions older than a day in `pageCount` heap pages
 * from the cursor's page, and say where the walk goes next: on, or back to
 * the first page to rest until `now` plus a day once the page reached the
 * end of the heap.
 */
export const pruneCancelledCorpusProjectionIntentsTx = async (
  tx: Transaction,
  {
    from,
    pageCount,
    now,
  }: {
    from: CorpusProjectionIntentRetentionCursor;
    pageCount: number;
    now: Date;
  },
): Promise<CorpusProjectionIntentRetentionPage> => {
  if (
    !Number.isSafeInteger(pageCount) ||
    pageCount < 1 ||
    pageCount > CORPUS_PROJECTION_INTENT_RETENTION_MAX_PAGES
  ) {
    return panic(
      `Intent retention reads 1..${String(CORPUS_PROJECTION_INTENT_RETENTION_MAX_PAGES)} heap pages`,
    );
  }
  const row = executedRows(
    await tx.execute(sql`
      SELECT deleted_count::integer AS deleted_count,
             relation_pages::integer AS relation_pages
      FROM public.prune_cancelled_corpus_index_projection_intents(
        ${from.page}::bigint, ${pageCount}::integer
      )
    `),
  ).find(isRecord);
  if (row === undefined) {
    return panic("Intent retention returned no result");
  }
  const deleted = countOf(row, "deleted_count");
  const relationPages = countOf(row, "relation_pages");
  const reached = from.page + pageCount;
  return {
    deleted,
    relationPages,
    next:
      reached < relationPages
        ? { page: reached, restUntil: null }
        : {
            page: 0,
            restUntil: new Date(
              now.getTime() + CORPUS_PROJECTION_INTENT_RETENTION_REST_MS,
            ).toISOString(),
          },
  };
};

/** Whether the walk is resting at `now`. */
export const corpusProjectionIntentRetentionResting = (
  cursor: CorpusProjectionIntentRetentionCursor,
  now: Date,
): boolean =>
  cursor.restUntil !== null &&
  Temporal.Instant.from(cursor.restUntil).epochMilliseconds > now.getTime();
