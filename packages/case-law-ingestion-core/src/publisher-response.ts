// parser-output-unchanged: Carry transport evidence through failed read results without changing successful responses.
// parser-output-unchanged: Classify responses at the transport without changing accepted bytes.
import { panic, Result } from "better-result";

import type { FetchBoundaryError } from "@stll/errors";

import { AdapterFetchError } from "./adapter-fetch-error";
import {
  publisherFailureEvidenceOf,
  publisherThrownEvidence,
  rememberPublisherFailure,
} from "./publisher-failure-evidence";
import { rethrowCycleStop } from "./publisher-retry";
import {
  ownedPublisherStatusOf,
  publisherStatusBoundaryError,
  readOutcomeOfStatus,
} from "./publisher-transport-internal";
import {
  type AbsenceEvidence,
  isLiveReadRefusal,
  readAbsent,
  type ReadOutcome,
  readPresent,
  type ReadRefusalScope,
  readUnavailable,
  type ReadUnavailableCause,
} from "./read-outcome";

/**
 * Run one step of a read: its value, or the failure as `unavailable`. Errors
 * that end the cycle propagate.
 */
export const readStep = async <T>(
  step: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<Result<T, ReadOutcome<never>>> => {
  const result = await Result.tryPromise({
    try: step,
    catch: (cause: unknown) => cause,
  });
  if (Result.isOk(result)) {
    return Result.ok(result.value);
  }
  const { error } = result;
  rethrowCycleStop(error, signal);
  if (
    error instanceof AdapterFetchError &&
    isLiveReadRefusal(error.cause) &&
    error.cause.scope !== "source"
  ) {
    return Result.err(error.cause);
  }
  const cause = { kind: "thrown" as const, error };
  return Result.err(
    readUnavailable(
      rememberPublisherFailure(cause, publisherThrownEvidence(error)),
    ),
  );
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type GatedReadOptions = {
  /** The request, already behind its publisher's gate. */
  request: () => Promise<Response>;
  signal: AbortSignal | undefined;
  /** What a 401, 403 or 451 answer withholds. */
  refusalScope: ReadRefusalScope;
  acceptRedirect?: boolean | undefined;
};

/**
 * One request sent through a publisher gate, typed by what its answer
 * established. {@link readPublisher} is this read over the shared gate; an
 * adapter whose publisher has a gate of its own passes that gate's request.
 */
export const readGatedResponse = async ({
  request,
  signal,
  refusalScope,
  acceptRedirect,
}: GatedReadOptions): Promise<ReadOutcome<Response>> => {
  const fetched = await readStep(request, signal);
  if (Result.isError(fetched)) {
    return fetched.error;
  }
  const response = fetched.value;
  if (acceptRedirect === true && REDIRECT_STATUSES.has(response.status)) {
    return readPresent(response);
  }
  const outcome = readOutcomeOfStatus(response, refusalScope);
  switch (outcome.type) {
    case "present":
      return readPresent(response);
    case "absent":
      await response.body?.cancel();
      return readAbsent(outcome.evidence);
    case "refused":
      await response.body?.cancel();
      return outcome;
    case "unavailable":
      await response.body?.cancel();
      return outcome;
    default:
      outcome satisfies never;
      return panic(`Unhandled read outcome: ${String(outcome)}`);
  }
};

const ABSENCE_HTTP_STATUS = {
  "http-404": 404,
  "http-410": 410,
  "stated-zero": undefined,
  "publisher-typed-absence": undefined,
} as const satisfies Record<AbsenceEvidence, number | undefined>;

/** Preserve a transport failure's HTTP evidence after its retry budget ends. */
export const unavailablePublisherStatus = (
  error: unknown,
): Extract<ReadUnavailableCause, { kind: "status" }> | undefined => {
  if (
    !(error instanceof AdapterFetchError) ||
    error.stopKind !== "source_unreachable"
  ) {
    return undefined;
  }
  const status =
    ownedPublisherStatusOf(error) ??
    (error.cause instanceof Error
      ? ownedPublisherStatusOf(error.cause)
      : undefined);
  if (status === undefined) {
    return undefined;
  }
  const cause: Extract<ReadUnavailableCause, { kind: "status" }> = {
    kind: "status",
    status,
  };
  return rememberPublisherFailure(cause, {
    ...publisherFailureEvidenceOf(error),
    status,
  });
};

/** Keep a failed transport read's status at the boundary that observed it. */
export const publisherReadStatusError = (
  read:
    | Extract<ReadUnavailableCause, { status: number }>
    | Extract<ReadOutcome<never>, { type: "absent" }>,
  url: string,
  label: string,
): FetchBoundaryError => {
  const status =
    "status" in read ? read.status : ABSENCE_HTTP_STATUS[read.evidence];
  return publisherStatusBoundaryError(read, {
    url,
    ...(status === undefined ? {} : { status }),
    message: `${label}: ${status ?? "absent"}`,
  });
};

/** A read that established no value: an absence, a refusal or a failure. */
export type UnreadPublisherOutcome = Exclude<
  ReadOutcome<unknown>,
  { readonly type: "present" }
>;

type UnreadPublisherErrorOptions = {
  outcome: UnreadPublisherOutcome;
  /** What failed, e.g. "NSS search failed"; the status or cause is appended. */
  message: string;
  adapterKey: string;
  cursor: string | null;
};

const unavailableReadError = ({
  cause,
  message,
  adapterKey,
  cursor,
}: Omit<UnreadPublisherErrorOptions, "outcome"> & {
  cause: ReadUnavailableCause;
}): AdapterFetchError => {
  switch (cause.kind) {
    case "status":
      return new AdapterFetchError({
        message: `${message}: ${cause.status}`,
        adapterKey,
        cursor,
        httpStatus: cause.status,
      });
    case "no-content":
    case "empty-body":
      return new AdapterFetchError({
        message: `${message}: ${cause.status} ${cause.kind}`,
        adapterKey,
        cursor,
      });
    case "too-large":
      return new AdapterFetchError({
        message: `${message}: body over ${cause.maxBytes} bytes`,
        adapterKey,
        cursor,
      });
    case "thrown":
      return new AdapterFetchError({
        message: `${message}: ${cause.error instanceof Error ? cause.error.message : String(cause.error)}`,
        adapterKey,
        cursor,
        cause: cause.error,
      });
    default:
      cause satisfies never;
      return panic(`Unhandled read failure: ${String(cause)}`);
  }
};

/**
 * A read that established no value, as the adapter error its caller throws or
 * reports. The HTTP status or the thrown cause is kept, so the cycle
 * classifies the failure as it would the raw response or exception. A
 * refusal carries its typed `ReadRefusal` as the cause, and stops the
 * source only when its scope is the source.
 */
export const unreadPublisherError = ({
  outcome,
  ...context
}: UnreadPublisherErrorOptions): AdapterFetchError => {
  switch (outcome.type) {
    case "absent": {
      const httpStatus = ABSENCE_HTTP_STATUS[outcome.evidence];
      return new AdapterFetchError({
        ...context,
        message: `${context.message}: ${httpStatus ?? outcome.evidence}`,
        ...(httpStatus === undefined ? {} : { httpStatus }),
      });
    }
    case "refused":
      return new AdapterFetchError({
        ...context,
        message: `${context.message}: ${outcome.status} refused (${outcome.scope})`,
        httpStatus: outcome.status,
        ...(outcome.cause.retryAfter === null
          ? {}
          : { retryAfter: outcome.cause.retryAfter }),
        cause: outcome,
      });
    case "unavailable": {
      const { cause } = outcome;
      return rememberPublisherFailure(
        unavailableReadError({ ...context, cause }),
        {
          ...publisherFailureEvidenceOf(
            cause,
            cause.kind === "thrown"
              ? () => publisherThrownEvidence(cause.error)
              : undefined,
          ),
          ...("status" in cause ? { status: cause.status } : {}),
        },
      );
    }
    default:
      outcome satisfies never;
      return panic(`Unhandled unread outcome: ${String(outcome)}`);
  }
};
