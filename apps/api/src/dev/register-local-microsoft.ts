import { Result } from "better-result";

import {
  isRedirectStatus,
  outboundRequests,
  type OutboundUrlLength,
  SafeOutboundFetchError,
  validateOutboundFetchTarget,
} from "@/api/lib/safe-outbound-fetch";
import { requireLocalDevOpen } from "@/api/runtime-mode";

// Dev/test-only preload: no module may import it, and it refuses to load
// outside local development. Requests to Microsoft go to a stand-in on this
// computer, so the sign-in, the request and reading the answer all run.
// `x-forwarded-host` names the host that was asked, so the stand-in can answer
// with addresses on these hosts. Nothing else may leave this computer while it
// is loaded: a request to any other host is refused and named to the stand-in,
// whose list the journey expects to be empty.
requireLocalDevOpen("Local Microsoft");

const HOSTS: ReadonlySet<string> = new Set([
  "login.microsoftonline.com",
  "graph.microsoft.com",
  // Where the stand-in's upload and download addresses point.
  "local-microsoft.sharepoint.com",
]);
const STAND_IN_ORIGIN = "http://127.0.0.1:4010";
const REFUSED_PATH = "/refused";
const REPORT_TIMEOUT_MS = 2000;
const REPORT_MAX_BYTES = 1024;
const ADDRESSES = [{ address: "127.0.0.1", family: 4 }] as const;
/** What a Microsoft host resolves to for the ordinary checks; never asked. */
const CHECKED_ADDRESS = { address: "8.8.8.8", family: 4 } as const;
const LOOPBACK_IPV4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u;

/** URL parsing has already spelled every IPv4 form as four decimals. */
const isLoopback = (hostname: string): boolean =>
  hostname === "localhost" ||
  hostname === "[::1]" ||
  hostname === "::1" ||
  LOOPBACK_IPV4.test(hostname);

type OutboundRequests = typeof outboundRequests;
const replaceable: {
  -readonly [Method in keyof OutboundRequests]: OutboundRequests[Method];
} = outboundRequests;
const { bytes, resolvedBytes, resolvedStream, stream } = outboundRequests;

/** Refused hosts the stand-in has not heard of: it may not be up yet. */
const unreported: string[] = [];

const reportRefused = async () => {
  if (unreported.length === 0) {
    return;
  }
  const hosts = [...unreported];
  const reported = await resolvedBytes({
    addresses: ADDRESSES,
    body: JSON.stringify({ hosts }),
    headers: { "content-type": "application/json" },
    maxBytes: REPORT_MAX_BYTES,
    method: "POST",
    timeoutMs: REPORT_TIMEOUT_MS,
    url: new URL(`${STAND_IN_ORIGIN}${REFUSED_PATH}`),
  });
  if (Result.isOk(reported) && reported.value.ok) {
    unreported.splice(0, hosts.length);
  }
};

const refuse = async (host: string) => {
  unreported.push(host);
  await reportRefused();
  return new SafeOutboundFetchError({
    message: `${host} is not reachable from the local test stack`,
  });
};

type RequestTarget = {
  headers?: Headers | Record<string, string> | undefined;
  signal?: AbortSignal | undefined;
  url: string | URL;
  urlLength?: OutboundUrlLength | undefined;
};

/**
 * Where the request goes: `ordinary` for this computer's own services, whose
 * usual checks still apply, `stand-in` for Microsoft, `refused` otherwise.
 */
const routeOf = async ({
  headers: askedHeaders,
  signal,
  url,
  urlLength,
}: RequestTarget) => {
  const asked = URL.parse(url.toString());
  if (asked === null || isLoopback(asked.hostname)) {
    return { type: "ordinary" } as const;
  }
  const { host, pathname, protocol, search } = asked;
  if (protocol !== "https:" || !HOSTS.has(host)) {
    return { type: "refused", error: await refuse(host) } as const;
  }
  // The ordinary checks of the address, with only the name lookup answered.
  const checked = await validateOutboundFetchTarget(url, {
    resolveAddresses: async () =>
      await Promise.resolve(Result.ok([CHECKED_ADDRESS])),
    signal,
    urlLength,
  });
  if (Result.isError(checked)) {
    return { type: "refused", error: checked.error } as const;
  }
  await reportRefused();
  const headers = new Headers(askedHeaders);
  headers.set("x-forwarded-host", host);
  return {
    type: "stand-in",
    target: {
      addresses: ADDRESSES,
      headers,
      url: new URL(`${STAND_IN_ORIGIN}${pathname}${search}`),
    },
  } as const;
};

replaceable.bytes = async (options) => {
  const route = await routeOf(options);
  if (route.type === "ordinary") {
    return await bytes(options);
  }
  if (route.type === "refused") {
    return Result.err(route.error);
  }
  if (options.transfer !== undefined) {
    return await resolvedBytes({ ...options, ...route.target });
  }
  const { timeout, timeoutMs, ...request } = options;
  return await resolvedBytes({
    ...request,
    ...route.target,
    ...(timeout === undefined
      ? { timeoutMs }
      : { timeoutMs: timeout.ms, timeoutPolicy: timeout.type }),
  });
};

replaceable.stream = async (options) => {
  const route = await routeOf(options);
  if (route.type === "ordinary") {
    return await stream(options);
  }
  if (route.type === "refused") {
    return Result.err(route.error);
  }
  const { timeout, timeoutMs, ...request } = options;
  return await resolvedStream({
    ...request,
    ...route.target,
    timeoutMs: timeout === undefined ? timeoutMs : timeout.ms,
  });
};

// A caller that resolved the name itself connects to these addresses.
const staysLocal = (addresses: readonly { address: string }[]): boolean =>
  addresses.length > 0 && addresses.every(({ address }) => isLoopback(address));

replaceable.resolvedBytes = async (options) =>
  staysLocal(options.addresses)
    ? await resolvedBytes(options)
    : Result.err(await refuse(options.url.host));

replaceable.resolvedStream = async (options) =>
  staysLocal(options.addresses)
    ? await resolvedStream(options)
    : Result.err(await refuse(options.url.host));

// The API also asks its own services through the global `fetch`.
const nativeFetch = globalThis.fetch;
type FetchInput = Parameters<typeof fetch>[0];

/** Protocols that read from this process, not from a network. */
const IN_PROCESS_PROTOCOLS: ReadonlySet<string> = new Set([
  "blob:",
  "data:",
  "file:",
]);

const refusedFetchHost = ({ host, hostname, protocol }: URL) => {
  if (IN_PROCESS_PROTOCOLS.has(protocol)) {
    return null;
  }
  const local =
    (protocol === "http:" || protocol === "https:") && isLoopback(hostname);
  return local ? null : host || protocol;
};

const MAX_REDIRECTS = 20;

const followLocal = async (
  input: FetchInput,
  init: RequestInit | undefined,
  redirectsLeft: number,
): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : input);
  const refusedHost = refusedFetchHost(url);
  if (refusedHost !== null) {
    throw await refuse(refusedHost);
  }
  const request = input instanceof Request ? input : undefined;
  const follows =
    (init?.redirect ?? request?.redirect ?? "follow") === "follow";
  // Followed by hand, so each address on the way is checked as well.
  const response = await nativeFetch(
    // oxlint-disable-next-line require-safe-outbound-target/require-safe-outbound-target -- checked above to stay on this computer; only the local test stack loads this module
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
  const nextHost = refusedFetchHost(next);
  if (
    nextHost !== null ||
    redirectsLeft === 0 ||
    (method !== "GET" && method !== "HEAD")
  ) {
    throw await refuse(nextHost ?? next.host);
  }
  return await followLocal(
    next,
    {
      ...init,
      headers: new Headers(init?.headers ?? request?.headers),
      method,
    },
    redirectsLeft - 1,
  );
};

const localFetch = async (input: FetchInput, init?: RequestInit) =>
  await followLocal(input, init, MAX_REDIRECTS);
// Opens a connection ahead of a request; the request itself is enough here.
localFetch.preconnect = () => undefined;

globalThis.fetch = localFetch;
