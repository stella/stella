import type { OAuthClaimExtensionInput } from "@better-auth/oauth-provider";

import { findOAuthGrantIdentity } from "@/api/lib/oauth-connections";

export const OAUTH_GRANT_ID_CLAIM = "stella_grant_id";

/**
 * The trusted issuer a Claude auto-connect token came through. The token
 * claims hook stamps it only on a token whose grant carried the auto-connect
 * admission; while the organization still trusts that issuer, the claim
 * stands in for the organization's two-factor requirement on every request.
 */
export const AUTO_CONNECT_ISSUER_CLAIM = "stella_auto_connect_issuer";

/**
 * Pins a signed user access token to the consent row that authorized it.
 * `recorded` is the identity the token's grant just returned when it recorded
 * its granting session, so the row is not read again.
 */
export const getOAuthGrantIdentityClaims = async (
  { client, user, referenceId, sessionId }: OAuthClaimExtensionInput,
  recorded: { grant: { id: string; company: boolean } | undefined } | undefined,
  cliSignInMethod: (() => string | undefined) | undefined,
) => {
  if (!user || !referenceId) {
    return {};
  }

  const grant =
    recorded === undefined
      ? await findOAuthGrantIdentity({
          clientId: client.clientId,
          userId: user.id,
          referenceId,
          sessionId,
        })
      : recorded.grant;

  return grant
    ? {
        [OAUTH_GRANT_ID_CLAIM]: grant.id,
        ...(grant.company && cliSignInMethod
          ? { stella_sign_in_method: cliSignInMethod() ?? "organization-only" }
          : {}),
      }
    : {};
};
