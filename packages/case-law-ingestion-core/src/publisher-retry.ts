// parser-output-unchanged: Forward document POST identity to the refusal counter.
// parser-output-unchanged: Queued requests stop after a source refusal. Accepted response bytes are unchanged.
// parser-output-unchanged: a process without a registered gate stops before the request; an answer is read as before.
// parser-output-unchanged: Per-hop publisher redirect target validation in the no-controls transport branch leaves accepted response bodies unchanged.
// parser-output-unchanged: Run controls receive the typed refusal in place of its deadline; accepted response bodies are untouched.
// parser-output-unchanged: The dispatch fence and failure relay affect when a request can run and leave accepted response bodies untouched.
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
// parser-output-unchanged: request outcomes feed the gate's adaptive pacing; the response each send returns is unchanged.
/**
 * The only way a case-law adapter reaches its publisher.
 *
 * {@link fetchPublisher} gates each request and accepts an opt-in publisher
 * backoff policy; {@link fetchWithRetry} retains the legacy retry policy.
 * Both reserve the publisher's slot
 * first, so an adapter cannot spend a request the budget in
 * `publisher-policy.ts` never saw, and neither can forget to.
 */

// parser-output-unchanged: retry delays use the shared arithmetic owner; parsed content is unchanged.
// parser-output-unchanged: an exclusive gate holds its connection until a body is read; the bytes a caller receives are unchanged.
import { backoffDelay } from "@stll/concurrency/backoff-delay";
import type { FetchWithTimeoutInit } from "@stll/fetch";
import type { DocumentFetchStage } from "@stll/legal-atlas/document-fetch-diagnostics";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { Temporal } from "@stll/time";

import { AdapterFetchError } from "./adapter-fetch-error";
import { ADAPTER_TIMEOUT } from "./case-law-consts";
import { observePublisherDocumentFetch } from "./document-stage-observation";
import { ADAPTER_KEYS, type AdapterKey } from "./ingestion-constants";
import { getIngestionDiagnosticsSink } from "./ingestion-diagnostics-sink";
import { getIngestionUserAgent } from "./ingestion-user-agent-hook";
import { withPublisherReadIo } from "./public-read-io-hook";
import {
  type ExclusivePublisherGateId,
  isExclusivePublisherGate,
} from "./publisher-gates";
import {
  checkDocumentResponse,
  checkPublisherResponse,
  isPublisherReadActive,
  isReplayedDocumentRefusal,
  publisherGateClosedPageError,
  PublisherPageError,
  publisherReadRefusal,
} from "./publisher-page";
import {
  ADAPTER_PUBLISHER_GATES,
  deferPublisherGate,
  observePublisherGate,
  PUBLISHER_GATES,
  type PublisherGateId,
  publisherGatePaceLimit,
  publisherRunControls,
  reservePublisherGateSlot,
  withPublisherConnection,
} from "./publisher-policy";
import {
  abortableSleep,
  EXCLUSIVE_REQUEST_DEADLINE_MS,
  getPublisherRequestGate,
  PublisherGateClosedError,
  type PublisherPaceStep,
} from "./publisher-request-gate-hook";
import {
  bufferPublisherResponse,
  limitPublisherResponse,
} from "./publisher-response-limit";
import {
  parsePublisherRetryAfter,
  publisherRefusalRetryCeiling,
  publisherRetryDelay,
  RETRY_AFTER_MAX_MS,
} from "./publisher-retry-after";
import { publisherTarget } from "./publisher-target";
import {
  publisherRateLimitRefusal,
  PublisherRateLimitRefusalError,
  type PublisherRefusalMode,
  publisherRequestStatusError,
  publisherTransportRefusalOf,
  relayPublisherRateLimitRefusal,
} from "./publisher-transport-internal";
import type { ReadRefusalScope } from "./read-outcome";

export { parkPublisherReadRefusal } from "./publisher-page";

const isTimeoutError = (error: unknown): boolean =>
  error instanceof DOMException && error.name === "TimeoutError";

const isPublisherTimeout = (cause: unknown): boolean =>
  isTimeoutError(cause) ||
  (cause instanceof Error &&
    "code" in cause &&
    (cause.code === "ETIMEDOUT" || cause.code === "ESOCKETTIMEDOUT"));

const hasExtendedPublisherHold = (gateId: PublisherGateId): boolean =>
  gateId === "cellar-eu" || gateId === "uzp-pl";

const refusalCeiling = (
  gateId: PublisherGateId,
  hasRunControl: boolean,
  retryAfter: string | null,
  now: number,
): number =>
  hasRunControl || hasExtendedPublisherHold(gateId)
    ? publisherRefusalRetryCeiling(retryAfter, now)
    : RETRY_AFTER_MAX_MS;

const refusalDelayForGate = (gateId: PublisherGateId, delay: number): number =>
  hasExtendedPublisherHold(gateId)
    ? delay
    : Math.min(delay, RETRY_AFTER_MAX_MS);

/** Whether a refusal's stored hold can outlast the one this answer asks for. */
const reportsStoredHold = (gateId: PublisherGateId): boolean =>
  hasExtendedPublisherHold(gateId) || isExclusivePublisherGate(gateId);

const effectiveRefusalDeadline = (
  gateId: PublisherGateId,
  stored: number | null,
  responseDeadline: number,
): number => (reportsStoredHold(gateId) ? stored : null) ?? responseDeadline;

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
  refusalScope?: ReadRefusalScope | undefined;
  /** Publisher-defined redirect target; use manual redirects to inspect it. */
  isRateLimitRedirect?: (response: Response) => boolean;
  /**
   * Which attempt of one logical request this send is, from 0. Only a first
   * attempt's failure paces the gate, so a request's own retries never
   * widen it; an answer on any attempt narrows it.
   */
  attempt?: number | undefined;
  /** Stops a batch's queued sends without cancelling requests already dispatched. */
  dispatchFence?:
    | {
        signal: AbortSignal;
        stopSending: () => void;
        /** A failed gate operation can end both queued and in-flight work. */
        onReservationFailure: (cause: unknown) => void;
      }
    | undefined;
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
  const stopped = publisherReadRefusal(
    init.publisherGate ?? ADAPTER_PUBLISHER_GATES[init.adapterKey],
  );
  if (stopped !== undefined) {
    return await Promise.reject(stopped);
  }
  const response =
    retryPolicy === "publisher-backoff"
      ? await retryPublisherRequest(url, init)
      : await fetchPublisherRequest(url, init);
  const refusal = publisherTransportRefusalOf(
    response,
    response.status === 429 && isPublisherReadActive(init.adapterKey)
      ? { adapterKey: init.adapterKey, refusalMode: "stop-rate-limit" }
      : init,
  );
  if (refusal !== undefined) {
    init.dispatchFence?.stopSending();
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

export {
  parsePublisherRetryAfter,
  publisherRetryDelay,
  PublisherRateLimitRefusalError,
  relayPublisherRateLimitRefusal,
};

const PUBLISHER_MAX_ATTEMPTS = 6;
const PUBLISHER_RETRY_STATUSES = new Set([408, 502, 503, 504]);

/**
 * Statuses the adaptive pacing counts as the publisher not keeping up: its
 * own or its gateway's timeout, overload, and rate-limit refusal. Any other
 * 5xx is neither evidence of load nor an answer, so it leaves the pace alone.
 */
const PUBLISHER_PACE_FAILURE_STATUSES = new Set([408, 429, 502, 503, 504]);

/** Stable name for every adaptive interval change, so dashboards can follow it. */
const PUBLISHER_PACE_EVENT = "case_law.ingestion.publisher_pace_changed";

/** An outcome the gate's pace store did not take; the request itself stands. */
const PUBLISHER_PACE_UNRECORDED_EVENT =
  "case_law.ingestion.publisher_pace_unrecorded";

/** At most one unrecorded-pace warning per gate in this window. */
const PUBLISHER_PACE_UNRECORDED_WARN_INTERVAL_MS = 10 * 60_000;

const paceUnrecordedWarnedAt = new Map<PublisherGateId, number>();

type PublisherPaceEvidence =
  | { outcome: "answer"; httpStatus: number }
  | {
      outcome: "failure";
      failure: "timeout" | "transport" | "status";
      httpStatus?: number;
    };

/** What one send tells the pacing; undefined when it says nothing. */
const publisherPaceEvidenceOf = (
  sent: Result<Response, unknown>,
  signals: readonly (AbortSignal | undefined)[],
  isRateLimitRedirect: PublisherFetchInit["isRateLimitRedirect"],
): PublisherPaceEvidence | undefined => {
  if (sent.isOk()) {
    const { status } = sent.value;
    if (
      PUBLISHER_PACE_FAILURE_STATUSES.has(status) ||
      isRateLimitRedirect?.(sent.value) === true
    ) {
      return { outcome: "failure", failure: "status", httpStatus: status };
    }
    return status >= 500
      ? undefined
      : { outcome: "answer", httpStatus: status };
  }
  // The caller's own cancellation says nothing about the publisher.
  if (signals.some((signal) => signal?.aborted === true)) {
    return undefined;
  }
  return {
    outcome: "failure",
    failure: isPublisherTimeout(sent.error) ? "timeout" : "transport",
  };
};

const paceDirectionOf = (
  step: PublisherPaceStep,
): "grow" | "floor" | "narrow" => {
  if (step.intervalMs > step.previousIntervalMs) {
    return "grow";
  }
  return step.intervalMs === step.floorMs ? "floor" : "narrow";
};

type PublisherSendOptions = {
  adapterKey: AdapterKey;
  gateId: PublisherGateId;
  target: string | URL;
  requestOptions: FetchWithTimeoutInit;
  dispatchFence: PublisherFetchInit["dispatchFence"];
};
const sendPublisherRequest = async ({
  adapterKey,
  gateId,
  target,
  requestOptions,
  dispatchFence,
}: PublisherSendOptions) =>
  await withPublisherReadIo(async (io) => {
    dispatchFence?.signal.throwIfAborted();
    const stopped = publisherReadRefusal(gateId);
    if (stopped !== undefined) {
      return await Promise.reject(stopped);
    }
    return await checkPublisherResponse(
      adapterKey,
      await io.fetchStream(target, requestOptions),
      {
        gate: gateId,
        timeoutMs: requestOptions.timeout
          ? requestOptions.timeout.ms
          : requestOptions.timeoutMs,
      },
    );
  });

/**
 * Send one request on a gate with an adaptive pace and feed its outcome to the
 * gate's pacing before the caller sees it, so the next reservation already
 * paces by it.
 */
const sendPacedPublisherRequest = async (
  gateId: PublisherGateId,
  target: string | URL,
  requestOptions: FetchWithTimeoutInit,
  {
    adapterKey,
    dispatchFence,
    isRateLimitRedirect,
    attempt,
  }: {
    adapterKey: AdapterKey;
    dispatchFence: PublisherFetchInit["dispatchFence"] | undefined;
    isRateLimitRedirect: PublisherFetchInit["isRateLimitRedirect"] | undefined;
    attempt: number | undefined;
  },
): Promise<Response> => {
  const sent = await Result.tryPromise({
    try: async () =>
      await sendPublisherRequest({
        adapterKey,
        gateId,
        target,
        requestOptions,
        dispatchFence,
      }),
    catch: (cause) => cause,
  });
  const evidence = publisherPaceEvidenceOf(
    sent,
    [requestOptions.signal ?? undefined, dispatchFence?.signal],
    isRateLimitRedirect,
  );
  // A retry's failure belongs to the request whose first attempt already
  // counted, so one failing request steps the gate at most once.
  if (
    evidence !== undefined &&
    (evidence.outcome === "answer" || (attempt ?? 0) === 0)
  ) {
    await recordPublisherPace(gateId, evidence, requestOptions.signal);
  }
  if (sent.isErr()) {
    throw sent.error;
  }
  return sent.value;
};

/**
 * The sender for one gated fetch: each send, a redirect hop included, is
 * observed. A gate with an adaptive pace sends through its pacing; a
 * fixed-interval gate sends exactly as it did before pacing existed.
 */
const publisherRequestSender =
  ({
    gateId,
    adapterKey,
    fetchStage,
    refusalMode,
    refusalScope,
    expectedContentType,
    dispatchFence,
    isRateLimitRedirect,
    attempt,
  }: {
    gateId: PublisherGateId;
    adapterKey: PublisherFetchInit["adapterKey"];
    refusalMode: PublisherFetchInit["refusalMode"];
    fetchStage: PublisherFetchInit["fetchStage"] | undefined;
    refusalScope: PublisherFetchInit["refusalScope"];
    expectedContentType: PublisherFetchInit["expectedContentType"] | undefined;
    dispatchFence: PublisherFetchInit["dispatchFence"] | undefined;
    isRateLimitRedirect: PublisherFetchInit["isRateLimitRedirect"] | undefined;
    attempt: PublisherFetchInit["attempt"] | undefined;
  }) =>
  async (target: string | URL, requestOptions: FetchWithTimeoutInit) => {
    const sendRequest =
      publisherGatePaceLimit(gateId) === undefined
        ? async () =>
            await sendPublisherRequest({
              adapterKey,
              gateId,
              target,
              requestOptions,
              dispatchFence,
            })
        : async () =>
            await sendPacedPublisherRequest(gateId, target, requestOptions, {
              adapterKey,
              dispatchFence,
              isRateLimitRedirect,
              attempt,
            });
    const read = async () =>
      fetchStage === "listing"
        ? await sendRequest()
        : await observePublisherDocumentFetch({
            source: adapterKey,
            fetch: sendRequest,
            expectedContentType,
          });
    if (fetchStage === "listing" && refusalScope !== "document") {
      return await read();
    }
    return await checkDocumentResponse(read, {
      session:
        refusalMode === "session-refusal" || refusalMode === "stop-refusal",
      gate: gateId,
      target,
      request: requestOptions,
      scope: refusalScope,
    });
  };

/**
 * A store failure while recording is not the request's failure, so the
 * request stands; the warning, at most one per gate per window, keeps a pace
 * that stopped recording visible.
 */
const warnPublisherPaceUnrecorded = (
  gateId: PublisherGateId,
  evidence: PublisherPaceEvidence,
  cause: unknown,
): void => {
  const now = Temporal.Now.instant().epochMilliseconds;
  const warnedAt = paceUnrecordedWarnedAt.get(gateId);
  if (
    warnedAt !== undefined &&
    now - warnedAt < PUBLISHER_PACE_UNRECORDED_WARN_INTERVAL_MS
  ) {
    return;
  }
  paceUnrecordedWarnedAt.set(gateId, now);
  getIngestionDiagnosticsSink().warn(PUBLISHER_PACE_UNRECORDED_EVENT, {
    gateId,
    publisher: PUBLISHER_GATES[gateId].publisher,
    outcome: evidence.outcome,
    "error.type": cause instanceof Error ? cause.name : typeof cause,
  });
};

/** Feed one send's outcome to the gate and log the interval it leaves. */
const recordPublisherPace = async (
  gateId: PublisherGateId,
  evidence: PublisherPaceEvidence,
  signal: AbortSignal | null | undefined,
): Promise<void> => {
  const observed = await Result.tryPromise({
    try: async () =>
      await observePublisherGate(gateId, evidence.outcome, signal ?? undefined),
    catch: (cause) => cause,
  });
  if (observed.isErr()) {
    warnPublisherPaceUnrecorded(gateId, evidence, observed.error);
    return;
  }
  const step = observed.value;
  if (step === null || step.intervalMs === step.previousIntervalMs) {
    return;
  }
  const direction = paceDirectionOf(step);
  const attributes = {
    gateId,
    publisher: PUBLISHER_GATES[gateId].publisher,
    direction,
    intervalMs: step.intervalMs,
    previousIntervalMs: step.previousIntervalMs,
    floorMs: step.floorMs,
    failures: step.failures,
    ...evidence,
  };
  if (direction === "grow") {
    getIngestionDiagnosticsSink().warn(PUBLISHER_PACE_EVENT, attributes);
  } else {
    getIngestionDiagnosticsSink().info(PUBLISHER_PACE_EVENT, attributes);
  }
};

const reservePublisherDispatch = async (
  reserve: (signal: AbortSignal | undefined) => Promise<void>,
  signal: AbortSignal | undefined,
  fence: PublisherFetchInit["dispatchFence"],
) => {
  // Outside the attempt: a process without a gate is not a failed reservation.
  getPublisherRequestGate();
  const result = await Result.tryPromise({
    try: async () => await reserve(signal),
    catch: (cause) => cause,
  });
  if (result.isErr() && signal?.aborted !== true) {
    fence?.onReservationFailure(result.error);
  }
  return result;
};

const resolvePublisherRedirect = (
  adapterKey: AdapterKey,
  target: string,
  location: string,
): string => {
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
};

type FetchWithoutControlsOptions = {
  adapterKey: AdapterKey;
  requestedTarget: string;
  requestInit: FetchWithTimeoutInit;
  reserve: () => Promise<Result<void, unknown>>;
  request: (url: string | URL, init: FetchWithTimeoutInit) => Promise<Response>;
  redirects: number;
};

const fetchPublisherWithoutControls = async ({
  adapterKey,
  requestedTarget,
  requestInit,
  reserve,
  request,
  redirects,
}: FetchWithoutControlsOptions): Promise<Response> => {
  let target = requestedTarget;
  if (redirects > 0) {
    const validated = publisherTarget(adapterKey, requestedTarget);
    if (validated.isErr()) {
      throw validated.error;
    }
    target = validated.value;
  }
  const reservation = await reserve();
  if (reservation.isErr()) {
    throw reservation.error;
  }
  const wireRedirect = requestInit.redirect === "error" ? "error" : "manual";
  const response = await request(target, {
    ...requestInit,
    redirect: wireRedirect,
  });
  if (
    requestInit.redirect === "manual" ||
    requestInit.redirect === "error" ||
    ![301, 302, 303, 307, 308].includes(response.status)
  ) {
    return response;
  }
  const location = response.headers.get("location");
  await response.body?.cancel();
  if (location === null || redirects === 5) {
    throw new AdapterFetchError({
      message:
        "Publisher redirect cannot be followed within the request budget",
      adapterKey,
      cursor: null,
    });
  }
  if (
    requestInit.method !== undefined &&
    requestInit.method !== "GET" &&
    requestInit.method !== "HEAD"
  ) {
    throw new AdapterFetchError({
      message: "Publisher redirected a non-GET publisher request",
      adapterKey,
      cursor: null,
    });
  }
  const redirected = resolvePublisherRedirect(adapterKey, target, location);
  return await fetchPublisherWithoutControls({
    adapterKey,
    requestedTarget: redirected,
    requestInit,
    reserve,
    request,
    redirects: redirects + 1,
  });
};

/** Answers that mean the publisher refuses the client, not one document. */
const EXCLUSIVE_REFUSAL_STATUSES = new Set([401, 403, 429, 451]);

type ExclusiveFetchOptions = Omit<
  FetchWithoutControlsOptions,
  "reserve" | "redirects"
> & {
  gateId: ExclusivePublisherGateId;
  signal: AbortSignal | undefined;
  dispatchFence: PublisherFetchInit["dispatchFence"];
};

/**
 * Send on the publisher's one connection. The body is read before the
 * connection is released, so no second request starts while bytes of this
 * one still arrive, and a refusal pauses every source of the publisher
 * before the next caller can take the connection.
 */
const fetchOnPublisherConnection = async ({
  gateId,
  signal,
  dispatchFence,
  request,
  ...options
}: ExclusiveFetchOptions): Promise<Response> => {
  // Outside the attempt: a process without a gate is not a failed request.
  getPublisherRequestGate();
  const sent = await Result.tryPromise({
    try: async () =>
      await withPublisherConnection(
        gateId,
        signal,
        async (connection) =>
          await fetchPublisherWithoutControls({
            ...options,
            redirects: 0,
            reserve: async () =>
              await reservePublisherDispatch(
                connection.reserve,
                signal,
                dispatchFence,
              ),
            request: async (target, requestInit) => {
              const deadline = AbortSignal.timeout(
                EXCLUSIVE_REQUEST_DEADLINE_MS,
              );
              const response = await request(target, {
                ...requestInit,
                signal:
                  requestInit.signal === undefined
                    ? deadline
                    : AbortSignal.any([requestInit.signal, deadline]),
              });
              if (isReplayedDocumentRefusal(response)) {
                return response;
              }
              if (EXCLUSIVE_REFUSAL_STATUSES.has(response.status)) {
                const { refusalPauseMs } =
                  PUBLISHER_GATES[gateId].exclusiveAccess;
                await connection.pause(
                  Math.max(
                    refusalPauseMs,
                    parsePublisherRetryAfter(
                      response.headers.get("Retry-After"),
                      Temporal.Now.instant().epochMilliseconds,
                    ) ?? 0,
                  ),
                );
              }
              return await bufferPublisherResponse(response);
            },
          }),
      ),
    catch: (cause) =>
      cause instanceof PublisherGateClosedError
        ? publisherGateClosedPageError(options.adapterKey, cause)
        : cause,
  });
  if (sent.isErr()) {
    throw sent.error;
  }
  return sent.value;
};

const fetchPublisherRequest = async (
  url: string | URL,
  init: PublisherFetchInit,
): Promise<Response> => {
  const {
    adapterKey,
    publisherGate,
    refusalMode,
    refusalScope,
    fetchStage,
    expectedContentType,
    isRateLimitRedirect: isLimited,
    dispatchFence,
    attempt,
    ...requestInit
  } = init;
  const gateSignal =
    dispatchFence === undefined || requestInit.signal === undefined
      ? (dispatchFence?.signal ?? requestInit.signal)
      : AbortSignal.any([requestInit.signal, dispatchFence.signal]);
  const gateId = publisherGate ?? ADAPTER_PUBLISHER_GATES[adapterKey];
  const request = publisherRequestSender({
    refusalMode,
    gateId,
    adapterKey,
    fetchStage,
    refusalScope,
    expectedContentType,
    dispatchFence,
    isRateLimitRedirect: isLimited,
    attempt,
  });
  if (isExclusivePublisherGate(gateId)) {
    return await fetchOnPublisherConnection({
      gateId,
      signal: gateSignal ?? undefined,
      dispatchFence,
      adapterKey,
      requestedTarget: String(url),
      requestInit,
      request,
    });
  }
  const controls = publisherRunControls(gateId);
  const reserve = async () =>
    await reservePublisherDispatch(
      async (signal) => await reservePublisherGateSlot(gateId, signal),
      gateSignal,
      dispatchFence,
    );
  if (controls === undefined) {
    return await fetchPublisherWithoutControls({
      adapterKey,
      requestedTarget: String(url),
      requestInit,
      reserve,
      request,
      redirects: 0,
    });
  }
  const fetchTarget = async (
    requestedTarget: string,
    redirects: number,
  ): Promise<Result<Response, unknown>> =>
    await Result.gen(async function* () {
      yield* Result.await(controls.check());
      const target = yield* publisherTarget(adapterKey, requestedTarget);
      yield* Result.await(controls.chargeRequest());
      yield* Result.await(reserve());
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
      if (isReplayedDocumentRefusal(response)) {
        return fetched;
      }
      const refused = isPublisherRetryRefusal(response, true, isLimited);
      if (refused) {
        dispatchFence?.stopSending();
      }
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
            retryAfterMaxMs: publisherRefusalRetryCeiling(
              retryAfter,
              refusalNow,
            ),
          }),
        );
        const refusal = (cooldownUntilEpochMs: number) =>
          publisherRateLimitRefusal({
            publisherKey: gateId,
            status: response.status,
            retryAfter,
            cooldownUntilEpochMs,
            adapterKey,
            cursor: null,
          });
        controls.onRefusal?.(refusal(refusalNow + delay));
        yield* Result.await(
          Result.tryPromise({
            try: async () => await response.body?.cancel(),
            catch: (error) => error,
          }),
        );
        const stored = yield* Result.await(
          Result.tryPromise({
            try: async () =>
              await deferPublisherGate(
                gateId,
                refusalDelayForGate(gateId, delay),
                requestInit.signal,
              ),
            catch: (error) => error,
          }),
        );
        return Result.err(
          refusal(effectiveRefusalDeadline(gateId, stored, refusalNow + delay)),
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
        try: () => resolvePublisherRedirect(adapterKey, target, location),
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
        attempt,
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

type PublisherRetryDependencies = {
  request: (url: string | URL, init: PublisherFetchInit) => Promise<Response>;
  defer: (durationMs: number, signal?: AbortSignal) => Promise<number | null>;
  sleep: (durationMs: number, signal?: AbortSignal) => Promise<void>;
  now: () => number;
  random: () => number;
};

const rejectStoppedPublisherAuthentication = async (
  response: Response,
  init: PublisherFetchInit,
) => {
  if (
    init.refusalMode !== "session-refusal" &&
    !(
      init.refusalMode === "stop-refusal" &&
      (response.status === 401 || response.status === 403)
    )
  ) {
    return;
  }
  const refusal = publisherTransportRefusalOf(response, init);
  if (refusal === undefined) {
    return;
  }
  init.dispatchFence?.stopSending();
  await response.body?.cancel();
  throw refusal;
};

const isPublisherRetryRefusal = (
  response: Response,
  controlled: boolean,
  isRateLimitRedirect: PublisherFetchInit["isRateLimitRedirect"],
): boolean =>
  response.status === 429 ||
  (controlled && (response.status === 401 || response.status === 403)) ||
  isRateLimitRedirect?.(response) === true;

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
    init.dispatchFence?.signal.throwIfAborted();
    const fetched = await Result.tryPromise({
      try: async () => await runtime.request(url, { ...requestInit, attempt }),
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
      if (isReplayedDocumentRefusal(fetched.value)) {
        return fetched.value;
      }
      await rejectStoppedPublisherAuthentication(fetched.value, init);
    }
    if (Result.isError(fetched) && !isPublisherTimeout(fetched.error.cause)) {
      throw fetched.error;
    }
    if (
      Result.isOk(fetched) &&
      isPublisherRetryRefusal(
        fetched.value,
        controls !== undefined,
        init.isRateLimitRedirect,
      )
    ) {
      init.dispatchFence?.stopSending();
      const retryAfter = fetched.value.headers.get("Retry-After");
      const delay = Math.ceil(
        publisherRetryDelay({
          attempt,
          retryAfter,
          now: runtime.now(),
          random: runtime.random(),
          retryAfterMaxMs: refusalCeiling(
            gateId,
            controls !== undefined,
            retryAfter,
            runtime.now(),
          ),
        }),
      );
      const { status } = fetched.value;
      const refusal = (cooldownUntilEpochMs: number) =>
        publisherRateLimitRefusal({
          cursor: null,
          publisherKey: gateId,
          status,
          retryAfter,
          cooldownUntilEpochMs,
          adapterKey: init.adapterKey,
        });
      controls?.onRefusal?.(refusal(runtime.now() + delay));
      await fetched.value.body?.cancel();
      const responseDeadline = runtime.now() + delay;
      const stored = await runtime.defer(
        refusalDelayForGate(gateId, delay),
        init.signal,
      );
      throw refusal(effectiveRefusalDeadline(gateId, stored, responseDeadline));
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

/** Project a classified page into an entry point whose failures reject. */
export const requireCheckedPublisherPage = <TValue>(
  checked: Result<TValue, AdapterFetchError>,
): TValue => {
  if (checked.isErr()) {
    throw checked.error;
  }
  return checked.value;
};
