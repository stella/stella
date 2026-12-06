/**
 * How the API's session cookie is named. The API configures better-auth from
 * these values; the web server reads the same name to answer `/` before
 * rendering, so the two cannot drift apart.
 */

/** better-auth prepends this to every cookie name when `useSecureCookies` is on. */
const SECURE_COOKIE_PREFIX = "__Secure-";

/** better-auth names the session cookie `<prefix>.session_token`. */
export const SESSION_COOKIE_SUFFIX = ".session_token";

export type AuthCookiePolicy = {
  cookiePrefix: string;
  useSecureCookies: boolean;
};

/** The cookie settings of an API outside local development. */
export const PRODUCTION_AUTH_COOKIE_POLICY = {
  cookiePrefix: "better-auth",
  useSecureCookies: true,
} as const satisfies AuthCookiePolicy;

export const sessionCookieNameFor = ({
  cookiePrefix,
  useSecureCookies,
}: AuthCookiePolicy): string =>
  `${useSecureCookies ? SECURE_COOKIE_PREFIX : ""}${cookiePrefix}${SESSION_COOKIE_SUFFIX}`;

/** The session cookie an API outside local development sets. */
export const PRODUCTION_SESSION_COOKIE_NAME = sessionCookieNameFor(
  PRODUCTION_AUTH_COOKIE_POLICY,
);
