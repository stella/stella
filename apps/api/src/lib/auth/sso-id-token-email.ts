import {
  entraOrganizationTenantId,
  isMicrosoftEmailVerified,
} from "@/api/lib/auth/microsoft-identity";
import { normalizeEmail } from "@/api/lib/email/normalized-email";

/**
 * Whether the provider's single Entra ID tenant issued this token: the
 * provider's issuer is the v2.0 issuer of one organization tenant, the token
 * carries that issuer and that tenant id. Every other Microsoft issuer is
 * refused: multi-tenant authorities, the personal-account tenant, v1.0
 * (`sts.windows.net`), sovereign clouds and External ID (`ciamlogin.com`).
 */
const isFromProviderEntraTenant = (
  claims: Record<string, unknown>,
  providerIssuer: string,
): boolean => {
  const tenantId = entraOrganizationTenantId(providerIssuer);
  return (
    tenantId !== undefined &&
    claims["iss"] === providerIssuer &&
    claims["tid"] === tenantId
  );
};

/**
 * The address a verified ID token vouches for, or undefined.
 *
 * - `email_verified: true` vouches for it with any provider.
 * - Without `email_verified` (Entra ID never sends it), a token from the
 *   provider's own Entra ID tenant vouches for it on the Microsoft rule all
 *   Microsoft sign-ins share (`xms_edov: true`, or the address in
 *   `verified_primary_email` / `verified_secondary_email`).
 * - Any other `email_verified` value never vouches.
 *
 * A B2B guest of the tenant passes this when its home tenant verified the
 * address's domain; the sign-in then admits it only for an address in one of
 * the organization's DNS-verified domains, like every other account.
 */
export const verifiedIdTokenEmail = (
  claims: Record<string, unknown>,
  providerIssuer: string,
) => {
  const email = claims["email"];
  if (typeof email !== "string") {
    return undefined;
  }
  const verified =
    "email_verified" in claims
      ? claims["email_verified"] === true
      : isFromProviderEntraTenant(claims, providerIssuer) &&
        isMicrosoftEmailVerified({ profile: claims, email });
  return verified ? normalizeEmail(email) : undefined;
};
