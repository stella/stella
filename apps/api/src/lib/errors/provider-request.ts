import { panic, Result } from "better-result";
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * How a request scope saw its request end: its run returned (a stream ran to
 * its end), it threw `error`, or its reader closed the stream before the end.
 * An in-band failure a stream yielded ends it as `returned` or `closed`; the
 * send's own record says it failed.
 */
export type ProviderRequestEnd =
  { type: "returned" } | { type: "threw"; error: unknown } | { type: "closed" };

/**
 * What became of a request after one of its sends: it was sent again
 * (`retried`), the request ended with that send (`final`), or the send was
 * to be sent again but the request ended, as `end` says, while it waited to
 * resend (`abandoned`): that end is the request's, not the send's.
 */
export type ProviderAttemptVerdict =
  | { type: "retried" }
  | { type: "final"; end: ProviderRequestEnd }
  | { type: "abandoned"; end: ProviderRequestEnd };

/** Waits for a send's verdict; called once, with it. */
type ProviderAttemptListener = (verdict: ProviderAttemptVerdict) => void;

const attemptOwner = Symbol("ProviderAttempt");
const requestOwner = Symbol("ProviderRequestIdentity");

/**
 * Which model request a send or a failure belongs to. Callbacks shared by
 * concurrent requests tell them apart by it, so a caller's report of one
 * request's failure cannot settle another's.
 */
export type ProviderRequestIdentity = {
  /** The generations it was opened in, innermost first. */
  readonly [requestOwner]: readonly ProviderGeneration[];
  /**
   * The signal the request's sends run under: whether it fired tells an
   * abort's end from the request's own failure. Its reason names no request;
   * a signal can be shared.
   */
  readonly abortSignal: AbortSignal | undefined;
};

const generationOwner = Symbol("ProviderGeneration");

/** The requests a generation opened, as they stand. */
type GenerationRequests = {
  /** Whether any request opened while it ran. */
  opened: boolean;
  /**
   * Its requests that have not sent: resolving their model, or opened and
   * not yet dispatched. A request leaves once it sends or its resolution
   * settles.
   */
  readonly unsent: Set<ProviderRequestIdentity>;
};

/**
 * One bounded generation (`withGenerationDeadline`): every model request
 * opened while it runs, in an enclosing generation too, is one of its
 * requests. The failure its deadline ends it with names it, so a caller's
 * catch can tell its requests' own ends from a generation that opened none.
 */
export type ProviderGeneration = {
  readonly [generationOwner]: GenerationRequests;
  readonly parent: ProviderGeneration | undefined;
};

let generationScope: AsyncLocalStorage<ProviderGeneration> | undefined;
const getGenerationScope = (): AsyncLocalStorage<ProviderGeneration> => {
  generationScope ??= new AsyncLocalStorage();
  return generationScope;
};

const enclosingGenerations = (): ProviderGeneration[] => {
  const generations: ProviderGeneration[] = [];
  for (
    let generation = getGenerationScope().getStore();
    generation !== undefined;
    generation = generation.parent
  ) {
    generations.push(generation);
  }
  return generations;
};

/**
 * Runs `run` as a new generation, inside the one it is called in (if any):
 * the requests `run` opens are this generation's.
 */
export const withProviderGeneration = async <T>(
  run: (generation: ProviderGeneration) => Promise<T>,
): Promise<T> => {
  const generation: ProviderGeneration = {
    [generationOwner]: { opened: false, unsent: new Set() },
    parent: getGenerationScope().getStore(),
  };
  return await getGenerationScope().run(
    generation,
    async () => await run(generation),
  );
};

/** Whether any request opened under `generation`. */
export const generationOpenedRequest = (
  generation: ProviderGeneration,
): boolean => generation[generationOwner].opened;

/** `generation`'s requests that have not sent, as it stands. */
export const unsentGenerationRequests = (
  generation: ProviderGeneration,
): readonly ProviderRequestIdentity[] => [
  ...generation[generationOwner].unsent,
];

// A request opened by a model request (not a catch's stand-in): one of the
// generations it runs in, unsent until it sends or its resolution settles.
const openIdentity = (
  abortSignal: AbortSignal | undefined,
): ProviderRequestIdentity => {
  const identity: ProviderRequestIdentity = {
    [requestOwner]: enclosingGenerations(),
    abortSignal,
  };
  for (const generation of identity[requestOwner]) {
    generation[generationOwner].opened = true;
    generation[generationOwner].unsent.add(identity);
  }
  return identity;
};

/**
 * A request opened before its first send, while its model resolves: one of
 * the generation it runs in. Its resolution settling releases it
 * (`releaseUnsentRequest`); the sends it goes on to open belong to the
 * request their scope opens.
 */
export const openProviderRequest = (
  abortSignal: AbortSignal | undefined,
): ProviderRequestIdentity => openIdentity(abortSignal);

/**
 * `request` no longer waits unsent in its generations: it sent, or its
 * resolution settled (its end recorded, or handed to the request its sends
 * open).
 */
export const releaseUnsentRequest = (
  request: ProviderRequestIdentity,
): void => {
  for (const generation of request[requestOwner]) {
    generation[generationOwner].unsent.delete(request);
  }
};

/**
 * A request that sent nothing: a caller's catch names a failure no request
 * scope named with it, so the failure is reported once. It belongs to no
 * generation.
 */
export const unsentProviderRequest = (): ProviderRequestIdentity => ({
  [requestOwner]: [],
  abortSignal: undefined,
});

let failureGenerations: WeakMap<object, ProviderGeneration> | undefined;
const getFailureGenerations = (): WeakMap<object, ProviderGeneration> => {
  failureGenerations ??= new WeakMap();
  return failureGenerations;
};

/** Names `generation` as what `failure` ended; returns `failure`. */
export const bindFailureToGeneration = <T>(
  failure: T,
  generation: ProviderGeneration,
): T => {
  if (typeof failure === "object" && failure !== null) {
    getFailureGenerations().set(failure, generation);
  }
  return failure;
};

/** The generation a failure (or a cause it wraps) ended, if any. */
export const providerGenerationOf = (
  failure: unknown,
): ProviderGeneration | undefined => {
  for (const cause of failureCauses(failure)) {
    const generation = getFailureGenerations().get(cause);
    if (generation !== undefined) {
      return generation;
    }
  }
  return undefined;
};

// The request each failure came from, keyed by the failure object (or the
// in-band failure item a stream yielded), so a caller's catch can name it.
let failureRequests: WeakMap<object, ProviderRequestIdentity> | undefined;
const getFailureRequests = (): WeakMap<object, ProviderRequestIdentity> => {
  failureRequests ??= new WeakMap();
  return failureRequests;
};

/** Names `request` as where `failure` came from. */
export const bindFailureToRequest = (
  failure: unknown,
  request: ProviderRequestIdentity,
): void => {
  if (typeof failure === "object" && failure !== null) {
    getFailureRequests().set(failure, request);
  }
};

// A wrapper deeper than this is a chain no request scope builds.
const FAILURE_CAUSE_DEPTH = 8;

/**
 * The failure and the causes it wraps, outermost first: a caller that wraps
 * a request's failure still reports that request.
 */
export const failureCauses = (failure: unknown): object[] => {
  const causes: object[] = [];
  let current = failure;
  while (
    typeof current === "object" &&
    current !== null &&
    !causes.includes(current) &&
    causes.length < FAILURE_CAUSE_DEPTH
  ) {
    causes.push(current);
    current = "cause" in current ? current.cause : undefined;
  }
  return causes;
};

/** The request a failure (or a cause it wraps) came from, if any. */
export const providerRequestOf = (
  failure: unknown,
): ProviderRequestIdentity | undefined => {
  for (const cause of failureCauses(failure)) {
    const request = getFailureRequests().get(cause);
    if (request !== undefined) {
      return request;
    }
  }
  return undefined;
};

/**
 * `derived`, named as coming from the request `source` came from: an error
 * built from a request's failure (or from the failure item its stream
 * yielded) reports that request, as a wrapper keeping it as `cause` does.
 */
export const derivedFailure = <T>(derived: T, source: unknown): T => {
  const request = providerRequestOf(source);
  if (request !== undefined) {
    bindFailureToRequest(derived, request);
  }
  return derived;
};

/**
 * One send of a model request. Only a request scope (`withProviderRequest`,
 * `streamProviderRequest`) makes one, so every run whose telemetry binds an
 * attempt has an owner that knows whether its outcome ended the request or
 * was sent again, and how the request ended. The run cannot tell: it ends
 * before the retry policy reads its error, and a request can fail after its
 * last send answered, or before any send reached the model.
 */
export type ProviderAttempt = {
  readonly [attemptOwner]: true;
  /** The request this send belongs to. */
  readonly request: ProviderRequestIdentity;
  /** This send's position in its request, from 1. */
  readonly number: number;
  /**
   * Runs `listener` with this send's verdict: at once if the request has
   * decided, otherwise when the next send opens (`retried`) or the request
   * ends (`final`, or `abandoned` while it waited to resend).
   */
  readonly onVerdict: (listener: ProviderAttemptListener) => void;
};

type OpenAttempt = {
  attempt: ProviderAttempt;
  settle: (verdict: ProviderAttemptVerdict) => void;
};

const openAttempt = (
  request: ProviderRequestIdentity,
  number: number,
): OpenAttempt => {
  let verdict: ProviderAttemptVerdict | undefined;
  const listeners: ProviderAttemptListener[] = [];
  return {
    attempt: {
      [attemptOwner]: true,
      request,
      number,
      onVerdict: (listener) => {
        if (verdict === undefined) {
          listeners.push(listener);
          return;
        }
        listener(verdict);
      },
    },
    settle: (next) => {
      if (verdict !== undefined) {
        panic("A provider attempt is settled once");
      }
      verdict = next;
      for (const listener of listeners.splice(0)) {
        listener(next);
      }
    },
  };
};

/** The sends of one model request, opened in order. */
export type ProviderRequest = {
  readonly identity: ProviderRequestIdentity;
  /**
   * Opens the next send, right before its run is dispatched; the send before
   * it, if any, was retried.
   */
  readonly send: () => ProviderAttempt;
  /**
   * Marks the open send as one the request sends again after a wait: should
   * the request end before the next send opens, it ended in that wait. A
   * no-op when no send is open (a run that dispatches without telemetry).
   */
  readonly awaitResend: () => void;
};

/** Where a request is with its open send: sending it, or waiting to send it
 *  again. */
type OpenSend = { attempt: OpenAttempt; phase: "sending" | "awaiting_resend" };

type OpenRequest = {
  request: ProviderRequest;
  /** Ends the request; a failure it ended with names it as its source. */
  end: (end: ProviderRequestEnd) => void;
};

const openRequest = (abortSignal: AbortSignal | undefined): OpenRequest => {
  const identity = openIdentity(abortSignal);
  let current: OpenSend | undefined;
  let sends = 0;
  let ended = false;
  return {
    request: {
      identity,
      send: () => {
        if (ended) {
          return panic("A provider request sends nothing after it ends");
        }
        current?.attempt.settle({ type: "retried" });
        if (sends === 0) {
          releaseUnsentRequest(identity);
        }
        sends += 1;
        current = { attempt: openAttempt(identity, sends), phase: "sending" };
        return current.attempt.attempt;
      },
      awaitResend: () => {
        if (current !== undefined) {
          current = { attempt: current.attempt, phase: "awaiting_resend" };
        }
      },
    },
    end: (end) => {
      if (end.type === "threw") {
        bindFailureToRequest(end.error, identity);
      }
      // Ended unsent before its signal fired, its end reaches its caller.
      // Ended unsent after, its end may race its generation's deadline to
      // the caller: it stays unsent, for the deadline's catch to record.
      if (sends === 0 && abortSignal?.aborted !== true) {
        releaseUnsentRequest(identity);
      }
      ended = true;
      const open = current;
      current = undefined;
      if (open === undefined) {
        return;
      }
      switch (open.phase) {
        case "sending":
          open.attempt.settle({ type: "final", end });
          return;
        case "awaiting_resend":
          open.attempt.settle({ type: "abandoned", end });
          return;
        default:
          open.phase satisfies never;
          panic("Unhandled provider send phase");
      }
    },
  };
};

/**
 * Scopes one model request: every send `run` opens belongs to it, and the
 * last one is final when `run` settles, before its outcome reaches the caller.
 */
export const withProviderRequest = async <T>(
  abortSignal: AbortSignal | undefined,
  run: (request: ProviderRequest) => Promise<T>,
): Promise<T> => {
  const { request, end } = openRequest(abortSignal);
  // An async wrapper, so a `run` that throws before its first await still
  // settles the scope.
  const running = (async () => await run(request))();
  const settled = await Result.tryPromise({
    try: async () => await running,
    catch: (error: unknown) => error,
  });
  end(
    Result.isError(settled)
      ? { type: "threw", error: settled.error }
      : { type: "returned" },
  );
  // Awaited again, the settled run hands the caller its value, or rejects
  // with the failure it ended with.
  return await running;
};

/** How a streamed request has ended so far: `closed` until its stream
 *  answers that it ended or failed. */
type StreamEnding = { current: ProviderRequestEnd };

/**
 * `open`'s stream, forwarding every `next`, `throw` and `return` to it with
 * its argument and handing back what it answers, while `ending` records how
 * it ended: a step that settles the stream `done` (`returned`, unless the
 * reader closed it) or rejects (`threw`). The stream is opened on the first
 * step, on a promise chain, so a synchronous throw while opening it rejects
 * that step too.
 */
const observedStream = <T>(
  open: () => AsyncIterable<T>,
  ending: StreamEnding,
): AsyncIterable<T> => {
  let opened: Promise<AsyncIterator<T>> | undefined;
  const items = async (): Promise<AsyncIterator<T>> => {
    opened ??= Promise.resolve().then(() => open()[Symbol.asyncIterator]());
    return await opened;
  };
  const observe = async (
    step: () => Promise<IteratorResult<T>>,
    doneMeans: "returned" | "closed",
  ): Promise<IteratorResult<T>> => {
    const stepping = step();
    const settled = await Result.tryPromise({
      try: async () => await stepping,
      catch: (error: unknown) => error,
    });
    if (Result.isError(settled)) {
      ending.current = { type: "threw", error: settled.error };
    } else if (settled.value.done === true && doneMeans === "returned") {
      ending.current = { type: "returned" };
    }
    // Awaited again, the settled step hands back its answer, or rejects with
    // the stream's failure.
    return await stepping;
  };
  return {
    [Symbol.asyncIterator]: () => ({
      next: async (...args: [] | [unknown]) =>
        await observe(
          async () => await (await items()).next(...args),
          "returned",
        ),
      throw: async (error?: unknown) =>
        await observe(async () => {
          const stream = await items();
          if (stream.throw === undefined) {
            await stream.return?.();
            return panic("A model request's stream takes every throw()");
          }
          return await stream.throw(error);
        }, "returned"),
      return: async (value?: unknown) =>
        await observe(async () => {
          const stream = await items();
          return stream.return === undefined
            ? { done: true, value }
            : await stream.return(value);
        }, "closed"),
    }),
  };
};

/**
 * {@link withProviderRequest} for a streamed request: the last send is final
 * when the stream ends, fails or is closed by its reader. `yield*` hands the
 * reader's `next`, `throw` and `return` to the stream as it would to `open`'s
 * own; the request ends once, however the delegation ends.
 *
 * @yields The items `open` yields.
 */
export const streamProviderRequest = async function* <T>(
  abortSignal: AbortSignal | undefined,
  open: (request: ProviderRequest) => AsyncIterable<T>,
): AsyncGenerator<T> {
  const { request, end } = openRequest(abortSignal);
  // Left as `closed` when the reader stops reading: neither the stream's end
  // nor a failure reaches it.
  const ending: StreamEnding = { current: { type: "closed" } };
  try {
    yield* observedStream(() => open(request), ending);
  } finally {
    end(ending.current);
  }
};
