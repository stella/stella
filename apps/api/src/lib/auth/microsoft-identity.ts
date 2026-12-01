/** The Microsoft identity platform tenant every personal Microsoft account signs in to. */
export const MICROSOFT_CONSUMER_TENANT_ID =
  "9188040d-6c67-4c5b-b112-36a304b66dad";

/** Hosts that issue Entra ID tokens in the global cloud (v2.0 and v1.0). */
const ENTRA_ISSUER_HOSTS: ReadonlySet<string> = new Set([
  "login.microsoftonline.com",
  "sts.windows.net",
]);

/**
 * The v2.0 issuer of one Entra ID tenant, exactly as the tenant's discovery
 * document and its ID tokens spell it: lowercase tenant id, no trailing slash.
 */
const ENTRA_TENANT_V2_ISSUER =
  /^https:\/\/login\.microsoftonline\.com\/(?<tenantId>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/v2\.0$/u;

/**
 * Which kind of OIDC issuer an Entra ID sign-in would use:
 *
 * - `not_entra`: any other identity provider;
 * - `tenant`: the v2.0 issuer of one organization tenant, the only Entra ID
 *   issuer a provider may be configured with;
 * - `not_tenant_specific`: every other Entra ID issuer, which a provider must
 *   never be configured with: the multi-tenant authorities (`common`,
 *   `organizations`, `consumers`, whose discovery publishes a `{tenantid}`
 *   placeholder), the personal-account tenant, and v1.0 issuers.
 */
export type EntraIssuer =
  | { type: "not_entra" }
  | { type: "tenant"; tenantId: string }
  | { type: "not_tenant_specific" };

export const classifyEntraIssuer = (issuer: string): EntraIssuer => {
  const host = URL.parse(issuer)?.hostname;
  if (host === undefined || !ENTRA_ISSUER_HOSTS.has(host)) {
    return { type: "not_entra" };
  }
  const tenantId = ENTRA_TENANT_V2_ISSUER.exec(issuer)?.groups?.["tenantId"];
  return tenantId === undefined || tenantId === MICROSOFT_CONSUMER_TENANT_ID
    ? { type: "not_tenant_specific" }
    : { type: "tenant", tenantId };
};
