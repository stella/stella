/**
 * Boot-time session read.
 *
 * A client-rendered document blocks on `GET /get-session` before it shows
 * anything, and the auth client sends it only once the entry, the client
 * runtime and the auth modules have loaded one after another. The root
 * document therefore carries a nonced inline script (`readSessionEarly`) at
 * the top of its head, which the parser runs on reaching it: it sends the
 * auth client's own session request and leaves it in
 * `globalThis.stellaBootSession`. The auth client's `customFetchImpl` (see
 * `lib/auth-client.ts`) hands that response to the first session read.
 *
 * The script acts once per document, before the application reads the
 * session, because it runs during parsing, before any module script, and
 * only while `stellaBootSession` is unset. React never runs an inline script
 * it inserts on the client (it creates the element through `innerHTML`), so
 * a client navigation to a private page sends nothing.
 *
 * Staleness guards:
 * - same request only: the early read is used only by a session read for the
 *   same URL; any other session read (`disableCookieCache`) discards it.
 * - consume-once: the first session read takes the slot, used or not.
 * - session fence: `discardBootPrefetch` drops the slot, and voids a read
 *   still waiting on it; the auth client calls it for every non-GET auth
 *   request (sign-in, sign-out, organization switch), and the session change
 *   listener before it reads the session again.
 * - never on public server-rendered documents: their responses are anonymous
 *   and shareable, and a pending sign-in handoff changes the session first,
 *   so the script sends nothing then, whether or not `handoff-init.js` has
 *   run yet.
 */
import { panic } from "better-result";

import { getAnalytics } from "@/lib/analytics/provider";
import { sameOriginAuthBaseUrl } from "@/lib/api-origins";
import { isPublicSsrPath } from "@/lib/public-ssr-paths";

/**
 * Stall budget for every auth request, and for the early session read.
 *
 * `require-fetch-timeout` only reaches first-party `fetch()` calls, so the
 * auth client's own transport is the one hole in that invariant: a wedged
 * connection (laptop sleep, network switch) leaves its promise pending
 * forever. `_protected.tsx`'s `beforeLoad` awaits the role query through
 * that transport, so an unbounded request there parks the route in its
 * pending component: a full-screen loader with nothing logged.
 *
 * Bounding the request rather than racing the promise matters: an abort
 * *settles* the query (as an error the prefetch swallows), so shell chrome
 * still mounts against a resolved cache instead of a still-in-flight one.
 *
 * Deliberately below `CRITICAL_QUERY_TIMEOUT_MS` (10s) so the transport
 * settles first and that outer race stays a backstop rather than the
 * mechanism. Note this budget only bounds a single attempt: the boot
 * queries in `routes/-queries.ts` opt out of retries so the worst case
 * stays one budget rather than four plus backoff. A session read served by
 * the early read waits at most this budget too, never one for each.
 */
export const AUTH_REQUEST_TIMEOUT_MS = 8000;

const TIMEOUT_ERROR = "TimeoutError";

const SESSION_READ_PATH = "/get-session";
// better-auth's default `basePath`; the client is created with an origin only.
const AUTH_BASE_PATH = "/api/auth";

/** What `readSessionEarly` leaves for the auth client. */
type BootSessionOutcome =
  { type: "response"; response: Response } | { type: "failed"; error: unknown };

/** Unset until the script sends the read or the application closes it. */
type BootSessionState =
  | {
      status: "pending";
      url: string;
      controller: AbortController;
      outcome: Promise<BootSessionOutcome>;
    }
  | { status: "closed" };

const CLOSED = { status: "closed" } as const satisfies BootSessionState;

declare global {
  var stellaBootSession: BootSessionState | undefined;
}

/** The auth client's session read for an auth base URL. */
export const sessionReadUrl = (authBaseUrl: string) =>
  `${authBaseUrl}${AUTH_BASE_PATH}${SESSION_READ_PATH}`;

type BootSessionScriptOptions = {
  sessionUrl: string;
  acceptLanguage: string;
};

/**
 * The document's inline script, serialized with `toString`: it may use only
 * its parameters and browser globals, never this module's bindings.
 */
const readSessionEarly = (
  script: HTMLOrSVGScriptElement | null,
  timeoutMs: number,
) => {
  if (globalThis.stellaBootSession) {
    return;
  }
  const data = script?.dataset;
  const url = data?.["sessionUrl"];
  const acceptLanguage = data?.["acceptLanguage"];
  // A pending sign-in handoff changes the session first: handoff-init.js
  // reports it once it has run, and until then its code is in the fragment.
  const handoff =
    globalThis.hasStellaHandoff?.() ||
    new URLSearchParams(globalThis.location.hash.slice(1)).has("sh");
  if (!url || !acceptLanguage || handoff) {
    return;
  }
  const controller = new AbortController();
  // The budget bounds the wait for response headers, as the auth client's;
  // the reason tells the auth client the read timed out (the name is the
  // DOM standard's, written out because the script cannot import).
  const timeout = setTimeout(() => {
    controller.abort(new DOMException("Fetch timed out", "TimeoutError"));
  }, timeoutMs);
  globalThis.stellaBootSession = {
    status: "pending",
    url,
    controller,
    // SAFETY: the script runs before any module and cannot import
    // fetchWithTimeout; it arms its own timer on this controller above.
    // oxlint-disable-next-line require-fetch-timeout/require-fetch-timeout
    outcome: fetch(url, {
      method: "GET",
      credentials: "include",
      headers: { "Accept-Language": acceptLanguage },
      signal: controller.signal,
    })
      .then(
        (response) => ({ type: "response", response }) as const,
        (error: unknown) => ({ type: "failed", error }) as const,
      )
      .finally(() => {
        clearTimeout(timeout);
      }),
  };
};

/** The inline script's text. */
export const BOOT_SESSION_SCRIPT_SOURCE = `(${readSessionEarly.toString()})(document.currentScript, ${String(AUTH_REQUEST_TIMEOUT_MS)});`;

/** The script element that starts the read, with the request it sends. */
export const bootSessionScriptProps = ({
  sessionUrl,
  acceptLanguage,
}: BootSessionScriptOptions) => ({
  // Request values travel in data attributes, which React escapes.
  // safe-html: this module's own function text, serialized above.
  dangerouslySetInnerHTML: { __html: BOOT_SESSION_SCRIPT_SOURCE },
  "data-session-url": sessionUrl,
  "data-accept-language": acceptLanguage,
});

type DocumentBootSessionOptions = {
  pathname: string;
  acceptLanguage: string;
};

/**
 * The script a document runs to start its session read, if any: only a
 * client-rendered document, and only when the browser calls auth on the web
 * app's own origin (`VITE_BROWSER_API_URL` is its `/api` mount).
 */
export const documentBootSessionScript = ({
  pathname,
  acceptLanguage,
}: DocumentBootSessionOptions) => {
  const authBaseUrl = sameOriginAuthBaseUrl();
  return isPublicSsrPath(pathname) || authBaseUrl === undefined
    ? undefined
    : bootSessionScriptProps({
        sessionUrl: sessionReadUrl(authBaseUrl),
        acceptLanguage,
      });
};

let generation = 0;
// The early read a session read is waiting on, so an auth mutation can end
// the wait at once.
let awaited: AbortController | undefined;

const requestUrl = (input: string | URL | Request): URL =>
  new URL(input instanceof Request ? input.url : input, window.location.href);

const fetchTimedOut = () => new DOMException("Fetch timed out", TIMEOUT_ERROR);

const isTimeout = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "name" in error &&
  error.name === TIMEOUT_ERROR;

/** What a session read does with the early read. */
type BootPrefetchResult =
  | { type: "response"; response: Response }
  // The early read ran out of its budget or the caller gave up: the read
  // fails as its own request would have.
  | { type: "rejected"; error: unknown }
  // Nothing usable: the request goes out itself.
  | { type: "send" };

const SEND = { type: "send" } as const satisfies BootPrefetchResult;

/** Arms a timer and returns its cancel; tests inject their own clock. */
type StartTimer = (onExpire: () => void, ms: number) => () => void;

const startRealTimer: StartTimer = (onExpire, ms) => {
  const timer = setTimeout(onExpire, ms);
  return () => clearTimeout(timer);
};

type EarlyWait =
  | BootSessionOutcome
  | { type: "budget-spent" }
  | { type: "caller-aborted"; reason: unknown };

type TakeBootPrefetchOptions = {
  /** The caller's own signal: an aborted caller is not held. */
  signal?: AbortSignal | null | undefined;
  startTimer?: StartTimer;
};

/**
 * What this auth GET does with the early session read. The first session
 * read takes it (used or not); a matching one waits for it, at most one
 * auth request budget from now. A network failure or an auth mutation
 * meanwhile sends the request itself; a spent budget or an aborted caller
 * fails the read, as its own request would.
 */
export const takeBootPrefetch = async (
  input: string | URL | Request,
  { signal, startTimer = startRealTimer }: TakeBootPrefetchOptions = {},
): Promise<BootPrefetchResult> => {
  const early = globalThis.stellaBootSession;
  // Without an open read there is nothing to take (and no URL to resolve
  // outside a browser); the first auth read closes it, so a script that
  // runs late sends nothing.
  if (early?.status !== "pending") {
    globalThis.stellaBootSession = CLOSED;
    return SEND;
  }
  const url = requestUrl(input);
  if (!url.pathname.endsWith(SESSION_READ_PATH)) {
    return SEND;
  }
  globalThis.stellaBootSession = CLOSED;
  if (url.href !== requestUrl(early.url).href) {
    early.controller.abort();
    return SEND;
  }
  const taken = generation;
  awaited = early.controller;
  let cancelTimer: (() => void) | undefined;
  let stopListening: (() => void) | undefined;
  const waited = await Promise.race<EarlyWait>([
    early.outcome,
    new Promise((resolve) => {
      cancelTimer = startTimer(
        () => resolve({ type: "budget-spent" }),
        AUTH_REQUEST_TIMEOUT_MS,
      );
    }),
    new Promise((resolve) => {
      if (!signal) {
        return;
      }
      const onAbort = () =>
        resolve({ type: "caller-aborted", reason: signal.reason });
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      stopListening = () => signal.removeEventListener("abort", onAbort);
    }),
  ]);
  cancelTimer?.();
  stopListening?.();
  awaited = undefined;
  if (taken !== generation) {
    return SEND;
  }
  switch (waited.type) {
    case "response":
      return { type: "response", response: waited.response };
    case "budget-spent": {
      const error = fetchTimedOut();
      early.controller.abort(error);
      return { type: "rejected", error };
    }
    case "caller-aborted":
      early.controller.abort(waited.reason);
      return { type: "rejected", error: waited.reason };
    case "failed":
      if (isTimeout(waited.error)) {
        return { type: "rejected", error: waited.error };
      }
      getAnalytics().captureError(waited.error, {
        fingerprintKey: "bootSessionRead:failure",
        scope: {
          type: "request",
          method: "GET",
          routeTemplate: `${AUTH_BASE_PATH}${SESSION_READ_PATH}`,
        },
      });
      return SEND;
    default:
      waited satisfies never;
      return panic("Unknown boot session read outcome");
  }
};

/**
 * Close the early read. Called whenever the session may have changed since
 * the document started it (an auth mutation, another tab's sign-in or
 * sign-out, a page restored from the back/forward cache), so a stale
 * response can never satisfy a later read; a read waiting on it sends its
 * own request at once.
 */
export const discardBootPrefetch = (): void => {
  generation += 1;
  const early = globalThis.stellaBootSession;
  if (early?.status === "pending") {
    early.controller.abort();
  }
  awaited?.abort();
  awaited = undefined;
  globalThis.stellaBootSession = CLOSED;
};

/**
 * The method that decides between consuming the early read (GET) and fencing
 * it (mutation). A `Request` input carries its own method, which `init` may
 * omit entirely; missing that would let a POST slip past the mutation fence
 * and a later GET consume stale pre-mutation data.
 */
export const resolveRequestMethod = (
  input: string | URL | Request,
  init: RequestInit | undefined,
): string =>
  (
    init?.method ??
    (input instanceof Request ? input.method : undefined) ??
    "GET"
  ).toUpperCase();
