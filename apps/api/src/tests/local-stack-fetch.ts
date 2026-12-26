import { isLoopback, refusalOwner } from "@/api/dev/local-stack-refusals";
import { isRedirectStatus } from "@/api/lib/safe-outbound-fetch";
import { requireLocalDevOpen } from "@/api/runtime-mode";

// A preload of the browser test stack (`.github/actions/setup-e2e-stack`), and
// of nothing else: no module may import it, and it refuses to load outside
// local development. The API asks its own services through the global `fetch`,
// which the stand-in for Microsoft does not see, so here it is held to this
// computer, every redirect included. The stand-in's preload loads first and
// names what is refused; neither starts without the other.
requireLocalDevOpen("Local stack fetch");

const refuse = refusalOwner();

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

// oxlint-disable-next-line no-global-fetch-replacement/no-global-fetch-replacement -- a preload of the browser test stack holds the global fetch for the life of the process; the test-fetch owner needs bun:test
globalThis.fetch = localFetch;
