import { isSsoCallbackErrorCode } from "@stll/api-contract/sso-entry";

import { SSO_MEMBER_REAUTH } from "@/features/sso/sso-sign-in.logic";
import type { SsoProviderSource } from "@/features/sso/sso-sign-in.logic";
import {
  getOauthHashFragment,
  getSignedOauthQueryFromHash,
  hasSignedOauthQuery,
} from "@/lib/oauth-provider";

/**
 * Where a signed-in visitor resumes an OAuth authorization request: the
 * organization step, carrying the signed query from the hash bridge or the
 * search string. Null when the URL carries no signed request.
 */
export const getOauthPostLoginRedirectTo = ({
  hash,
  searchStr,
}: {
  hash: string;
  searchStr: string;
}) => {
  const bridgedQuery = getSignedOauthQueryFromHash(hash);
  if (bridgedQuery) {
    return `/auth/organization#${getOauthHashFragment(bridgedQuery)}`;
  }

  if (!hasSignedOauthQuery(searchStr)) {
    return null;
  }

  return `/auth/organization${searchStr}`;
};

/** What the sign-in page shows, read from its search parameters. */
export type SignInScreen =
  | { type: "options" }
  | { type: "organization"; source: SsoProviderSource }
  | { type: "ssoError"; code: string; source: SsoProviderSource | null };

const ssoSourceOf = (sso: string | undefined): SsoProviderSource | null => {
  const value = sso?.trim() ?? "";
  if (value === "") {
    return null;
  }
  return value === SSO_MEMBER_REAUTH
    ? { by: "member" }
    : { by: "providerId", providerId: value };
};

/**
 * `?sso=<providerId>` is an organization's own sign-in link; an `error` the
 * SSO callback returns comes back on that same link, or bare as one of the
 * public SSO error codes. Any other `error` is not this page's to explain.
 */
export const signInScreen = ({
  sso,
  error,
}: {
  sso: string | undefined;
  error: string | undefined;
}): SignInScreen => {
  const source = ssoSourceOf(sso);
  const code = error?.trim() ?? "";
  if (code !== "" && (source !== null || isSsoCallbackErrorCode(code))) {
    return { type: "ssoError", code, source };
  }
  return source === null
    ? { type: "options" }
    : { type: "organization", source };
};
