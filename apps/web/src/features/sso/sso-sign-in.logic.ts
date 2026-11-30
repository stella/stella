// Pure helpers for single sign-on on the sign-in page.

/** Search parameter that opens the sign-in page on one provider. */
export const SSO_SEARCH_PARAM = "sso";

/**
 * The `sso` value that opens the sign-in page on the signed-in member's own
 * organization, for a request its SSO requirement refused.
 */
export const SSO_MEMBER_REAUTH = "required";

/** Which providers a single sign-on screen offers. */
export type SsoProviderSource =
  { by: "providerId"; providerId: string } | { by: "member" };

const WORK_EMAIL_PATTERN = /^[^\s@]+@([^\s@]+\.[^\s@.]{2,})$/u;

/**
 * The address to look single sign-on up for, once what was typed reads as a
 * complete address: lower-cased and trimmed. Null while it is still partial.
 */
export const ssoLookupEmail = (typed: string): string | null => {
  const email = typed.trim().toLowerCase();
  return WORK_EMAIL_PATTERN.test(email) ? email : null;
};

type SsoSignInUrlsOptions = {
  origin: string;
  providerId: string;
  redirectTo: string;
};

/**
 * Where the provider's callback lands: the requested page on success, and
 * this provider's sign-in screen on failure, so the error names the
 * organization and offers the same provider again.
 */
export const ssoSignInUrls = ({
  origin,
  providerId,
  redirectTo,
}: SsoSignInUrlsOptions) => {
  const target = redirectTo.startsWith("/") ? redirectTo : "/";
  const errorUrl = new URL("/auth", origin);
  errorUrl.searchParams.set(SSO_SEARCH_PARAM, providerId);
  errorUrl.searchParams.set("redirectTo", target);
  return {
    callbackURL: `${origin}${target}`,
    errorCallbackURL: errorUrl.toString(),
  };
};
