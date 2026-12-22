/**
 * One read from the insolvency register's public site, asked for by someone
 * looking a proceeding up: paid from the register's lookup budget, shared by
 * everyone who asks at the same time, and kept for a while so that paging
 * through an answer spends nothing more.
 */
import { Result, TaggedError } from "better-result";

import type { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import { PUBLIC_SITE_ORIGIN } from "@stll/api-contract/public-site";
import {
  observeRegistryRequest,
  type RegistryRequestObservation,
} from "@stll/business-registries/shared/request-observer";
import { BoundedLruCache } from "@stll/collation";
import { declareFingerprintFields } from "@stll/errors";
import {
  BodyByteLimitError,
  readBodyWithIdleDeadline,
} from "@stll/fetch/body-reader";
import { Temporal } from "@stll/time";

import { safeOutboundFetchStream } from "@/api/lib/auth/authorized-outbound-fetch";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { decodePaginationCursor } from "@/api/lib/pagination";
import { isOutboundResponseTooLarge } from "@/api/lib/safe-outbound-fetch";

import {
  ISIR_LOOKUP_REFUSAL,
  type IsirLookupBudgetError,
  reserveIsirPage,
} from "./isir-lookup-budget";

const READ_TIMEOUT_MS = 45_000;
/** How long one answer waits for a read; the read goes on for the next one. */
const READ_WAIT_MS = 25_000;
/** Answers held in memory at once while they are read. */
export const ISIR_READS_AT_ONCE = 4;
/** How long a file that could not be read yet is kept for the next try. */
const UNREAD_KEPT_MS = 10 * 60_000;

export const ISIR_READ_FAILURES = {
  /** The day's budget for the register is spent. */
  SPENT: "daily_limit_reached",
  /** The register did not answer, or cannot be asked right now. */
  UNAVAILABLE: "register_unavailable",
  /** The register's page is not one this reader knows. */
  UNREADABLE: "page_not_readable",
  /** The file is no PDF that can be read. */
  DOCUMENT_UNREADABLE: "document_not_readable",
  /** The page or file is larger than a read takes. */
  TOO_LARGE: "too_large",
  /** The server has no capacity to read the file yet. */
  BUSY: "server_busy",
  /** Reading the file ended early, which says nothing about the file. */
  INTERRUPTED: "read_interrupted",
} as const;

export type IsirReadFailure =
  (typeof ISIR_READ_FAILURES)[keyof typeof ISIR_READ_FAILURES];

const FAILURE_HINTS = {
  daily_limit_reached: "Open its URL instead, or repeat the lookup tomorrow.",
  register_unavailable: "Repeat the lookup later, or open its URL.",
  page_not_readable:
    "Don't retry; open source_url for the filings and disputes.",
  document_not_readable: "Don't retry; open the document's URL.",
  too_large: "Don't retry; open its URL.",
  server_busy: "Repeat the lookup in a minute.",
  read_interrupted:
    "Repeat the lookup once; if it ends so again, open the document's URL.",
} as const satisfies Record<IsirReadFailure, string>;

/** Refusals after which the same file may still be read. */
const TEMPORARY_FAILURES: ReadonlySet<IsirReadFailure> = new Set([
  ISIR_READ_FAILURES.BUSY,
  ISIR_READ_FAILURES.INTERRUPTED,
]);

export class IsirReadError extends TaggedError("IsirReadError")<{
  message: string;
  reason: IsirReadFailure;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

export const refusedRead = (reason: IsirReadFailure, message: string) =>
  Result.err(new IsirReadError({ message, reason }));

export const unavailableRead = (reason: IsirReadFailure) =>
  ({ status: "unavailable", reason, hint: FAILURE_HINTS[reason] }) as const;

/** What a cursor of this lookup says, or null when none was issued so. */
export const readIsirCursor = (cursor: string) => {
  const parts = decodePaginationCursor(cursor);
  if (parts?.length !== 2) {
    return null;
  }
  const [key, position] = parts;
  return typeof key === "string" &&
    typeof position === "number" &&
    Number.isSafeInteger(position) &&
    position > 0
    ? { key, position }
    : null;
};

export const invalidIsirCursor = (
  reason:
    | typeof AGENT_INPUT_REFUSAL_REASON.malformedCursor
    | typeof AGENT_INPUT_REFUSAL_REASON.foreignCursor,
) =>
  Result.err({
    code: "validation_error",
    message: "The cursor is no longer valid for this proceeding",
    hint: "Repeat the lookup without a cursor.",
    input: "cursor",
    reason,
  } as const);

export type IsirReadRequest = {
  permit: ThirdPartyOutboundPermit;
  observer: RegistryRequestObservation;
  signal?: AbortSignal | undefined;
};

export type IsirReaderDependencies = {
  /** Pays for one request, or refuses it. */
  reservePage: (
    signal: AbortSignal | undefined,
  ) => Promise<Result<void, IsirLookupBudgetError>>;
  fetchStream: typeof safeOutboundFetchStream;
  now: () => Temporal.Instant;
};

export const isirReaderDependencies = (): IsirReaderDependencies => ({
  reservePage: reserveIsirPage,
  fetchStream: safeOutboundFetchStream,
  now: () => Temporal.Now.instant(),
});

type IsirReaderOptions<TRequest, TRead> = {
  accept: string;
  maxBytes: number;
  keptFor: number;
  keptEntries: number;
  parse: (
    bytes: Uint8Array,
    request: TRequest,
    readAt: Temporal.Instant,
  ) => Promise<Result<TRead, IsirReadError>>;
};

/** The read's answer, or a refusal once the one asking stops waiting. */
const untilAborted = async <TRead>(
  reading: Promise<Result<TRead, IsirReadError>>,
  signal: AbortSignal,
): Promise<Result<TRead, IsirReadError>> => {
  if (signal.aborted) {
    return refusedRead(
      ISIR_READ_FAILURES.UNAVAILABLE,
      "The register's answer is still being read",
    );
  }
  const { promise: stopped, resolve } =
    Promise.withResolvers<Result<TRead, IsirReadError>>();
  const stop = () => {
    resolve(
      refusedRead(
        ISIR_READ_FAILURES.UNAVAILABLE,
        "The register's answer is still being read",
      ),
    );
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([reading, stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
};

/**
 * Reads addresses of the register, each once for everyone who asks within
 * the time it is kept for. A failed read is not kept, but the file it paid for
 * is when the failure was not the file's.
 */
const keptChecks = new WeakMap<object, (url: string) => boolean>();

/** Whether a reader still retains a cached answer for `url`, or undefined if unknown. */
export const isKeptByIsirReader = (
  reader: object,
  url: string,
): boolean | undefined => keptChecks.get(reader)?.(url);

export const registerIsirReaderKeptCheck = (
  reader: object,
  check: (url: string) => boolean,
): void => {
  keptChecks.set(reader, check);
};

export const createIsirReader = <TRequest extends IsirReadRequest, TRead>(
  {
    accept,
    maxBytes,
    keptFor,
    keptEntries,
    parse,
  }: IsirReaderOptions<TRequest, TRead>,
  { reservePage, fetchStream, now }: IsirReaderDependencies,
) => {
  const kept = new BoundedLruCache<
    string,
    { read: TRead; expiresAtMs: number }
  >(keptEntries);
  const inFlight = new Map<
    string,
    Set<(result: Result<TRead, IsirReadError>) => void>
  >();

  const unread = new Map<string, { bytes: Uint8Array; expiresAtMs: number }>();

  /** The file an earlier try paid for and left unread. */
  const takeUnread = (url: string): Uint8Array | null => {
    const nowMs = now().epochMilliseconds;
    for (const [key, { expiresAtMs }] of unread) {
      if (expiresAtMs <= nowMs) {
        unread.delete(key);
      }
    }
    const bytes = unread.get(url)?.bytes ?? null;
    unread.delete(url);
    return bytes;
  };

  const keepUnread = (url: string, bytes: Uint8Array) => {
    const [oldest] = unread.keys();
    if (unread.size >= ISIR_READS_AT_ONCE && oldest !== undefined) {
      unread.delete(oldest);
    }
    unread.set(url, {
      bytes,
      expiresAtMs: now().epochMilliseconds + UNREAD_KEPT_MS,
    });
  };

  const fetchPaid = async (
    url: string,
    request: TRequest,
  ): Promise<Result<Uint8Array, IsirReadError>> => {
    // The read is shared, so one caller leaving does not end it for the others.
    const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
    const reservation = await reservePage(signal);
    if (reservation.isErr()) {
      return refusedRead(
        reservation.error.reason === ISIR_LOOKUP_REFUSAL.SPENT
          ? ISIR_READ_FAILURES.SPENT
          : ISIR_READ_FAILURES.UNAVAILABLE,
        reservation.error.message,
      );
    }
    observeRegistryRequest(request.observer);
    const response = await fetchStream({
      permit: request.permit,
      url,
      method: "GET",
      headers: {
        Accept: accept,
        "User-Agent": `stella (${PUBLIC_SITE_ORIGIN})`,
      },
      signal,
      maxBytes,
      timeout: { type: "headers", ms: READ_TIMEOUT_MS },
      redirect: "manual",
    });
    const served = await response.andThenAsync(
      async ({ status, body }) =>
        await Result.tryPromise({
          try: async () => {
            if (status !== 200) {
              // Releases the connection without waiting for the refusal's text.
              await body.cancel();
              return null;
            }
            return await readBodyWithIdleDeadline(new Response(body), {
              idleMs: READ_TIMEOUT_MS,
              maxBytes,
              signal,
            });
          },
          catch: (cause) => cause,
        }),
    );
    if (
      served.isErr() &&
      (BodyByteLimitError.is(served.error) ||
        isOutboundResponseTooLarge(served.error))
    ) {
      return refusedRead(
        ISIR_READ_FAILURES.TOO_LARGE,
        "The register's answer is larger than a read takes",
      );
    }
    if (served.isErr() || served.value === null) {
      return refusedRead(
        ISIR_READ_FAILURES.UNAVAILABLE,
        "The insolvency register did not serve the address",
      );
    }
    return Result.ok(served.value);
  };

  const load = async (
    url: string,
    request: TRequest,
  ): Promise<Result<TRead, IsirReadError>> => {
    const left = takeUnread(url);
    const file =
      left === null ? await fetchPaid(url, request) : Result.ok(left);
    if (file.isErr()) {
      return Result.err(file.error);
    }
    const readAt = now();
    const read = await parse(file.value, request, readAt);
    if (read.isErr() && TEMPORARY_FAILURES.has(read.error.reason)) {
      keepUnread(url, file.value);
    }
    if (read.isOk()) {
      kept.set(url, {
        read: read.value,
        expiresAtMs: readAt.epochMilliseconds + keptFor,
      });
    }
    return read;
  };

  const isKept = (url: string): boolean => {
    const cached = kept.get(url);
    return cached !== undefined && cached.expiresAtMs > now().epochMilliseconds;
  };

  const read = async (
    url: string,
    request: TRequest,
  ): Promise<Result<TRead, IsirReadError>> => {
    const cached = kept.get(url);
    if (cached !== undefined && cached.expiresAtMs > now().epochMilliseconds) {
      return Result.ok(cached.read);
    }
    const wait = AbortSignal.any([
      AbortSignal.timeout(READ_WAIT_MS),
      ...(request.signal === undefined ? [] : [request.signal]),
    ]);
    const joined = inFlight.get(url);
    if (joined !== undefined) {
      if (wait.aborted) {
        return refusedRead(
          ISIR_READ_FAILURES.UNAVAILABLE,
          "The register's answer is still being read",
        );
      }
      const { promise, resolve } =
        Promise.withResolvers<Result<TRead, IsirReadError>>();
      const stop = () => {
        joined.delete(resolve);
        resolve(
          refusedRead(
            ISIR_READ_FAILURES.UNAVAILABLE,
            "The register's answer is still being read",
          ),
        );
      };
      joined.add(resolve);
      wait.addEventListener("abort", stop, { once: true });
      try {
        return await promise;
      } finally {
        joined.delete(resolve);
        wait.removeEventListener("abort", stop);
      }
    }
    if (wait.aborted || inFlight.size >= ISIR_READS_AT_ONCE) {
      return refusedRead(
        ISIR_READ_FAILURES.UNAVAILABLE,
        "The register was not asked",
      );
    }
    const waiters = new Set<(result: Result<TRead, IsirReadError>) => void>();
    inFlight.set(url, waiters);
    const loading = load(url, request).then((result) => {
      inFlight.delete(url);
      for (const wake of waiters) {
        wake(result);
      }
      return result;
    });
    return await untilAborted(loading, wait);
  };

  keptChecks.set(read, isKept);
  return read;
};
