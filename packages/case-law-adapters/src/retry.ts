// parser-output-unchanged: Sealed transport failures and publisher holds leave successful response bytes unchanged.
// parser-output-unchanged: extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: diagnostics and pure helper imports moved to @stll/case-law-ingestion-core; parser output unchanged.
// parser-output-unchanged: imports moved to @stll/case-law-ingestion-core; runtime behavior unchanged.
// parser-output-unchanged: responses within the publisher byte ceiling stream through unchanged; a larger body fails the read as too-large.
// parser-output-unchanged: [cz-ns] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [cz-nss] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [cz-us] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [cz-regional] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [cz-uohs] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [sk-courts] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [sk-us] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [pl-courts] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [pl-sn] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [pl-kio] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [pl-tk] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [pl-nsa] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [pl-ncourt] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [at-courts] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [at-vfgh] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [at-vwgh] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [at-bvwg] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [at-lvwg] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [at-asylgh] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [at-ubas] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [at-uvs] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [at-verg] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [at-umse] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [at-bks] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [at-findok] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [eu-ecj] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [hu-bhgy] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [uk-fcl] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [pl-kis] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [pl-uodo] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: [pl-uokik] Cancellation and discarded-body settlement preserve successful response bytes and parsed decisions.
// parser-output-unchanged: one-request reads honor the existing rate-limit redirect predicate and preserve its typed source stop.
import { panic, Result } from "better-result";
// parser-output-unchanged: completion failures return Results to the job boundary; adapter parsing and ordinary request semantics are unchanged.
// parser-output-unchanged: excluding the native timeout option only narrows the request type.
// parser-output-unchanged: refusal stops are opt-in; existing response and retry semantics are unchanged.
// parser-output-unchanged: retries and fetch-stage observation affect request scheduling and diagnostics only, not parsed output.
// parser-output-unchanged: rethrowCycleStop moves the existing cycle-stop rethrow here unchanged; parsed output is not affected.
// parser-output-unchanged: a 429 to a typed read ends the cycle through a refusal mode; returned responses are unchanged.
// parser-output-unchanged: The EU maintenance response hook and same-host Cellar redirect handling change transport only; successful document bytes reach the same parsers.
/**
 * The only way a case-law adapter reaches its publisher.
 *
 * {@link fetchPublisher} gates each request and accepts an opt-in publisher
 * backoff policy; {@link fetchWithRetry} retains the legacy retry policy.
 * Both reserve the publisher's slot
 * first, so an adapter cannot spend a request the budget in
 * `publisher-policy.ts` never saw, and neither can forget to.
 */

import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { ADAPTER_TIMEOUT } from "@stll/case-law-ingestion-core/case-law-consts";
import { observePublisherDocumentFetch } from "@stll/case-law-ingestion-core/document-stage-observation";
import {
  ADAPTER_KEYS,
  type AdapterKey,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import { getIngestionDiagnosticsSink } from "@stll/case-law-ingestion-core/ingestion-diagnostics-sink";
import {
  publisherRateLimitRefusal,
  PublisherRateLimitRefusalError,
  type PublisherRefusalMode,
  publisherRequestStatusError,
  publisherTransportRefusalOf,
  relayPublisherRateLimitRefusal,
} from "@stll/case-law-ingestion-core/internal/publisher-transport";
import { withPublisherReadIo } from "@stll/case-law-ingestion-core/public-read-io-hook";
import { abortableSleep } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import {
  isLiveReadRefusal,
  type ReadRefusal,
} from "@stll/case-law-ingestion-core/read-outcome";
// parser-output-unchanged: retry delays use the shared arithmetic owner; parsed content is unchanged.
import { backoffDelay } from "@stll/concurrency/backoff-delay";
import type { FetchWithTimeoutInit } from "@stll/fetch";
import type { DocumentFetchStage } from "@stll/legal-atlas/document-fetch-diagnostics";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { Temporal } from "@stll/time";

import { PublisherPageError } from "./publisher-page";
import {
  ADAPTER_PUBLISHER_GATES,
  deferPublisherGate,
  type PublisherGateId,
  publisherRunControls,
  reservePublisherGateSlot,
} from "./publisher-policy";
import { limitPublisherResponse } from "./publisher-response-limit";
import { publisherTarget } from "./publisher-target";
import { getIngestionUserAgent, isTimeoutError } from "./utils";

const MAX_DATE_EPOCH_MS = 8_640_000_000_000_000;

/**
 * Which answers end the cycle instead of returning the response: none, only
 * the publisher's rate-limit refusal (rule 19a), or every refusal (a session
 * workflow, where a 401/403/429 on any request means the source refuses the
 * crawl).
 */
export type PublisherFetchInit = FetchWithTimeoutInit & {
  /** Whose publisher budget this request spends. */
  adapterKey: AdapterKey;
  fetchStage: DocumentFetchStage;
  /** A supplementary publisher, distinct from the decision listing's host. */
  publisherGate?: PublisherGateId | undefined;
  expectedContentType?: "pdf" | undefined;
  retryPolicy?: "publisher-backoff";
  /** Existing workflows receive refusals; session adapters can stop explicitly. */
  refusalMode?: PublisherRefusalMode | undefined;
  /** Publisher-defined redirect target; use manual redirects to inspect it. */
  isRateLimitRedirect?: (response: Response) => boolean;
};

/**
 * A case-law publisher request, with optional retries behind the shared gate.
 *
 * The slot is reserved before the request, not after it: a reservation that
 * followed the call would pace the loop while letting the burst through.
 */
export const fetchPublisher = async (
  url: string | URL,
  { retryPolicy, ...init }: PublisherFetchInit,
): Promise<Response> => {
  const response =
    retryPolicy === "publisher-backoff"
      ? await retryPublisherRequest(url, init)
      : await fetchPublisherRequest(url, init);
  const refusal = publisherTransportRefusalOf(response, init);
  if (refusal !== undefined) {
    // parser-output-unchanged: ignore body cancel errors on refused responses so the HTTP refusal status still surfaces; served responses and parsed decisions are unchanged.
    (
      await Result.tryPromise({
        try: async () => await response.body?.cancel(),
        catch: (cause: unknown) => cause,
      })
    ).unwrapOr(undefined);
    throw refusal;
  }
  return limitPublisherResponse(response);
};

export { PublisherRateLimitRefusalError, relayPublisherRateLimitRefusal };

const PUBLISHER_MAX_ATTEMPTS = 6;
const PUBLISHER_BASE_DELAY_MS = 2000;
const PUBLISHER_MAX_DELAY_MS = 300_000;
const RETRY_AFTER_MAX_MS = 900_000;
const PUBLISHER_RETRY_STATUSES = new Set([408, 502, 503, 504]);

type PublisherRetryDelayOptions = {
  attempt: number;
  retryAfter: string | null;
  now: number;
  random: number;
  retryAfterMaxMs?: number;
};

/** Parse the protocol value before a publisher policy applies its own bounds. */
export const parsePublisherRetryAfter = (
  retryAfter: string | null,
  now: number,
): number | null => {
  if (retryAfter === null) {
    return null;
  }
  const value = retryAfter.trim();
  // The platform date parser accepts bare numbers and non-HTTP dates; reject those rather
  // than interpreting malformed delta-seconds as a calendar date.
  let parsed = Number.NaN;
  if (/^\d+$/u.test(value)) {
    parsed = Number(value) * 1000;
  } else if (
    /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/u.test(
      value,
    )
  ) {
    // HTTP-date is a legacy protocol grammar rather than Temporal's ISO grammar.
    parsed = new Date(value).getTime() - now;
  }
  return Number.isNaN(parsed) ? null : parsed;
};

/** Full jitter, with the publisher's bounded Retry-After as a minimum. */
export const publisherRetryDelay = ({
  attempt,
  retryAfter,
  now,
  random,
  retryAfterMaxMs = RETRY_AFTER_MAX_MS,
}: PublisherRetryDelayOptions): number => {
  const jitter = backoffDelay(attempt, {
    baseMs: PUBLISHER_BASE_DELAY_MS,
    maxMs: PUBLISHER_MAX_DELAY_MS,
    jitter: { type: "full", random },
  });
  const parsed = parsePublisherRetryAfter(retryAfter, now);
  if (parsed === null) {
    return jitter;
  }
  return Math.max(jitter, Math.min(Math.max(0, parsed), retryAfterMaxMs));
};

/** Park a publisher after a checked page or typed transport refuses a read. */
const deferPublisherReadRefusal = async (
  gateId: PublisherGateId,
  refusal: PublisherPageError | ReadRefusal,
  signal?: AbortSignal,
): Promise<number> => {
  const controls = publisherRunControls(gateId);
  if (!(
    isLiveReadRefusal(refusal) ||
    (refusal instanceof PublisherPageError &&
      refusal.classification === "refusal")
  )) {
    return panic("Publisher cooldown requires a checked refusal");
  }
  const retryAfter =
    refusal instanceof PublisherPageError
      ? (refusal.retryAfter ?? null)
      : refusal.cause.retryAfter;
  const now = Temporal.Now.instant().epochMilliseconds;
  const delay = Math.ceil(
    publisherRetryDelay({
      attempt: 0,
      retryAfter,
      now,
      random: Math.random(),
      retryAfterMaxMs: MAX_DATE_EPOCH_MS - now,
    }),
  );
  controls?.onRefusal?.(now + delay);
  return await deferPublisherGate(gateId, delay, signal);
};

/** Turn a checked refusal into the cycle stop after recording its cooldown. */
export const parkPublisherReadRefusal = async (
  gateId: PublisherGateId,
  refusal: PublisherPageError | ReadRefusal,
  context: { adapterKey: AdapterKey; cursor: string | null },
  signal?: AbortSignal,
): Promise<AdapterFetchError> => {
  const cooldownUntilEpochMs = await deferPublisherReadRefusal(
    gateId,
    refusal,
    signal,
  );
  return refusal instanceof PublisherPageError
    ? refusal
    : publisherRateLimitRefusal({
        ...context,
        publisherKey: gateId,
        status: refusal.status,
        retryAfter: refusal.cause.retryAfter,
        cooldownUntilEpochMs,
      });
};

const fetchPublisherRequest = async (
  url: string | URL,
  init: PublisherFetchInit,
): Promise<Response> => {
  const {
    adapterKey,
    publisherGate,
    refusalMode: _refusalMode,
    fetchStage,
    expectedContentType,
    isRateLimitRedirect: _isRateLimitRedirect,
    ...requestInit
  } = init;
  const gateId = publisherGate ?? ADAPTER_PUBLISHER_GATES[adapterKey];
  const controls = publisherRunControls(gateId);
  const request = async (
    target: string | URL,
    requestOptions: FetchWithTimeoutInit,
  ) => {
    // Each request, including a redirect or backoff attempt, is observed.
    const sendRequest = async () =>
      await withPublisherReadIo(
        async (io) =>
          // oxlint-disable-next-line require-safe-outbound-target/require-safe-outbound-target -- canonical publisher boundary; callers validate the target
          await io.fetchStream(target, requestOptions),
      );
    if (fetchStage === "listing") {
      return await sendRequest();
    }
    return await observePublisherDocumentFetch({
      source: adapterKey,
      fetch: sendRequest,
      expectedContentType,
    });
  };
  if (controls === undefined) {
    await reservePublisherGateSlot(gateId, requestInit.signal);
    return await request(url, requestInit);
  }
  const fetchTarget = async (
    requestedTarget: string,
    redirects: number,
  ): Promise<Result<Response, unknown>> =>
    await Result.gen(async function* () {
      yield* Result.await(controls.check());
      const target = yield* publisherTarget(adapterKey, requestedTarget);
      yield* Result.await(controls.chargeRequest());
      yield* Result.await(
        Result.tryPromise({
          try: async () =>
            await reservePublisherGateSlot(gateId, requestInit.signal),
          catch: (error) => error,
        }),
      );
      yield* controls.checkBeforeSend();
      const fetched = await Result.tryPromise({
        try: async () =>
          await request(target, { ...requestInit, redirect: "manual" }),
        catch: (error) => error,
      });
      if (fetched.isErr()) {
        controls.onFailure?.(fetched.error);
        return fetched;
      }
      const response = fetched.value;
      const refused =
        response.status === 401 ||
        response.status === 403 ||
        response.status === 429 ||
        _isRateLimitRedirect?.(response) === true;
      if (controls.observeResponse !== undefined) {
        const observed = await controls.observeResponse({
          status: response.status,
          retryAfter: response.headers.get("Retry-After"),
          fetchStage,
          refused,
        });
        if (observed.isErr()) {
          (
            await Result.tryPromise(async () => await response.body?.cancel())
          ).unwrapOr(undefined);
          return Result.err(observed.error);
        }
      }
      if (refused) {
        const retryAfter = response.headers.get("Retry-After");
        const refusalNow = Temporal.Now.instant().epochMilliseconds;
        const delay = Math.ceil(
          publisherRetryDelay({
            attempt: 0,
            retryAfter,
            now: refusalNow,
            random: Math.random(),
            retryAfterMaxMs: MAX_DATE_EPOCH_MS - refusalNow,
          }),
        );
        controls.onRefusal?.(refusalNow + delay);
        yield* Result.await(
          Result.tryPromise({
            try: async () => await response.body?.cancel(),
            catch: (error) => error,
          }),
        );
        const cooldownUntilEpochMs = yield* Result.await(
          Result.tryPromise({
            try: async () =>
              await deferPublisherGate(
                gateId,
                Math.min(delay, RETRY_AFTER_MAX_MS),
                requestInit.signal,
              ),
            catch: (error) => error,
          }),
        );
        return Result.err(
          publisherRateLimitRefusal({
            publisherKey: gateId,
            status: response.status,
            retryAfter,
            cooldownUntilEpochMs,
            adapterKey,
            cursor: null,
          }),
        );
      }
      if (response.status >= 500 || response.status === 408) {
        controls.onFailure?.(
          new AdapterFetchError({
            message: "Publisher completion request failed",
            adapterKey,
            cursor: null,
            httpStatus: response.status,
          }),
        );
      }
      if (![301, 302, 303, 307, 308].includes(response.status)) {
        return Result.ok(controls.limitResponse?.(response) ?? response);
      }
      const location = response.headers.get("location");
      yield* Result.await(
        Result.tryPromise({
          try: async () => await response.body?.cancel(),
          catch: (error) => error,
        }),
      );
      if (location === null || redirects === 5) {
        return Result.err(
          new AdapterFetchError({
            message:
              "Publisher redirect cannot be followed within the request budget",
            adapterKey,
            cursor: null,
          }),
        );
      }
      if (requestInit.method !== undefined && requestInit.method !== "GET") {
        return Result.err(
          new AdapterFetchError({
            message: "Publisher redirected a non-GET completion request",
            adapterKey,
            cursor: null,
          }),
        );
      }
      const redirected = yield* Result.try({
        try: () => {
          const next = new URL(location, target);
          // Cellar's HTTPS manifestation response can name its item with
          // an HTTP URI. Keep that item lookup on HTTPS and subject to the
          // same outbound target validation as every other redirect.
          if (
            adapterKey === ADAPTER_KEYS.EU_ECJ &&
            new URL(target).origin === "https://publications.europa.eu" &&
            next.origin === "http://publications.europa.eu" &&
            next.pathname.startsWith("/resource/cellar/")
          ) {
            next.protocol = "https:";
          }
          return next.href;
        },
        catch: (error) => error,
      });
      return Result.ok(
        yield* Result.await(fetchTarget(redirected, redirects + 1)),
      );
    });
  const result = await fetchTarget(String(url), 0);
  return result.isOk() ? result.value : controls.raiseFailure(result.error);
};

type FetchWithRetryOptions = {
  /**
   * Whose publisher budget every attempt spends. Required: the gate is
   * reserved per attempt, and an attempt that named no publisher would be a
   * request the budget never saw.
   */
  adapterKey: AdapterKey;
  refusalMode?: PublisherRefusalMode | undefined;
  fetchStage: DocumentFetchStage;
  /** Maximum retry attempts (default: 2). */
  maxRetries?: number;
  /** Per-request timeout in ms (default: ADAPTER_TIMEOUT.REQUEST). */
  timeoutMs?: number;
  /** Base delay for exponential backoff in ms (default: 1000). */
  baseDelayMs?: number;
  /** Maximum backoff delay in ms (default: 30000). */
  maxDelayMs?: number;
  /**
   * Parent signal (cycle/page abort). When this fires, retries
   * stop immediately and the abort error propagates.
   */
  signal?: AbortSignal | undefined;
};

/**
 * Whether a response status warrants a retry.
 *
 * A 5xx is the publisher failing to answer; a 429 is the publisher answering
 * that the budget is spent. Retrying the refusal spends the budget the halt
 * protects, so the caller receives the refusal after exactly one request.
 */
const isRetryableStatus = (status: number): boolean => status >= 500;

/**
 * Fetch with exponential backoff retry.
 *
 * Retries on:
 * - Timeout errors (AbortSignal.timeout)
 * - HTTP 5xx (server errors)
 *
 * Does NOT retry on:
 * - Parent signal abort (cycle/page timeout)
 * - HTTP 4xx, the publisher's rate-limit refusal included (rule 19a)
 * - Network errors (DNS, connection refused)
 *
 * Returns HTTP refusals by default. Session workflows may opt into a typed
 * stop on 401/403/429; that choice does not affect existing adapters.
 * Returns the response even for retryable statuses after
 * exhausting retries, so the caller can decide what to do
 * (skip page, treat as miss, etc.).
 *
 * `init` takes Bun's fetch options too, for a publisher that answers only one
 * HTTP version.
 */
export const fetchWithRetry = async (
  url: string,
  init: Omit<BunFetchRequestInit, "timeout"> | undefined,
  opts: FetchWithRetryOptions,
): Promise<Response> => {
  const {
    maxRetries = 2,
    timeoutMs = ADAPTER_TIMEOUT.REQUEST,
    baseDelayMs = 1000,
    maxDelayMs = 30_000,
    signal,
    adapterKey,
    refusalMode,
    fetchStage,
  } = opts;

  const headers = new Headers(init?.headers);
  if (!headers.has("User-Agent")) {
    headers.set("User-Agent", getIngestionUserAgent());
  }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    try {
      const response = await fetchPublisher(url, {
        ...init,
        adapterKey,
        refusalMode,
        fetchStage,
        headers,
        timeoutMs,
        signal,
      });

      if (
        publisherRunControls(ADAPTER_PUBLISHER_GATES[adapterKey])?.retry ===
          "durable" ||
        !isRetryableStatus(response.status) ||
        attempt >= maxRetries
      ) {
        return response;
      }

      // Settle the discarded body before the next attempt.
      await response.body?.cancel();
      const delay = backoffDelay(attempt, {
        baseMs: baseDelayMs,
        maxMs: maxDelayMs,
        jitter: {
          type: "additive",
          random: Math.random(),
          rangeMs: baseDelayMs,
        },
      });
      getIngestionDiagnosticsSink().warn("case_law.ingestion.fetch_retry", {
        adapterKey,
        url,
        httpStatus: response.status,
        attempt: attempt + 1,
        maxRetries,
        delayMs: Math.round(delay),
      });
      await Bun.sleep(delay);
    } catch (error) {
      // Parent signal aborted: propagate immediately
      if (signal?.aborted) {
        throw error;
      }

      // Per-request timeout: retry with backoff
      if (
        publisherRunControls(ADAPTER_PUBLISHER_GATES[adapterKey]) ===
          undefined &&
        isTimeoutError(error) &&
        attempt < maxRetries
      ) {
        const delay = backoffDelay(attempt, {
          baseMs: baseDelayMs,
          maxMs: maxDelayMs,
          jitter: {
            type: "additive",
            random: Math.random(),
            rangeMs: baseDelayMs,
          },
        });
        getIngestionDiagnosticsSink().warn(
          "case_law.ingestion.fetch_timeout_retry",
          {
            adapterKey,
            url,
            attempt: attempt + 1,
            maxRetries,
            delayMs: Math.round(delay),
          },
        );
        await Bun.sleep(delay);
        continue;
      }

      throw error;
    }
  }

  // Unreachable: the loop always returns or throws
  return panic("fetchWithRetry: unreachable");
};

const isPublisherTimeout = (cause: unknown): boolean =>
  isTimeoutError(cause) ||
  (cause instanceof Error &&
    "code" in cause &&
    (cause.code === "ETIMEDOUT" || cause.code === "ESOCKETTIMEDOUT"));

type PublisherRetryDependencies = {
  request: (url: string | URL, init: PublisherFetchInit) => Promise<Response>;
  defer: (durationMs: number, signal?: AbortSignal) => Promise<number>;
  sleep: (durationMs: number, signal?: AbortSignal) => Promise<void>;
  now: () => number;
  random: () => number;
};

const rejectStoppedPublisherAuthentication = async (
  response: Response,
  init: PublisherFetchInit,
) => {
  if (init.refusalMode !== "stop-refusal") {
    return;
  }
  if (response.status !== 401 && response.status !== 403) {
    return;
  }
  const refusal = publisherTransportRefusalOf(response, init);
  if (refusal === undefined) {
    return;
  }
  await response.body?.cancel();
  throw refusal;
};

/** Opt-in retry policy; existing publishers retain their request semantics. */
export const retryPublisherRequest = async (
  url: string | URL,
  init: PublisherFetchInit,
  dependencies?: PublisherRetryDependencies,
): Promise<Response> => {
  const gateId = init.publisherGate ?? ADAPTER_PUBLISHER_GATES[init.adapterKey];
  const controls = publisherRunControls(gateId);
  const runtime = dependencies ?? {
    request: fetchPublisherRequest,
    defer: async (durationMs: number, signal?: AbortSignal) =>
      await deferPublisherGate(gateId, durationMs, signal),
    sleep: abortableSleep,
    now: () => Temporal.Now.instant().epochMilliseconds,
    random: Math.random,
  };
  const { retryPolicy: _retryPolicy, ...requestInit } = init;
  for (let attempt = 0; attempt < PUBLISHER_MAX_ATTEMPTS; attempt++) {
    init.signal?.throwIfAborted();
    const fetched = await Result.tryPromise({
      try: async () => await runtime.request(url, requestInit),
      catch: (cause) =>
        cause instanceof AdapterFetchError
          ? cause
          : new AdapterFetchError({
              message: "Publisher request failed",
              adapterKey: init.adapterKey,
              cursor: null,
              cause,
            }),
    });
    init.signal?.throwIfAborted();
    if (Result.isOk(fetched)) {
      await rejectStoppedPublisherAuthentication(fetched.value, init);
    }
    if (Result.isError(fetched) && !isPublisherTimeout(fetched.error.cause)) {
      throw fetched.error;
    }
    if (
      Result.isOk(fetched) &&
      (fetched.value.status === 429 ||
        (controls !== undefined &&
          (fetched.value.status === 401 || fetched.value.status === 403)) ||
        init.isRateLimitRedirect?.(fetched.value))
    ) {
      const retryAfter = fetched.value.headers.get("Retry-After");
      const delay = Math.ceil(
        publisherRetryDelay({
          attempt,
          retryAfter,
          now: runtime.now(),
          random: runtime.random(),
          ...(controls === undefined
            ? {}
            : { retryAfterMaxMs: MAX_DATE_EPOCH_MS - runtime.now() }),
        }),
      );
      controls?.onRefusal?.(runtime.now() + delay);
      await fetched.value.body?.cancel();
      const cooldownUntilEpochMs = await runtime.defer(
        Math.min(delay, RETRY_AFTER_MAX_MS),
        init.signal,
      );
      throw publisherRateLimitRefusal({
        cursor: null,
        publisherKey: gateId,
        status: fetched.value.status,
        retryAfter,
        cooldownUntilEpochMs,
        adapterKey: init.adapterKey,
      });
    }
    if (
      Result.isOk(fetched) &&
      !PUBLISHER_RETRY_STATUSES.has(fetched.value.status)
    ) {
      return fetched.value;
    }
    if (
      publisherRunControls(gateId)?.retry === "durable" ||
      attempt === PUBLISHER_MAX_ATTEMPTS - 1
    ) {
      if (Result.isError(fetched)) {
        throw fetched.error;
      }
      await fetched.value.body?.cancel();
      throw publisherRequestStatusError(fetched.value, {
        message: `Publisher retry budget exhausted: ${fetched.value.status}`,
        adapterKey: init.adapterKey,
        cursor: null,
      });
    }
    const delay = Math.ceil(
      publisherRetryDelay({
        attempt,
        retryAfter: Result.isOk(fetched)
          ? fetched.value.headers.get("Retry-After")
          : null,
        now: runtime.now(),
        random: runtime.random(),
      }),
    );
    // Publish the cooldown before sleeping. The Redis gate checks it before
    // every ECJ request, including slots reserved before this backoff began.
    if (Result.isOk(fetched)) {
      await fetched.value.body?.cancel();
    }
    await runtime.defer(delay, init.signal);
    await runtime.sleep(delay, init.signal);
  }
  return panic("retryPublisherRequest: unreachable");
};

/**
 * Rejects with `error` when it ends the ingestion cycle rather than describing
 * one read: the caller's cancellation, or a source-level publisher refusal
 * stop (an opted-in `stop-refusal`, or the gate's rate-limit refusal). The
 * typed read owner (`publisher-read.ts`) keeps the publisher's rejection
 * contract for these through this boundary.
 */
export const rethrowCycleStop = (
  error: unknown,
  signal: AbortSignal | undefined,
): void => {
  if (
    signal?.aborted === true ||
    (error instanceof AdapterFetchError &&
      error.stopKind === INGESTION_STOP_KIND.PUBLISHER_REFUSAL &&
      (!(error instanceof PublisherPageError) ||
        error.refusalScope === "source"))
  ) {
    throw error;
  }
};
