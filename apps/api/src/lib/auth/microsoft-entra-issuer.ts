/** The Microsoft identity platform tenant every personal Microsoft account signs in to. */
export const MICROSOFT_CONSUMER_TENANT_ID =
  "9188040d-6c67-4c5b-b112-36a304b66dad";

/**
 * The v2.0 issuer of one Entra ID tenant, exactly as the tenant's discovery
 * document and its ID tokens spell it: lowercase tenant id, no trailing slash.
 * The multi-tenant authorities (`common`, `organizations`, `consumers`) publish
 * a `{tenantid}` placeholder instead of an id, so they never match.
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
