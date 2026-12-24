import type { MountedAuthEndpointPath } from "@/api/lib/auth/handoff-auth-endpoint-policy";
import type { ActingOrganizationEndpointPath } from "@/api/lib/auth/sso-organization-guard";

/**
 * What a request to an auth endpoint is compared by with the member its page
 * shows (`page-member.ts`):
 *
 * - `member`: the endpoint acts on the session's organization, so the page
 *   shows both that account and that organization;
 * - `account`: it acts on the signed-in account, whichever organization is
 *   open; a request without a session has nothing to compare.
 *
 * The others compare nothing, and are named by the reason.
 */
type PageComparison =
  | "member"
  | "account"
  /** Starts or completes a sign-in, by a code, a link or a provider's answer. */
  | "signs-in"
  /** Always possible, whatever the page shows. */
  | "signs-out"
  /** Tells the page which member the session has. */
  | "reads-session"
  /** How a page opens its own organization again. */
  | "opens-organization"
  /** Called by apps, directories and the server, never for a page. */
  | "own-credential"
  /** The same for everybody. */
  | "public";

/**
 * Every endpoint the auth server registers, except the organization endpoints
 * whose class follows from the organization they act on
 * (`ORGANIZATION_ENDPOINT_SSO`): those are `member`. A new endpoint does not
 * compile until it is in one of the two.
 */
export const AUTH_ENDPOINT_PAGE_COMPARISON = {
  "/.well-known/oauth-authorization-server": "public",
  "/.well-known/openid-configuration": "public",
  "/account-info": "account",
  "/admin/oauth2/create-client": "member",
  "/admin/oauth2/resources": "member",
  "/admin/oauth2/resources/:identifier": "member",
  "/admin/oauth2/resources/:identifier/clients/:client_id": "member",
  "/admin/oauth2/update-client": "member",
  "/agent-identity/create-user": "own-credential",
  "/api-key/create": "account",
  "/api-key/delete": "account",
  "/api-key/get": "account",
  "/api-key/list": "account",
  "/api-key/update": "account",
  "/auto-connect/create-user": "own-credential",
  "/callback/:id": "signs-in",
  "/change-email": "account",
  "/change-password": "account",
  "/delete-user": "account",
  "/delete-user/callback": "account",
  "/email-otp/change-email": "account",
  "/email-otp/check-verification-otp": "signs-in",
  "/email-otp/request-email-change": "account",
  "/email-otp/request-password-reset": "signs-in",
  "/email-otp/reset-password": "signs-in",
  "/email-otp/send-verification-otp": "signs-in",
  "/email-otp/sign-in-delivery": "signs-in",
  "/email-otp/verify-email": "signs-in",
  "/error": "public",
  "/forget-password/email-otp": "signs-in",
  "/get-access-token": "account",
  "/get-session": "reads-session",
  "/jwks": "public",
  "/link-social": "account",
  "/list-accounts": "account",
  "/list-sessions": "account",
  "/mcp-handoff/redeem": "signs-in",
  "/mcp-handoff/sessions": "account",
  // A consent, and a client registered in a browser, belong to the
  // organization the session has open.
  "/oauth2/authorize": "member",
  "/oauth2/client/rotate-keys": "member",
  "/oauth2/client/rotate-secret": "member",
  "/oauth2/consent": "member",
  "/oauth2/consent-info": "member",
  "/oauth2/continue": "member",
  "/oauth2/create-client": "member",
  "/oauth2/delete-client": "member",
  "/oauth2/delete-consent": "account",
  "/oauth2/end-session": "signs-out",
  "/oauth2/end-session/confirm": "signs-out",
  "/oauth2/get-client": "member",
  "/oauth2/get-clients": "member",
  "/oauth2/get-consent": "account",
  "/oauth2/get-consents": "account",
  "/oauth2/introspect": "own-credential",
  "/oauth2/public-client": "account",
  "/oauth2/public-client-prelogin": "public",
  "/oauth2/register": "member",
  "/oauth2/revoke": "own-credential",
  "/oauth2/token": "own-credential",
  "/oauth2/update-client": "member",
  "/oauth2/update-consent": "account",
  "/oauth2/userinfo": "own-credential",
  "/ok": "public",
  "/organization/accept-invitation": "account",
  "/organization/check-slug": "account",
  "/organization/create": "account",
  "/organization/get-invitation": "account",
  "/organization/list": "account",
  "/organization/list-user-invitations": "account",
  "/organization/reject-invitation": "account",
  "/organization/set-active": "opens-organization",
  "/refresh-token": "account",
  "/request-password-reset": "signs-in",
  "/reset-password": "signs-in",
  "/reset-password/:token": "signs-in",
  "/review-account/create-user": "own-credential",
  "/revoke-other-sessions": "account",
  "/revoke-session": "account",
  "/revoke-session-by-id": "account",
  "/revoke-sessions": "account",
  "/scim/v2/Groups": "own-credential",
  "/scim/v2/Groups/:groupId": "own-credential",
  "/scim/v2/ResourceTypes": "own-credential",
  "/scim/v2/ResourceTypes/:resourceTypeId": "own-credential",
  "/scim/v2/Schemas": "own-credential",
  "/scim/v2/Schemas/:schemaId": "own-credential",
  "/scim/v2/ServiceProviderConfig": "own-credential",
  "/scim/v2/Users": "own-credential",
  "/scim/v2/Users/:userId": "own-credential",
  "/send-verification-email": "signs-in",
  "/session-sign-ins": "account",
  "/session-sign-ins/map": "account",
  "/session-sign-ins/review": "account",
  "/sign-in-methods/send-otp": "account",
  "/sign-in/email": "signs-in",
  "/sign-in/email-otp": "signs-in",
  "/sign-in/social": "signs-in",
  "/sign-in/sso": "signs-in",
  "/sign-out": "signs-out",
  "/sign-up/email": "signs-in",
  "/social-link-hint": "signs-in",
  "/sso/callback/:providerId": "signs-in",
  "/sso/saml2/sp/acs/:providerId": "signs-in",
  "/sso/saml2/sp/metadata": "public",
  "/token": "account",
  // Without a session these complete a sign-in; with one they change its
  // account.
  "/two-factor/disable": "account",
  "/two-factor/enable": "account",
  "/two-factor/generate-backup-codes": "account",
  "/two-factor/get-totp-uri": "account",
  "/two-factor/send-otp": "account",
  "/two-factor/verify-backup-code": "account",
  "/two-factor/verify-otp": "account",
  "/two-factor/verify-totp": "account",
  "/unlink-account": "account",
  "/update-session": "account",
  "/update-user": "account",
  "/verify-email": "signs-in",
  "/verify-password": "account",
} as const satisfies Record<
  Exclude<MountedAuthEndpointPath, ActingOrganizationEndpointPath>,
  PageComparison
>;

const COMPARISON_BY_PATH: ReadonlyMap<string, PageComparison> = new Map(
  Object.entries(AUTH_ENDPOINT_PAGE_COMPARISON),
);

/** What the endpoint compares; both headers for any path not in the table. */
export const comparedForPage = (path: string): "member" | "account" | null => {
  const comparison = COMPARISON_BY_PATH.get(path) ?? "member";
  return comparison === "member" || comparison === "account"
    ? comparison
    : null;
};
