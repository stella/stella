import { panic } from "better-result";

import { PRODUCTION_SESSION_COOKIE_NAME } from "@stll/api-contract/session-cookie";
import {
  WEB_ROOT_SIGNED_IN_PATH,
  WEB_ROOT_SIGNED_OUT_PATH,
} from "@stll/api-contract/web-root";

/**
 * Who answers `/`, which only sends a visitor on:
 * - `server`: this server answers with a redirect before rendering, by
 *   whether the request carries the API's session cookie;
 * - `client`: the page renders and the root route's navigator reads the
 *   session in the browser.
 */
export type RootRedirectPolicy =
  { type: "server"; sessionCookieName: string } | { type: "client" };

type RootRedirectPolicyInput = {
  serverBuild: "development" | "production";
  browserApi: "same-origin" | "cross-origin";
};

/**
 * The server answers `/` only where it sees the session cookie under a name
 * it knows: the API is reached through this origin, so its cookies arrive
 * here, and runs outside local development, so the cookie has its production
 * name (a dev API names it per port). Anywhere else a missing cookie would
 * only mean an extra stop at sign-in, so the browser decides.
 */
export const rootRedirectPolicyFor = ({
  serverBuild,
  browserApi,
}: RootRedirectPolicyInput): RootRedirectPolicy =>
  serverBuild === "production" && browserApi === "same-origin"
    ? { type: "server", sessionCookieName: PRODUCTION_SESSION_COOKIE_NAME }
    : { type: "client" };

const ROOT_REDIRECT_TARGETS = {
  session: WEB_ROOT_SIGNED_IN_PATH,
  signIn: WEB_ROOT_SIGNED_OUT_PATH,
} as const;

const hasCookie = (cookieHeader: string | null, name: string): boolean =>
  cookieHeader?.split(";").some((pair) => {
    const separator = pair.indexOf("=");
    return (
      separator !== -1 &&
      pair.slice(0, separator).trim() === name &&
      pair.slice(separator + 1).trim() !== ""
    );
  }) ?? false;

/**
 * The redirect that answers a GET or HEAD of `/`, or null when this server
 * does not answer the request. The cookie is only looked for, never
 * validated: a stale one reaches `/chat`, whose guard sends the visitor to
 * sign in, and a session without an organization is sent on to pick one
 * there too. The query string travels along; the browser keeps the fragment.
 */
export const rootRedirect = (
  request: Request,
  policy: RootRedirectPolicy,
): Response | null => {
  switch (policy.type) {
    case "client":
      return null;
    case "server":
      return serverRootRedirect(request, policy.sessionCookieName);
    default:
      policy satisfies never;
      return panic(`Unhandled root redirect policy: ${String(policy)}`);
  }
};

const serverRootRedirect = (
  request: Request,
  sessionCookieName: string,
): Response | null => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return null;
  }
  const url = new URL(request.url);
  if (url.pathname !== "/") {
    return null;
  }
  const target = hasCookie(request.headers.get("cookie"), sessionCookieName)
    ? ROOT_REDIRECT_TARGETS.session
    : ROOT_REDIRECT_TARGETS.signIn;
  return new Response(null, {
    status: 302,
    headers: {
      // Relative, so the target never depends on the request's Host header.
      Location: `${target}${url.search}`,
      // The target depends on the cookie; the response policy keeps the
      // redirect out of every cache as well.
      Vary: "Cookie",
    },
  });
};
