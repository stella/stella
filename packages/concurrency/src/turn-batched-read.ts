import { Result } from "better-result";

import { nextMacrotask } from "./event-loop";

type TurnBatchRequest<Item, Answer> = {
  /**
   * What the read depends on besides its items. Requests under different
   * scopes never share a read.
   */
  scope: string;
  /** This request's items by key; a key several requests name is read once. */
  items: ReadonlyMap<string, Item>;
  /** Reads every item of the batch. The first request's read serves it. */
  read: (items: ReadonlyMap<string, Item>) => Promise<Answer>;
};

/**
 * One read for every request made under a scope in the same turn of the
 * event loop. Each request receives the answer for the whole batch and takes
 * its own items from it. By default a failed read rejects every request.
 * With retry-separately each participant in a failed combined read runs its
 * own request once, in its own async context. A lone read never retries.
 */
export type TurnBatchedRead<Item, Answer> = (
  request: TurnBatchRequest<Item, Answer>,
) => Promise<Answer>;

/** A read made alone: the request's own items, read at once. */
export const readUnbatched = async <Item, Answer>({
  items,
  read,
}: TurnBatchRequest<Item, Answer>): Promise<Answer> => await read(items);

const RETRY_SEPARATELY = Symbol("retry-separately");

type BatchWaiter<Answer> = {
  resolve: (answer: Answer | typeof RETRY_SEPARATELY) => void;
  reject: (error: unknown) => void;
};

type OpenBatch<Item, Answer> = {
  items: Map<string, Item>;
  waiters: BatchWaiter<Answer>[];
};

/**
 * Requests that arrive while a batch is open join it; the batch closes at the
 * next macrotask, so work several callers resume from one settled promise
 * lands in one read. A request after that starts the next batch.
 */
export const createTurnBatchedRead = <Item, Answer>(
  onCombinedFailure: "reject" | "retry-separately" = "reject",
): TurnBatchedRead<Item, Answer> => {
  const open = new Map<string, OpenBatch<Item, Answer>>();
  return async ({ scope, items, read }) => {
    const { promise, resolve, reject } = Promise.withResolvers<
      Answer | typeof RETRY_SEPARATELY
    >();
    const answer = async () => {
      const result = await promise;
      return result === RETRY_SEPARATELY ? await read(items) : result;
    };
    const joined = open.get(scope);
    if (joined !== undefined) {
      for (const [key, item] of items) {
        if (!joined.items.has(key)) {
          joined.items.set(key, item);
        }
      }
      joined.waiters.push({ resolve, reject });
      return await answer();
    }
    const batch: OpenBatch<Item, Answer> = {
      items: new Map(items),
      waiters: [{ resolve, reject }],
    };
    open.set(scope, batch);
    await nextMacrotask();
    open.delete(scope);
    const settled = await Result.tryPromise({
      try: async () => await read(batch.items),
      catch: (cause: unknown) => cause,
    });
    for (const waiter of batch.waiters) {
      if (Result.isOk(settled)) {
        waiter.resolve(settled.value);
      } else if (
        batch.waiters.length > 1 &&
        onCombinedFailure === "retry-separately"
      ) {
        waiter.resolve(RETRY_SEPARATELY);
      } else {
        waiter.reject(settled.error);
      }
    }
    return await answer();
  };
};
