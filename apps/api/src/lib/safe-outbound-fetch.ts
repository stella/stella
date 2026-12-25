import { panic, Result, TaggedError } from "better-result";
import { lookup, Resolver } from "node:dns/promises";
import { request as requestHttp } from "node:http";
import type { ClientRequest, RequestOptions } from "node:http";
import { request as requestHttps } from "node:https";
import { isIP } from "node:net";
import type { LookupFunction, TcpSocketConnectOpts } from "node:net";
import * as v from "valibot";

import { createFetchWithTimeout, fetchWithTimeout } from "@stll/fetch";
import type { Fetcher, FetchWithTimeoutInit } from "@stll/fetch";
import { Temporal } from "@stll/time";

import { TimeoutError } from "@/api/lib/errors/tagged-errors";
import type { PublicReadIo } from "@/api/lib/legal-search/public-read-timeout-context";
import { APP_VERSION } from "@/api/lib/version";
import { withTimeout } from "@/api/lib/with-timeout";
import { requireLocalDevOpen } from "@/api/runtime-mode";

export class SafeOutboundFetchError extends TaggedError(
  "SafeOutboundFetchError",
)<{
  cause?: unknown;
  message: string;
}> {}

const REQUEST_TIMED_OUT_MESSAGE = "Request timed out";

const RESPONSE_SIZE_LIMIT_MESSAGE = "Response body exceeded size limit";

export const isOutboundResponseTooLarge = (cause: unknown): boolean =>
  SafeOutboundFetchError.is(cause) &&
  cause.message === RESPONSE_SIZE_LIMIT_MESSAGE;

/** The request ran past its own deadline (DNS, connect, headers or body). */
export const isOutboundTimeout = (error: SafeOutboundFetchError): boolean =>
  error.message === REQUEST_TIMED_OUT_MESSAGE;

/**
 * Whether the request reached the network and failed there, by its timeout or
 * a transport error it carries as its cause. Any other refusal is this client's
 * own: a URL its policy rejects, a redirect, a response over the size limit.
 */
export const isOutboundTransportFailure = (
  error: SafeOutboundFetchError,
): boolean =>
  error.cause !== undefined || error.message === REQUEST_TIMED_OUT_MESSAGE;

export type SafeOutboundAddress = {
  address: string;
  family: 4 | 6;
};

const MAX_OUTBOUND_URL_LENGTH = 2048;
const MAX_LONG_OUTBOUND_URL_LENGTH = 16 * 1024;

/**
 * How long a target's address may be. `long` is for a service whose signed
 * links, page tokens or file names run past the usual length. Callers name
 * one; the limits are fixed here.
 */
export const OUTBOUND_URL_LENGTH = {
  usual: "usual",
  long: "long",
} as const;
export type OutboundUrlLength =
  (typeof OUTBOUND_URL_LENGTH)[keyof typeof OUTBOUND_URL_LENGTH];

const maxUrlChars = (length: OutboundUrlLength): number => {
  switch (length) {
    case OUTBOUND_URL_LENGTH.usual:
      return MAX_OUTBOUND_URL_LENGTH;
    case OUTBOUND_URL_LENGTH.long:
      return MAX_LONG_OUTBOUND_URL_LENGTH;
    default:
      length satisfies never;
      return panic("Unhandled outbound URL length");
  }
};
const DNS_RESOLVER_TIMEOUT_MS = 1000;

/** Resolver acquisition stays at the outbound boundary; callers own total deadlines and cancellation. */
export const createBoundedDnsResolver = () =>
  new Resolver({ timeout: DNS_RESOLVER_TIMEOUT_MS, tries: 1 });

export type SafeOutboundFetchBody =
  ArrayBuffer | string | Uint8Array | URLSearchParams;
export type SafeOutboundHeaders = Headers | Record<string, string>;

/**
 * Who is asking, on every request that does not say so itself. Node's
 * client sends no `User-Agent`, and firewalls in front of services, ours
 * among them, refuse requests without one.
 */
export const OUTBOUND_USER_AGENT = `stella-api/${APP_VERSION}`;

/**
 * The headers a request goes out with: the caller's, a `User-Agent`, and the
 * request for an uncompressed answer, since bodies are handed on as they
 * arrive. A caller that decodes them itself names what it takes.
 */
const outboundRequestHeaders = (
  headers: SafeOutboundHeaders | undefined,
): Headers => {
  const requestHeaders = new Headers(headers);
  if (!requestHeaders.has("User-Agent")) {
    requestHeaders.set("User-Agent", OUTBOUND_USER_AGENT);
  }
  if (!requestHeaders.has("Accept-Encoding")) {
    requestHeaders.set("Accept-Encoding", "identity");
  }
  return requestHeaders;
};

export type SafeOutboundFetchResponse = {
  body: ArrayBuffer;
  headers: Headers;
  ok: boolean;
  status: number;
};

type SafeOutboundFetchStreamResponse = {
  body: ReadableStream<Uint8Array>;
  headers: Headers;
  ok: boolean;
  status: number;
};

type RequestGuards = {
  clearHeaderTimeout: () => void;
  cleanup: () => void;
};

const attachRequestGuards = ({
  reject,
  request,
  signal,
  timeoutMs,
}: {
  reject: (reason?: unknown) => void;
  request: ClientRequest;
  signal: AbortSignal | undefined;
  timeoutMs: number;
}): RequestGuards => {
  const timeout = setTimeout(() => {
    request.destroy(
      new SafeOutboundFetchError({ message: REQUEST_TIMED_OUT_MESSAGE }),
    );
  }, timeoutMs);
  const abort = () => {
    request.destroy(abortReasonToError(signal?.reason));
  };
  const cleanup = () => {
    signal?.removeEventListener("abort", abort);
    clearTimeout(timeout);
  };
  request.on("error", (cause) => {
    cleanup();
    reject(cause);
  });
  request.on("close", cleanup);
  signal?.addEventListener("abort", abort, { once: true });
  return {
    clearHeaderTimeout: () => {
      clearTimeout(timeout);
    },
    cleanup,
  };
};

const toOutboundFailure = (cause: unknown): SafeOutboundFetchError =>
  SafeOutboundFetchError.is(cause)
    ? cause
    : new SafeOutboundFetchError({ message: "Outbound request failed", cause });

type SafeOutboundRedirectMode = "error" | "manual";

/**
 * `not-modified` is for a conditional read: a 304 is one of its answers, and
 * every other 3xx is refused as under `error`.
 */
export type SafeOutboundStreamRedirectMode =
  SafeOutboundRedirectMode | "not-modified";

const NOT_MODIFIED_STATUS = 304;

/** Whether a caller that asked for `redirect` gets no answer at `status`. */
export const isRefusedRedirect = (
  status: number,
  redirect: SafeOutboundStreamRedirectMode,
): boolean => {
  if (status < 300 || status >= 400) {
    return false;
  }
  switch (redirect) {
    case "error":
      return true;
    case "not-modified":
      return status !== NOT_MODIFIED_STATUS;
    case "manual":
      return false;
    default:
      redirect satisfies never;
      return panic("Unhandled redirect mode");
  }
};

/** The statuses that name another address to ask. */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([
  301, 302, 303, 307, 308,
]);

export const isRedirectStatus = (status: number): boolean =>
  REDIRECT_STATUSES.has(status);

// The caller vetted this whole set together. Keep it pinned while allowing
// Happy Eyeballs to select a reachable family without another DNS lookup.
const createPinnedLookup =
  ({
    addresses,
    primaryAddress,
  }: {
    addresses: readonly SafeOutboundAddress[];
    primaryAddress: SafeOutboundAddress;
  }): LookupFunction =>
  (_hostname, options, callback) => {
    if (options.all === true) {
      callback(
        null,
        addresses.map(({ address, family }) => ({ address, family })),
      );
      return;
    }
    callback(null, primaryAddress.address, primaryAddress.family);
  };

/**
 * A connection belongs to one request, as the address it is opened to does:
 * the request opens it and closes it when it is done. No agent shares it.
 */
const OWN_CONNECTION_OPTIONS = {
  agent: false,
  autoSelectFamily: true,
} as const satisfies Pick<RequestOptions, "agent"> &
  Pick<TcpSocketConnectOpts, "autoSelectFamily">;

/** Finite authentication metadata keeps a total deadline and a fixed 64 KiB cap. */
export type BoundedMetadataTransferPolicy = {
  readonly type: "bounded-metadata";
  readonly totalTimeoutMs: number;
};

const BOUNDED_METADATA_MAX_BYTES = 65_536;

type BoundedMetadataByteOptions = {
  transfer: BoundedMetadataTransferPolicy;
  maxBytes?: never;
  redirect?: never;
  timeout?: never;
  timeoutMs?: never;
  timeoutPolicy?: never;
};

type ByteTransferBudgetInput =
  | BoundedMetadataByteOptions
  | ({
      transfer?: never;
      maxBytes: number;
      redirect?: SafeOutboundRedirectMode | undefined;
    } & (
      | {
          timeoutMs: number;
          timeout?: never;
          timeoutPolicy?: "headers" | "total";
        }
      | {
          timeout: { type: "headers"; ms: number };
          timeoutMs?: never;
          timeoutPolicy?: never;
        }
    ));

const byteTransferBudget = (options: ByteTransferBudgetInput) => {
  if (options.transfer !== undefined) {
    return {
      maxBytes: BOUNDED_METADATA_MAX_BYTES,
      timeoutMs: options.transfer.totalTimeoutMs,
      timeoutPolicy: "total",
      redirect: "error",
    } as const;
  }
  if (options.timeout !== undefined) {
    return {
      maxBytes: options.maxBytes,
      timeoutMs: options.timeout.ms,
      timeoutPolicy: "headers",
      redirect: options.redirect ?? "error",
    } as const;
  }
  return {
    maxBytes: options.maxBytes,
    timeoutMs: options.timeoutMs,
    timeoutPolicy: options.timeoutPolicy ?? "total",
    redirect: options.redirect ?? "error",
  } as const;
};

type ResolvedAddressByteOptions = {
  addresses: readonly SafeOutboundAddress[];
  body?: SafeOutboundFetchBody | undefined;
  headers?: SafeOutboundHeaders | undefined;
  method?: string | undefined;
  signal?: AbortSignal | undefined;
  url: URL;
} & (
  | BoundedMetadataByteOptions
  | {
      transfer?: never;
      maxBytes: number;
      redirect?: SafeOutboundRedirectMode | undefined;
      timeoutMs: number;
      timeoutPolicy?: "headers" | "total";
    }
);

const executeResolvedAddressRequest = async (
  options: ResolvedAddressByteOptions,
): Promise<Result<SafeOutboundFetchResponse, SafeOutboundFetchError>> => {
  const { addresses, body, headers, method = "GET", signal, url } = options;
  const { maxBytes, timeoutMs, timeoutPolicy, redirect } =
    byteTransferBudget(options);
  const primaryAddress = addresses.at(0);
  if (!primaryAddress) {
    return Result.err(
      new SafeOutboundFetchError({ message: "No resolved address available" }),
    );
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return Result.err(
      new SafeOutboundFetchError({
        message: "Only HTTP and HTTPS URLs can be fetched",
      }),
    );
  }

  if (signal?.aborted === true) {
    return Result.err(toOutboundFailure(abortReasonToError(signal.reason)));
  }

  return await Result.tryPromise({
    try: async () =>
      await new Promise<SafeOutboundFetchResponse>((resolve, reject) => {
        const requestHeaders = outboundRequestHeaders(headers);
        const bodyBytes = bodyToBytes(body);
        let guards: RequestGuards | null = null;
        if (bodyBytes && !requestHeaders.has("Content-Length")) {
          requestHeaders.set("Content-Length", String(bodyBytes.byteLength));
        }

        const request = (
          url.protocol === "https:" ? requestHttps : requestHttp
        )(
          // oxlint-disable-next-line require-safe-outbound-target/require-safe-outbound-target -- this is the safe outbound boundary: the target was validated and its DNS answer pinned above
          {
            ...OWN_CONNECTION_OPTIONS,
            headers: headersToObject(requestHeaders),
            hostname: url.hostname,
            lookup: createPinnedLookup({ addresses, primaryAddress }),
            method,
            path: `${url.pathname}${url.search}`,
            port: url.port || undefined,
            protocol: url.protocol,
            servername: url.hostname,
          },
          (response) => {
            if (timeoutPolicy === "headers") {
              guards?.clearHeaderTimeout();
            }
            const status = response.statusCode ?? 0;
            const responseHeaders = headersFromIncoming(response.headers);
            response.on("error", (cause) => {
              guards?.cleanup();
              reject(cause);
            });

            if (isRefusedRedirect(status, redirect)) {
              response.destroy(
                new SafeOutboundFetchError({
                  message: "Redirects are not allowed",
                }),
              );
              return;
            }

            const chunks: Uint8Array[] = [];
            let total = 0;
            response.on("data", (chunk: Uint8Array) => {
              total += chunk.byteLength;
              if (total > maxBytes) {
                response.destroy(
                  new SafeOutboundFetchError({
                    message: RESPONSE_SIZE_LIMIT_MESSAGE,
                  }),
                );
                return;
              }
              chunks.push(chunk);
            });
            response.on("end", () => {
              guards?.cleanup();
              resolve({
                body: concatChunks(chunks, total),
                headers: responseHeaders,
                ok: status >= 200 && status < 300,
                status,
              });
            });
          },
        );
        guards = attachRequestGuards({ reject, request, signal, timeoutMs });

        if (bodyBytes) {
          request.write(bodyBytes);
        }
        request.end();
      }),
    catch: toOutboundFailure,
  });
};

const executeResolvedAddressStreamRequest = async ({
  addresses,
  body,
  headers,
  maxBytes,
  method = "GET",
  redirect = "error",
  signal,
  timeoutMs,
  url,
}: {
  addresses: readonly SafeOutboundAddress[];
  body?: SafeOutboundFetchBody | undefined;
  headers?: SafeOutboundHeaders | undefined;
  maxBytes: number;
  method?: string | undefined;
  redirect?: SafeOutboundStreamRedirectMode | undefined;
  signal?: AbortSignal | undefined;
  timeoutMs: number;
  url: URL;
}): Promise<
  Result<SafeOutboundFetchStreamResponse, SafeOutboundFetchError>
> => {
  const primaryAddress = addresses.at(0);
  if (!primaryAddress) {
    return Result.err(
      new SafeOutboundFetchError({ message: "No resolved address available" }),
    );
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return Result.err(
      new SafeOutboundFetchError({
        message: "Only HTTP and HTTPS URLs can be fetched",
      }),
    );
  }

  if (signal?.aborted === true) {
    return Result.err(toOutboundFailure(abortReasonToError(signal.reason)));
  }

  return await Result.tryPromise({
    try: async () =>
      await new Promise<SafeOutboundFetchStreamResponse>((resolve, reject) => {
        const requestHeaders = outboundRequestHeaders(headers);
        const bodyBytes = bodyToBytes(body);
        let guards: RequestGuards | null = null;
        if (bodyBytes && !requestHeaders.has("Content-Length")) {
          requestHeaders.set("Content-Length", String(bodyBytes.byteLength));
        }

        const request = (
          url.protocol === "https:" ? requestHttps : requestHttp
        )(
          // oxlint-disable-next-line require-safe-outbound-target/require-safe-outbound-target -- this is the safe outbound boundary: the target was validated and its DNS answer pinned above
          {
            ...OWN_CONNECTION_OPTIONS,
            headers: headersToObject(requestHeaders),
            hostname: url.hostname,
            lookup: createPinnedLookup({ addresses, primaryAddress }),
            method,
            path: `${url.pathname}${url.search}`,
            port: url.port || undefined,
            protocol: url.protocol,
            servername: url.hostname,
          },
          (response) => {
            guards?.clearHeaderTimeout();
            const status = response.statusCode ?? 0;
            const responseHeaders = headersFromIncoming(response.headers);

            if (isRefusedRedirect(status, redirect)) {
              reject(
                new SafeOutboundFetchError({
                  message: "Redirects are not allowed",
                }),
              );
              response.destroy();
              request.destroy();
              return;
            }

            resolve({
              body: responseBodyToReadableStream({
                maxBytes,
                request,
                response,
              }),
              headers: responseHeaders,
              ok: status >= 200 && status < 300,
              status,
            });
          },
        );
        guards = attachRequestGuards({ reject, request, signal, timeoutMs });

        if (bodyBytes) {
          request.write(bodyBytes);
        }
        request.end();
      }),
    catch: toOutboundFailure,
  });
};

const bodyToBytes = (
  body: SafeOutboundFetchBody | undefined,
): Uint8Array | null => {
  if (body === undefined) {
    return null;
  }

  if (typeof body === "string") {
    return new TextEncoder().encode(body);
  }

  if (body instanceof URLSearchParams) {
    return new TextEncoder().encode(body.toString());
  }

  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }

  return body;
};

const headersToObject = (headers: Headers): Record<string, string> =>
  Object.fromEntries(headers.entries());

const headersFromIncoming = (
  headers: Record<string, string | string[] | undefined>,
): Headers => {
  const result = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        result.append(key, item);
      }
      continue;
    }
    result.set(key, value);
  }
  return result;
};

const concatChunks = (
  chunks: readonly Uint8Array[],
  totalLength: number,
): ArrayBuffer => {
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
};

// The parts of the response and its request that the body stream reads, so a
// test can drive the stream with a stand-in response.
type ResponseBodySource = AsyncIterable<Uint8Array> & {
  destroy: (error?: Error) => unknown;
};

export const responseBodyToReadableStream = ({
  maxBytes,
  request,
  response,
}: {
  maxBytes: number;
  request: { destroy: () => unknown };
  response: ResponseBodySource;
}): ReadableStream<Uint8Array> => {
  let total = 0;
  // Set once the body has ended, failed or been cancelled: nothing reaches
  // the controller after that.
  let finished = false;
  // Read on demand: each pull takes the next chunk the response has, so a
  // reader that falls behind pauses the socket, and no event can write into
  // a stream that has already closed. A read settles to a Result, so one the
  // stream no longer waits for never rejects unhandled.
  const chunks: AsyncIterator<Uint8Array> = response[Symbol.asyncIterator]();
  const readNext = async () =>
    await Result.tryPromise({
      try: async () => await chunks.next(),
      catch: (cause) => cause,
    });
  // The first read starts now, which puts the iterator's error listener on
  // the response before any of its events can fire.
  let nextChunk = readNext();

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await nextChunk;
      if (finished) {
        return;
      }
      if (next.isErr()) {
        finished = true;
        controller.error(next.error);
        return;
      }
      if (next.value.done === true) {
        finished = true;
        controller.close();
        return;
      }
      const chunk = next.value.value;
      total += chunk.byteLength;
      if (total > maxBytes) {
        finished = true;
        const error = new SafeOutboundFetchError({
          message: RESPONSE_SIZE_LIMIT_MESSAGE,
        });
        response.destroy(error);
        request.destroy();
        controller.error(error);
        return;
      }
      controller.enqueue(chunk);
      nextChunk = readNext();
    },
    cancel() {
      finished = true;
      response.destroy();
      request.destroy();
    },
  });
};

const abortReasonToError = (reason: unknown): Error => {
  if (reason instanceof Error) {
    return reason;
  }

  return new SafeOutboundFetchError({
    message: "Request aborted",
    cause: reason,
  });
};

/**
 * Cheap synchronous URL shape check: HTTPS, no embedded credentials,
 * no hash fragment, no IP-literal hostnames in private, loopback,
 * link-local, multicast, or reserved ranges (IPv4 + IPv6), and no
 * reserved local hostnames (`localhost`, `*.local`, `*.internal`,
 * etc.). Does NOT resolve DNS — `validateOutboundFetchTarget` is the
 * full check that should gate any actual outbound request.
 */
export const parseSafeOutboundUrl = (
  rawUrl: string,
): Result<URL, SafeOutboundFetchError> =>
  parseOutboundUrl(rawUrl, OUTBOUND_PROTOCOL_POLICY.HTTPS_ONLY);

export const OUTBOUND_PROTOCOL_POLICY = {
  HTTP_AND_HTTPS: "http-and-https",
  HTTPS_ONLY: "https-only",
} as const;

type OutboundProtocolPolicy =
  (typeof OUTBOUND_PROTOCOL_POLICY)[keyof typeof OUTBOUND_PROTOCOL_POLICY];

const parseOutboundUrl = (
  rawUrl: string,
  protocolPolicy: OutboundProtocolPolicy,
  urlLength: OutboundUrlLength = OUTBOUND_URL_LENGTH.usual,
): Result<URL, SafeOutboundFetchError> => {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > maxUrlChars(urlLength)) {
    return Result.err(
      new SafeOutboundFetchError({ message: "URL is invalid" }),
    );
  }

  const valid = v.safeParse(v.pipe(v.string(), v.url()), trimmed);
  if (!valid.success) {
    return Result.err(
      new SafeOutboundFetchError({ message: "URL is invalid" }),
    );
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return Result.err(
      new SafeOutboundFetchError({ message: "URL is invalid" }),
    );
  }

  const isAllowedProtocol =
    url.protocol === "https:" ||
    (protocolPolicy === OUTBOUND_PROTOCOL_POLICY.HTTP_AND_HTTPS &&
      url.protocol === "http:");
  if (!isAllowedProtocol) {
    return Result.err(
      new SafeOutboundFetchError({
        message:
          protocolPolicy === OUTBOUND_PROTOCOL_POLICY.HTTPS_ONLY
            ? "URL must use HTTPS"
            : "URL must use HTTP or HTTPS",
      }),
    );
  }

  if (url.username !== "" || url.password !== "") {
    return Result.err(
      new SafeOutboundFetchError({
        message: "URL must not contain credentials",
      }),
    );
  }

  if (url.hash !== "") {
    return Result.err(
      new SafeOutboundFetchError({ message: "URL is not allowed" }),
    );
  }

  const rawHost = url.hostname.toLowerCase();
  if (rawHost === "") {
    return Result.err(
      new SafeOutboundFetchError({ message: "URL must include a hostname" }),
    );
  }

  // URL.hostname keeps brackets around IPv6 literals; strip them so
  // the IPv6 checks below see a bare address. For DNS names, also
  // strip a trailing dot (e.g. `localhost.`) which URL parsing
  // preserves but resolves identically to the bare name.
  const isIPv6Literal = rawHost.startsWith("[") && rawHost.endsWith("]");
  const host = isIPv6Literal ? rawHost.slice(1, -1) : trimTrailingDots(rawHost);

  if (BLOCKED_HOST_EXACT.has(host)) {
    return Result.err(
      new SafeOutboundFetchError({ message: "URL host is not allowed" }),
    );
  }

  for (const suffix of BLOCKED_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) {
      return Result.err(
        new SafeOutboundFetchError({ message: "URL host is not allowed" }),
      );
    }
  }

  if (isIPv6Literal || host.includes(":")) {
    if (isBlockedIPv6(host)) {
      return Result.err(
        new SafeOutboundFetchError({ message: "URL host is not allowed" }),
      );
    }
    return Result.ok(url);
  }

  const ipv4 = parseIPv4(host);
  if (ipv4 !== undefined && isBlockedIPv4(ipv4)) {
    return Result.err(
      new SafeOutboundFetchError({ message: "URL host is not allowed" }),
    );
  }

  return Result.ok(url);
};

export type OutboundFetchTarget = {
  addresses: SafeOutboundAddress[];
  url: URL;
};

/**
 * Which destinations a request may reach. `public` refuses every private,
 * loopback, link-local and reserved address. `operator-private-origins`
 * additionally admits the listed origins (scheme, host and port, as
 * `URL.origin` prints them) that the operator of a self-hosted deployment
 * configured in the API environment: such a request may use plain HTTP and
 * reach a private network (RFC 1918, carrier-grade NAT, IPv6 unique local)
 * or loopback address, never a link-local, multicast or reserved one. Any
 * other origin under it is held to `public`.
 */
export type OutboundNetworkPolicy =
  | { type: "public" }
  | { type: "operator-private-origins"; origins: readonly string[] };

const PUBLIC_NETWORK_POLICY = {
  type: "public",
} as const satisfies OutboundNetworkPolicy;

/** Whether `url` is one of the private origins `network` admits. */
export const isOperatorPrivateOrigin = (
  url: URL,
  network: OutboundNetworkPolicy,
): boolean => {
  switch (network.type) {
    case "public":
      return false;
    case "operator-private-origins":
      return network.origins.includes(url.origin);
    default:
      network satisfies never;
      return panic("Unhandled outbound network policy");
  }
};

/**
 * Shape check for an operator-listed origin: HTTP or HTTPS, no credentials,
 * no fragment. Host and address rules are the resolved-address check's.
 */
const parseOperatorOriginUrl = (
  rawUrl: string,
  network: OutboundNetworkPolicy,
): URL | undefined => {
  const url = URL.parse(rawUrl.trim());
  return url !== null &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.username === "" &&
    url.password === "" &&
    url.hash === "" &&
    rawUrl.length <= MAX_OUTBOUND_URL_LENGTH &&
    isOperatorPrivateOrigin(url, network)
    ? url
    : undefined;
};

type ResolveOutboundAddresses = (
  hostname: string,
) => Promise<Result<SafeOutboundAddress[], SafeOutboundFetchError>>;

/**
 * Full SSRF check: applies the selected protocol policy, then resolves DNS
 * and rejects targets whose resolved addresses fall in
 * any private, loopback, link-local, multicast, or reserved range.
 * The returned `addresses` are meant to be pinned into the actual
 * fetch (see `executeOutboundBytesRequest`) so DNS cannot be re-resolved
 * to an internal address between validation and the TCP connect.
 */
export const validateOutboundFetchTarget = async (
  rawUrl: string | URL,
  {
    network = PUBLIC_NETWORK_POLICY,
    protocolPolicy = OUTBOUND_PROTOCOL_POLICY.HTTPS_ONLY,
    resolveAddresses = resolveOutboundAddresses,
    signal,
    timeoutMs = 0,
    urlLength,
  }: {
    network?: OutboundNetworkPolicy | undefined;
    protocolPolicy?: OutboundProtocolPolicy;
    resolveAddresses?: ResolveOutboundAddresses;
    signal?: AbortSignal | undefined;
    timeoutMs?: number;
    urlLength?: OutboundUrlLength | undefined;
  } = {},
): Promise<Result<OutboundFetchTarget, SafeOutboundFetchError>> => {
  const operatorOrigin = parseOperatorOriginUrl(rawUrl.toString(), network);
  const parsed =
    operatorOrigin === undefined
      ? parseOutboundUrl(rawUrl.toString(), protocolPolicy, urlLength)
      : Result.ok(operatorOrigin);
  if (Result.isError(parsed)) {
    return Result.err(parsed.error);
  }
  const isAllowedAddress =
    operatorOrigin === undefined
      ? (address: string) => !isPrivateResolvedAddress(address)
      : isOperatorReachableAddress;

  const resolution = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async () => await resolveAddresses(parsed.value.hostname),
        { label: "outbound DNS resolution", signal, timeoutMs },
      ),
    catch: (cause) => {
      if (TimeoutError.is(cause)) {
        return new SafeOutboundFetchError({
          message: "Request timed out",
          cause,
        });
      }
      if (SafeOutboundFetchError.is(cause)) {
        return cause;
      }
      return new SafeOutboundFetchError({
        message: "URL host could not be resolved",
        cause,
      });
    },
  });
  if (Result.isError(resolution)) {
    return Result.err(resolution.error);
  }
  const addresses = resolution.value;
  if (Result.isError(addresses)) {
    return Result.err(addresses.error);
  }

  if (
    addresses.value.length === 0 ||
    addresses.value.some(({ address }) => !isAllowedAddress(address))
  ) {
    return Result.err(
      new SafeOutboundFetchError({ message: "URL host is not allowed" }),
    );
  }

  return Result.ok({ addresses: addresses.value, url: parsed.value });
};

type OutboundBytesRequestOptions = {
  body?: SafeOutboundFetchBody | undefined;
  headers?: SafeOutboundHeaders | undefined;
  method?: string | undefined;
  network?: OutboundNetworkPolicy | undefined;
  signal?: AbortSignal | undefined;
  url: string | URL;
} & (
  | BoundedMetadataByteOptions
  | ({
      transfer?: never;
      maxBytes: number;
      redirect?: SafeOutboundRedirectMode | undefined;
    } & (
      | { timeoutMs: number; timeout?: never }
      | { timeout: { type: "headers"; ms: number }; timeoutMs?: never }
    ))
);

const executeOutboundBytesRequest = async (
  options: OutboundBytesRequestOptions,
): Promise<Result<SafeOutboundFetchResponse, SafeOutboundFetchError>> => {
  const { body, headers, method, network, signal, url } = options;
  const budget = byteTransferBudget(options);
  const durationMs = budget.timeoutMs;
  const startedAt = Temporal.Now.instant().epochMilliseconds;
  const target = await validateOutboundFetchTarget(url, {
    network,
    signal,
    timeoutMs: durationMs,
  });
  if (Result.isError(target)) {
    return Result.err(target.error);
  }
  const remainingTimeoutMs =
    durationMs - (Temporal.Now.instant().epochMilliseconds - startedAt);
  if (remainingTimeoutMs <= 0) {
    return Result.err(
      new SafeOutboundFetchError({ message: "Request timed out" }),
    );
  }
  const resolved = {
    addresses: target.value.addresses,
    body,
    headers,
    method,
    signal,
    url: target.value.url,
  };
  if (options.transfer !== undefined) {
    return await executeResolvedAddressRequest({
      ...resolved,
      transfer: {
        type: "bounded-metadata",
        totalTimeoutMs: remainingTimeoutMs,
      },
    });
  }
  return await executeResolvedAddressRequest({
    ...resolved,
    maxBytes: budget.maxBytes,
    redirect: budget.redirect,
    timeoutMs: remainingTimeoutMs,
    timeoutPolicy: budget.timeoutPolicy,
  });
};

type OutboundStreamRequestOptions = {
  body?: SafeOutboundFetchBody | undefined;
  headers?: SafeOutboundHeaders | undefined;
  maxBytes: number;
  method?: string | undefined;
  network?: OutboundNetworkPolicy | undefined;
  redirect?: SafeOutboundStreamRedirectMode | undefined;
  signal?: AbortSignal | undefined;
  url: string | URL;
  urlLength?: OutboundUrlLength | undefined;
} & (
  | { timeoutMs: number; timeout?: never }
  | { timeout: { type: "headers"; ms: number }; timeoutMs?: never }
);

const executeOutboundStreamRequest = async ({
  body,
  headers,
  maxBytes,
  method,
  network,
  redirect,
  signal,
  timeout,
  timeoutMs: legacyTimeoutMs,
  url,
  urlLength,
}: OutboundStreamRequestOptions): Promise<
  Result<SafeOutboundFetchStreamResponse, SafeOutboundFetchError>
> => {
  const timeoutMs = timeout === undefined ? legacyTimeoutMs : timeout.ms;
  const startedAt = Temporal.Now.instant().epochMilliseconds;
  const target = await validateOutboundFetchTarget(url, {
    network,
    signal,
    timeoutMs,
    urlLength,
  });
  if (Result.isError(target)) {
    return Result.err(target.error);
  }
  const remainingTimeoutMs =
    timeoutMs - (Temporal.Now.instant().epochMilliseconds - startedAt);
  if (remainingTimeoutMs <= 0) {
    return Result.err(
      new SafeOutboundFetchError({ message: "Request timed out" }),
    );
  }

  return await executeResolvedAddressStreamRequest({
    addresses: target.value.addresses,
    body,
    headers,
    maxBytes,
    method,
    redirect,
    signal,
    timeoutMs: remainingTimeoutMs,
    url: target.value.url,
  });
};

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".intranet",
  ".private",
  ".corp",
  ".home",
  ".lan",
];

const BLOCKED_HOST_EXACT = new Set([
  "localhost",
  "ip6-localhost",
  "ip6-loopback",
]);

const trimTrailingDots = (s: string): string => {
  let end = s.length;
  while (end > 0 && s[end - 1] === ".") {
    end -= 1;
  }
  return end === s.length ? s : s.slice(0, end);
};

type IPv4 = readonly [number, number, number, number];

const parseOctet = (s: string): number | undefined => {
  if (s === "" || !/^\d+$/u.test(s)) {
    return undefined;
  }
  const n = Number(s);
  if (n < 0 || n > 255) {
    return undefined;
  }
  return n;
};

const parseIPv4 = (host: string): IPv4 | undefined => {
  const [s0, s1, s2, s3, ...rest] = host.split(".");
  if (
    rest.length > 0 ||
    s0 === undefined ||
    s1 === undefined ||
    s2 === undefined ||
    s3 === undefined
  ) {
    return undefined;
  }
  const o0 = parseOctet(s0);
  const o1 = parseOctet(s1);
  const o2 = parseOctet(s2);
  const o3 = parseOctet(s3);
  if (
    o0 === undefined ||
    o1 === undefined ||
    o2 === undefined ||
    o3 === undefined
  ) {
    return undefined;
  }
  return [o0, o1, o2, o3];
};

const isBlockedIPv4 = (ip: IPv4): boolean => {
  const [a, b] = ip;
  if (a === 0) {
    return true;
  } // 0.0.0.0/8
  if (a === 10) {
    return true;
  } // 10.0.0.0/8
  if (a === 127) {
    return true;
  } // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) {
    return true;
  } // link-local incl. AWS metadata
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  } // 172.16.0.0/12
  if (a === 192 && b === 168) {
    return true;
  } // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  } // 100.64.0.0/10 CGNAT
  if (a === 192 && b === 0 && ip[2] === 0) {
    return true;
  } // 192.0.0.0/24
  if (a === 192 && b === 0 && ip[2] === 2) {
    return true;
  } // TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) {
    return true;
  } // 198.18.0.0/15
  if (a === 198 && b === 51 && ip[2] === 100) {
    return true;
  } // TEST-NET-2
  if (a === 203 && b === 0 && ip[2] === 113) {
    return true;
  } // TEST-NET-3
  if (a >= 224 && a <= 239) {
    return true;
  } // 224.0.0.0/4 multicast
  if (a >= 240) {
    return true;
  } // 240.0.0.0/4 reserved + 255.255.255.255
  return false;
};

type IPv6 = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

const expandIPv6 = (host: string): IPv6 | undefined => {
  let hexadecimal = host;
  if (host.includes(".")) {
    const separator = host.lastIndexOf(":");
    const ipv4 = parseIPv4(host.slice(separator + 1));
    if (ipv4 === undefined) {
      return undefined;
    }
    const [a, b, c, d] = ipv4;
    hexadecimal = `${host.slice(0, separator + 1)}${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`;
  }

  const [left = "", right, ...extra] = hexadecimal.split("::");
  if (extra.length > 0) {
    return undefined;
  }
  const leading = left === "" ? [] : left.split(":");
  const trailing = right === undefined || right === "" ? [] : right.split(":");
  const missing = 8 - leading.length - trailing.length;
  if (right === undefined ? missing !== 0 : missing < 1) {
    return undefined;
  }
  const parts = [
    ...leading,
    ...Array.from({ length: missing }, () => "0"),
    ...trailing,
  ];
  if (parts.some((part) => !/^[0-9a-f]{1,4}$/iu.test(part))) {
    return undefined;
  }
  const [a, b, c, d, e, f, g, h] = parts.map((part) =>
    Number.parseInt(part, 16),
  );
  if (
    a === undefined ||
    b === undefined ||
    c === undefined ||
    d === undefined ||
    e === undefined ||
    f === undefined ||
    g === undefined ||
    h === undefined
  ) {
    return undefined;
  }
  return [a, b, c, d, e, f, g, h];
};

const ipv4FromHextets = (high: number, low: number): IPv4 => [
  Math.trunc(high / 256),
  high % 256,
  Math.trunc(low / 256),
  low % 256,
];

const IPV6_POLICY_VERDICT = {
  allow: "allow",
  block: "block",
  ipv4Tail: "ipv4-tail",
  ipv4SixToFour: "ipv4-six-to-four",
  ipv4Teredo: "ipv4-teredo",
} as const;

type IPv6Policy = {
  prefix: bigint;
  length: number;
  verdict: (typeof IPV6_POLICY_VERDICT)[keyof typeof IPV6_POLICY_VERDICT];
};

// IANA IPv6 special-purpose registry, last updated 2025-10-09.
// Globally reachable entries are allowed; non-global and deprecated entries
// are blocked. Mapped, WKP NAT64, 6to4 and Teredo apply the IPv4 policy.
// RFC 4291 also excludes deprecated IPv4-compatible space and multicast.
// https://www.iana.org/assignments/iana-ipv6-special-registry/
export const OUTBOUND_IPV6_POLICY = [
  {
    prefix: 0x00_00_00_00_00_00_00_00_00_00_00_00_00_00_00_01n,
    length: 128,
    verdict: IPV6_POLICY_VERDICT.block,
  },
  {
    prefix: 0x00_00_00_00_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 128,
    verdict: IPV6_POLICY_VERDICT.block,
  },
  {
    prefix: 0x00_00_00_00_00_00_00_00_00_00_ff_ff_00_00_00_00n,
    length: 96,
    verdict: IPV6_POLICY_VERDICT.ipv4Tail,
  },
  {
    prefix: 0x00_64_ff_9b_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 96,
    verdict: IPV6_POLICY_VERDICT.ipv4Tail,
  },
  {
    prefix: 0x00_64_ff_9b_00_01_00_00_00_00_00_00_00_00_00_00n,
    length: 48,
    verdict: IPV6_POLICY_VERDICT.block,
  },
  {
    prefix: 0x01_00_00_00_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 64,
    verdict: IPV6_POLICY_VERDICT.block,
  },
  {
    prefix: 0x01_00_00_00_00_00_00_01_00_00_00_00_00_00_00_00n,
    length: 64,
    verdict: IPV6_POLICY_VERDICT.block,
  },
  {
    prefix: 0x20_01_00_00_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 23,
    verdict: IPV6_POLICY_VERDICT.block,
  },
  {
    prefix: 0x20_01_00_00_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 32,
    verdict: IPV6_POLICY_VERDICT.ipv4Teredo,
  },
  {
    prefix: 0x20_01_00_01_00_00_00_00_00_00_00_00_00_00_00_01n,
    length: 128,
    verdict: IPV6_POLICY_VERDICT.allow,
  },
  {
    prefix: 0x20_01_00_01_00_00_00_00_00_00_00_00_00_00_00_02n,
    length: 128,
    verdict: IPV6_POLICY_VERDICT.allow,
  },
  {
    prefix: 0x20_01_00_01_00_00_00_00_00_00_00_00_00_00_00_03n,
    length: 128,
    verdict: IPV6_POLICY_VERDICT.allow,
  },
  {
    prefix: 0x20_01_00_02_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 48,
    verdict: IPV6_POLICY_VERDICT.block,
  },
  {
    prefix: 0x20_01_00_03_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 32,
    verdict: IPV6_POLICY_VERDICT.allow,
  },
  {
    prefix: 0x20_01_00_04_01_12_00_00_00_00_00_00_00_00_00_00n,
    length: 48,
    verdict: IPV6_POLICY_VERDICT.allow,
  },
  {
    prefix: 0x20_01_00_10_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 28,
    verdict: IPV6_POLICY_VERDICT.block,
  },
  {
    prefix: 0x20_01_00_20_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 28,
    verdict: IPV6_POLICY_VERDICT.allow,
  },
  {
    prefix: 0x20_01_00_30_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 28,
    verdict: IPV6_POLICY_VERDICT.allow,
  },
  {
    prefix: 0x20_01_0d_b8_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 32,
    verdict: IPV6_POLICY_VERDICT.block,
  },
  {
    prefix: 0x20_02_00_00_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 16,
    verdict: IPV6_POLICY_VERDICT.ipv4SixToFour,
  },
  {
    prefix: 0x26_20_00_4f_80_00_00_00_00_00_00_00_00_00_00_00n,
    length: 48,
    verdict: IPV6_POLICY_VERDICT.allow,
  },
  {
    prefix: 0x3f_ff_00_00_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 20,
    verdict: IPV6_POLICY_VERDICT.block,
  },
  {
    prefix: 0x5f_00_00_00_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 16,
    verdict: IPV6_POLICY_VERDICT.block,
  },
  {
    prefix: 0xfc_00_00_00_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 7,
    verdict: IPV6_POLICY_VERDICT.block,
  },
  {
    prefix: 0xfe_80_00_00_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 10,
    verdict: IPV6_POLICY_VERDICT.block,
  },
  {
    prefix: 0x00_00_00_00_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 96,
    verdict: IPV6_POLICY_VERDICT.block,
  },
  {
    prefix: 0xff_00_00_00_00_00_00_00_00_00_00_00_00_00_00_00n,
    length: 8,
    verdict: IPV6_POLICY_VERDICT.block,
  },
] as const satisfies readonly IPv6Policy[];

const IPV6_POLICY_BY_SPECIFICITY = OUTBOUND_IPV6_POLICY.toSorted(
  (left, right) => right.length - left.length,
);

const isBlockedIPv6 = (host: string): boolean => {
  const expanded = expandIPv6(host);
  if (expanded === undefined) {
    return true;
  }
  const address = expanded.reduce(
    (value, part) => value * 65_536n + BigInt(part),
    0n,
  );
  const policy = IPV6_POLICY_BY_SPECIFICITY.find(({ prefix, length }) => {
    const hostBits = 2n ** BigInt(128 - length);
    return address / hostBits === prefix / hostBits;
  });
  if (policy === undefined) {
    return false;
  }

  const tailHigh = expanded[6];
  const tailLow = expanded[7];
  const { verdict } = policy;
  switch (verdict) {
    case IPV6_POLICY_VERDICT.allow:
      return false;
    case IPV6_POLICY_VERDICT.block:
      return true;
    case IPV6_POLICY_VERDICT.ipv4Tail:
      return isBlockedIPv4(ipv4FromHextets(tailHigh, tailLow));
    case IPV6_POLICY_VERDICT.ipv4SixToFour:
      return isBlockedIPv4(ipv4FromHextets(expanded[1], expanded[2]));
    case IPV6_POLICY_VERDICT.ipv4Teredo:
      return isBlockedIPv4(
        ipv4FromHextets(0xff_ff - tailHigh, 0xff_ff - tailLow),
      );
    default:
      verdict satisfies never;
      return panic(`Unhandled IPv6 policy verdict: ${String(verdict)}`);
  }
};

const resolveOutboundAddresses = async (
  hostname: string,
): Promise<Result<SafeOutboundAddress[], SafeOutboundFetchError>> => {
  const normalizedHost =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;

  const literalFamily = isIP(normalizedHost);
  if (literalFamily !== 0) {
    return Result.ok([
      {
        address: normalizedHost,
        family: literalFamily === 6 ? 6 : 4,
      },
    ]);
  }

  const addresses = await Result.tryPromise({
    try: async () => await lookup(normalizedHost, { all: true }),
    catch: (cause) =>
      new SafeOutboundFetchError({
        message: "URL host could not be resolved",
        cause,
      }),
  });

  if (Result.isError(addresses)) {
    return Result.err(addresses.error);
  }

  return Result.ok(
    addresses.value.map(({ address, family }) => ({
      address,
      family: family === 6 ? 6 : 4,
    })),
  );
};

/**
 * The private ranges an operator-listed origin may resolve into: RFC 1918,
 * carrier-grade NAT (VPN overlays), loopback, and IPv6 unique local, with
 * IPv4-mapped IPv6 read as its IPv4 address. Link-local (cloud metadata),
 * multicast, unspecified and reserved addresses stay refused.
 */
const isOperatorPrivateIPv4 = ([a, b]: IPv4): boolean =>
  a === 10 ||
  a === 127 ||
  (a === 172 && b >= 16 && b <= 31) ||
  (a === 192 && b === 168) ||
  (a === 100 && b >= 64 && b <= 127);

const IPV6_LOOPBACK = [0, 0, 0, 0, 0, 0, 0, 1] as const;
/** fc00::/7: first hextets fc00 through fdff. */
const IPV6_UNIQUE_LOCAL_FIRST = { min: 0xfc_00, max: 0xfd_ff } as const;
const IPV4_MAPPED_MARKER = 0xff_ff;

const isOperatorPrivateIPv6 = (address: string): boolean => {
  const expanded = expandIPv6(address);
  if (expanded === undefined) {
    return false;
  }
  const [first] = expanded;
  if (
    expanded.every((part, index) => part === IPV6_LOOPBACK[index]) ||
    (first >= IPV6_UNIQUE_LOCAL_FIRST.min &&
      first <= IPV6_UNIQUE_LOCAL_FIRST.max)
  ) {
    return true;
  }
  return (
    expanded.slice(0, 5).every((part) => part === 0) &&
    expanded[5] === IPV4_MAPPED_MARKER &&
    isOperatorPrivateIPv4(ipv4FromHextets(expanded[6], expanded[7]))
  );
};

/**
 * The runtime credential endpoints this process may ask over plain HTTP: the
 * EC2 instance metadata service, the ECS task credential endpoint and the
 * EKS pod identity agent.
 */
const RUNTIME_CREDENTIAL_ADDRESSES = [
  "169.254.169.254",
  "169.254.170.2",
  "169.254.170.23",
  "fd00:ec2::23",
] as const;

/**
 * Addresses that hand out cloud credentials or instance metadata. A request
 * never reaches them, whatever an operator listed: the runtime's own
 * endpoints, the instance metadata service's IPv6 address, and the metadata
 * address of clouds that place it in carrier-grade NAT space.
 */
const CLOUD_METADATA_ADDRESSES = [
  ...RUNTIME_CREDENTIAL_ADDRESSES,
  "fd00:ec2::254",
  "100.100.100.200",
] as const;

/**
 * One spelling per address: dotted IPv4 (an IPv4-mapped IPv6 address reads as
 * its IPv4 address) or eight IPv6 hextets.
 */
const canonicalAddress = (address: string): string | undefined => {
  if (isIP(address) !== 6) {
    return parseIPv4(address)?.join(".");
  }
  const expanded = expandIPv6(address);
  if (expanded === undefined) {
    return undefined;
  }
  return expanded.slice(0, 5).every((part) => part === 0) &&
    expanded[5] === IPV4_MAPPED_MARKER
    ? ipv4FromHextets(expanded[6], expanded[7]).join(".")
    : expanded.map((part) => part.toString(16)).join(":");
};

const CLOUD_METADATA_ADDRESS_KEYS: ReadonlySet<string> = new Set(
  CLOUD_METADATA_ADDRESSES.map(
    (address) =>
      canonicalAddress(address) ??
      panic(`Cloud metadata address is not an IP address: ${address}`),
  ),
);

/** Whether `address`, in any spelling, is a cloud metadata address. */
const isCloudMetadataAddress = (address: string): boolean => {
  const key = canonicalAddress(address);
  return key === undefined || CLOUD_METADATA_ADDRESS_KEYS.has(key);
};

/**
 * An address an operator-listed origin may reach: public or private, never
 * a cloud metadata or credential address.
 */
const isOperatorReachableAddress = (address: string): boolean => {
  if (isCloudMetadataAddress(address)) {
    return false;
  }
  if (!isPrivateResolvedAddress(address)) {
    return true;
  }
  if (isIP(address) === 6) {
    return isOperatorPrivateIPv6(address);
  }
  const ipv4 = parseIPv4(address);
  return ipv4 !== undefined && isOperatorPrivateIPv4(ipv4);
};

const isPrivateResolvedAddress = (address: string): boolean => {
  const family = isIP(address);
  if (family === 6) {
    return isBlockedIPv6(address);
  }

  const ipv4 = parseIPv4(address);
  if (ipv4 === undefined) {
    return true;
  }

  return isBlockedIPv4(ipv4);
};

type PublicReadTransportRequestOptions = {
  capability: PublicReadIo;
  input: string | URL | Request;
  init: FetchWithTimeoutInit;
  fetcher?: Fetcher | undefined;
};

/** Registered public-read transports prove the origin before issuing this capability. */
export const fetchPublicReadRequest = async ({
  capability,
  input,
  init,
  fetcher,
}: PublicReadTransportRequestOptions): Promise<Response> => {
  const signals = [capability.signal, init.signal].filter(
    (candidate): candidate is AbortSignal => candidate !== undefined,
  );
  const signal = signals.length === 0 ? undefined : AbortSignal.any(signals);
  const request =
    fetcher === undefined ? fetchWithTimeout : createFetchWithTimeout(fetcher);
  // oxlint-disable-next-line require-safe-outbound-target/require-safe-outbound-target -- only the scoped owner calls this forwarder; registered capability issuers prove their destinations, enforced by public-read transport ownership
  return await request(input, { ...init, signal });
};

/**
 * Hosts that answer credential requests without TLS: the instance, ECS and EKS
 * metadata endpoints, and an agent on this machine. Spelled as `URL.hostname`
 * prints them, because that is what they are compared with.
 */
const PLAINTEXT_CREDENTIAL_HOSTS: ReadonlySet<string> = new Set([
  ...RUNTIME_CREDENTIAL_ADDRESSES.map((address) =>
    isIP(address) === 6 ? `[${address}]` : address,
  ),
  "127.0.0.1",
  "[::1]",
  "localhost",
]);

const isRuntimeCredentialUrl = (url: string): boolean => {
  const parsed = URL.parse(url);
  if (parsed === null) {
    return false;
  }
  return (
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" &&
      PLAINTEXT_CREDENTIAL_HOSTS.has(parsed.hostname))
  );
};

/**
 * Asks the credential endpoint of the runtime this process runs on. The
 * address is usually link-local, which the validated requests below refuse, so
 * this one has its own list of hosts and follows no redirect away from them.
 * Only `lib/aws/runtime-credentials` may import it
 * (`require-owned-public-read-transport`).
 */
export const fetchRuntimeCredentialEndpoint = async (
  url: string,
  init: FetchWithTimeoutInit,
  fetcher?: Fetcher,
): Promise<Result<Response, SafeOutboundFetchError>> => {
  if (!isRuntimeCredentialUrl(url)) {
    return Result.err(
      new SafeOutboundFetchError({
        message: "Credential endpoint address is not allowed",
      }),
    );
  }
  const request =
    fetcher === undefined ? fetchWithTimeout : createFetchWithTimeout(fetcher);
  return await Result.tryPromise({
    try: async () =>
      // oxlint-disable-next-line require-safe-outbound-target/require-safe-outbound-target -- the address was checked above: https, or a fixed credential host
      await request(url, { ...init, redirect: "error" }),
    catch: (cause) =>
      new SafeOutboundFetchError({
        message: "Credential endpoint request failed",
        cause,
      }),
  });
};

type FetchInput = Parameters<typeof fetch>[0];

const MAX_CONFINED_REDIRECTS = 20;

type ConfineGlobalFetchOptions = {
  admits: (url: URL) => boolean;
  /** Rejects the request that may not go to the address. */
  refuse: (url: URL) => Promise<never>;
};

/**
 * Local development only: from here on the process's global `fetch` reaches
 * the addresses `admits` lets pass and no other, redirects included.
 */
export const confineGlobalFetch = ({
  admits,
  refuse,
}: ConfineGlobalFetchOptions): void => {
  requireLocalDevOpen("A confined fetch");
  const unconfined = globalThis.fetch;

  const follow = async (
    input: FetchInput,
    init: RequestInit | undefined,
    redirectsLeft: number,
  ): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!admits(url)) {
      return await refuse(url);
    }
    const request = input instanceof Request ? input : undefined;
    const follows =
      (init?.redirect ?? request?.redirect ?? "follow") === "follow";
    // Followed by hand, so each address on the way is checked as well.
    const response = await unconfined(
      // oxlint-disable-next-line require-safe-outbound-target/require-safe-outbound-target -- `admits` let this address pass above; the function refuses to run outside local development
      input,
      follows ? { ...init, redirect: "manual" } : init,
    );
    const location = response.headers.get("location");
    if (!follows || !isRedirectStatus(response.status) || location === null) {
      return response;
    }
    await response.body?.cancel();
    const method = init?.method ?? request?.method ?? "GET";
    const next = new URL(location, url);
    if (
      !admits(next) ||
      redirectsLeft === 0 ||
      (method !== "GET" && method !== "HEAD")
    ) {
      return await refuse(next);
    }
    return await follow(
      next,
      {
        ...init,
        headers: new Headers(init?.headers ?? request?.headers),
        method,
      },
      redirectsLeft - 1,
    );
  };

  globalThis.fetch = Object.assign(
    async (input: FetchInput, init?: RequestInit) =>
      await follow(input, init, MAX_CONFINED_REDIRECTS),
    // Opens a connection ahead of a request; the request itself is enough.
    { preconnect: () => undefined },
  );
};

export const outboundRequests = {
  bytes: executeOutboundBytesRequest,
  stream: executeOutboundStreamRequest,
  resolvedBytes: executeResolvedAddressRequest,
  resolvedStream: executeResolvedAddressStreamRequest,
} as const;

type SafeAwsServiceFetchBytesOptions = Parameters<
  typeof executeOutboundBytesRequest
>[0];

/**
 * Sends a signed request to an AWS regional HTTPS endpoint (`*.amazonaws.com`)
 * through the canonical SSRF-checked, byte-bounded outbound transport.
 */
export const safeAwsServiceFetchBytes = async (
  options: SafeAwsServiceFetchBytesOptions,
) => {
  const parsed = Result.try(() =>
    typeof options.url === "string" ? new URL(options.url) : options.url,
  );
  if (
    parsed.isErr() ||
    parsed.value.protocol !== "https:" ||
    !parsed.value.hostname.endsWith(".amazonaws.com")
  ) {
    return Result.err(
      new SafeOutboundFetchError({
        message: "AWS service requests require an https://*.amazonaws.com URL",
      }),
    );
  }
  return await executeOutboundBytesRequest(options);
};

/**
 * Resolves DNS TXT records through the API's registered DNS owner so callers
 * outside this module do not import `node:dns/promises` directly.
 */
export const resolveDnsTxtRecords = async (
  hostname: string,
): Promise<string[][]> => {
  const resolver = new Resolver();
  return await resolver.resolveTxt(hostname);
};
