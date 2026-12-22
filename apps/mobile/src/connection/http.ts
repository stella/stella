import { Result } from "better-result";

/** The platform fetch, injected so tests and the API's end-to-end test own the network. */
export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** A phone on a bad network must give up rather than leave a screen spinning. */
const REQUEST_TIMEOUT_MS = 20_000;

/** TypeScript otherwise narrows the readonly flag across awaits and callbacks that can abort. */
export const isAborted = (signal: AbortSignal): boolean => signal.aborted;

/**
 * A native transport can ignore abort until more bytes arrive. Detach the
 * listener after every read so a long stream does not retain prior chunks.
 */
export const readBeforeAbort = async <T>(
  read: Promise<T>,
  signal: AbortSignal,
): Promise<T> => {
  let detach: (() => void) | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    const abort = () => {
      const reason: unknown = signal.reason;
      reject(
        reason instanceof Error
          ? reason
          : new DOMException("The operation was aborted", "AbortError"),
      );
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    detach = () => {
      signal.removeEventListener("abort", abort);
    };
  });
  try {
    return await Promise.race([deadline, read]);
  } finally {
    detach?.();
  }
};

/**
 * `fetch` that aborts after `timeoutMs`, `REQUEST_TIMEOUT_MS` unless a slow
 * transfer names a longer one, or when the caller's own signal does; one
 * already aborted sends nothing. Built on a controller and a timer rather than
 * `AbortSignal.timeout`, which not every React Native runtime provides.
 *
 * The deadline covers the body as well as the headers: the abort reaches a
 * `fetch` that honours its signal mid-body, and a body read races the
 * deadline for one that does not, as does a read of `body` itself. The
 * response is the platform's own,
 * behind a proxy, never rebuilt: on a phone the global `Response` is a
 * polyfill that cannot take a stream as its body and reads it as the text
 * "[object ReadableStream]".
 */
export const fetchWithTimeout = async (
  fetch: Fetch,
  input: string,
  init: RequestInit = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> => {
  const caller = init.signal ?? undefined;
  // No wait otherwise: an abort before the listener below would be missed.
  if (caller?.aborted) {
    await readBeforeAbort(Promise.resolve(), caller);
  }
  const controller = new AbortController();
  const abort = () => {
    controller.abort();
  };
  const timer = setTimeout(abort, timeoutMs);
  caller?.addEventListener("abort", abort, { once: true });
  const clear = () => {
    clearTimeout(timer);
    caller?.removeEventListener("abort", abort);
  };
  let receivedHeaders = false;
  const response = await readBeforeAbort(
    fetch(input, {
      ...init,
      signal: controller.signal,
    }),
    controller.signal,
  )
    .then((value) => {
      receivedHeaders = true;
      return value;
    })
    .finally(() => {
      if (!receivedHeaders) {
        clear();
      }
    });
  if (response.body === null) {
    clear();
    return response;
  }
  // The response and each clone of it is one body still open; the timer
  // stops when the last of them has been read, failed or been cancelled.
  let open = 0;
  const opened = () => {
    open += 1;
    let settled = false;
    return () => {
      if (settled) {
        return;
      }
      settled = true;
      open -= 1;
      if (open === 0) {
        clear();
      }
    };
  };
  // A caller that reads the stream itself gets one that errors at the
  // deadline, made when it first asks, so a `json()` caller never builds it.
  const boundStream = (
    source: ReadableStream<Uint8Array>,
    settle: () => void,
  ) => {
    // A cancel during a read ends that read, which holds the source's lock,
    // and the read cancels the source through its own reader.
    let cancelled = false;
    let cancelReason: unknown;
    let stop: ((reason: unknown) => void) | null = null;
    let pulling: Promise<void> | null = null;
    const pullOnce = async (
      stream: ReadableStreamDefaultController<Uint8Array>,
    ) => {
      // The reader is taken for one read and released after it, so the
      // source is never left locked between pulls.
      const reader = source.getReader();
      try {
        const stopped = new Promise<never>((_resolve, reject) => {
          stop = reject;
        });
        const next = await Result.tryPromise(
          async () =>
            await Promise.race([
              readBeforeAbort(reader.read(), controller.signal),
              stopped,
            ]),
        );
        stop = null;
        if (cancelled) {
          await reader.cancel(cancelReason);
          return;
        }
        if (Result.isError(next)) {
          settle();
          stream.error(next.error.cause);
          await reader.cancel(next.error.cause);
          return;
        }
        if (next.value.done) {
          settle();
          stream.close();
          return;
        }
        stream.enqueue(next.value.value);
      } finally {
        reader.releaseLock();
      }
    };
    return new ReadableStream<Uint8Array>({
      async pull(stream) {
        pulling = pullOnce(stream);
        await pulling.finally(() => {
          pulling = null;
        });
      },
      async cancel(reason: unknown) {
        cancelled = true;
        cancelReason = reason;
        settle();
        if (stop === null || pulling === null) {
          await source.cancel(reason);
          return;
        }
        stop(reason);
        await pulling;
      },
    });
  };
  // Every way to consume the body is held to the deadline, on the response
  // and on each clone of it.
  const bind = (platform: Response): Response => {
    const settle = opened();
    const bounded = async <T>(read: Promise<T>): Promise<T> =>
      await readBeforeAbort(read, controller.signal).finally(settle);
    const readers = {
      arrayBuffer: async () => await bounded(platform.arrayBuffer()),
      blob: async () => await bounded(platform.blob()),
      clone: () => bind(platform.clone()),
      formData: async () => await bounded(platform.formData()),
      json: async (): Promise<unknown> => await bounded(platform.json()),
      text: async () => await bounded(platform.text()),
    };
    const isReader = (
      property: PropertyKey,
    ): property is keyof typeof readers => Object.hasOwn(readers, property);
    let body: ReadableStream<Uint8Array> | null | undefined;
    return new Proxy(platform, {
      get(target, property) {
        if (isReader(property)) {
          return readers[property];
        }
        if (property === "body") {
          body ??=
            target.body === null ? null : boundStream(target.body, settle);
          return body;
        }
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") {
          return value;
        }
        // A method reads the platform response's own state, so it runs on
        // it rather than on the proxy.
        return (...args: unknown[]): unknown => {
          const result: unknown = Reflect.apply(value, target, args);
          return result;
        };
      },
    });
  };
  return bind(response);
};

/**
 * A URL, or null when `input` is not one. Not `URL.parse`: that static is
 * newer than the URL implementation every React Native runtime ships.
 */
export const parseUrl = (input: string): URL | null => {
  const parsed = Result.try(() => new URL(input));
  return Result.isOk(parsed) ? parsed.value : null;
};
