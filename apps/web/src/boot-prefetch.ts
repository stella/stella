/**
 * Boot-time session read.
 *
 * A client-rendered document blocks on `GET /get-session` before it shows
 * anything, and the auth client sends it only once the entry, the client
 * runtime and the auth modules have loaded one after another. The root
 * document therefore runs `public/session-prefetch-init.js` (an external
 * async script: the CSP admits no inline one, and it must not hold the
 * parser), which sends the auth client's own session request and leaves it
 * in `globalThis.stellaBootSession`. The auth client's `customFetchImpl` (see
 * `lib/auth-client.ts`) hands that response to the first session read.
 *
 * The script acts only once per document, before the application reads the
 * session: while the parser still runs (`document.readyState === "loading"`)
 * and while `stellaBootSession` is unset. The first session read and every
 * auth mutation close it, so the script arriving late, or React inserting it
 * again on a client navigation (React 19 executes an inserted async script),
 * sends nothing. A read that finds no early request sends its own.
 *
 * Staleness guards:
 * - same request only: the early read is used only by a session read for the
 *   same URL; any other session read (`disableCookieCache`) discards it.
 * - consume-once: the first session read takes the slot, used or not.
 * - mutation fence: `discardBootPrefetch` drops the slot, and voids a read
 *   still waiting on it; the auth client calls it for every non-GET auth
 *   request (sign-in, sign-out, organization switch).
 * - never on public server-rendered documents: their responses are anonymous
 *   and shareable, and a pending sign-in handoff changes the session first,
 *   so the script sends nothing then, whether or not `handoff-init.js` has
 *   run yet (an async script may run first).
 */
import { panic } from "better-result";

import { getAnalytics } from "@/lib/analytics/provider";
import { sameOriginAuthBaseUrl } from "@/lib/api-origins";
import { isPublicSsrPath } from "@/lib/public-ssr-paths";

/** The early read's own stall budget: a stalled read must not hold the
 *  session read that waits on it longer than its own request would. */
const BOOT_SESSION_TIMEOUT_MS = 8000;

const SESSION_READ_PATH = "/get-session";
// better-auth's default `basePath`; the client is created with an origin only.
const AUTH_BASE_PATH = "/api/auth";

const BOOT_SESSION_SCRIPT = "/session-prefetch-init.js";

/** What `public/session-prefetch-init.js` leaves for the auth client. */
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

/** The script element that starts the read, with the request it sends. */
export const bootSessionScriptProps = ({
  sessionUrl,
  acceptLanguage,
}: BootSessionScriptOptions) => ({
  src: BOOT_SESSION_SCRIPT,
  "data-session-url": sessionUrl,
  "data-accept-language": acceptLanguage,
  "data-timeout-ms": String(BOOT_SESSION_TIMEOUT_MS),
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

const requestUrl = (input: string | URL | Request): URL =>
  new URL(input instanceof Request ? input.url : input, window.location.href);

/**
 * The early session response for this auth GET, or null when the request
 * must go out itself (not the early read's request, already taken, voided
 * by an auth mutation, or the early read failed).
 */
export const takeBootPrefetch = async (
  input: string | URL | Request,
): Promise<Response | null> => {
  const url = requestUrl(input);
  if (!url.pathname.endsWith(SESSION_READ_PATH)) {
    return null;
  }
  const early = globalThis.stellaBootSession;
  globalThis.stellaBootSession = CLOSED;
  if (early === undefined || early.status === "closed") {
    return null;
  }
  if (url.href !== requestUrl(early.url).href) {
    early.controller.abort();
    return null;
  }
  const taken = generation;
  const outcome = await early.outcome;
  if (taken !== generation) {
    return null;
  }
  switch (outcome.type) {
    case "response":
      return outcome.response;
    case "failed":
      getAnalytics().captureError(outcome.error, {
        fingerprintKey: "bootSessionRead:failure",
        scope: {
          type: "request",
          method: "GET",
          routeTemplate: `${AUTH_BASE_PATH}${SESSION_READ_PATH}`,
        },
      });
      return null;
    default:
      outcome satisfies never;
      return panic("Unknown boot session read outcome");
  }
};

/** Drop the early read. Called on any auth mutation so a pre-mutation
 *  response can never satisfy a post-mutation read. */
export const discardBootPrefetch = (): void => {
  generation += 1;
  const early = globalThis.stellaBootSession;
  if (early?.status === "pending") {
    early.controller.abort();
  }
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
