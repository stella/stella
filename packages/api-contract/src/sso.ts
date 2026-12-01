import * as v from "valibot";

import { displayNameSchema } from "./display-name";

/**
 * The error code a request answers with when its organization requires
 * single sign-on and the session was not created by that organization's
 * identity provider. Only that organization refuses the session: the
 * account stays signed in, and the client offers the organization's SSO
 * sign-in instead of signing out.
 */
export const SSO_SIGN_IN_REQUIRED_CODE = "sso_sign_in_required";

/** Supported SSO protocols. */
/**
 * Every refusal the organization's SSO settings answer with. Each one names
 * its own case, so the page can say what happened and what to do next.
 */
export const SSO_SETTINGS_REFUSAL_CODE = {
  /** The submitted provider settings are not valid. */
  invalidConfig: "invalid_config",
  /** Removing the last provider while the organization requires SSO. */
  lastProviderWhileRequired: "last_provider_while_required",
  /** Requiring SSO before any identity provider is connected. */
  providerRequired: "sso_provider_required",
  /** Requiring SSO while some member has never signed in through it. */
  membersNotSignedIn: "sso_members_not_signed_in",
  providerNotFound: "provider_not_found",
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
  /** Another administrator already approved or declined the request. */
  alreadyReviewed: "already_reviewed",
  scimTokenNotFound: "scim_token_not_found",
  scimTokenLimitReached: "scim_token_limit_reached",
  scimOperationFailed: "scim_operation_failed",
} as const;
export type SsoSettingsRefusalCode =
  (typeof SSO_SETTINGS_REFUSAL_CODE)[keyof typeof SSO_SETTINGS_REFUSAL_CODE];

export const SSO_PROTOCOLS = ["oidc", "saml"] as const;
export type SsoProtocol = (typeof SSO_PROTOCOLS)[number];

/** DNS TXT verification record value prefix. */
export const SSO_DOMAIN_TXT_VALUE_PREFIX = "stella-sso-verify=";

/** DNS TXT verification subdomain host prefix. */
const SSO_DOMAIN_TXT_HOST_PREFIX = "_stella-verification.";

/** Builds the DNS TXT host and value an administrator must publish. */
export const domainTxtInstruction = (
  domain: string,
  verificationToken: string,
) => ({
  txtHost: `${SSO_DOMAIN_TXT_HOST_PREFIX}${domain}`,
  txtValue: verificationToken.startsWith(SSO_DOMAIN_TXT_VALUE_PREFIX)
    ? verificationToken
    : `${SSO_DOMAIN_TXT_VALUE_PREFIX}${verificationToken}`,
});

/** Domain verification states exposed to organization administrators. */
export const SSO_DOMAIN_STATUSES = ["pending", "verified"] as const;
export type SsoDomainStatus = (typeof SSO_DOMAIN_STATUSES)[number];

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

/**
 * A provider's direct sign-in link: the web's `/auth` page offering that
 * provider's sign-in button.
 */
export const ssoLaunchUrl = ({
  origin,
  providerId,
}: {
  origin: string;
  providerId: string;
}): URL => {
  const url = new URL("/auth", origin);
  url.searchParams.set("sso", providerId);
  return url;
};

/**
 * The `/auth` search parameter, and its one value, with which the API's
 * assertion consumer sends the browser back when the identity provider
 * started the sign-in: the page then starts that provider's sign-in at once.
 */
export const SSO_PROVIDER_START_PARAM = "ssoStart";
export const SSO_PROVIDER_START_VALUE = "provider";

/** Where the assertion consumer sends a provider-started sign-in. */
export const ssoProviderStartUrl = (launch: {
  origin: string;
  providerId: string;
}): URL => {
  const url = ssoLaunchUrl(launch);
  url.searchParams.set(SSO_PROVIDER_START_PARAM, SSO_PROVIDER_START_VALUE);
  return url;
};

/**
 * The sign-in request field the page sends when it starts a sign-in on its
 * own. The API admits it only in the browser the assertion consumer just
 * sent back, for the same provider, and otherwise refuses it with
 * {@link SSO_PROVIDER_START_REFUSED_CODE}.
 */
export const SSO_PROVIDER_START_FIELD = "providerStart";
export const SSO_PROVIDER_START_REFUSED_CODE = "sso_provider_start_refused";

/** Whether an organization requires SSO for member access. */
/**
 * Where the web's SSO sign-in asks the identity provider's callback to send
 * the browser: the sign-in's destination on success; on failure, back to
 * this provider's sign-in with that destination kept, the callback appending
 * its error code. A destination that is not a same-origin path lands on the
 * home page.
 */
export const ssoSignInReturnUrls = ({
  origin,
  providerId,
  redirectTo,
}: {
  origin: string;
  providerId: string;
  redirectTo: string;
}): { callbackURL: string; errorCallbackURL: string } => {
  const target = redirectTo.startsWith("/") ? redirectTo : "/";
  const errorUrl = new URL("/auth", origin);
  errorUrl.searchParams.set("sso", providerId);
  errorUrl.searchParams.set("redirectTo", target);
  return {
    callbackURL: `${origin}${target}`,
    errorCallbackURL: errorUrl.toString(),
  };
};

export const ORGANIZATION_SSO_POLICY_REQUIREMENTS = [
  "optional",
  "required",
] as const;

export type OrganizationSsoPolicyRequirement =
  (typeof ORGANIZATION_SSO_POLICY_REQUIREMENTS)[number];

export const ORGANIZATION_SSO_PROVISIONING_MODES = [
  "invite_only",
  "admin_approval",
  "jit_active",
] as const;

export type OrganizationSsoProvisioningMode =
  (typeof ORGANIZATION_SSO_PROVISIONING_MODES)[number];

export const SSO_PENDING_MEMBER_REASONS = [
  "admin_approval",
  "seat_limit_reached",
] as const;

export type SsoPendingMemberReason =
  (typeof SSO_PENDING_MEMBER_REASONS)[number];

export const SSO_PENDING_MEMBER_STATUSES = [
  "pending",
  "approved",
  "rejected",
] as const;

export type SsoPendingMemberStatus =
  (typeof SSO_PENDING_MEMBER_STATUSES)[number];

/** Normalized RFC-1035 hostname (e.g. `acme.example.com`). */
export const SSO_DOMAIN_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;

export const normalizeSsoDomain = (raw: string): string =>
  (() => {
    let trimmed = raw.trim().toLowerCase();
    while (trimmed.endsWith(".")) {
      trimmed = trimmed.slice(0, -1);
    }
    return trimmed;
  })();

export const ssoDomainNameSchema = /* @__PURE__ */ v.pipe(
  v.string(),
  v.transform(normalizeSsoDomain),
  v.regex(SSO_DOMAIN_PATTERN, "Enter a valid domain name"),
);

export const createOidcSsoProviderBodySchema = /* @__PURE__ */ v.strictObject({
  displayName: displayNameSchema({ maxLength: 80 }),
  issuer: v.pipe(v.string(), v.trim(), v.url(), v.maxLength(512)),
  clientId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256)),
  clientSecret: v.pipe(v.string(), v.minLength(1), v.maxLength(1024)),
  discoveryEndpoint: v.optional(
    v.pipe(v.string(), v.trim(), v.url(), v.maxLength(512)),
  ),
  domains: v.pipe(
    v.array(ssoDomainNameSchema),
    v.minLength(1),
    v.maxLength(20),
  ),
  scopes: v.optional(
    v.pipe(
      v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64))),
      v.minLength(1),
      v.maxLength(16),
    ),
  ),
});

export type CreateOidcSsoProviderBody = v.InferOutput<
  typeof createOidcSsoProviderBodySchema
>;

export const createSamlSsoProviderBodySchema = /* @__PURE__ */ v.strictObject({
  providerId: v.optional(
    v.pipe(v.string(), v.trim(), v.regex(/^sso_[a-z0-9_-]{4,48}$/u)),
  ),
  displayName: displayNameSchema({ maxLength: 80 }),
  issuer: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(512)),
  entryPoint: v.pipe(v.string(), v.trim(), v.url(), v.maxLength(512)),
  cert: v.pipe(v.string(), v.trim(), v.minLength(32), v.maxLength(16_384)),
  domains: v.pipe(
    v.array(ssoDomainNameSchema),
    v.minLength(1),
    v.maxLength(20),
  ),
});

export type CreateSamlSsoProviderBody = v.InferOutput<
  typeof createSamlSsoProviderBodySchema
>;

export const testOidcSsoProviderBodySchema = /* @__PURE__ */ v.strictObject({
  issuer: v.pipe(v.string(), v.trim(), v.url(), v.maxLength(512)),
  discoveryEndpoint: v.optional(
    v.pipe(v.string(), v.trim(), v.url(), v.maxLength(512)),
  ),
});

export type TestOidcSsoProviderBody = v.InferOutput<
  typeof testOidcSsoProviderBodySchema
>;

/** The largest seat limit an organization's SSO policy accepts. */
export const ORGANIZATION_SSO_SEAT_LIMIT_MAX = 100_000;

/**
 * A partial update: only the settings present change, so two administrators
 * editing different settings never overwrite each other.
 */
export const updateOrganizationSsoPolicyBodySchema = /* @__PURE__ */ v.pipe(
  v.strictObject({
    requirement: v.optional(v.picklist(ORGANIZATION_SSO_POLICY_REQUIREMENTS)),
    provisioningMode: v.optional(
      v.picklist(ORGANIZATION_SSO_PROVISIONING_MODES),
    ),
    seatLimit: v.optional(
      v.nullable(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.maxValue(ORGANIZATION_SSO_SEAT_LIMIT_MAX),
        ),
      ),
    ),
  }),
  v.check(
    (body) =>
      body.requirement !== undefined ||
      body.provisioningMode !== undefined ||
      body.seatLimit !== undefined,
    "Change at least one SSO policy setting",
  ),
);

export type UpdateOrganizationSsoPolicyBody = v.InferOutput<
  typeof updateOrganizationSsoPolicyBodySchema
>;

export const createOrganizationSsoDomainBodySchema =
  /* @__PURE__ */ v.strictObject({
    domain: ssoDomainNameSchema,
  });

export type CreateOrganizationSsoDomainBody = v.InferOutput<
  typeof createOrganizationSsoDomainBodySchema
>;

export const discoverSsoBodySchema = v.variant("by", [
  v.strictObject({
    by: v.literal("email"),
    email: v.pipe(v.string(), v.trim(), v.email(), v.maxLength(320)),
  }),
  v.strictObject({
    by: v.literal("providerId"),
    providerId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
  }),
]);

export type DiscoverSsoBody = v.InferOutput<typeof discoverSsoBodySchema>;

export const organizationSsoProviderSummarySchema = v.object({
  id: v.string(),
  providerId: v.string(),
  displayName: v.nullable(v.string()),
  protocol: v.picklist(SSO_PROTOCOLS),
  issuer: v.string(),
  domains: v.array(v.string()),
  clientId: v.nullable(v.string()),
  hasClientSecret: v.boolean(),
  discoveryEndpoint: v.nullable(v.string()),
  scopes: v.array(v.string()),
  callbackUrl: v.string(),
  acsUrl: v.nullable(v.string()),
  spMetadataUrl: v.nullable(v.string()),
  launchUrl: v.string(),
  createdAt: v.string(),
  updatedAt: v.string(),
});

export type OrganizationSsoProviderSummary = v.InferOutput<
  typeof organizationSsoProviderSummarySchema
>;

export const organizationSsoDomainSummarySchema = v.object({
  id: v.string(),
  domain: v.string(),
  status: v.picklist(SSO_DOMAIN_STATUSES),
  txtHost: v.string(),
  txtValue: v.string(),
  verifiedAt: v.nullable(v.string()),
  lastCheckedAt: v.nullable(v.string()),
  createdAt: v.string(),
});

export type OrganizationSsoDomainSummary = v.InferOutput<
  typeof organizationSsoDomainSummarySchema
>;

export const organizationSsoPendingMemberSummarySchema = v.object({
  id: v.string(),
  userId: v.string(),
  email: v.string(),
  name: v.nullable(v.string()),
  reason: v.picklist(SSO_PENDING_MEMBER_REASONS),
  status: v.picklist(SSO_PENDING_MEMBER_STATUSES),
  createdAt: v.string(),
});

export type OrganizationSsoPendingMemberSummary = v.InferOutput<
  typeof organizationSsoPendingMemberSummarySchema
>;

export const ORGANIZATION_SCIM_TOKEN_STATUSES = [
  "active",
  "expired",
  "revoked",
  "decommissioned",
] as const;

export type OrganizationScimTokenStatus =
  (typeof ORGANIZATION_SCIM_TOKEN_STATUSES)[number];

export const organizationScimTokenSummarySchema = /* @__PURE__ */ v.object({
  id: v.string(),
  status: v.picklist(ORGANIZATION_SCIM_TOKEN_STATUSES),
  expiresAt: v.string(),
  createdAt: v.string(),
  lastUsedAt: v.nullable(v.string()),
  revokedAt: v.nullable(v.string()),
});

export type OrganizationScimTokenSummary = v.InferOutput<
  typeof organizationScimTokenSummarySchema
>;

export const createOrganizationScimTokenBodySchema =
  /* @__PURE__ */ v.strictObject({
    expiresInDays: v.optional(
      v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(3650)),
    ),
  });

export type CreateOrganizationScimTokenBody = v.InferOutput<
  typeof createOrganizationScimTokenBodySchema
>;

export const createOrganizationScimTokenResponseSchema =
  /* @__PURE__ */ v.object({
    token: organizationScimTokenSummarySchema,
    bearerToken: v.string(),
  });

export type CreateOrganizationScimTokenResponse = v.InferOutput<
  typeof createOrganizationScimTokenResponseSchema
>;

export const revokeOrganizationScimTokenResponseSchema =
  /* @__PURE__ */ v.object({
    revoked: v.literal(true),
  });

export type RevokeOrganizationScimTokenResponse = v.InferOutput<
  typeof revokeOrganizationScimTokenResponseSchema
>;

export const organizationSsoSettingsResponseSchema = v.object({
  requirement: v.picklist(ORGANIZATION_SSO_POLICY_REQUIREMENTS),
  provisioningMode: v.picklist(ORGANIZATION_SSO_PROVISIONING_MODES),
  seatLimit: v.nullable(v.number()),
  /** The organization these settings, and a connection saved here, belong to. */
  organizationName: v.string(),
  activeSeatCount: v.number(),
  /** Members with no account bound to the organization's providers yet. */
  membersWithoutSsoCount: v.number(),
  providers: v.array(organizationSsoProviderSummarySchema),
  domains: v.array(organizationSsoDomainSummarySchema),
  pendingMembers: v.array(organizationSsoPendingMemberSummarySchema),
  scimTokens: v.array(organizationScimTokenSummarySchema),
});

export type OrganizationSsoSettingsResponse = v.InferOutput<
  typeof organizationSsoSettingsResponseSchema
>;

/** The identity providers whose real logo stella ships. */
export const SSO_BRAND = {
  microsoft: "microsoft",
  google: "google",
  okta: "okta",
} as const;
export type SsoBrand = (typeof SSO_BRAND)[keyof typeof SSO_BRAND];

const MICROSOFT_ISSUER_HOST =
  /^(?:sts\.windows\.net|login\.microsoftonline\.com)$/u;
const GOOGLE_ISSUER_HOST = /^accounts\.google\.com$/u;
/** Okta's SAML issuer host and its OIDC org hosts (also preview and EMEA). */
const OKTA_ISSUER_HOST = /(?:^|\.)(?:okta|oktapreview|okta-emea)\.com$/u;

/**
 * The identity provider an issuer belongs to, read from the issuer's host:
 * Microsoft (`sts.windows.net`, `login.microsoftonline.com`), Google
 * (`accounts.google.com`) or Okta (`www.okta.com` for SAML, an org's
 * `*.okta.com` for OIDC). Any other issuer has no logo.
 */
export const identifySsoBrand = (issuer: string): SsoBrand | null => {
  const host = URL.parse(issuer)?.hostname.toLowerCase();
  if (host === undefined) {
    return null;
  }
  if (MICROSOFT_ISSUER_HOST.test(host)) {
    return SSO_BRAND.microsoft;
  }
  if (GOOGLE_ISSUER_HOST.test(host)) {
    return SSO_BRAND.google;
  }
  if (OKTA_ISSUER_HOST.test(host)) {
    return SSO_BRAND.okta;
  }
  return null;
};

export const publicSsoProviderOptionSchema = v.object({
  providerId: v.string(),
  displayName: v.nullable(v.string()),
  protocol: v.picklist(SSO_PROTOCOLS),
  /** The provider's logo, when stella ships it. */
  brand: v.nullable(v.picklist(Object.values(SSO_BRAND))),
  /**
   * The organization's name and uploaded logo (a PNG, JPEG or WebP data
   * URL), present only when the organization has a verified domain.
   */
  organizationName: v.nullable(v.string()),
  organizationLogo: v.nullable(v.string()),
});

export type PublicSsoProviderOption = v.InferOutput<
  typeof publicSsoProviderOptionSchema
>;

export const discoverSsoResponseSchema = v.object({
  providers: v.array(publicSsoProviderOptionSchema),
});

export type DiscoverSsoResponse = v.InferOutput<
  typeof discoverSsoResponseSchema
>;

export const testOidcSsoProviderResponseSchema = v.object({
  issuer: v.string(),
  discoveryEndpoint: v.string(),
  authorizationEndpoint: v.string(),
  tokenEndpoint: v.string(),
  jwksUri: v.string(),
});

export type TestOidcSsoProviderResponse = v.InferOutput<
  typeof testOidcSsoProviderResponseSchema
>;

export const SAML_METADATA_MAX_BYTES = 512 * 1024;

export const parseSamlMetadataBodySchema = /* @__PURE__ */ v.union([
  /* @__PURE__ */ v.strictObject({
    source: /* @__PURE__ */ v.literal("url"),
    metadataUrl: /* @__PURE__ */ v.pipe(
      v.string(),
      v.trim(),
      v.minLength(1),
      v.maxLength(2048),
      v.url(),
    ),
  }),
  /* @__PURE__ */ v.strictObject({
    source: /* @__PURE__ */ v.literal("xml"),
    xml: /* @__PURE__ */ v.pipe(
      v.string(),
      v.trim(),
      v.minLength(1),
      v.maxLength(SAML_METADATA_MAX_BYTES),
    ),
  }),
]);

export type ParseSamlMetadataBody = v.InferOutput<
  typeof parseSamlMetadataBodySchema
>;

export const parseSamlMetadataResponseSchema = /* @__PURE__ */ v.object({
  issuer: v.string(),
  entryPoint: v.string(),
  cert: v.string(),
});

export type ParseSamlMetadataResponse = v.InferOutput<
  typeof parseSamlMetadataResponseSchema
>;

/** One of the account's sign-ins through an organization's SSO provider. */
export const accountSsoIdentitySchema = /* @__PURE__ */ v.object({
  /** The linked account row, as the account list names it. */
  accountId: v.string(),
  providerId: v.string(),
  displayName: v.nullable(v.string()),
  /** The provider's logo, when stella ships it. */
  brand: v.nullable(v.picklist(Object.values(SSO_BRAND))),
  /** The organization that manages the provider. */
  organizationName: v.string(),
});

export type AccountSsoIdentity = v.InferOutput<typeof accountSsoIdentitySchema>;

/**
 * How SSO shapes an account's sign-in: its SSO identities, each managed by an
 * organization, and the organizations it belongs to that admit only their own
 * SSO sign-in.
 */
export const accountSsoSignInResponseSchema = /* @__PURE__ */ v.object({
  identities: v.array(accountSsoIdentitySchema),
  requiredOrganizations: v.array(
    v.object({ id: v.string(), name: v.string() }),
  ),
});

export type AccountSsoSignInResponse = v.InferOutput<
  typeof accountSsoSignInResponseSchema
>;
