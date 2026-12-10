import type { MicrosoftEntraIDProfile } from "@better-auth/core/social-providers";
import type { BetterAuthOptions } from "better-auth";
import { panic } from "better-result";

import { AUTH_EMAIL_CONFIRMATION_REQUIRED_ERROR_CODE } from "@stll/auth-model";

import { AUTO_CONNECT_IDENTITY_METHOD } from "@/api/lib/auth/auto-connect-user";
import { MICROSOFT_CONSUMER_TENANT_ID } from "@/api/lib/auth/microsoft-identity";
import { isResolvedSsoSignIn } from "@/api/lib/auth/sso-sign-in";
import { normalizeEmail } from "@/api/lib/email/normalized-email";

type MicrosoftIdentityOptions = {
  profile: Record<string, unknown> | undefined;
  email: string | undefined;
  tenantId: string | undefined;
};

const isAllowedMicrosoftTenant = ({
  profile,
  tenantId,
}: Pick<MicrosoftIdentityOptions, "profile" | "tenantId">) => {
  if (!profile || !tenantId || typeof profile["tid"] !== "string") {
    return false;
  }
  const tenant = profile["tid"].toLowerCase();
  if (
    profile["iss"] !==
    `https://login.microsoftonline.com/${profile["tid"]}/v2.0`
  ) {
    return false;
  }
  switch (tenantId.toLowerCase()) {
    case "common":
      break;
    case "organizations":
      if (tenant === MICROSOFT_CONSUMER_TENANT_ID) {
        return false;
      }
      break;
    case "consumers":
      if (tenant !== MICROSOFT_CONSUMER_TENANT_ID) {
        return false;
      }
      break;
    default:
      if (tenant !== tenantId.toLowerCase()) {
        return false;
      }
  }
  return true;
};

export const isVerifiedMicrosoftIdentity = ({
  profile,
  email,
  tenantId,
}: MicrosoftIdentityOptions) => {
  if (!isAllowedMicrosoftTenant({ profile, tenantId }) || !profile || !email) {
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

/**
 * Microsoft profile mapping: `emailVerified` comes from the same identity-proof
 * predicate the identity validation applies.
 */
export const createMicrosoftProfileMapper =
  (tenantId: string | undefined) => (profile: MicrosoftEntraIDProfile) => ({
    emailVerified: isVerifiedMicrosoftIdentity({
      profile,
      email: profile.email,
      tenantId,
    }),
  });

type IdentityValidation = NonNullable<
  NonNullable<BetterAuthOptions["user"]>["validateUserInfo"]
>;

type MicrosoftClaimWarning = {
  provider: "microsoft";
  tenantMode: "common" | "organizations" | "consumers" | "specific" | "unset";
  missingClaims: string;
};

type SocialIdentityValidationOptions = {
  tenantId: string | undefined;
  requireMicrosoftVerifiedEmailClaim: boolean;
  warn: (attributes: MicrosoftClaimWarning) => void;
};

export const createSocialIdentityValidation =
  ({
    tenantId,
    requireMicrosoftVerifiedEmailClaim,
    warn,
  }: SocialIdentityValidationOptions): IdentityValidation =>
  async ({ user, source }, context) => {
    if (
      source.method !== "oauth" &&
      source.method !== "sso-oidc" &&
      source.method !== "sso-saml" &&
      source.method !== "agent-idjag" &&
      source.method !== AUTO_CONNECT_IDENTITY_METHOD
    ) {
      return undefined;
    }
    const denial = {
      error: "identity_not_allowed",
      errorDescription: "Sign-in is unavailable for this account.",
    };
    // `sso` is present on every organization SSO sign-in, whatever its
    // protocol. The SSO user resolution decides one: it admits a sign-in only
    // for an address the provider verified (OIDC, from the signed ID token)
    // or that a signed SAML assertion answering this sign-in's request names,
    // in one of the provider's DNS-verified domains. SAML never sets the
    // plugin's verification flag, so the flag alone cannot decide.
    if (source.sso !== undefined) {
      return (await isResolvedSsoSignIn(source.sso.providerId))
        ? undefined
        : denial;
    }
    if (source.oauth?.providerId !== "microsoft") {
      return user.emailVerified === true ? undefined : denial;
    }
    const { profile } = source.oauth;
    if (!isAllowedMicrosoftTenant({ profile, tenantId })) {
      return denial;
    }
    if (isVerifiedMicrosoftIdentity({ profile, email: user.email, tenantId })) {
      return undefined;
    }
    if (requireMicrosoftVerifiedEmailClaim) {
      return denial;
    }
    switch (source.action) {
      // A new account starts only from a confirmed address: the person
      // confirms it with an emailed code, then connects this identity.
      case "create-user":
        return {
          error: AUTH_EMAIL_CONFIRMATION_REQUIRED_ERROR_CODE,
          errorDescription: "Confirm this email address with a code first.",
        };
      // Connecting it needs an account whose address is already confirmed.
      case "link-account": {
        const owner =
          typeof user.id === "string"
            ? await context.context.internalAdapter.findUserById(user.id)
            : null;
        if (owner?.emailVerified !== true) {
          return denial;
        }
        break;
      }
      // An identity bound to its account before keeps signing in.
      case "sign-in":
        break;
      default:
        source.action satisfies never;
        return panic(`Unhandled identity action: ${String(source.action)}`);
    }
    const configured = tenantId?.toLowerCase();
    let tenantMode: MicrosoftClaimWarning["tenantMode"] = "specific";
    switch (configured) {
      case "common":
      case "organizations":
      case "consumers":
        tenantMode = configured;
        break;
      case undefined:
        tenantMode = "unset";
        break;
      default:
        break;
    }
    warn({
      provider: "microsoft",
      tenantMode,
      missingClaims: [
        "xms_edov",
        "email_verified",
        "verified_primary_email",
        "verified_secondary_email",
      ]
        .filter((claim) => {
          if (profile === undefined) {
            return true;
          }
          return profile[claim] === undefined;
        })
        .join(","),
    });
    return undefined;
  };

export const SOCIAL_ACCOUNT_LINKING_OPTIONS = {
  enabled: true,
  disableImplicitLinking: true,
  // With implicit linking off, trust only decides an explicit connect from a
  // signed-in account. Microsoft may not confirm the address; the identity
  // validation then connects it only to an account whose address is
  // confirmed, and the addresses must still match.
  trustedProviders: ["microsoft"],
  allowDifferentEmails: false,
} satisfies NonNullable<
  NonNullable<BetterAuthOptions["account"]>["accountLinking"]
>;
