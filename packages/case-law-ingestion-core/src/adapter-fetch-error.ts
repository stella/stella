// parser-output-unchanged: Read errors derive their existing stop kinds from transport evidence.
// parser-output-unchanged: AdapterFetchError extracted unchanged into @stll/case-law-ingestion-core; stop kinds and parsed records are identical.
import { panic, Result, TaggedError } from "better-result";

import { TimeoutError } from "@stll/concurrency/with-timeout";
import {
  declareFailureClass,
  type FailureReason,
  FetchBoundaryError,
} from "@stll/errors";
import { isConnectionFailure } from "@stll/fetch";
import {
  INGESTION_STOP_KIND,
  type IngestionStopKind,
} from "@stll/legal-atlas/ingestion-cycle";

import type { AdapterKey } from "./ingestion-constants";
import { OWNER_STOP_KIND } from "./owned-adapter-failure";
import type { PublisherGateId } from "./publisher-gates";
import { isLiveReadRefusal } from "./read-outcome";

type AdapterFetchErrorOptions = {
  message: string;
  adapterKey: string;
  cursor: string | null;
  httpStatus?: number;
  retryAfter?: string;
  cause?: unknown;
};

type OwnedAdapterFetchErrorOptions = AdapterFetchErrorOptions & {
  [OWNER_STOP_KIND]?: IngestionStopKind;
};

const ownedStopKinds = new WeakMap<object, IngestionStopKind>();

type IngestionFailure =
  | { type: "classified"; stopKind: IngestionStopKind }
  | { type: "publisher-response"; httpStatus: number }
  | { type: "connection" }
  | { type: "deadline" }
  | { type: "adapter" }
  | { type: "internal" };

const ingestionFailureStopKind = (
  failure: IngestionFailure,
): IngestionStopKind => {
  switch (failure.type) {
    case "classified":
      return failure.stopKind;
    case "publisher-response": {
      const { httpStatus } = failure;
      // A successful HTTP response rejected at the fetch boundary supplied no data.
      if (httpStatus >= 500 || httpStatus === 408 || httpStatus < 300) {
        return INGESTION_STOP_KIND.SOURCE_UNREACHABLE;
      }
      if (httpStatus === 401 || httpStatus === 403 || httpStatus === 429) {
        return INGESTION_STOP_KIND.PUBLISHER_REFUSAL;
      }
      return INGESTION_STOP_KIND.ADAPTER_ERROR;
    }
    case "connection":
      return INGESTION_STOP_KIND.SOURCE_UNREACHABLE;
    case "deadline":
      return INGESTION_STOP_KIND.DEADLINE;
    case "adapter":
      return INGESTION_STOP_KIND.ADAPTER_ERROR;
    case "internal":
      return INGESTION_STOP_KIND.INTERNAL_ERROR;
    default:
      failure satisfies never;
      return panic("Unhandled ingestion failure kind");
  }
};

const INGESTION_FAILURE_REASON = {
  source_unreachable: "upstream_unavailable",
  publisher_refusal: "publisher_refused",
  adapter_error: "tagged_failure",
  deadline: "timeout_unbounded",
  internal_error: "tagged_failure",
} as const satisfies Record<IngestionStopKind, FailureReason>;

/** Case-law adapter page-fetch failure; wrappers retain its operational kind. */
export class AdapterFetchError extends TaggedError(
  "AdapterFetchError",
)<AdapterFetchErrorOptions> {
  static {
    declareFailureClass(
      this,
      ({ stopKind }) => INGESTION_FAILURE_REASON[stopKind],
    );
  }

  readonly stopKind: IngestionStopKind;

  constructor({
    [OWNER_STOP_KIND]: ownedKind,
    ...options
  }: OwnedAdapterFetchErrorOptions) {
    super(options);
    this.stopKind = ownedKind ?? adapterFetchStopKind(options);
    Object.defineProperty(this, "stopKind", {
      configurable: false,
      writable: false,
    });
    ownedStopKinds.set(this, this.stopKind);
  }
}

/** Gate failures describe an operation on our own pacing infrastructure. */
export const runPublisherGateOperation = async <TValue>(
  operation: () => Promise<TValue>,
  context: Omit<
    AdapterFetchErrorOptions,
    "cause" | "httpStatus" | "retryAfter"
  >,
): Promise<Result<TValue, AdapterFetchError>> =>
  await Result.tryPromise({
    try: operation,
    catch: (cause) =>
      new AdapterFetchError({
        ...context,
        cause,
        [OWNER_STOP_KIND]: INGESTION_STOP_KIND.INTERNAL_ERROR,
      }),
  });

const STOP_STATUSES = {
  "return-response": [],
  "stop-rate-limit": [429],
  "stop-refusal": [401, 403, 429],
} as const satisfies Record<string, readonly number[]>;

export type PublisherRefusalMode = keyof typeof STOP_STATUSES;

/** Classify a transport refusal from its actual response and request policy. */
export const publisherTransportRefusalOf = (
  response: Response,
  {
    adapterKey,
    refusalMode = "return-response",
    isRateLimitRedirect,
  }: {
    adapterKey: AdapterKey;
    refusalMode?: PublisherRefusalMode | undefined;
    isRateLimitRedirect?: ((response: Response) => boolean) | undefined;
  },
): AdapterFetchError | undefined => {
  if (
    !STOP_STATUSES[refusalMode].some((status) => status === response.status) &&
    !(
      response.status >= 300 &&
      response.status < 400 &&
      isRateLimitRedirect?.(response)
    )
  ) {
    return undefined;
  }
  const retryAfter = response.headers.get("Retry-After");
  return new AdapterFetchError({
    message: `Publisher request refused: ${response.status}`,
    adapterKey,
    cursor: null,
    httpStatus: response.status,
    ...(retryAfter === null ? {} : { retryAfter }),
    [OWNER_STOP_KIND]: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
  });
};

type PublisherRateLimitRefusalErrorOptions = {
  cursor: string | null;
  publisherKey: PublisherGateId;
  status: number;
  cooldownUntilEpochMs: number;
  retryAfter?: string | null;
  adapterKey: AdapterKey;
};

/** The publisher gate recorded a shared retry deadline. */
export class PublisherRateLimitRefusalError extends AdapterFetchError {
  override readonly name = "PublisherRateLimitRefusalError";
  readonly publisherKey: PublisherGateId;
  readonly status: number;
  readonly cooldownUntilEpochMs: number;

  constructor({
    publisherKey,
    status,
    cooldownUntilEpochMs,
    retryAfter,
    adapterKey,
    cursor,
  }: PublisherRateLimitRefusalErrorOptions) {
    super({
      message: `Publisher rate limit refused: ${status}`,
      adapterKey,
      cursor,
      httpStatus: status,
      ...(typeof retryAfter === "string" ? { retryAfter } : {}),
      [OWNER_STOP_KIND]: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
    });
    this.publisherKey = publisherKey;
    this.status = status;
    this.cooldownUntilEpochMs = cooldownUntilEpochMs;
  }
}

/** Add request context without replacing an earlier classified failure. */
export const relayAdapterFetchError = (
  cause: AdapterFetchError,
  {
    adapterKey = cause.adapterKey,
    cursor = cause.cursor,
    message = cause.message,
  }: Partial<
    Pick<AdapterFetchErrorOptions, "adapterKey" | "cursor" | "message">
  > = {},
): AdapterFetchError =>
  new AdapterFetchError({
    adapterKey,
    cursor,
    message,
    cause,
    ...(cause.httpStatus === undefined ? {} : { httpStatus: cause.httpStatus }),
    ...(cause.retryAfter === undefined ? {} : { retryAfter: cause.retryAfter }),
  });

const ingestionFailureOf = (
  cause: unknown,
  fallback: "adapter" | "internal",
): IngestionFailure => {
  const visited = new Set<unknown>();
  let fetchBoundary = false;
  let current = cause;
  while (current instanceof Error && !visited.has(current)) {
    visited.add(current);
    const stopKind = ownedStopKinds.get(current);
    if (stopKind !== undefined) {
      return { type: "classified", stopKind };
    }
    if (current instanceof TimeoutError) {
      return { type: "internal" };
    }
    if (current.name === "TimeoutError") {
      return { type: "connection" };
    }
    if (current.name === "AbortError") {
      return { type: "deadline" };
    }
    if (fallback === "adapter") {
      if (current instanceof FetchBoundaryError) {
        if (current.status !== undefined) {
          return { type: "publisher-response", httpStatus: current.status };
        }
        fetchBoundary = true;
      }
      if (isConnectionFailure(current)) {
        return { type: "connection" };
      }
    }
    current = current.cause;
  }
  return { type: fetchBoundary ? "connection" : fallback };
};

/** Ingestion entry points classify operational exceptions without changing their identity. */
export const ingestionStopKindOf = (
  cause: unknown,
  origin: "adapter" | "internal" = "internal",
): IngestionStopKind =>
  ingestionFailureStopKind(ingestionFailureOf(cause, origin));

const adapterFetchStopKind = ({
  httpStatus,
  cause,
}: AdapterFetchErrorOptions): IngestionStopKind => {
  const inherited =
    cause instanceof Error ? ownedStopKinds.get(cause) : undefined;
  if (inherited !== undefined) {
    return inherited;
  }
  if (isLiveReadRefusal(cause)) {
    return cause.scope === "source"
      ? INGESTION_STOP_KIND.PUBLISHER_REFUSAL
      : INGESTION_STOP_KIND.ADAPTER_ERROR;
  }
  const failure = ingestionFailureOf(cause, "adapter");
  if (failure.type !== "adapter" || httpStatus === undefined) {
    return ingestionFailureStopKind(failure);
  }
  const statusKind = ingestionFailureStopKind({
    type: "publisher-response",
    httpStatus,
  });
  return statusKind === INGESTION_STOP_KIND.PUBLISHER_REFUSAL
    ? INGESTION_STOP_KIND.ADAPTER_ERROR
    : statusKind;
};
