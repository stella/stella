import * as v from "valibot";

/**
 * Auto-connect: an organization trusts the issuer of its Claude
 * organization, and Claude then connects that organization's members to the
 * stella MCP server without a sign-in screen (the RFC 7523 jwt-bearer grant
 * with an identity assertion Claude signs).
 *
 * The one list of issuer origins an organization may trust. The settings
 * input, the management API and the token endpoint all read it; an issuer
 * URL on any other origin is refused everywhere.
 */
export const AUTO_CONNECT_ISSUER_ORIGINS = [
  "https://identity.anthropic.com",
] as const;

/**
 * The path every issuer on those origins has: one issuer per Claude
 * organization, told apart by the path alone, so the path is required and
 * matched whole.
 */
const AUTO_CONNECT_ISSUER_PATH = /^\/issuers\/[A-Za-z0-9._~-]{1,128}$/u;

export const AUTO_CONNECT_ISSUER_MAX_LENGTH = 256;

/** How many issuers one organization may trust at once. */
export const MAX_AUTO_CONNECT_ISSUERS_PER_ORGANIZATION = 10;

/**
 * The canonical issuer URL `raw` names, or `null` when it names none an
 * organization may trust. Surrounding whitespace and one trailing slash, the
 * two ways a pasted URL differs from the issuer Claude signs with, are
 * dropped; anything else must already be the exact issuer string (https, a
 * listed origin, no port, credentials, query or fragment, the issuer path).
 */
export const canonicalAutoConnectIssuer = (raw: string): string | null => {
  const trimmed = raw.trim().replace(/\/$/u, "");
  if (trimmed.length > AUTO_CONNECT_ISSUER_MAX_LENGTH) {
    return null;
  }
  const parsed = URL.parse(trimmed);
  if (parsed === null) {
    return null;
  }
  const canonical = `${parsed.origin}${parsed.pathname}`;
  const listedOrigin = AUTO_CONNECT_ISSUER_ORIGINS.some(
    (origin) => origin === parsed.origin,
  );
  return listedOrigin &&
    parsed.protocol === "https:" &&
    AUTO_CONNECT_ISSUER_PATH.test(parsed.pathname) &&
    canonical === trimmed
    ? canonical
    : null;
};

/** Whether `issuer` is already the canonical form of a trustable issuer. */
export const isAutoConnectIssuer = (issuer: string): boolean =>
  canonicalAutoConnectIssuer(issuer) === issuer;

export const addAutoConnectIssuerBodySchema = /* @__PURE__ */ v.strictObject({
  issuer: v.pipe(
    v.string(),
    v.maxLength(AUTO_CONNECT_ISSUER_MAX_LENGTH + 16),
    v.rawTransform(({ dataset, addIssue, NEVER }) => {
      const canonical = canonicalAutoConnectIssuer(dataset.value);
      if (canonical === null) {
        addIssue({
          message: `Paste the issuer URL exactly as Claude shows it. It starts with ${AUTO_CONNECT_ISSUER_ORIGINS[0]}/issuers/.`,
        });
        return NEVER;
      }
      return canonical;
    }),
  ),
});
export type AddAutoConnectIssuerBody = v.InferOutput<
  typeof addAutoConnectIssuerBodySchema
>;

export const autoConnectIssuerParamsSchema = /* @__PURE__ */ v.strictObject({
  issuerId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
});

/** One issuer the organization trusts. */
export type OrganizationAutoConnectIssuer = {
  id: string;
  issuer: string;
  createdAt: string;
  /** The administrator who added it, while they remain a member. */
  createdByName: string | null;
};

/**
 * What the settings page shows: the tenant ID an administrator enters in
 * Claude next to the issuer (the organization's own id), and the trusted
 * issuers. No issuer means auto-connect is off.
 */
export type OrganizationAutoConnectSettings = {
  tenantId: string;
  issuers: OrganizationAutoConnectIssuer[];
};

/** Every refusal the auto-connect settings answer with. */
export const AUTO_CONNECT_SETTINGS_REFUSAL_CODE = {
  /** The organization already trusts the most issuers it may. */
  issuerLimitReached: "auto_connect_issuer_limit_reached",
  /** The issuer is not one this organization trusts. */
  issuerNotFound: "auto_connect_issuer_not_found",
} as const;
export type AutoConnectSettingsRefusalCode =
  (typeof AUTO_CONNECT_SETTINGS_REFUSAL_CODE)[keyof typeof AUTO_CONNECT_SETTINGS_REFUSAL_CODE];

/**
 * Why the token endpoint did not let a validly asserted person in. Claude
 * shows the answer's description to the person connecting.
 */
export const AUTO_CONNECT_MEMBER_REFUSAL = {
  /** The address is not on a domain the organization verified. */
  emailOutsideVerifiedDomains: "email_outside_verified_domains",
  /** Not a member, and the organization admits members by invitation only. */
  inviteOnly: "invite_only",
  /** Not a member yet: an administrator must approve the request first. */
  membershipPending: "membership_pending",
  /** An account stella keeps to its own sign-in (a demo or review account). */
  accountRestricted: "account_restricted",
} as const;
export type AutoConnectMemberRefusal =
  (typeof AUTO_CONNECT_MEMBER_REFUSAL)[keyof typeof AUTO_CONNECT_MEMBER_REFUSAL];
