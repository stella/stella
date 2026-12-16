import { panic, Result, TaggedError } from "better-result";

import { registerPublicReadIo } from "@stll/case-law-ingestion-core/public-read-io-hook";
import { declareFingerprintFields } from "@stll/errors";
import type { Fetcher, FetchWithTimeoutInit } from "@stll/fetch";

import type { AnyDrizzle } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { detached } from "@/api/lib/analytics/capture";
import { contextStore } from "@/api/lib/async-context/context-stores";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { TimeoutError } from "@/api/lib/errors/tagged-errors";
import {
  findRequestBudgetExpiry,
  remainingRequestBudgetMs,
  requestBoundedTimeout,
  requestBudgetExpiry,
} from "@/api/lib/load/request-latency-budget";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { rebuildResponse } from "@/api/lib/observability/server-error-answer";
import { fetchPublicReadRequest } from "@/api/lib/safe-outbound-fetch";
import { withTimeout } from "@/api/lib/with-timeout";

import type {
  PublicReadIoMethods,
  PublicReadTransport,
} from "./public-read-transports";

type PublicReadWork = {
  pending: Set<Promise<void>>;
  status: "active" | "settling" | "settled";
};
type PublicReadContext = {
  budgetMs: number;
  signal?: AbortSignal | undefined;
  work?: PublicReadWork | undefined;
};

const publicReadTimeout = contextStore<PublicReadContext>(
  "public-read.timeout",
);

/** Undefined when there is nothing to combine. */
export const combinedPublicReadSignal = (
  ...signals: (AbortSignal | undefined)[]
) => {
  const active = signals.filter(
    (candidate): candidate is AbortSignal => candidate !== undefined,
  );
  return active.length === 0 ? undefined : AbortSignal.any(active);
};

export const getPublicReadStatementTimeoutMs = () =>
  publicReadTimeout.getStore()?.budgetMs;
export const getPublicReadSignal = () => publicReadTimeout.getStore()?.signal;

/** The label of a wait `awaitSharedRead` ended at the request's deadline. */
const SHARED_READ_WAIT = "shared-read-wait";

/**
 * A read one request started that others may wait on. `endedByStarter`
 * settles with it: whether it failed on its starter's own deadline or
 * cancellation, which says nothing about the read for anyone else.
 */
export type SharedRead<T> = {
  readonly own: Promise<T>;
  readonly endedByStarter: Promise<boolean>;
};

/**
 * Whether `failure`, met in the request that started a read, was that
 * request's own: its budget's expiry, or its public-read cancellation.
 */
const isStartersOwnFailure = (failure: unknown): boolean =>
  findRequestBudgetExpiry(failure) !== undefined ||
  getPublicReadSignal()?.aborted === true;

/**
 * Start `read` for others to wait on (`awaitSharedRead`). `failureOf` names
 * the failure a resolved value carries (a `Result` error), for a read that
 * answers failure without rejecting. Both are judged in the starter's own
 * context, which is the one that knows its deadline and cancellation.
 */
export const startSharedRead = <T>(
  read: () => Promise<T>,
  failureOf: (value: T) => unknown = () => undefined,
): SharedRead<T> => {
  const own = read();
  const endedByStarter = (async () => {
    const settled = await Result.tryPromise({
      try: async () => await own,
      catch: (cause) => cause,
    });
    const failure = Result.isOk(settled)
      ? failureOf(settled.value)
      : settled.error;
    return failure !== undefined && isStartersOwnFailure(failure);
  })();
  return { own, endedByStarter };
};

/**
 * Wait for a read another request started within this request's own
 * deadline and public-read cancellation. The waiter leaves at either,
 * answering its own budget expiry or cancellation, and the read goes on for
 * its starter and every other waiter. A read that ended on its starter's own
 * deadline or cancellation is not the waiter's answer: a waiter with time
 * left reads again with `readAgain`, once, under its own deadline; any other
 * failure of the read is every waiter's. Outside a request scope, the read
 * is awaited without a deadline of the waiter's own.
 */
export const awaitSharedRead = async <T>(
  shared: SharedRead<T>,
  readAgain: () => Promise<T>,
): Promise<T> => {
  const { timeoutMs, endsAtRequestDeadline } = requestBoundedTimeout(0);
  const signal = getPublicReadSignal();
  const waited = await Result.tryPromise({
    try: async () =>
      await withTimeout(async () => await shared.own, {
        label: SHARED_READ_WAIT,
        signal,
        timeoutMs,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(waited)) {
    signal?.throwIfAborted();
    if (
      waited.error instanceof TimeoutError &&
      waited.error.label === SHARED_READ_WAIT
    ) {
      return await Promise.reject(
        requestBudgetExpiry(waited.error, {
          clampedTimeout: endsAtRequestDeadline,
        }) ?? waited.error,
      );
    }
  }
  const stillWaiting =
    signal?.aborted !== true && remainingRequestBudgetMs() !== 0;
  if (stillWaiting && (await shared.endedByStarter)) {
    return await readAgain();
  }
  // The read's own answer, a failure among them, is every waiter's.
  return await shared.own;
};

type PublicReadTimeoutOptions = {
  budgetMs: number;
  signal?: AbortSignal | undefined;
};

export const runWithPublicReadStatementTimeout = <T>(
  { budgetMs, signal = getPublicReadSignal() }: PublicReadTimeoutOptions,
  fn: () => T,
): T =>
  publicReadTimeout.run(
    {
      budgetMs,
      signal: combinedPublicReadSignal(signal, getPublicReadSignal()),
      work: publicReadTimeout.getStore()?.work,
    },
    fn,
  );

/** Keep every transport alive through cancellation and resource cleanup. */
/**
 * Run `fn` outside the current public-read scope. A scope settles only after
 * every read inside it, so work that outlives its request has to leave.
 */
export const runOutsidePublicReadScope = <T>(fn: () => T): T =>
  publicReadTimeout.exit(fn);

export const runWithPublicReadScope = async <T>(
  { budgetMs, signal }: PublicReadTimeoutOptions,
  fn: () => Promise<T>,
): Promise<Result<T, unknown>> => {
  const inherited = publicReadTimeout.getStore();
  const scopeSignal = combinedPublicReadSignal(signal, inherited?.signal);
  const work: PublicReadWork = { pending: new Set(), status: "active" };
  return await trackPublicRead(
    inherited?.work,
    async () =>
      await publicReadTimeout.run(
        { budgetMs, signal: scopeSignal, work },
        async () => {
          const outcome = await Result.tryPromise({
            try: fn,
            catch: (error: unknown) => error,
          });
          await settlePublicReadWork(work);
          return scopeSignal?.aborted
            ? Result.err(scopeSignal.reason)
            : outcome;
        },
      ),
  );
};

/** Close a scope to new reads once every read already in it has ended. */
const settlePublicReadWork = async (work: PublicReadWork): Promise<void> => {
  work.status = "settling";
  while (work.pending.size > 0) {
    await Promise.allSettled(work.pending);
  }
  work.status = "settled";
};

const registerPublicRead = (work: PublicReadWork | undefined) => {
  if (work === undefined) {
    return () => undefined;
  }
  if (work.status === "settled") {
    return panic("Public read started after its admission scope settled");
  }
  const completed = Promise.withResolvers<undefined>();
  work.pending.add(completed.promise);
  return () => {
    work.pending.delete(completed.promise);
    completed.resolve(undefined);
  };
};

const trackPublicRead = async <T>(
  work: PublicReadWork | undefined,
  operation: () => Promise<T>,
): Promise<T> => {
  const finish = registerPublicRead(work);
  try {
    return await operation();
  } finally {
    finish();
  }
};

const PUBLIC_READ_IO = Symbol("PublicReadIo");
export type PublicReadIo = {
  readonly [PUBLIC_READ_IO]: true;
  readonly transport: PublicReadTransport;
  readonly signal: AbortSignal | undefined;
} & PublicReadIoMethods<AnyDrizzle<Transaction>, Transaction>;

class PublicReadCleanupError extends TaggedError("PublicReadCleanupError")<{
  message: string;
  phase: "cancel";
  reason: "unavailable";
}> {
  static {
    declareFingerprintFields(this, ["phase", "reason"]);
  }
}

const CLEANUP_FAILURE = failureSink({
  event: "public_read.body_cleanup_failed",
  expected: [],
});

const observeCleanupFailure = (error: unknown) => {
  if (PublicReadCleanupError.is(error)) {
    return error;
  }
  const failure = new PublicReadCleanupError({
    message: "Public read body cleanup failed",
    phase: "cancel",
    reason: "unavailable",
  });
  observeFailure(failure, {
    sink: CLEANUP_FAILURE,
    ctx: { source: "public_read", phase: "cancel" },
  });
  return failure;
};

type OwnedResponseOptions = {
  response: Response;
  signal: AbortSignal | undefined;
  finish: () => void;
};

const ownedResponse = ({
  response,
  signal,
  finish,
}: OwnedResponseOptions): Response => {
  if (response.body === null) {
    finish();
    return response;
  }
  const reader = response.body.getReader();
  let state:
    | { status: "active" }
    | {
        status: "cancelling";
        completion: Promise<Result<void, PublicReadCleanupError>>;
      }
    | { status: "settled" } = { status: "active" };
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const settle = () => {
    if (state.status === "settled") {
      return;
    }
    state = { status: "settled" };
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
    finish();
  };
  const cancel = async (reason: unknown) => {
    switch (state.status) {
      case "settled":
        return;
      case "cancelling": {
        const completed = await state.completion;
        if (Result.isError(completed)) {
          await Promise.reject(completed.error);
        }
        return;
      }
      case "active":
        break;
      default:
        state satisfies never;
        panic("Unhandled public response state");
    }
    const completion =
      Promise.withResolvers<Result<void, PublicReadCleanupError>>();
    state = { status: "cancelling", completion: completion.promise };
    const cancelled = await Result.tryPromise({
      try: async () => await reader.cancel(reason),
      catch: observeCleanupFailure,
    });
    if (Result.isError(cancelled) && !signal?.aborted) {
      controller?.error(cancelled.error);
    }
    settle();
    completion.resolve(cancelled);
    if (Result.isError(cancelled)) {
      await Promise.reject(cancelled.error);
    }
  };
  const abort = () => {
    controller?.error(signal?.reason);
    // The registered operation remains pending until actual stream cancellation settles.
    detached(
      async () => Promise.allSettled([cancel(signal?.reason)]),
      "public-read.cancel-body",
    );
  };
  const body = new ReadableStream<Uint8Array>(
    {
      start: (streamController) => {
        controller = streamController;
      },
      pull: async (streamController) => {
        const next = await Result.tryPromise({
          try: async () => await reader.read(),
          catch: (error: unknown) => error,
        });
        if (state.status !== "active") {
          return;
        }
        if (Result.isError(next)) {
          streamController.error(next.error);
          await Promise.allSettled([cancel(next.error)]);
          return;
        }
        if (next.value.done) {
          streamController.close();
          settle();
          return;
        }
        const chunk: unknown = next.value.value;
        if (!(chunk instanceof Uint8Array)) {
          panic("Public HTTP response contained a non-byte chunk");
        }
        streamController.enqueue(chunk);
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) {
    abort();
  }
  const wrapped = rebuildResponse(response, body);
  Object.defineProperties(wrapped, {
    url: { value: response.url },
    redirected: { value: response.redirected },
    type: { value: response.type },
  });
  return wrapped;
};

type PublicReadFetchOptions = {
  capability: PublicReadIo;
  context: PublicReadContext | undefined;
  input: string | URL | Request;
  init: FetchWithTimeoutInit;
  fetcher?: Fetcher | undefined;
};

const fetchPublicRead = async ({
  capability,
  context,
  input,
  init,
  fetcher,
}: PublicReadFetchOptions): Promise<Response> => {
  const finish = registerPublicRead(context?.work);
  const signal = combinedPublicReadSignal(
    context?.signal,
    init.signal,
    input instanceof Request ? input.signal : undefined,
  );
  let ownership: "pending" | "owned" = "pending";
  try {
    const response = await fetchPublicReadRequest({
      capability,
      input,
      init: { ...init, signal },
      fetcher,
    });
    const owned =
      context?.work !== undefined
        ? ownedResponse({ response, signal, finish })
        : response;
    ownership = "owned";
    return owned;
  } finally {
    if (ownership === "pending") {
      finish();
    }
  }
};

/** Capabilities capture their scope and cannot open I/O after it settles. */
export const withPublicReadIo = async <T>(
  transport: PublicReadTransport,
  run: (io: PublicReadIo) => Promise<T>,
): Promise<T> => {
  const context = publicReadTimeout.getStore();
  return await trackPublicRead(context?.work, async () => {
    context?.signal?.throwIfAborted();
    const io: PublicReadIo = {
      [PUBLIC_READ_IO]: true,
      transport,
      signal: context?.signal,
      readTransaction: async (database, operation) =>
        await trackPublicRead(context?.work, async () => {
          context?.signal?.throwIfAborted();
          return await withAggregateTransaction(database, operation);
        }),
      fetchStream: async (input, init, fetcher) =>
        await fetchPublicRead({
          capability: io,
          context,
          input,
          init,
          fetcher,
        }),
      fetch: async (input, init, consume, fetcher) => {
        const response = await fetchPublicRead({
          capability: io,
          context,
          input,
          init,
          fetcher,
        });
        let consumption: "pending" | "consumed" = "pending";
        try {
          const value = await consume(response);
          consumption = "consumed";
          return value;
        } finally {
          const body = response.body;
          if (body !== null && !body.locked) {
            const cancellation = body.cancel();
            if (context?.work !== undefined) {
              if (consumption === "consumed") {
                await cancellation;
              } else {
                // The reader owner observes cleanup; the original read error wins.
                await Promise.allSettled([cancellation]);
              }
            } else {
              const cleanup = await Result.tryPromise({
                try: async () => await cancellation,
                catch: observeCleanupFailure,
              });
              if (consumption === "consumed" && Result.isError(cleanup)) {
                await Promise.reject(cleanup.error);
              }
            }
          }
        }
      },
    };
    return await run(io);
  });
};

/**
 * A public read answers from the store. One that reaches a publisher is a
 * defect and stops here, before the connection opens; ingestion runs outside
 * every public-read context.
 */
registerPublicReadIo(async (transport, fn) => {
  if (publicReadTimeout.getStore() !== undefined) {
    return panic("A public read reached for a publisher connection");
  }
  return await withPublicReadIo(transport, fn);
});
