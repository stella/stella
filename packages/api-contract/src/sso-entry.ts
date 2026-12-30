/**
 * Dependency-free SSO entry constants and callback error-code guard.
 *
 * Re-exported by `./sso` so startup error decoders and `/auth` route search
 * validation can read them without pulling SSO Valibot schemas into initial
 * chunks.
 */

/**
 * The error code a request answers with when its organization requires
 * single sign-on and the session was not created by that organization's
 * identity provider. Only that organization refuses the session: the
 * account stays signed in, and the client offers the organization's SSO
 * sign-in instead of signing out.
 */
export const SSO_SIGN_IN_REQUIRED_CODE = "sso_sign_in_required";

/** The organization list tells the picker when the sign-in limits its choices. */
export const ORGANIZATION_SIGN_IN_HEADER = "X-Stella-Organization-Sign-In";
export const ORGANIZATION_SIGN_IN_REQUIRED_CODE =
  "organization_sign_in_required";

/**
 * Disconnecting the only sign-in an organization that requires SSO admits
 * this member through.
 */
export const SSO_SIGN_IN_METHOD_REQUIRED_CODE = "sso_sign_in_method_required";

/**
 * Every refusal the organization's SSO settings answer with. Each one names
 * its own case, so the page can say what happened and what to do next.
 */
export const SSO_SETTINGS_REFUSAL_CODE = {
  /** The submitted provider settings are not valid. */
  invalidConfig: "invalid_config",
  /** Removing the last provider while the organization requires SSO. */
  lastProviderWhileRequired: "last_provider_while_required",
  /**
   * Removing a provider some member can sign in only through, while the
   * organization requires SSO.
   */
  providerInUseWhileRequired: "sso_provider_in_use_while_required",
  providerLimitReached: "sso_provider_limit_reached",
  domainLimitReached: "sso_domain_limit_reached",
  /** Requiring SSO before any identity provider is connected. */
  providerRequired: "sso_provider_required",
  /** Requiring SSO while some member has never signed in through it. */
  membersNotSignedIn: "sso_members_not_signed_in",
  providerNotFound: "provider_not_found",
  /** The connection ID is taken, or was saved with other values. */
  providerAlreadyExists: "provider_already_exists",
  domainNotFound: "domain_not_found",
  domainAlreadyExists: "domain_already_exists",
  /** Another organization has verified the domain. */
  domainVerifiedElsewhere: "domain_verified_elsewhere",
  domainDnsFailed: "sso_domain_dns_failed",
  oidcInvalidUrl: "sso_oidc_invalid_url",
  oidcInvalidDocument: "sso_oidc_invalid_document",
  oidcIssuerMismatch: "sso_oidc_issuer_mismatch",
  oidcUnsupportedIssuer: "sso_oidc_unsupported_issuer",
  oidcFetchFailed: "sso_oidc_fetch_failed",
  samlMetadataInvalidUrl: "sso_saml_metadata_invalid_url",
  samlMetadataInvalidDocument: "sso_saml_metadata_invalid_document",
  samlMetadataFetchFailed: "sso_saml_metadata_fetch_failed",
  pendingNotFound: "pending_not_found",
  seatLimitReached: "seat_limit_reached",
  /** The plan's member bound, or the most members any organization has. */
  memberLimitReached: "member_limit_reached",
  /** The provider the person asked to join through no longer exists. */
  requestProviderRemoved: "sso_request_provider_removed",
  /** Another administrator already approved or declined the request. */
  alreadyReviewed: "already_reviewed",
  scimTokenNotFound: "scim_token_not_found",
  scimTokenLimitReached: "scim_token_limit_reached",
  /** The token expired or ended before it could be revoked. */
  scimTokenNotActive: "scim_token_not_active",
  scimOperationFailed: "scim_operation_failed",
} as const;
export type SsoSettingsRefusalCode =
  (typeof SSO_SETTINGS_REFUSAL_CODE)[keyof typeof SSO_SETTINGS_REFUSAL_CODE];

/** Public error codes returned on the SSO callback redirect query string. */
export const SSO_CALLBACK_ERROR_CODES = [
  "sso_unavailable",
  "sso_protocol_unavailable",
  "sso_email_unverified",
  "sso_email_domain_not_allowed",
  "sso_account_link_unavailable",
  "sso_provider_replaced",
  "sso_nonce_mismatch",
  "sso_browser_mismatch",
  "sso_sign_in_failed",
] as const;

export type SsoCallbackErrorCode = (typeof SSO_CALLBACK_ERROR_CODES)[number];

const SSO_CALLBACK_ERROR_CODE_SET: ReadonlySet<string> = new Set(
  SSO_CALLBACK_ERROR_CODES,
);

export const isSsoCallbackErrorCode = (
  value: string,
): value is SsoCallbackErrorCode => SSO_CALLBACK_ERROR_CODE_SET.has(value);

export const SSO_PROVIDER_START_VALUE = "provider";
