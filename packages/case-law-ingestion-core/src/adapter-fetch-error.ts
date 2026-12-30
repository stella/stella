// parser-output-unchanged: Read errors derive their existing stop kinds from transport evidence.
// parser-output-unchanged: AdapterFetchError extracted unchanged into @stll/case-law-ingestion-core; stop kinds and parsed records are identical.
import { panic, TaggedError } from "better-result";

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

import { ownedStatusErrors, OWNER_STOP_KIND } from "./owned-adapter-failure";
import { isLiveReadRefusal } from "./read-outcome";

export type AdapterFetchErrorOptions = {
  message: string;
  adapterKey: string;
  cursor: string | null;
  httpStatus?: number;
  retryAfter?: string;
  cause?: unknown;
};

// Only the coordinator can observe an identity run across committed pages.
type FetchStopKind = Exclude<
  IngestionStopKind,
  typeof INGESTION_STOP_KIND.DETAIL_IDENTITY_FAILURE
>;

type OwnedAdapterFetchErrorOptions = AdapterFetchErrorOptions & {
  [OWNER_STOP_KIND]?: FetchStopKind;
};

const ownedStopKinds = new WeakMap<object, FetchStopKind>();

type IngestionFailure =
  | { type: "classified"; stopKind: FetchStopKind }
  | { type: "publisher-response"; httpStatus: number }
  | { type: "connection" }
  | { type: "deadline" }
  | { type: "adapter" }
  | { type: "internal" };

const ingestionFailureStopKind = (failure: IngestionFailure): FetchStopKind => {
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
} as const satisfies Record<FetchStopKind, FailureReason>;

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

  readonly stopKind: FetchStopKind;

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
        const status = ownedStatusErrors.get(current);
        if (status !== undefined) {
          return { type: "publisher-response", httpStatus: status };
        }
        fetchBoundary ||= current.status === undefined;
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
): FetchStopKind => ingestionFailureStopKind(ingestionFailureOf(cause, origin));

const adapterFetchStopKind = ({
  httpStatus,
  cause,
}: AdapterFetchErrorOptions): FetchStopKind => {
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
