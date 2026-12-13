import { panic, Result, TaggedError } from "better-result";

import { backoffDelay } from "@stll/concurrency/backoff-delay";
import { sleepUntilAborted } from "@stll/concurrency/sleep-until-aborted";
import { sha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import { type AwsRuntimeEnv, readAwsRuntimeEnv } from "@/api/env-aws";
import { resolveAwsRuntimeCredentials } from "@/api/lib/aws/runtime-credentials";
import {
  isOutboundTransportFailure,
  safeAwsServiceFetchBytes,
  SafeOutboundFetchError,
} from "@/api/lib/safe-outbound-fetch";
import type { SafeOutboundFetchResponse } from "@/api/lib/safe-outbound-fetch";
import { isRecord } from "@/api/lib/type-guards";

type AwsCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
};

type AwsRequestFailureReason =
  | "missing-credentials"
  | "credentials-unavailable"
  | "missing-region"
  | "transport"
  | "http-error";

type AwsRequestErrorProps = {
  reason: AwsRequestFailureReason;
  status?: number;
  message: string;
  cause?: unknown;
};

export class AwsRequestError extends TaggedError("AwsRequestError")<
  AwsRequestErrorProps & {
    /**
     * What log sinks read: the service's own error code when its answer named
     * one (`ThrottlingException`, `AccessDeniedException`), else the reason.
     */
    code: string;
  }
> {
  constructor({
    serviceCode,
    ...props
  }: AwsRequestErrorProps & { serviceCode?: string | undefined }) {
    super({ ...props, code: serviceCode ?? props.reason });
  }
}

const AWS4_ALGORITHM = "AWS4-HMAC-SHA256";
const EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const encodeRfc3986 = (value: string): string =>
  encodeURIComponent(value).replaceAll(
    /[!'()*]/gu,
    (ch) => `%${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase()}`,
  );

const canonicalizePath = (
  pathname: string,
  doubleEncodePath: boolean,
): string => {
  if (pathname === "" || pathname === "/") {
    return "/";
  }
  const segments = pathname.split("/");
  const encoded = segments.map((segment) => {
    if (segment === "") {
      return "";
    }
    const decoded = Result.try(() => decodeURIComponent(segment));
    const once = encodeRfc3986(decoded.isOk() ? decoded.value : segment);
    return doubleEncodePath ? encodeRfc3986(once) : once;
  });
  return encoded.join("/");
};

const compareQueryPairs = (
  [aKey, aVal]: readonly [string, string],
  [bKey, bVal]: readonly [string, string],
): number => {
  if (aKey < bKey) {
    return -1;
  }
  if (aKey > bKey) {
    return 1;
  }
  if (aVal < bVal) {
    return -1;
  }
  if (aVal > bVal) {
    return 1;
  }
  return 0;
};

const canonicalizeQuery = (url: URL): string => {
  if (url.search === "" || url.search === "?") {
    return "";
  }
  const pairs: [string, string][] = [];
  for (const [key, value] of url.searchParams.entries()) {
    pairs.push([encodeRfc3986(key), encodeRfc3986(value)]);
  }
  return pairs
    .toSorted(compareQueryPairs)
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
};

const formatAmzDate = (
  epochMs: number,
): { amzDate: string; dateStamp: string } => {
  const iso = new Date(epochMs).toISOString();
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const timeStamp = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return {
    amzDate: `${dateStamp}T${timeStamp}Z`,
    dateStamp,
  };
};

const hmacSha256 = (key: string | Uint8Array, data: string): Uint8Array =>
  new Bun.CryptoHasher("sha256", key).update(data).digest();

const hmacSha256Hex = (key: Uint8Array, data: string): string =>
  new Bun.CryptoHasher("sha256", key).update(data).digest("hex");

const normalizeHeaderValue = (value: string): string =>
  value.trim().replaceAll(/\s+/gu, " ");

type SignAwsV4RequestOptions = {
  method: string;
  url: string | URL;
  region: string;
  service: string;
  credentials: AwsCredentials;
  headers?: Record<string, string> | undefined;
  body?: string | Uint8Array | undefined;
  nowMs?: number | undefined;
  doubleEncodePath?: boolean | undefined;
};

export const signAwsV4Request = ({
  method,
  url,
  region,
  service,
  credentials,
  headers = {},
  body,
  nowMs = Temporal.Now.instant().epochMilliseconds,
  doubleEncodePath = true,
}: SignAwsV4RequestOptions): Record<string, string> => {
  const parsed = typeof url === "string" ? new URL(url) : url;
  const upperMethod = method.toUpperCase();
  const { amzDate, dateStamp } = formatAmzDate(nowMs);
  const payloadHash =
    body === undefined || body.length === 0
      ? EMPTY_PAYLOAD_SHA256
      : sha256Hex(body);

  const normalizedHeaders = new Map<string, string>();
  for (const [key, value] of Object.entries(headers)) {
    normalizedHeaders.set(key.toLowerCase(), normalizeHeaderValue(value));
  }
  normalizedHeaders.set("host", parsed.host);
  normalizedHeaders.set("x-amz-date", amzDate);
  if (
    credentials.sessionToken !== undefined &&
    credentials.sessionToken !== ""
  ) {
    normalizedHeaders.set("x-amz-security-token", credentials.sessionToken);
  }

  const sortedNames = [...normalizedHeaders.keys()].toSorted();
  const canonicalHeaders = sortedNames
    .map((name) => `${name}:${normalizedHeaders.get(name) ?? ""}\n`)
    .join("");
  const signedHeaders = sortedNames.join(";");

  const canonicalRequest = [
    upperMethod,
    canonicalizePath(parsed.pathname, doubleEncodePath),
    canonicalizeQuery(parsed),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    AWS4_ALGORITHM,
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = hmacSha256Hex(kSigning, stringToSign);

  const entries: [string, string][] = [];
  for (const [key, value] of normalizedHeaders.entries()) {
    if (key !== "host") {
      entries.push([key, value]);
    }
  }
  entries.push([
    "authorization",
    `${AWS4_ALGORITHM} Credential=${credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  ]);
  return Object.fromEntries(entries);
};

type ResolveAwsDefaultCredentialsOptions = {
  runtimeEnv?: AwsRuntimeEnv | undefined;
  signal?: AbortSignal | undefined;
};

export const resolveAwsDefaultCredentials = async ({
  runtimeEnv = readAwsRuntimeEnv(),
  signal,
}: ResolveAwsDefaultCredentialsOptions = {}): Promise<
  Result<AwsCredentials, AwsRequestError>
> => {
  const accessKeyId = runtimeEnv["AWS_ACCESS_KEY_ID"]?.trim();
  const secretAccessKey = runtimeEnv["AWS_SECRET_ACCESS_KEY"]?.trim();
  const sessionToken = runtimeEnv["AWS_SESSION_TOKEN"]?.trim();
  if (
    accessKeyId !== undefined &&
    accessKeyId !== "" &&
    secretAccessKey !== undefined &&
    secretAccessKey !== ""
  ) {
    return Result.ok({
      accessKeyId,
      secretAccessKey,
      ...(sessionToken === undefined || sessionToken === ""
        ? {}
        : { sessionToken }),
    });
  }

  const runtime = await Result.tryPromise({
    try: async () => await resolveAwsRuntimeCredentials({ runtimeEnv, signal }),
    catch: (cause) =>
      new AwsRequestError({
        reason: "credentials-unavailable",
        message: "AWS runtime credentials could not be read",
        cause,
      }),
  });
  if (runtime.isErr()) {
    return runtime;
  }
  const outcome = runtime.value;
  switch (outcome.type) {
    case "loaded":
      return Result.ok(outcome.credentials);
    case "container-unavailable":
      return Result.err(
        new AwsRequestError({
          reason: "credentials-unavailable",
          message: `AWS container credentials could not be read: ${outcome.reason}`,
          cause: outcome.cause,
        }),
      );
    case "not-found":
      return Result.err(
        new AwsRequestError({
          reason: "missing-credentials",
          message: "AWS credentials are not configured",
        }),
      );
    default:
      outcome satisfies never;
      return panic("Unhandled runtime credentials outcome");
  }
};

export const resolveAwsRegion = (
  runtimeEnv: AwsRuntimeEnv = readAwsRuntimeEnv(),
): Result<string, AwsRequestError> => {
  const region =
    runtimeEnv["AWS_REGION"]?.trim() ||
    runtimeEnv["AWS_DEFAULT_REGION"]?.trim();
  if (region === undefined || region === "") {
    return Result.err(
      new AwsRequestError({
        reason: "missing-region",
        message: "AWS region is not configured",
      }),
    );
  }
  return Result.ok(region);
};

const SERVICE_ERROR_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u;

/**
 * The error code a service answered with, or undefined when it named none.
 * JSON services put it in the body, REST ones in a header, either of them with
 * a namespace before it (`com.amazonaws.sqs#QueueDoesNotExist`) or a URL after
 * it (`ThrottlingException:http://...`). Nothing else of the body is kept.
 */
const serviceErrorCode = ({
  body,
  headers,
}: SafeOutboundFetchResponse): string | undefined => {
  const parsed = Result.try((): unknown =>
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)),
  );
  const document =
    parsed.isOk() && isRecord(parsed.value) ? parsed.value : undefined;
  for (const named of [
    headers.get("x-amzn-errortype"),
    document?.["__type"],
    document?.["Code"],
    document?.["code"],
  ]) {
    const code =
      typeof named === "string"
        ? named.split(":").at(0)?.split("#").at(-1)?.trim()
        : undefined;
    if (code !== undefined && SERVICE_ERROR_CODE.test(code)) {
      return code;
    }
  }
  return undefined;
};

const AWS_REQUEST_ATTEMPTS = { none: 1, transient: 3 } as const;

/**
 * Whether a failed request is sent again. `transient` repeats it after
 * throttling, a 5xx answer, a transport failure or a failed container
 * credential read. A transport failure can hide a request the service
 * completed, so a caller picks `transient` only where a repeated request is
 * acceptable.
 */
type AwsRetryPolicy = keyof typeof AWS_REQUEST_ATTEMPTS;

const RETRYABLE_STATUSES: ReadonlySet<number | undefined> = new Set([
  429, 500, 502, 503, 504,
]);

/** The codes AWS SDKs treat as throttling; JSON services send them with a 400. */
const THROTTLING_CODES: ReadonlySet<string> = new Set([
  "BandwidthLimitExceeded",
  "EC2ThrottledException",
  "LimitExceededException",
  "PriorRequestNotComplete",
  "ProvisionedThroughputExceededException",
  "RequestLimitExceeded",
  "RequestThrottled",
  "RequestThrottledException",
  "SlowDown",
  "ThrottledException",
  "Throttling",
  "ThrottlingException",
  "TooManyRequestsException",
  "TransactionInProgressException",
]);

const RETRY_BASE_DELAY_MS = { transient: 100, throttled: 500 } as const;

const retryKindOf = (
  error: AwsRequestError,
): keyof typeof RETRY_BASE_DELAY_MS | "final" => {
  switch (error.reason) {
    case "missing-credentials":
    case "missing-region":
      return "final";
    case "credentials-unavailable":
      return "transient";
    case "transport":
      // The rest are the client's own refusals: a blocked target, a redirect,
      // an answer over the size limit.
      return SafeOutboundFetchError.is(error.cause) &&
        isOutboundTransportFailure(error.cause)
        ? "transient"
        : "final";
    case "http-error": {
      const retryable = RETRYABLE_STATUSES.has(error.status);
      if (
        error.status === 429 ||
        (THROTTLING_CODES.has(error.code) &&
          (retryable || error.status === 400))
      ) {
        return "throttled";
      }
      return retryable ? "transient" : "final";
    }
    default:
      error.reason satisfies never;
      return panic("Unhandled AWS request failure reason");
  }
};

type AwsTransportRequest = {
  method: string;
  url: string | URL;
  headers: Record<string, string>;
  body: string | Uint8Array | undefined;
  maxBytes: number;
  timeout: { type: "headers"; ms: number };
  signal: AbortSignal;
  redirect: "error";
};

/** What a request reads from its process. */
export type AwsRequestRuntime = {
  env: () => AwsRuntimeEnv;
  now: () => number;
  random: () => number;
  sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  send: (
    request: AwsTransportRequest,
  ) => ReturnType<typeof safeAwsServiceFetchBytes>;
};

const processRuntime: AwsRequestRuntime = {
  env: readAwsRuntimeEnv,
  now: () => Temporal.Now.instant().epochMilliseconds,
  random: Math.random,
  sleep: sleepUntilAborted,
  send: safeAwsServiceFetchBytes,
};

type SendSignedAwsRequestOptions = {
  method: string;
  url: string | URL;
  region?: string | undefined;
  service: string;
  headers?: Record<string, string> | undefined;
  body?: string | Uint8Array | undefined;
  maxBytes: number;
  retry: AwsRetryPolicy;
  /**
   * Bounds the whole call: credential reads, every attempt and the waits
   * between them. An attempt may use all that is left, so one that hangs ends
   * the call instead of being repeated, and retries never outlast the caller's
   * own budget.
   */
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  credentials?: AwsCredentials | undefined;
  doubleEncodePath?: boolean | undefined;
};

type SendOnceOptions = Omit<
  SendSignedAwsRequestOptions,
  "region" | "retry" | "signal"
> & {
  region: string;
  signal: AbortSignal;
};

/** One attempt, with its own credentials, timestamp and signature. */
const sendOnce = async (
  {
    method,
    url,
    region,
    service,
    headers,
    body,
    maxBytes,
    timeoutMs,
    signal,
    credentials: explicitCredentials,
    doubleEncodePath = true,
  }: SendOnceOptions,
  runtime: AwsRequestRuntime,
): Promise<Result<SafeOutboundFetchResponse, AwsRequestError>> => {
  const credentials =
    explicitCredentials === undefined
      ? await resolveAwsDefaultCredentials({
          runtimeEnv: runtime.env(),
          signal,
        })
      : Result.ok(explicitCredentials);
  if (credentials.isErr()) {
    return credentials;
  }

  const response = await runtime.send({
    url,
    method,
    headers: signAwsV4Request({
      method,
      url,
      region,
      service,
      credentials: credentials.value,
      headers,
      body,
      nowMs: runtime.now(),
      doubleEncodePath,
    }),
    body,
    maxBytes,
    timeout: { type: "headers", ms: timeoutMs },
    signal,
    redirect: "error",
  });
  if (response.isErr()) {
    return Result.err(
      new AwsRequestError({
        reason: "transport",
        message: response.error.message,
        cause: response.error,
      }),
    );
  }
  if (!response.value.ok) {
    return Result.err(
      new AwsRequestError({
        reason: "http-error",
        status: response.value.status,
        serviceCode: serviceErrorCode(response.value),
        message: `AWS ${service} request failed with HTTP ${response.value.status}`,
      }),
    );
  }
  return Result.ok(response.value);
};

export const sendSignedAwsRequest = async (
  {
    region: explicitRegion,
    retry,
    timeoutMs,
    signal: callerSignal,
    ...request
  }: SendSignedAwsRequestOptions,
  runtime: AwsRequestRuntime = processRuntime,
): Promise<Result<SafeOutboundFetchResponse, AwsRequestError>> => {
  const region =
    explicitRegion === undefined
      ? resolveAwsRegion(runtime.env())
      : Result.ok(explicitRegion);
  if (region.isErr()) {
    return region;
  }

  const deadline = runtime.now() + timeoutMs;
  const expiry = AbortSignal.timeout(timeoutMs);
  const signal =
    callerSignal === undefined
      ? expiry
      : AbortSignal.any([callerSignal, expiry]);

  // Read through a call: the signal can abort during any await, so a narrowed
  // `signal.aborted` would be stale.
  const stopped = () => signal.aborted;

  for (let attempt = 1; ; attempt += 1) {
    const outcome = await sendOnce(
      {
        ...request,
        region: region.value,
        timeoutMs: Math.max(1, deadline - runtime.now()),
        signal,
      },
      runtime,
    );
    if (outcome.isOk() || stopped() || attempt >= AWS_REQUEST_ATTEMPTS[retry]) {
      return outcome;
    }
    const kind = retryKindOf(outcome.error);
    if (kind === "final") {
      return outcome;
    }
    const delayMs = backoffDelay(attempt - 1, {
      baseMs: RETRY_BASE_DELAY_MS[kind],
      jitter: { type: "full", random: runtime.random() },
    });
    if (delayMs >= deadline - runtime.now()) {
      return outcome;
    }
    await runtime.sleep(delayMs, signal);
    if (stopped()) {
      return outcome;
    }
  }
};
