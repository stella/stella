// parser-output-unchanged: Record HTTP read evidence alongside the existing transport classification.
// parser-output-unchanged: Transport authority classifies failures and preserves successful response data.
import { panic, Result } from "better-result";

import {
  FetchBoundaryError,
  upstreamReadEvidence,
  upstreamReadEvidenceOf,
  withUpstreamReadEvidence,
} from "@stll/errors";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";

import {
  AdapterFetchError,
  type AdapterFetchErrorOptions,
} from "./adapter-fetch-error";
import type { AdapterKey } from "./ingestion-constants";
import {
  livePublisherStatuses,
  liveReadRefusals,
  ownedStatusErrors,
  OWNER_STOP_KIND,
} from "./owned-adapter-failure";
import type { PublisherGateId } from "./publisher-gates";
import {
  type ReadOutcome,
  readOutcomeForHttpStatus,
  type ReadRefusalScope,
} from "./read-outcome";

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
  "session-refusal": [401, 403, 429, 451],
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
  retryAfter?: string | null | undefined;
  adapterKey: AdapterKey;
  cause?: PublisherRateLimitRefusalError;
};

/** The publisher gate recorded a shared retry deadline. */
const RATE_LIMIT_OWNER = Symbol("publisher rate limit transport");
const liveRateLimits = new WeakSet<object>();

export class PublisherRateLimitRefusalError extends AdapterFetchError {
  override readonly name = "PublisherRateLimitRefusalError";
  readonly publisherKey: PublisherGateId;
  readonly status: number;
  readonly publisherAdapterKey: AdapterKey;
  readonly cooldownUntilEpochMs: number;

  constructor(
    owner: typeof RATE_LIMIT_OWNER,
    {
      publisherKey,
      status,
      cooldownUntilEpochMs,
      retryAfter,
      adapterKey,
      cursor,
      cause,
    }: PublisherRateLimitRefusalErrorOptions,
  ) {
    if (owner !== RATE_LIMIT_OWNER) {
      panic("Publisher rate limits require the transport authority");
    }
    super({
      message: `Publisher rate limit refused: ${status}`,
      adapterKey,
      cursor,
      httpStatus: status,
      ...(typeof retryAfter === "string" ? { retryAfter } : {}),
      ...(cause === undefined ? {} : { cause }),
      [OWNER_STOP_KIND]: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
    });
    this.publisherKey = publisherKey;
    this.status = status;
    this.publisherAdapterKey = adapterKey;
    this.cooldownUntilEpochMs = cooldownUntilEpochMs;
    liveRateLimits.add(this);
  }
}

export const publisherRateLimitRefusal = (
  options: PublisherRateLimitRefusalErrorOptions,
) => new PublisherRateLimitRefusalError(RATE_LIMIT_OWNER, options);

/** Attach the current page position to a refusal already classified by the transport. */
export const relayPublisherRateLimitRefusal = (
  cause: PublisherRateLimitRefusalError,
  cursor: string | null,
): PublisherRateLimitRefusalError => {
  if (!liveRateLimits.has(cause)) {
    return panic("Publisher rate limit relay needs a transport error");
  }
  if (cause.cursor === cursor) {
    return cause;
  }
  return publisherRateLimitRefusal({
    adapterKey: cause.publisherAdapterKey,
    cursor,
    publisherKey: cause.publisherKey,
    status: cause.status,
    cooldownUntilEpochMs: cause.cooldownUntilEpochMs,
    retryAfter: cause.retryAfter,
    cause,
  });
};

/** Classify the status of an actual response at the transport boundary. */
export const readOutcomeOfStatus = (
  response: Response,
  scope: ReadRefusalScope,
): ReadOutcome<"content"> => {
  const outcome = readOutcomeForHttpStatus(
    response.status,
    scope,
    response.headers.get("Retry-After"),
  );
  if (outcome.type === "present") {
    return outcome;
  }
  const observation = publisherResponseEvidence(response, 0);
  if (outcome.type === "refused") {
    liveReadRefusals.add(outcome);
  } else if (outcome.type === "unavailable") {
    livePublisherStatuses.set(outcome.cause, response.status);
    withUpstreamReadEvidence(outcome.cause, observation);
  } else {
    livePublisherStatuses.set(outcome, response.status);
  }
  return withUpstreamReadEvidence(outcome, observation);
};

export const publisherResponseEvidence = (
  response: Pick<Response, "headers" | "status">,
  bytesRead: number,
  transportError?: unknown,
) =>
  upstreamReadEvidence({
    status: response.status,
    contentType: response.headers.get("content-type"),
    bytesRead,
    transportError,
  });

/** Classify a retryable status from the response whose retry budget was spent. */
export const publisherRequestStatusError = (
  response: Response,
  context: AdapterFetchErrorOptions,
) => {
  const error = new AdapterFetchError({
    ...context,
    httpStatus: response.status,
  });
  ownedStatusErrors.set(error, response.status);
  return withUpstreamReadEvidence(
    error,
    publisherResponseEvidence(response, 0),
  );
};

/** Preserve a transport status for telemetry and retry matching. */
export const publisherStatusBoundaryError = (
  evidence: object,
  init: ConstructorParameters<typeof FetchBoundaryError>[0],
): FetchBoundaryError => {
  const status = livePublisherStatuses.get(evidence);
  const error = new FetchBoundaryError(
    status === undefined ? init : { ...init, status },
  );
  if (status !== undefined) {
    ownedStatusErrors.set(error, status);
  }
  const observation = upstreamReadEvidenceOf(evidence);
  return observation === undefined
    ? error
    : withUpstreamReadEvidence(error, observation);
};

export const ownedPublisherStatusOf = (error: object): number | undefined =>
  ownedStatusErrors.get(error);
