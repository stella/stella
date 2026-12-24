import { contextStore } from "@/api/lib/async-context/context-stores";

import { committedSnapshot, watchCommittedWrites } from "./committed-writes";
import type { TableWrites } from "./committed-writes";
import { observedDatabases } from "./observed-database";
import type { ObservedDatabase } from "./observed-database";

type Watch = Awaited<ReturnType<typeof watchCommittedWrites>>;

type Watched = { database: ObservedDatabase; watch: Watch };

/**
 * What a request nested in this one is: a tool runs handlers as its own steps,
 * a handler runs none, so one inside it is a test's stand-in for a rival.
 */
type RequestKind = "handler" | "tool";

/** One request under way, from before its handler runs to its judgement. */
type WatchedRequest = {
  kind: RequestKind;
  parent: WatchedRequest | undefined;
  watched: readonly Watched[];
  /** Detached work it started that has not ended. */
  detached: Set<Promise<unknown>>;
  /** Someone else may have committed meanwhile without being told apart. */
  isShared: boolean;
};

/**
 * What a refused request came to.
 *
 * - `clean`: every table as it was.
 * - `left`: the request committed `writes`.
 * - `shared`: `writes` were committed while another request or its detached work ran
 *   beside this one, so they have no certain author.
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

const current = contextStore<WatchedRequest>("tests.refusal-watch");
const running = new Set<WatchedRequest>();
/** Detached work of any request, or of none, that has not ended. */
const detachedWork = new Set<Promise<unknown>>();

const isWithin = (
  request: WatchedRequest | undefined,
  outer: WatchedRequest,
): boolean =>
  request !== undefined &&
  (request === outer || isWithin(request.parent, outer));

/** Marks the requests under way that `author` is no part of. */
const shareWith = (author: WatchedRequest | undefined) => {
  for (const request of running) {
    if (!isWithin(author, request)) {
      request.isShared = true;
    }
  }
};

export const noteDetachedWork = (work: Promise<unknown>): void => {
  const owner = current.getStore();
  detachedWork.add(work);
  owner?.detached.add(work);
  shareWith(owner);
  const ended = () => {
    detachedWork.delete(work);
    owner?.detached.delete(work);
  };
  // Its owner captures a rejection; here only the end matters.
  Promise.allSettled([work]).then(ended).catch(ended);
};

const beside = async <T>(
  request: WatchedRequest | undefined,
  work: () => Promise<T>,
): Promise<T> => {
  if (request === undefined) {
    return await work();
  }
  if (request.watched.some(({ database }) => database.isHeld())) {
    request.isShared = true;
    return await work();
  }
  let run = work;
  for (const { watch } of request.watched) {
    const inner = run;
    run = async () => await watch.aside(inner);
  }
  return await beside(request.parent, run);
};

/**
 * Runs what a rival commits inside a request under way, as a test's stand-in
 * for another person does: no write of that request.
 */
export const besideWatchedRequest = async <T>(
  work: () => Promise<T>,
): Promise<T> => await beside(current.getStore(), work);

/** Reads that detached work may take to end before the tables are compared. */
const SETTLING_READS = 50;

/** A database read is the clock here: tests replace the timers. */
const settleDetached = async ({ detached, watched }: WatchedRequest) => {
  for (let reads = 0; reads < SETTLING_READS && detached.size > 0; reads += 1) {
    for (const { database } of watched) {
      // db-await-in-loop: each read gives the work a turn; bounded above.
      await committedSnapshot(database.read);
    }
  }
};

const judge = async (request: WatchedRequest): Promise<RefusalVerdict> => {
  await settleDetached(request);
  for (const { database, watch } of request.watched) {
    if (database.isHeld()) {
      return { reason: "held after the reply", status: "unread" };
    }
    // db-await-in-loop: one database, or two in a suite that compares engines.
    const writes = await watch.writes();
    if (writes.length > 0) {
      return {
        engine: database.engine,
        status: request.isShared ? "shared" : "left",
        writes,
      };
    }
  }
  return { status: "clean" };
};

const reasonOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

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
  const parent = current.getStore();
  if (databases.some((database) => database.isHeld())) {
    shareWith(parent);
    const answer = await run();
    if (isRefused(answer)) {
      judged({ reason: "held before the request", status: "unread" });
    }
    return answer;
  }
  const startedAt = performance.now();
  const watched: Watched[] = [];
  try {
    for (const database of databases) {
      // db-await-in-loop: one database, or two in a suite that compares engines.
      watched.push({ database, watch: await watchCommittedWrites(database) });
    }
  } catch (error) {
    await Promise.all(watched.map(async ({ watch }) => await watch.release()));
    const answer = await run();
    if (isRefused(answer)) {
      judged({ reason: reasonOf(error), status: "unread" });
    }
    return answer;
  }
  const request: WatchedRequest = {
    detached: new Set(),
    isShared:
      detachedWork.size > 0 ||
      [...running].some((other) => !isWithin(parent, other)),
    kind,
    parent,
    watched,
  };
  shareWith(parent);
  running.add(request);
  let milliseconds = performance.now() - startedAt;
  try {
    const answer = await beside(
      parent?.kind === "tool" ? undefined : parent,
      async () => await current.run(request, run),
    );
    const answeredAt = performance.now();
    if (isRefused(answer)) {
      judged(
        await judge(request).catch((error: unknown): RefusalVerdict => ({
          reason: reasonOf(error),
          status: "unread",
        })),
      );
    }
    milliseconds += performance.now() - answeredAt;
    return answer;
  } finally {
    watchedFor?.(milliseconds);
    running.delete(request);
    if (request.detached.size > 0) {
      // It may still commit, now within whatever encloses this request.
      shareWith(undefined);
    }
    await Promise.all(watched.map(async ({ watch }) => await watch.release()));
  }
};
