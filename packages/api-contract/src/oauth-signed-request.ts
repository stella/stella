// The provider hands its sign-in, organization and consent pages a signed
// copy of the client's authorization request; each page posts it back
// unchanged, and the provider refuses a copy past its expiry.

/**
 * What the provider adds when it signs: the signature, its expiry, and its
 * own bookkeeping (`ba_*`).
 */
const isSigningParameter = (name: string): boolean =>
  name === "sig" || name === "exp" || name.startsWith("ba_");

/**
 * The client's own authorization request inside a signed copy. Sent to the
 * authorization endpoint again, it starts the same request afresh with a new
 * signature: how a page recovers a copy that expired while the visitor was
 * away, at the identity provider say. It grants nothing by itself: the
 * endpoint checks the client, its redirect URI and the PKCE challenge again,
 * and consent still follows.
 */
export const authorizationRequestOf = (
  signedQuery: string,
): URLSearchParams => {
  const request = new URLSearchParams();
  for (const [name, value] of new URLSearchParams(signedQuery)) {
    if (!isSigningParameter(name)) {
      request.append(name, value);
    }
  }
  return request;
};
