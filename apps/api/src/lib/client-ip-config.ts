export const SIGNUP_RATE_LIMIT_IP_SOURCE = {
  direct: "direct",
  trustedProxy: "trusted_proxy",
} as const;

export type SignupRateLimitIpSource =
  (typeof SIGNUP_RATE_LIMIT_IP_SOURCE)[keyof typeof SIGNUP_RATE_LIMIT_IP_SOURCE];

/** The header the API sets to the resolved client address on every request. */
export const AUTH_CLIENT_ADDRESS_HEADER = "x-stella-client-address";

/*
 * Headers the edge adds. The deployment configuration uses the same names;
 * rename a header on both sides in one change.
 *
 *   header                     API env key
 *   x-stella-origin-verify     STELLA_ORIGIN_VERIFY_SECRET
 *                             STELLA_ORIGIN_VERIFY_SECRET_PREVIOUS
 *   cloudfront-viewer-address  STELLA_CLIENT_ADDRESS_HEADER
 */

/** What the log names as the address of a read made for a page's reader. */
export const PAGE_BUILD_ADDRESS_SOURCE = "page_build";
