import { panic } from "better-result";

import { ORGANIZATION_SIGN_IN_REQUIRED_CODE } from "@stll/api-contract/sso-entry";
import { AUTH_SOCIAL_PROVIDER_IDS } from "@stll/auth-model";
import type { AuthSocialProviderId } from "@stll/auth-model";

import type { getAuth } from "@/api/lib/auth";
import type { MountedAuthEndpointPath } from "@/api/lib/auth/handoff-auth-endpoint-policy";
import type { AUTH_USER_ADDITIONAL_FIELDS } from "@/api/lib/auth/user-additional-fields";
import type { SafeId } from "@/api/lib/branded-types";
import { isRecord } from "@/api/lib/type-guards";

export const ORGANIZATION_SCOPE_REFUSAL = {
  code: ORGANIZATION_SIGN_IN_REQUIRED_CODE,
  message: "Sign in again to open this organization.",
} as const;

export type SessionScope =
  | { kind: "independent" }
  | { kind: "company"; organizationId: string }
  | { kind: "handoff"; organizationId: string }
  | { kind: "unavailable" };

type StoredSessionScope = {
  ssoProviderId: string | null;
  originConsentId: string | null;
  scopeOrganizationId: string | null;
};

export const admitsOrganization = (
  scope: SessionScope,
  organizationId: SafeId<"organization">,
): boolean => {
  switch (scope.kind) {
    case "independent":
      return true;
    case "company":
    case "handoff":
      return scope.organizationId === organizationId;
    case "unavailable":
      return false;
    default:
      scope satisfies never;
      return panic("Unknown session scope");
  }
};

/** Only for a stored human browser session. Social sign-in has no company generation. */
export const sessionScope = ({
  ssoProviderId,
  originConsentId,
  scopeOrganizationId: organizationId,
}: StoredSessionScope): SessionScope => {
  if (ssoProviderId === null && originConsentId === null) {
    return { kind: "independent" };
  }
  if (
    organizationId === null ||
    (ssoProviderId !== null && originConsentId !== null)
  ) {
    return { kind: "unavailable" };
  }
  return ssoProviderId === null
    ? { kind: "handoff", organizationId }
    : { kind: "company", organizationId };
};

type ConfirmationMethod = "email-code" | "password" | AuthSocialProviderId;
type AccountConfirmation =
  | { kind: "no-mail" }
  | { kind: "confirm"; methods: readonly ConfirmationMethod[] };

type InstallationSignInMethods = {
  transactionalEmail: boolean;
  password: boolean;
  socialProviders: Readonly<Record<AuthSocialProviderId, boolean>>;
};

/** Offer every configured proof. Only a completed sign-in for this same user confirms. */
export const accountConfirmationPolicy = ({
  transactionalEmail,
  password,
  socialProviders,
}: InstallationSignInMethods): AccountConfirmation => {
  if (!transactionalEmail) {
    return { kind: "no-mail" };
  }
  const methods: ConfirmationMethod[] = ["email-code"];
  if (password) {
    methods.push("password");
  }
  for (const id of AUTH_SOCIAL_PROVIDER_IDS) {
    if (socialProviders[id]) {
      methods.push(id);
    }
  }
  return { kind: "confirm", methods };
};

type UserUpdateInput = NonNullable<
  Parameters<ReturnType<typeof getAuth>["api"]["updateUser"]>[0]
>;
type UserUpdateField =
  | keyof NonNullable<UserUpdateInput["body"]>
  | keyof typeof AUTH_USER_ADDITIONAL_FIELDS;

const USER_UPDATE_FIELDS = {
  name: "identity",
  preferredName: "identity",
  image: "identity",
  locale: "preference",
  timezoneId: "preference",
  readerAnswerLanguage: "preference",
  memoryInAnswers: "preference",
  checkCitationsWhileWriting: "preference",
  wordEditShortcut: "preference",
  userShortcuts: "preference",
  guideProgress: "server",
  detectedCountry: "server",
} as const satisfies Record<
  UserUpdateField,
  "identity" | "preference" | "server"
>;

const preferenceFields = new Set(
  Object.entries(USER_UPDATE_FIELDS)
    .filter(([, kind]) => kind === "preference")
    .map(([key]) => key),
);

// A challenge can finish a new sign-in or manage a factor on an existing session.
// A grant must resolve the resource and scopes before choosing the check.
type EndpointPurpose =
  | "profile"
  | "ending"
  | "handoff"
  | "recovery"
  | "account"
  | "organization"
  | "grant"
  | "challenge"
  | "separate-credential";

export const AUTH_ENDPOINT_SCOPE = {
  "/.well-known/oauth-authorization-server": "recovery",
  "/.well-known/openid-configuration": "recovery",
  "/account-info": "account",
  "/admin/oauth2/create-client": "account",
  "/admin/oauth2/resources": "account",
  "/admin/oauth2/resources/:identifier": "account",
  "/admin/oauth2/resources/:identifier/clients/:client_id": "account",
  "/admin/oauth2/update-client": "account",
  "/agent-identity/create-user": "separate-credential",
  "/api-key/create": "organization",
  "/api-key/delete": "organization",
  "/api-key/get": "organization",
  "/api-key/list": "organization",
  "/api-key/update": "organization",
  "/auto-connect/create-user": "separate-credential",
  "/callback/:id": "challenge",
  "/change-email": "account",
  "/change-password": "account",
  "/delete-user": "account",
  "/delete-user/callback": "account",
  "/email-otp/change-email": "account",
  "/email-otp/check-verification-otp": "challenge",
  "/email-otp/request-email-change": "account",
  "/email-otp/request-password-reset": "recovery",
  "/email-otp/reset-password": "recovery",
  "/email-otp/send-verification-otp": "challenge",
  "/email-otp/sign-in-delivery": "recovery",
  "/email-otp/verify-email": "recovery",
  "/error": "recovery",
  "/forget-password/email-otp": "recovery",
  "/get-access-token": "account",
  "/get-session": "recovery",
  "/jwks": "recovery",
  "/link-social": "account",
  "/list-accounts": "account",
  "/list-sessions": "account",
  // Reuse only an independent session or a company session for the consent's
  // organization. Otherwise issue a new handoff and leave the old session intact.
  "/mcp-handoff/redeem": "handoff",
  "/mcp-handoff/sessions": "account",
  "/oauth2/authorize": "grant",
  "/oauth2/client/rotate-keys": "account",
  "/oauth2/client/rotate-secret": "account",
  "/oauth2/consent": "grant",
  "/oauth2/consent-info": "grant",
  "/oauth2/continue": "grant",
  "/oauth2/create-client": "account",
  "/oauth2/delete-client": "account",
  "/oauth2/delete-consent": "account",
  // Handoff policy still requires step-up here and for revoke. Reconcile
  // both policies before enforcing this disposition on handoff sessions.
  "/oauth2/end-session": "ending",
  "/oauth2/end-session/confirm": "ending",
  "/oauth2/get-client": "account",
  "/oauth2/get-clients": "account",
  "/oauth2/get-consent": "account",
  "/oauth2/get-consents": "account",
  "/oauth2/introspect": "separate-credential",
  "/oauth2/public-client": "grant",
  "/oauth2/public-client-prelogin": "recovery",
  "/oauth2/register": "account",
  "/oauth2/revoke": "ending",
  "/oauth2/token": "separate-credential",
  "/oauth2/update-client": "account",
  "/oauth2/update-consent": "account",
  "/oauth2/userinfo": "separate-credential",
  "/ok": "recovery",
  "/organization/accept-invitation": "organization",
  "/organization/cancel-invitation": "organization",
  "/organization/check-slug": "organization",
  "/organization/create": "account",
  "/organization/delete": "organization",
  "/organization/get-active-member": "organization",
  "/organization/get-active-member-role": "organization",
  "/organization/get-full-organization": "organization",
  "/organization/get-invitation": "organization",
  "/organization/get-organization": "organization",
  "/organization/has-permission": "organization",
  "/organization/invite-member": "organization",
  "/organization/leave": "organization",
  "/organization/list": "organization",
  "/organization/list-invitations": "organization",
  "/organization/list-members": "organization",
  "/organization/list-user-invitations": "organization",
  "/organization/reject-invitation": "organization",
  "/organization/remove-member": "organization",
  "/organization/set-active": "organization",
  "/organization/update": "organization",
  "/organization/update-member-role": "organization",
  "/refresh-token": "account",
  "/request-password-reset": "recovery",
  "/reset-password": "recovery",
  "/reset-password/:token": "recovery",
  "/review-account/create-user": "separate-credential",
  "/revoke-other-sessions": "account",
  "/revoke-session": "account",
  "/revoke-session-by-id": "account",
  "/revoke-sessions": "account",
  "/send-verification-email": "account",
  "/session-sign-ins": "account",
  "/scim/v2/Groups": "separate-credential",
  "/scim/v2/Groups/:groupId": "separate-credential",
  "/scim/v2/ResourceTypes": "separate-credential",
  "/scim/v2/ResourceTypes/:resourceTypeId": "separate-credential",
  "/scim/v2/Schemas": "separate-credential",
  "/scim/v2/Schemas/:schemaId": "separate-credential",
  "/scim/v2/ServiceProviderConfig": "separate-credential",
  "/scim/v2/Users": "separate-credential",
  "/scim/v2/Users/:userId": "separate-credential",
  "/session-sign-ins/map": "account",
  "/session-sign-ins/review": "account",
  "/sign-in/email": "recovery",
  "/sign-in/email-otp": "recovery",
  "/sign-in/social": "recovery",
  "/sign-in/sso": "recovery",
  "/sign-in-methods/send-otp": "account",
  "/sign-out": "recovery",
  "/sign-up/email": "recovery",
  "/social-link-hint": "recovery",
  "/sso/callback/:providerId": "recovery",
  "/sso/saml2/sp/acs/:providerId": "recovery",
  "/sso/saml2/sp/metadata": "recovery",
  "/token": "grant",
  "/two-factor/disable": "account",
  "/two-factor/enable": "account",
  "/two-factor/generate-backup-codes": "account",
  "/two-factor/get-totp-uri": "account",
  "/two-factor/send-otp": "challenge",
  "/two-factor/verify-backup-code": "challenge",
  "/two-factor/verify-otp": "challenge",
  "/two-factor/verify-totp": "challenge",
  "/unlink-account": "account",
  "/update-session": "account",
  "/update-user": "profile",
  "/verify-email": "recovery",
  "/verify-password": "account",
} as const satisfies Record<MountedAuthEndpointPath, EndpointPurpose>;

type AuthEndpointDecisionOptions = {
  scope: SessionScope;
  purpose: EndpointPurpose;
  confirmation: AccountConfirmation;
  body?: unknown;
};

/** Additional scope check only. Existing endpoint and handoff policy still applies. */
export const authEndpointDecision = ({
  scope,
  purpose,
  confirmation,
  body,
}: AuthEndpointDecisionOptions) => {
  if (scope.kind === "independent") {
    return "continue";
  }
  switch (purpose) {
    case "ending":
    case "recovery":
    case "separate-credential":
      return "continue";
    case "challenge":
      return "challenge";
    case "handoff":
      return scope.kind === "unavailable" ? "continue" : "grant";
    case "organization":
    case "grant":
      return scope.kind === "unavailable" ? "sign-in-again" : purpose;
    case "profile":
    case "account":
      if (scope.kind === "unavailable") {
        return "sign-in-again";
      }
      if (scope.kind === "handoff") {
        return "handoff-policy";
      }
      if (
        purpose === "profile" &&
        isRecord(body) &&
        Object.keys(body).every((field) => preferenceFields.has(field))
      ) {
        return "continue";
      }
      return confirmation.kind === "no-mail" ? "continue" : confirmation;
    default:
      purpose satisfies never;
      return panic("Unknown session purpose");
  }
};
