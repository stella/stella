import { contextStore } from "@/api/lib/async-context/context-stores";
import { currentQueryOrigin } from "@/api/lib/db-query-counter";

import { watchCommittedWrites } from "./committed-writes";
import type { TableWrites } from "./committed-writes";
import { observedDatabases } from "./observed-database";
import type { ObservedDatabase } from "./observed-database";
import { listenToTransactions } from "./observed-transactions";
import type { ObservedTransaction, WriteKind } from "./observed-transactions";

type Watch = Awaited<ReturnType<typeof watchCommittedWrites>>;

type Watched = { database: ObservedDatabase; watch: Watch };

type RequestKind = "handler" | "tool";

/** Whom the running work belongs to. */
type Actor =
  | { type: "rival"; parent: Actor | undefined }
  | { type: RequestKind; parent: Actor | undefined };

/** `uncertain`: a test's code opened the transaction, as itself or in passing. */
type Author = "others" | "own" | "uncertain";

/** One request under way, from before its handler runs to its judgement. */
type WatchedRequest = {
  actor: Actor;
  /** Detached work it started that has not ended. */
  detached: Set<Promise<unknown>>;
  written: Record<Author, ObservedTransaction[]>;
  /** Who else than `own` wrote without naming a table. */
  unnamed: Set<Author>;
};

/**
 * What a refused request came to.
 *
 * - `clean`: every table as it was, or changed by others only.
 * - `left`: the request committed `writes`.
 * - `shared`: `writes` have no certain author: others wrote to the same table
 *   meanwhile, or someone wrote outside a transaction.
 * - `unread`: no comparison: a transaction held the only session, or a read
 *   failed.
 */
export type RefusalVerdict =
  | { status: "clean" }
  | {
      status: "left" | "shared";
      engine: ObservedDatabase["engine"];
      writes: readonly TableWrites[];
    }
  | { status: "unread"; reason: string };

const current = contextStore<Actor>("tests.refusal-watch");
const running = new Set<WatchedRequest>();
const detachedWork = new WeakMap<Actor, Set<Promise<unknown>>>();

/**
 * A tool runs handlers as its own steps. A handler runs none, so a request
 * inside one is a test's stand-in for someone else, as a named rival is.
 */
const standsAlone = ({ parent, type }: Actor) =>
  type === "rival" || (type === "handler" && parent?.type !== "tool");

const actsFor = (actor: Actor | undefined, request: Actor): boolean =>
  actor !== undefined &&
  (actor === request ||
    (!standsAlone(actor) && actsFor(actor.parent, request)));

const TEST_FRAME = /\/tests\/|\.test\.tsx?:/u;
/** The handles every transaction passes through, whoever asked for it. */
const HANDLE_FRAME = /src\/(?:lib\/)?db\/|node_modules|\(bun:|\[native code\]/u;

/** Whether a test's own code built the running query. */
const isBuiltByTest = (): boolean => {
  const nearest = currentQueryOrigin()
    ?.split(" -> ")
    .at(-1)
    ?.split(" <- ")
    .find((frame) => !HANDLE_FRAME.test(frame));
  return nearest !== undefined && TEST_FRAME.test(nearest);
};

/**
 * Who writes here for `request`. A test stands in for someone else by writing
 * from a dependency it hands the request; a statement it builds is that. A
 * transaction it opens may instead pass a handler's work through.
 */
const authorHere = (
  kind: WriteKind,
  actor: Actor | undefined,
  request: Actor,
  builtByTest: boolean,
): Author => {
  if (!actsFor(actor, request)) {
    return "others";
  }
  if (!builtByTest) {
    return "own";
  }
  return kind === "statement" ? "others" : "uncertain";
};

listenToTransactions((kind) => {
  if (running.size === 0) {
    return null;
  }
  const actor = current.getStore();
  const builtByTest = isBuiltByTest();
  const authored = [...running].map((request) => ({
    author: authorHere(kind, actor, request.actor, builtByTest),
    request,
  }));
  return {
    committing: (transaction) => {
      for (const { author, request } of authored) {
        request.written[author].push(transaction);
      }
    },
    unnamed: () => {
      for (const { author, request } of authored) {
        request.unnamed.add(author);
      }
    },
  };
});

export const noteDetachedWork = (work: Promise<unknown>): void => {
  const actor = current.getStore();
  const pending = actor === undefined ? undefined : detachedWork.get(actor);
  if (pending === undefined) {
    return;
  }
  pending.add(work);
  const ended = () => {
    pending.delete(work);
  };
  // Its owner captures a rejection; here only the end matters.
  Promise.allSettled([work]).then(ended).catch(ended);
};

/**
 * Runs what a rival commits inside a request under way, as a test's stand-in
 * for another person does: no write of that request.
 */
export const besideWatchedRequest = async <T>(
  work: () => Promise<T>,
): Promise<T> =>
  await current.run({ parent: current.getStore(), type: "rival" }, work);

/** Pauses that detached work may take to end before the tables are compared. */
const SETTLING_PAUSES = 50;

/**
 * One pause. The database is the clock here: tests replace the timers. PGlite
 * runs in this process, so a sleep would hold up the very work it waits for.
 */
const PAUSE = {
  pglite: "SELECT 1 AS pause",
  postgres: "SELECT pg_sleep(0.02)::text AS pause",
} as const satisfies Record<ObservedDatabase["engine"], string>;

const settleDetached = async (
  { detached }: WatchedRequest,
  watched: readonly Watched[],
) => {
  for (
    let pauses = 0;
    pauses < SETTLING_PAUSES && detached.size > 0;
    pauses += 1
  ) {
    for (const { database } of watched) {
      // db-await-in-loop: each pause gives the work a turn; bounded above.
      await database.read(PAUSE[database.engine]);
    }
  }
};

const tablesOf = (transactions: readonly ObservedTransaction[]) =>
  new Set(transactions.flatMap(({ tables }) => tables));

/** Who changed `table`, by what each transaction says it wrote. */
const authorOf = async (
  table: string,
  { unnamed, written }: WatchedRequest,
  watch: Watch,
): Promise<Author> => {
  const { others, own, uncertain } = written;
  if (
    others.length + uncertain.length === 0 &&
    !unnamed.has("others") &&
    !unnamed.has("uncertain")
  ) {
    return "own";
  }
  const isElsewhere = tablesOf([...others, ...uncertain]).has(table);
  if (tablesOf(own).has(table)) {
    // Its transaction may have written there in a savepoint it rolled back.
    return !isElsewhere ||
      (await watch.holdsRowsOf(
        table,
        own.flatMap(({ xid }) => (xid === null ? [] : [xid])),
      ))
      ? "own"
      : "uncertain";
  }
  return tablesOf(others).has(table) &&
    !tablesOf(uncertain).has(table) &&
    !unnamed.has("own")
    ? "others"
    : "uncertain";
};

const unread = (error: unknown): RefusalVerdict => ({
  reason: error instanceof Error ? error.message : String(error),
  status: "unread",
});

const judge = async (
  request: WatchedRequest,
  watched: readonly Watched[],
): Promise<RefusalVerdict> => {
  await settleDetached(request, watched);
  for (const { database, watch } of watched) {
    const left: TableWrites[] = [];
    const uncertain: TableWrites[] = [];
    // db-await-in-loop: one database, or two in a suite that compares engines.
    for (const writes of await watch.writes()) {
      // db-await-in-loop: the few tables that changed.
      const author = await authorOf(writes.table, request, watch);
      if (author !== "others") {
        (author === "own" ? left : uncertain).push(writes);
      }
    }
    const { engine } = database;
    if (left.length > 0) {
      return { engine, status: "left", writes: left };
    }
    if (uncertain.length > 0) {
      return { engine, status: "shared", writes: uncertain };
    }
  }
  return request.detached.size > 0
    ? unread("its detached work is still under way")
    : { status: "clean" };
};

const watchAll = async (
  databases: readonly ObservedDatabase[],
): Promise<Watched[]> => {
  const watched: Watched[] = [];
  try {
    for (const database of databases) {
      // db-await-in-loop: one database, or two in a suite that compares engines.
      watched.push({ database, watch: await watchCommittedWrites(database) });
    }
    return watched;
  } catch (error) {
    await releaseAll(watched);
    throw error;
  }
};

const releaseAll = async (watched: readonly Watched[]) => {
  await Promise.all(watched.map(async ({ watch }) => await watch.release()));
};

type WatchRequestOptions<Answer> = {
  kind?: RequestKind;
  run: () => Promise<Answer>;
  isRefused: (answer: Answer) => boolean;
  /** Told of every refusal, before the caller gets the answer. */
  judged: (verdict: RefusalVerdict) => void;
  /** Told how long the comparison took, refused or not. */
  watchedFor?: (milliseconds: number) => void;
};

/**
 * Runs one request and compares every table of the observed databases before
 * and after it when it was refused.
 */
export const watchRequest = async <Answer>({
  isRefused,
  judged,
  kind = "handler",
  run,
  watchedFor,
}: WatchRequestOptions<Answer>): Promise<Answer> => {
  const databases = observedDatabases();
  if (databases.length === 0) {
    return await run();
  }
  const actor: Actor = { parent: current.getStore(), type: kind };
  const request: WatchedRequest = {
    actor,
    detached: new Set(),
    unnamed: new Set(),
    written: { others: [], own: [], uncertain: [] },
  };
  detachedWork.set(actor, request.detached);
  running.add(request);
  const startedAt = performance.now();
  let watched: readonly Watched[] = [];
  let failure: RefusalVerdict | undefined;
  if (databases.some((database) => database.isEnclosed())) {
    failure = unread("a transaction encloses the request");
  } else {
    try {
      watched = await watchAll(databases);
    } catch (error) {
      failure = unread(error);
    }
  }
  let milliseconds = performance.now() - startedAt;
  try {
    const answer = await current.run(actor, run);
    const answeredAt = performance.now();
    if (isRefused(answer)) {
      judged(failure ?? (await judge(request, watched).catch(unread)));
    }
    milliseconds += performance.now() - answeredAt;
    return answer;
  } finally {
    running.delete(request);
    watchedFor?.(milliseconds);
    await releaseAll(watched);
  }
};
