import * as v from "valibot";

import {
  type OAuthConsentClient,
  VERIFIED_OAUTH_CLIENT_BRANDS,
} from "@stll/api-contract";
import { authorizationRequestOf } from "@stll/api-contract/oauth-signed-request";

import { returnPathOf } from "@/lib/redirect";

const OAUTH_SIGNATURE_PARAM = "sig";
const OAUTH_QUERY_HASH_PARAM = "oauth_query";

export const hasSignedOauthQuery = (search: string) => {
  const query = search.startsWith("?") ? search.slice(1) : search;
  if (query.length === 0) {
    return false;
  }

  return new URLSearchParams(query).has(OAUTH_SIGNATURE_PARAM);
};

export const getSignedOauthQueryFromHash = (hash: string): string | null => {
  const fragment = hash.startsWith("#") ? hash.slice(1) : hash;
  if (fragment.length === 0) {
    return null;
  }

  const query = new URLSearchParams(fragment).get(OAUTH_QUERY_HASH_PARAM);
  if (!query || !hasSignedOauthQuery(query)) {
    return null;
  }

  return query;
};

/** The signed OAuth request a page received, from the hash bridge or its query. */
export const getSignedOauthQuery = ({
  hash,
  searchStr,
}: {
  hash: string;
  searchStr: string;
}): string | null => {
  const bridgedQuery = getSignedOauthQueryFromHash(hash);
  if (bridgedQuery) {
    return bridgedQuery;
  }

  return hasSignedOauthQuery(searchStr) ? searchStr.replace(/^\?/u, "") : null;
};

/**
 * Whether the client asked for this interaction with `prompt`: `login` for a
 * fresh sign-in even with a session, `select_account` for the account and
 * organization step even with a single membership.
 */
export const hasOauthPrompt = (
  signedQuery: string | null,
  prompt: "login" | "select_account",
): boolean =>
  signedQuery !== null &&
  (new URLSearchParams(signedQuery).get("prompt") ?? "")
    .split(" ")
    .includes(prompt);

const DESTINATION_BASE = "https://destination.invalid";

/**
 * The page a sign-in destination resumes an authorization on, when the
 * destination carries the signed OAuth request (in its fragment or query).
 *
 * Sign-in steps hand the request on inside `redirectTo`, where no auth call
 * reads it. A page that receives such a destination goes there first, so the
 * request is on the page itself before any step acts on it.
 */
export const getOauthContinuationHref = (
  redirectTo: string | undefined,
): string | null => {
  if (redirectTo === undefined || !URL.canParse(redirectTo, DESTINATION_BASE)) {
    return null;
  }
  const url = new URL(redirectTo, DESTINATION_BASE);
  if (url.origin !== DESTINATION_BASE) {
    return null;
  }
  const carriesRequest =
    getSignedOauthQueryFromHash(url.hash) !== null ||
    hasSignedOauthQuery(url.search);
  return carriesRequest ? `${url.pathname}${url.search}${url.hash}` : null;
};

/**
 * The provider's answer to a page posting a signed request it no longer
 * accepts: in practice one past its expiry, the visitor having spent longer
 * than that between the client opening the page and this step (at an
 * identity provider's multi-factor prompt, say).
 */
const OAUTH_SIGNED_QUERY_REFUSED = "invalid_signature";

export const isSignedOauthQueryRefusal = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "error" in error &&
  error.error === OAUTH_SIGNED_QUERY_REFUSED;

/**
 * A fresh copy refused this soon after a restart is no expiry; restarting
 * again would loop, so the page shows the refusal instead.
 */
export const OAUTH_RESTART_COOLDOWN_MS = 60_000;

/**
 * Where a page goes when the provider refuses the signed request it holds:
 * the authorization endpoint with the client's own request, which signs a
 * fresh copy and resumes where the browser's session stands. Null when the
 * page holds no signed request, or restarted one within the cooldown.
 */
export const getOauthRestartHref = ({
  authBaseUrl,
  hash,
  searchStr,
  lastRestartAt,
  now,
}: {
  /** The auth API's base, as the auth client calls it. */
  authBaseUrl: string;
  hash: string;
  searchStr: string;
  lastRestartAt: number | null;
  now: number;
}): string | null => {
  const signedQuery = getSignedOauthQuery({ hash, searchStr });
  if (
    signedQuery === null ||
    (lastRestartAt !== null && now - lastRestartAt < OAUTH_RESTART_COOLDOWN_MS)
  ) {
    return null;
  }
  return `${authBaseUrl}/oauth2/authorize?${authorizationRequestOf(signedQuery).toString()}`;
};

export const getOauthHashFragment = (query: string): string => {
  const fragment = new URLSearchParams();
  fragment.set(OAUTH_QUERY_HASH_PARAM, query);
  return fragment.toString();
};

/**
 * The page a signed-in step interrupts, as its `redirectTo`: path and query
 * and, when the page holds a signed OAuth request in its fragment, that
 * request, so the authorization resumes once the step is done. Any other
 * fragment stays behind.
 */
export const interruptedPathOf = (location: {
  hash: string;
  pathname: string;
  searchStr: string;
}): string => {
  const returnPath = returnPathOf(location);
  const bridgedQuery = getSignedOauthQueryFromHash(location.hash);
  return bridgedQuery === null
    ? returnPath
    : `${returnPath}#${getOauthHashFragment(bridgedQuery)}`;
};

/**
 * Where switching accounts on an OAuth step leads once the current account is
 * signed out: sign-in carrying the same signed OAuth request, or, for a page
 * reached without one, back to that page after sign-in.
 */
export const getOauthAccountSwitchHref = ({
  hash,
  pathname,
  search,
}: {
  hash: string;
  pathname: string;
  search: string;
}): string => {
  const bridgedQuery = getSignedOauthQueryFromHash(hash);
  if (bridgedQuery) {
    return `/auth#${getOauthHashFragment(bridgedQuery)}`;
  }

  return `/auth?${new URLSearchParams({ redirectTo: pathname + search })}`;
};

export const getOauthRedirectUrl = (value: unknown): string | null => {
  if (typeof value !== "object" || value === null) {
    return null;
  }

  if ("url" in value && typeof value.url === "string" && value.url.length > 0) {
    return value.url;
  }

  if (
    "redirect_uri" in value &&
    typeof value.redirect_uri === "string" &&
    value.redirect_uri.length > 0
  ) {
    return value.redirect_uri;
  }

  return null;
};

const oauthConsentClientSchema = v.variant("type", [
  v.object({
    type: v.literal("verified"),
    brand: v.picklist(VERIFIED_OAUTH_CLIENT_BRANDS),
  }),
  v.object({
    type: v.literal("verified_unbranded"),
    name: v.nullable(v.string()),
  }),
  v.object({
    type: v.literal("unverified"),
    name: v.nullable(v.string()),
  }),
]) satisfies v.GenericSchema<unknown, OAuthConsentClient>;

export const oauthConsentInfoSchema = v.object({
  client: oauthConsentClientSchema,
  redirectTargets: v.array(v.string()),
  clientIdHost: v.nullable(v.string()),
});

export type OAuthConsentInfo = v.InferOutput<typeof oauthConsentInfoSchema>;
