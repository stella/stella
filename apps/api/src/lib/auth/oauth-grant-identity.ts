import type { OAuthClaimExtensionInput } from "@better-auth/oauth-provider";

import { findOAuthGrantIdentity } from "@/api/lib/oauth-connections";

export const OAUTH_GRANT_ID_CLAIM = "stella_grant_id";

/**
 * Pins a signed user access token to the consent row that authorized it.
 * `recorded` is the identity the token's grant just returned when it recorded
 * its granting session, so the row is not read again.
 */
export const getOAuthGrantIdentityClaims = async (
  { client, user, referenceId }: OAuthClaimExtensionInput,
  recorded?: { grant: { id: string } | undefined },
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
        })
      : recorded.grant;

  return grant ? { [OAUTH_GRANT_ID_CLAIM]: grant.id } : {};
};
