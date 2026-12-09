/**
 * The pages that delete a retired generation's projection history, in rows.
 *
 * A page reads at most `limit` rows of each kind after its keyset, through
 * the kind's own index (each read is in the query-plan registry), and hands
 * exactly those keys to a database function that deletes them. No page reads
 * from the start of a range it already deleted, and no entity's history can
 * outgrow a page: a revision page may end inside one entity's revisions.
 *
 * Order: states and revisions first (a state names its applied revision of
 * the same entity, so states up to an entity go before its revisions), then
 * the delete tasks and revision log rows. The call that finds nothing left
 * after a keyset records that part cleared, in the generation's registry row.
 */
import { panic, Result } from "better-result";
import { and, asc, eq, gt, inArray, type SQL, sql } from "drizzle-orm";

import {
  corpusIndexGenerations,
  corpusIndexProjectionDeleteTasks,
  corpusIndexProjectionIntents,
  corpusIndexProjectionRevisions,
  corpusIndexProjectionStates,
  databaseBackfillStates,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { executedRows } from "@/api/lib/db/executed-rows";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import { isRecord } from "@/api/lib/type-guards";

type RetiredTarget = { family: CorpusFamily; generation: string };

/** Keys of one kind a page may delete: the database functions' ceiling. */
const CORPUS_INDEX_RETIRED_HISTORY_PAGE_MAX = 10_000;

/** Rows of each kind the retire command's pages start at, before the brake sizes them. */
export const CORPUS_INDEX_RETIRED_HISTORY_PAGE_SIZE = 1000;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** A revision's creation time, to the microsecond, as the keyset carries it. */
const CREATED_AT_PATTERN =
  /^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z|infinity)$/u;
const DIGITS_PATTERN = /^-?\d{1,19}$/u;

/**
 * The revision keyset: entity and creation time, the revision index's order.
 * No id breaks ties: the key names the last revision a page deleted, and
 * the revisions at that key the page left are still there, so the next page
 * reads from the key itself.
 */
export type RetiredIntentKey = {
  entityId: string;
  createdAt: string;
};

/**
 * Every state up to `state` is gone, and every revision before `intent`
 * (and every one at it that a page read).
 */
export type RetiredEntityKeyset = {
  state: string | null;
  intent: RetiredIntentKey | null;
};

/** Every delete task up to `task` and revision log row up to `revision` is gone. */
export type RetiredBookkeepingKeyset = {
  task: { indexId: string; deleteOpstamp: string } | null;
  revision: string | null;
};

/** The page runtimes' checkpoint names, which hold the keysets between runs. */
export const retiredHistoryCheckpointNames = ({
  family,
  generation,
}: RetiredTarget) => ({
  entities: `corpus-retire:${family}:${generation}`,
  bookkeeping: `corpus-retire-bookkeeping:${family}:${generation}`,
});

const uuidOf = (value: unknown, what: string): string =>
  typeof value === "string" && UUID_PATTERN.test(value)
    ? value
    : panic(`Retired history keyset ${what} is malformed`);

const jsonOf = (cursor: string, what: string): unknown => {
  const parsed = Result.try((): unknown => JSON.parse(cursor));
  return Result.isError(parsed)
    ? panic(`Retired ${what} keyset is not JSON`, parsed.error)
    : parsed.value;
};

export const parseRetiredEntityKeyset = (
  cursor: string | null,
): RetiredEntityKeyset => {
  if (cursor === null) {
    return { state: null, intent: null };
  }
  // An entity cursor from the entity-bounded page: every state and revision
  // of the entities up to it is gone.
  if (UUID_PATTERN.test(cursor)) {
    return {
      state: cursor,
      intent: { entityId: cursor, createdAt: "infinity" },
    };
  }
  const value = jsonOf(cursor, "entity");
  if (!isRecord(value)) {
    return panic("Retired entity keyset is malformed");
  }
  const { state, intent } = value;
  if (intent !== null && !isRecord(intent)) {
    return panic("Retired entity keyset revision is malformed");
  }
  return {
    state: state === null ? null : uuidOf(state, "state"),
    intent:
      intent === null
        ? null
        : {
            entityId: uuidOf(intent["entityId"], "revision entity"),
            createdAt:
              typeof intent["createdAt"] === "string" &&
              CREATED_AT_PATTERN.test(intent["createdAt"])
                ? intent["createdAt"]
                : panic("Retired entity keyset revision time is malformed"),
          },
  };
};

export const parseRetiredBookkeepingKeyset = (
  cursor: string | null,
): RetiredBookkeepingKeyset => {
  if (cursor === null) {
    return { task: null, revision: null };
  }
  const value = jsonOf(cursor, "bookkeeping");
  if (!isRecord(value)) {
    return panic("Retired bookkeeping keyset is malformed");
  }
  const { task, revision } = value;
  if (task !== null && !isRecord(task)) {
    return panic("Retired bookkeeping keyset task is malformed");
  }
  if (
    revision !== null &&
    (typeof revision !== "string" || !DIGITS_PATTERN.test(revision))
  ) {
    return panic("Retired bookkeeping keyset revision is malformed");
  }
  return {
    task:
      task === null
        ? null
        : {
            indexId:
              typeof task["indexId"] === "string" && task["indexId"].length > 0
                ? task["indexId"]
                : panic("Retired bookkeeping keyset task index is malformed"),
            deleteOpstamp:
              typeof task["deleteOpstamp"] === "string" &&
              DIGITS_PATTERN.test(task["deleteOpstamp"])
                ? task["deleteOpstamp"]
                : panic("Retired bookkeeping keyset task opstamp is malformed"),
          },
    revision,
  };
};

/** The runtime cursor of an entity keyset, read back by {@link parseRetiredEntityKeyset}. */
export const formatRetiredEntityKeyset = ({
  state,
  intent,
}: RetiredEntityKeyset): string => JSON.stringify({ state, intent });

/** The runtime cursor of a bookkeeping keyset, read back by {@link parseRetiredBookkeepingKeyset}. */
export const formatRetiredBookkeepingKeyset = ({
  task,
  revision,
}: RetiredBookkeepingKeyset): string => JSON.stringify({ task, revision });

const requirePageLimit = (limit: number): number =>
  Number.isSafeInteger(limit) &&
  limit >= 1 &&
  limit <= CORPUS_INDEX_RETIRED_HISTORY_PAGE_MAX
    ? limit
    : panic(
        `Retired history page must be 1..${String(CORPUS_INDEX_RETIRED_HISTORY_PAGE_MAX)} rows of each kind`,
      );

/** Rows a history count reads at most of each kind; past it the count is a floor. */
const CORPUS_INDEX_RETIRED_HISTORY_COUNT_CAP =
  CORPUS_INDEX_RETIRED_HISTORY_PAGE_MAX;

/** A window reads a page, or a count's cap and the one row that shows it capped. */
const requireWindowLimit = (limit: number): number =>
  Number.isSafeInteger(limit) &&
  limit >= 1 &&
  limit <= CORPUS_INDEX_RETIRED_HISTORY_COUNT_CAP + 1
    ? limit
    : panic(
        `Retired history window must be 1..${String(CORPUS_INDEX_RETIRED_HISTORY_COUNT_CAP + 1)} rows`,
      );

/** A typed array parameter, its elements kept in order. */
const arrayParameter = (values: readonly string[], type: SQL): SQL =>
  sql`ARRAY(
    SELECT element.value::${type}
    FROM pg_catalog.jsonb_array_elements_text(${JSON.stringify(values)}::text::jsonb)
      WITH ORDINALITY AS element(value, position)
    ORDER BY element.position
  )`;

/** The states after `after` in entity order, through the states' primary key. */
export const retiredStatesWindowQuery = (
  tx: Pick<Transaction, "select">,
  target: RetiredTarget,
  { after, limit }: { after: string | null; limit: number },
) =>
  tx
    .select({
      entityId: sql<string>`${corpusIndexProjectionStates.entityId}::text`.as(
        "entity_key",
      ),
    })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, target.family),
        eq(corpusIndexProjectionStates.generation, target.generation),
        after === null
          ? undefined
          : gt(corpusIndexProjectionStates.entityId, after),
      ),
    )
    .orderBy(asc(corpusIndexProjectionStates.entityId))
    .limit(requireWindowLimit(limit));

/**
 * The revisions from `after` on in (entity, creation time) order, which is
 * the (family, generation, entity, created_at) index's own order: the read
 * starts at the key and stops at the limit, with no sort.
 */
export const retiredIntentsWindowQuery = (
  tx: Pick<Transaction, "select">,
  target: RetiredTarget,
  { after, limit }: { after: RetiredIntentKey | null; limit: number },
) =>
  tx
    .select({
      id: sql<string>`${corpusIndexProjectionIntents.id}::text`.as(
        "intent_key",
      ),
      entityId: sql<string>`${corpusIndexProjectionIntents.entityId}::text`.as(
        "entity_key",
      ),
      createdAt:
        sql<string>`pg_catalog.to_char(${corpusIndexProjectionIntents.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
          "created_key",
        ),
    })
    .from(corpusIndexProjectionIntents)
    .where(
      and(
        eq(corpusIndexProjectionIntents.family, target.family),
        eq(corpusIndexProjectionIntents.generation, target.generation),
        after === null
          ? undefined
          : sql`(${corpusIndexProjectionIntents.entityId}, ${corpusIndexProjectionIntents.createdAt}) >= (${after.entityId}::uuid, ${after.createdAt}::timestamptz)`,
      ),
    )
    .orderBy(
      asc(corpusIndexProjectionIntents.entityId),
      asc(corpusIndexProjectionIntents.createdAt),
    )
    .limit(requireWindowLimit(limit));

/** The delete tasks after `after`, through their primary key. */
export const retiredDeleteTasksWindowQuery = (
  tx: Pick<Transaction, "select">,
  target: RetiredTarget,
  { after, limit }: { after: RetiredBookkeepingKeyset["task"]; limit: number },
) =>
  tx
    .select({
      indexId: corpusIndexProjectionDeleteTasks.indexId,
      deleteOpstamp:
        sql<string>`${corpusIndexProjectionDeleteTasks.deleteOpstamp}::text`.as(
          "opstamp_key",
        ),
    })
    .from(corpusIndexProjectionDeleteTasks)
    .where(
      and(
        eq(corpusIndexProjectionDeleteTasks.family, target.family),
        eq(corpusIndexProjectionDeleteTasks.generation, target.generation),
        after === null
          ? undefined
          : sql`(${corpusIndexProjectionDeleteTasks.indexId}, ${corpusIndexProjectionDeleteTasks.deleteOpstamp}) > (${after.indexId}, ${after.deleteOpstamp}::bigint)`,
      ),
    )
    .orderBy(
      asc(corpusIndexProjectionDeleteTasks.indexId),
      asc(corpusIndexProjectionDeleteTasks.deleteOpstamp),
    )
    .limit(requireWindowLimit(limit));

/** The revision log rows after `after`, through their primary key. */
export const retiredRevisionLogWindowQuery = (
  tx: Pick<Transaction, "select">,
  target: RetiredTarget,
  { after, limit }: { after: string | null; limit: number },
) =>
  tx
    .select({
      revision:
        sql<string>`${corpusIndexProjectionRevisions.revision}::text`.as(
          "revision_key",
        ),
    })
    .from(corpusIndexProjectionRevisions)
    .where(
      and(
        eq(corpusIndexProjectionRevisions.family, target.family),
        eq(corpusIndexProjectionRevisions.generation, target.generation),
        after === null
          ? undefined
          : sql`${corpusIndexProjectionRevisions.revision} > ${after}::bigint`,
      ),
    )
    .orderBy(asc(corpusIndexProjectionRevisions.revision))
    .limit(requireWindowLimit(limit));

const countOf = (row: unknown, column: string): number => {
  const value = isRecord(row) ? row[column] : undefined;
  return typeof value === "number"
    ? value
    : panic(`Retired history purge result ${column} is malformed`);
};

/**
 * The finish call's answer after both windows came back empty. The database
 * refuses every write to a retired generation, so a false here means rows
 * appeared after the keyset; the page stops rather than read the same empty
 * windows again.
 */
const requireFinished = (result: unknown): true => {
  const value = executedRows(result).at(0);
  const finished = isRecord(value) ? value["cleared"] : undefined;
  if (typeof finished !== "boolean") {
    return panic("Retired history finish result is malformed");
  }
  return finished
    ? true
    : panic("Retired history rows appeared after the page keyset");
};

export type RetiredEntityPage = {
  deletedStates: number;
  deletedIntents: number;
  keyset: RetiredEntityKeyset;
  /** Nothing was left after the keyset: the entity history is recorded cleared. */
  cleared: boolean;
};

/**
 * One page of a retired generation's states and revisions: at most `limit`
 * of each after the keyset. A page ends at the lower of the two windows' last
 * entities when a window is full, so every state up to that entity goes
 * with (or before) its revisions, and each page moves one window forward by
 * `limit` rows at least.
 */
export const purgeRetiredEntityPageTx = async (
  tx: Transaction,
  target: RetiredTarget,
  { keyset, limit }: { keyset: RetiredEntityKeyset; limit: number },
): Promise<RetiredEntityPage> => {
  requirePageLimit(limit);
  const states = await retiredStatesWindowQuery(tx, target, {
    after: keyset.state,
    limit,
  });
  const intents = await retiredIntentsWindowQuery(tx, target, {
    after: keyset.intent,
    limit,
  });
  if (states.length === 0 && intents.length === 0) {
    const finished = await tx.execute(sql`
      SELECT public.finish_retired_corpus_index_generation_entities(
        ${target.family}, ${target.generation}, ${keyset.state}::uuid,
        ${keyset.intent?.entityId ?? null}::uuid,
        ${keyset.intent?.createdAt ?? null}::timestamptz
      ) AS cleared
    `);
    return {
      deletedStates: 0,
      deletedIntents: 0,
      keyset,
      cleared: requireFinished(finished),
    };
  }
  // The highest entity both windows cover; null when neither window is full.
  // Lowercase uuid text orders as the uuids do.
  let end: string | null = null;
  for (const bound of [
    states.length === limit ? states.at(-1)?.entityId : undefined,
    intents.length === limit ? intents.at(-1)?.entityId : undefined,
  ]) {
    if (bound !== undefined && (end === null || bound < end)) {
      end = bound;
    }
  }
  const within = (entityId: string) => end === null || entityId <= end;
  const stateKeys = states.filter(({ entityId }) => within(entityId));
  const intentKeys = intents.filter(({ entityId }) => within(entityId));
  const purged = await tx.execute(sql`
    SELECT deleted_state_count, deleted_intent_count
    FROM public.purge_retired_corpus_index_generation_entities(
      ${target.family}, ${target.generation},
      ${arrayParameter(
        stateKeys.map(({ entityId }) => entityId),
        sql`uuid`,
      )},
      ${arrayParameter(
        intentKeys.map(({ id }) => id),
        sql`uuid`,
      )}
    )
  `);
  const row = executedRows(purged).at(0);
  const lastIntent = intentKeys.at(-1);
  return {
    deletedStates: countOf(row, "deleted_state_count"),
    deletedIntents: countOf(row, "deleted_intent_count"),
    keyset: {
      // States up to `end` are all gone: the window held every one of them.
      state: end ?? stateKeys.at(-1)?.entityId ?? keyset.state,
      intent:
        lastIntent === undefined
          ? keyset.intent
          : { entityId: lastIntent.entityId, createdAt: lastIntent.createdAt },
    },
    cleared: false,
  };
};

export type RetiredBookkeepingPage = {
  deletedDeleteTasks: number;
  deletedRevisions: number;
  keyset: RetiredBookkeepingKeyset;
  /** Nothing was left after the keyset: the whole history is recorded cleared. */
  cleared: boolean;
};

/**
 * One page of a retired generation's bookkeeping once its entity history is
 * recorded cleared: at most `limit` delete tasks after the keyset, and once
 * none are left, at most `limit` revision log rows.
 */
export const purgeRetiredBookkeepingPageTx = async (
  tx: Transaction,
  target: RetiredTarget,
  { keyset, limit }: { keyset: RetiredBookkeepingKeyset; limit: number },
): Promise<RetiredBookkeepingPage> => {
  requirePageLimit(limit);
  const tasks = await retiredDeleteTasksWindowQuery(tx, target, {
    after: keyset.task,
    limit,
  });
  const revisions =
    tasks.length === 0
      ? await retiredRevisionLogWindowQuery(tx, target, {
          after: keyset.revision,
          limit,
        })
      : [];
  if (tasks.length === 0 && revisions.length === 0) {
    const finished = await tx.execute(sql`
      SELECT public.finish_retired_corpus_index_generation_history(
        ${target.family}, ${target.generation},
        ${keyset.task?.indexId ?? null}::text,
        ${keyset.task?.deleteOpstamp ?? null}::bigint,
        ${keyset.revision}::bigint
      ) AS cleared
    `);
    return {
      deletedDeleteTasks: 0,
      deletedRevisions: 0,
      keyset,
      cleared: requireFinished(finished),
    };
  }
  const purged = await tx.execute(sql`
    SELECT deleted_delete_task_count, deleted_revision_count
    FROM public.purge_retired_corpus_index_generation_bookkeeping(
      ${target.family}, ${target.generation},
      ${arrayParameter(
        tasks.map(({ indexId }) => indexId),
        sql`text`,
      )},
      ${arrayParameter(
        tasks.map(({ deleteOpstamp }) => deleteOpstamp),
        sql`bigint`,
      )},
      ${arrayParameter(
        revisions.map(({ revision }) => revision),
        sql`bigint`,
      )}
    )
  `);
  const row = executedRows(purged).at(0);
  const lastTask = tasks.at(-1);
  return {
    deletedDeleteTasks: countOf(row, "deleted_delete_task_count"),
    deletedRevisions: countOf(row, "deleted_revision_count"),
    keyset: {
      task:
        lastTask === undefined
          ? keyset.task
          : {
              indexId: lastTask.indexId,
              deleteOpstamp: lastTask.deleteOpstamp,
            },
      revision: revisions.at(-1)?.revision ?? keyset.revision,
    },
    cleared: false,
  };
};

/** A count read no further than its cap: exact below it, a floor at it. */
export type BoundedHistoryCount = { count: number; capped: boolean };

export type RetiredHistoryCount = {
  states: BoundedHistoryCount;
  intents: BoundedHistoryCount;
  deleteTasks: BoundedHistoryCount;
  revisions: BoundedHistoryCount;
};

/**
 * How much history the generation still holds after the page runtimes'
 * stored keysets (from the start when none), each kind read through its
 * window's index no further than {@link CORPUS_INDEX_RETIRED_HISTORY_COUNT_CAP}
 * rows. Counting from the range start read the index entries of every row
 * the pages had deleted and not yet vacuumed.
 */
export const countRetiredHistoryTx = async (
  tx: Transaction,
  target: RetiredTarget,
): Promise<RetiredHistoryCount> => {
  const { entities, bookkeeping } = await readRetiredHistoryKeysetsTx(
    tx,
    target,
  );
  const limit = CORPUS_INDEX_RETIRED_HISTORY_COUNT_CAP + 1;
  const bounded = async (
    window:
      | ReturnType<typeof retiredStatesWindowQuery>
      | ReturnType<typeof retiredIntentsWindowQuery>
      | ReturnType<typeof retiredDeleteTasksWindowQuery>
      | ReturnType<typeof retiredRevisionLogWindowQuery>,
  ): Promise<BoundedHistoryCount> => {
    const [row] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(window.as("bounded"));
    const count = row?.count;
    if (typeof count !== "number") {
      return panic("Retired history count is malformed");
    }
    return count > CORPUS_INDEX_RETIRED_HISTORY_COUNT_CAP
      ? { count: CORPUS_INDEX_RETIRED_HISTORY_COUNT_CAP, capped: true }
      : { count, capped: false };
  };
  // A part recorded cleared holds nothing (the database refuses writes to a
  // retired generation), and its page runtime no longer keeps a keyset.
  const cleared = await readRetiredHistoryClearedTx(tx, target);
  const none: BoundedHistoryCount = { count: 0, capped: false };
  return {
    states: cleared.entities
      ? none
      : await bounded(
          retiredStatesWindowQuery(tx, target, {
            after: entities.state,
            limit,
          }),
        ),
    intents: cleared.entities
      ? none
      : await bounded(
          retiredIntentsWindowQuery(tx, target, {
            after: entities.intent,
            limit,
          }),
        ),
    deleteTasks: cleared.history
      ? none
      : await bounded(
          retiredDeleteTasksWindowQuery(tx, target, {
            after: bookkeeping.task,
            limit,
          }),
        ),
    revisions: cleared.history
      ? none
      : await bounded(
          retiredRevisionLogWindowQuery(tx, target, {
            after: bookkeeping.revision,
            limit,
          }),
        ),
  };
};

/**
 * Which parts of the retired generation's history are recorded cleared. A
 * cleared part is never walked or counted again: its page runtime resets
 * its cursor when it finishes, so a walk would start at the range start and
 * read every index entry the pages deleted and vacuum has not reclaimed.
 */
export const readRetiredHistoryClearedTx = async (
  tx: Pick<Transaction, "select">,
  target: RetiredTarget,
): Promise<{ entities: boolean; history: boolean }> => {
  const [row] = await tx
    .select({
      entities: corpusIndexGenerations.entityHistoryClearedAt,
      history: corpusIndexGenerations.historyClearedAt,
    })
    .from(corpusIndexGenerations)
    .where(
      and(
        eq(corpusIndexGenerations.family, target.family),
        eq(corpusIndexGenerations.generation, target.generation),
      ),
    );
  return {
    // A whole-history stamp predates the entity stamp's column, so it
    // implies the entities are cleared too.
    entities: row?.entities instanceof Date || row?.history instanceof Date,
    history: row?.history instanceof Date,
  };
};

/** Where both page runtimes stand: their stored keysets, from the start when none. */
const readRetiredHistoryKeysetsTx = async (
  tx: Pick<Transaction, "select">,
  target: RetiredTarget,
): Promise<{
  entities: RetiredEntityKeyset;
  bookkeeping: RetiredBookkeepingKeyset;
}> => {
  const names = retiredHistoryCheckpointNames(target);
  const rows = await tx
    .select({
      name: databaseBackfillStates.name,
      cursor: databaseBackfillStates.cursor,
    })
    .from(databaseBackfillStates)
    .where(
      inArray(databaseBackfillStates.name, [names.entities, names.bookkeeping]),
    );
  const cursorOf = (name: string) =>
    rows.find((row) => row.name === name)?.cursor ?? null;
  return {
    entities: parseRetiredEntityKeyset(cursorOf(names.entities)),
    bookkeeping: parseRetiredBookkeepingKeyset(cursorOf(names.bookkeeping)),
  };
};
