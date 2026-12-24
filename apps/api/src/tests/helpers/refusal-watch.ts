import { contextStore } from "@/api/lib/async-context/context-stores";

import { committedSnapshot, watchCommittedWrites } from "./committed-writes";
import type { TableWrites } from "./committed-writes";
import { observedDatabases } from "./observed-database";
import type { ObservedDatabase } from "./observed-database";
import { listenToTransactions } from "./observed-transactions";
import type { ObservedTransaction } from "./observed-transactions";

type Watch = Awaited<ReturnType<typeof watchCommittedWrites>>;

type Watched = { database: ObservedDatabase; watch: Watch };

type RequestKind = "handler" | "tool";

/** Whom the running work belongs to. */
type Actor =
  | { type: "rival"; parent: Actor | undefined }
  | { type: RequestKind; parent: Actor | undefined };

/** One request under way, from before its handler runs to its judgement. */
type WatchedRequest = {
  actor: Actor;
  /** Detached work it started that has not ended. */
  detached: Set<Promise<unknown>>;
  own: ObservedTransaction[];
  others: ObservedTransaction[];
  /** Whether it, or someone else, wrote outside a transaction. */
  unnamed: { own: boolean; others: boolean };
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

listenToTransactions(() => {
  if (running.size === 0) {
    return null;
  }
  const actor = current.getStore();
  return {
    committing: (transaction) => {
      for (const request of running) {
        (actsFor(actor, request.actor) ? request.own : request.others).push(
          transaction,
        );
      }
    },
    unnamed: () => {
      for (const { actor: requester, unnamed } of running) {
        unnamed[actsFor(actor, requester) ? "own" : "others"] = true;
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

/** Reads that detached work may take to end before the tables are compared. */
const SETTLING_READS = 50;

/** A database read is the clock here: tests replace the timers. */
const settleDetached = async (
  { detached }: WatchedRequest,
  watched: readonly Watched[],
) => {
  for (let reads = 0; reads < SETTLING_READS && detached.size > 0; reads += 1) {
    for (const { database } of watched) {
      // db-await-in-loop: each read gives the work a turn; bounded above.
      await committedSnapshot(database.read);
    }
  }
};

const tablesOf = (transactions: readonly ObservedTransaction[]) =>
  new Set(transactions.flatMap(({ tables }) => tables));

type Author = "others" | "own" | "uncertain";

/** Who changed `table`, by what each transaction says it wrote. */
const authorOf = async (
  table: string,
  { others, own, unnamed }: WatchedRequest,
  watch: Watch,
): Promise<Author> => {
  if (others.length === 0 && !unnamed.others) {
    return "own";
  }
  const isOthers = tablesOf(others).has(table);
  if (tablesOf(own).has(table)) {
    // Its transaction may have written there in a savepoint it rolled back.
    return !isOthers ||
      (await watch.holdsRowsOf(
        table,
        own.map(({ xid }) => xid),
      ))
      ? "own"
      : "uncertain";
  }
  return isOthers && !unnamed.own ? "others" : "uncertain";
};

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
  return { status: "clean" };
};

const unread = (error: unknown): RefusalVerdict => ({
  reason: error instanceof Error ? error.message : String(error),
  status: "unread",
});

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
    others: [],
    own: [],
    unnamed: { others: false, own: false },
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
