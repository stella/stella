import { entraOrganizationTenantId } from "@/api/lib/auth/microsoft-entra-issuer";
import { normalizeEmail } from "@/api/lib/email/normalized-email";

/**
 * Whether a signed Entra ID token vouches for its `email`. Entra never sends
 * `email_verified`; `xms_edov` says the address's domain is verified by the
 * tenant the account lives in. That only binds the address when the token
 * comes from the one tenant the provider is configured for: the provider's
 * issuer names a single organization tenant, the token carries that issuer
 * and that tenant id, and `xms_edov` is the JSON boolean `true`.
 */
const isEntraDomainVerified = (
  claims: Record<string, unknown>,
  providerIssuer: string,
): boolean => {
  const tenantId = entraOrganizationTenantId(providerIssuer);
  return (
    tenantId !== undefined &&
    claims["iss"] === providerIssuer &&
    claims["tid"] === tenantId &&
    claims["xms_edov"] === true
  );
};

/**
 * The address a verified ID token vouches for, or undefined. A token that
 * says `email_verified: true` vouches for it with any provider. A token
 * without `email_verified` vouches for it only on the Entra ID terms above;
 * one that sends `email_verified` with any other value never does.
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
      : isEntraDomainVerified(claims, providerIssuer);
  return verified ? normalizeEmail(email) : undefined;
};
