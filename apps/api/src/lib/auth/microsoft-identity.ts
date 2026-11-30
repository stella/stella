import { normalizeEmail } from "@/api/lib/email/normalized-email";

/** The Microsoft identity platform tenant every personal Microsoft account signs in to. */
export const MICROSOFT_CONSUMER_TENANT_ID =
  "9188040d-6c67-4c5b-b112-36a304b66dad";

/**
 * The v2.0 issuer of one Entra ID tenant in the global cloud, exactly as the
 * tenant's discovery document and its ID tokens spell it: lowercase tenant
 * id, no trailing slash. The multi-tenant authorities (`common`,
 * `organizations`, `consumers`) publish a `{tenantid}` placeholder instead of
 * an id, so they never match; neither do v1.0 (`sts.windows.net`), sovereign
 * cloud or External ID (`ciamlogin.com`) issuers.
 */
const ENTRA_TENANT_V2_ISSUER =
  /^https:\/\/login\.microsoftonline\.com\/(?<tenantId>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/v2\.0$/u;

/**
 * The organization tenant a v2.0 Entra ID issuer names, or undefined for any
 * other issuer, including the personal-account tenant.
 */
export const entraOrganizationTenantId = (
  issuer: string,
): string | undefined => {
  const tenantId = ENTRA_TENANT_V2_ISSUER.exec(issuer)?.groups?.["tenantId"];
  return tenantId === MICROSOFT_CONSUMER_TENANT_ID ? undefined : tenantId;
};

type MicrosoftEmailClaims = {
  profile: Record<string, unknown> | undefined;
  email: string | undefined;
};

/**
 * Whether a Microsoft identity platform profile vouches for `email`, for
 * every Microsoft sign-in path. The profile's own `email` must be that
 * address. `email_verified: false` refuses; `email_verified: true`,
 * `xms_edov: true` (the domain is verified by the tenant the account lives
 * in), or the address in `verified_primary_email` / `verified_secondary_email`
 * accepts. Callers decide which tenant the profile may come from.
 */
export const isMicrosoftEmailVerified = ({
  profile,
  email,
}: MicrosoftEmailClaims): boolean => {
  if (!profile || !email) {
    return false;
  }
  const account = normalizeEmail(email);
  if (
    typeof profile["email"] !== "string" ||
    normalizeEmail(profile["email"]) !== account
  ) {
    return false;
  }
  if (profile["email_verified"] === false) {
    return false;
  }
  if (profile["email_verified"] === true || profile["xms_edov"] === true) {
    return true;
  }
  return [
    profile["verified_primary_email"],
    profile["verified_secondary_email"],
  ].some(
    (addresses) =>
      Array.isArray(addresses) &&
      addresses.some(
        (address: unknown) =>
          typeof address === "string" && normalizeEmail(address) === account,
      ),
  );
};
