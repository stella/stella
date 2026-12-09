import { tryGetCurrentAuthEndpointContext } from "@better-auth/core/context";
import { APIError } from "@better-auth/core/error";
import { getOAuthProviderState } from "@better-auth/oauth-provider";

import {
  AI_CLIENT_ACCESS_NOT_ALLOWED_CODE,
  AI_CLIENT_ACCESS_NOT_ALLOWED_MESSAGE,
} from "@stll/api-contract/ai-client-access";
import { TWO_FACTOR_SETUP_REQUIRED_CODE } from "@stll/api-contract/two-factor-policy";

import { JWT_BEARER_GRANT_TYPE } from "@/api/agent-auth/constants";
import {
  readGrantAiClientAccess,
  readGrantTwoFactorAccess,
  readLiveSessionTwoFactorAccess,
} from "@/api/db/root";
import { isAiClientOAuthClient } from "@/api/lib/auth/ai-client-connection";
import { recordTwoFactorRefusal } from "@/api/lib/auth/two-factor-refusal-audit";
import type { SafeId } from "@/api/lib/branded-types";
import { aiClientRefuses } from "@/api/lib/db/ai-client-access";
import { twoFactorRefuses } from "@/api/lib/db/two-factor-access";

/**
 * The organization decisions OAuth raises before it grants an app a member
 * of an organization: consent, and every token, first issue and refresh
 * alike (an authorization code exchange, a refresh, or any other grant that
 * mints a member's token through the provider). Each grant path calls the
 * one function here for its step, so a new grant type inherits every
 * decision by calling it:
 *
 * - two-factor: decided against the browser session that granted the app,
 *   the same decision a request from that session gets;
 * - AI assistants: a third-party client is refused for a member the
 *   organization does not allow to connect one; stella's own apps are
 *   never asked (`ai-client-connection.ts`).
 *
 * A token in use is decided again on every request (`twoFactorAccessColumn`,
 * `aiClientAccessColumn`), so a grant that slips past issuance still
 * reaches nothing.
 */

export const TWO_FACTOR_SETUP_REQUIRED_MESSAGE =
  "This organization requires two-factor authentication. Set up an authenticator app under Settings, Account, Security in stella, then try again.";


/**
 * The one exemption from an organization's SSO and two-factor rules an
 * OAuth grant can carry: Claude auto-connect, through an issuer the
 * organization's administrators chose to trust, admits that issuer's
 * members without them (they connect with no browser session at all). The
 * auto-connect grant records its admission on the token request it serves,
 * after every check of its own has passed; nothing else records one.
 */
export type AutoConnectAdmission = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  /** The trusted issuer row the assertion came through. */
  trustedIssuerId: string;
};

/** Keyed by the token request being served, so it ends with that request. */
const autoConnectAdmissions = new WeakMap<object, AutoConnectAdmission>();

/** Record the auto-connect grant's admission on the token request `endpoint`. */
export const admitAutoConnectGrant = (
  endpoint: object,
  admission: AutoConnectAdmission,
): void => {
  autoConnectAdmissions.set(endpoint, admission);
};

/** Which of the organization's sign-in rules a grant's token is held to. */
export type OrganizationGrantRules =
  | { kind: "enforced" }
  | { kind: "auto_connect_exempt"; trustedIssuerId: string };

const ENFORCED: OrganizationGrantRules = { kind: "enforced" };

/**
 * The rules for one token: exempt only on the JWT bearer grant (Claude
 * auto-connect's), only when that grant admitted this very request, and
 * only for the organization and person it admitted. Every other grant, and
 * any mismatch, is held to every rule.
 */
export const organizationGrantRules = ({
  endpoint,
  grantType,
  organizationId,
  userId,
}: {
  endpoint: object;
  grantType: string | undefined;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
}): OrganizationGrantRules => {
  if (grantType !== JWT_BEARER_GRANT_TYPE) {
    return ENFORCED;
  }
  const admission = autoConnectAdmissions.get(endpoint);
  return admission?.organizationId === organizationId &&
    admission.userId === userId
    ? {
        kind: "auto_connect_exempt",
        trustedIssuerId: admission.trustedIssuerId,
      }
    : ENFORCED;
};

export type OrganizationGrantLookup = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  sessionId: string | null;
  /** The OAuth client the grant is for; null when the step names none. */
  clientId: string | null;
};

const recordGrantRefusal = async (
  { organizationId, userId }: OrganizationGrantLookup,
  request: Request | null,
): Promise<void> => {
  await recordTwoFactorRefusal({
    organizationId,
    userId,
    surface: "oauth_grant",
    credential: "session",
    request,
    server: null,
  });
};

/**
 * Whether the organization refuses the member's AI assistant. A step that
 * names no client is decided as a third party's: only a client shown to be
 * one of stella's own apps is spared.
 */
const aiClientGrantRefused = async ({
  organizationId,
  userId,
  clientId,
}: OrganizationGrantLookup): Promise<boolean> =>
  (clientId === null || isAiClientOAuthClient(clientId)) &&
  aiClientRefuses(await readGrantAiClientAccess({ organizationId, userId }));

/**
 * The client of the authorization request the provider is serving: the one
 * its authorize step stored, which consent continues. Null outside one.
 */
const authorizationRequestClientId = async (): Promise<string | null> => {
  const query = (await getOAuthProviderState())?.query;
  return query === undefined
    ? null
    : new URLSearchParams(query).get("client_id");
};

/**
 * The provider's steps that lead a browser on to the consent page rather
 * than grant anything: the authorization request and the organization
 * step's continuation. A member the organization does not allow to connect
 * the client is let through them, so the consent page can say why and whom
 * to ask; the consent itself, and every token, refuse them.
 */
const STEPS_BEFORE_CONSENT: readonly string[] = [
  "/oauth2/authorize",
  "/oauth2/continue",
];

const beforeConsent = (): boolean => {
  const path = tryGetCurrentAuthEndpointContext()?.path;
  return path !== undefined && STEPS_BEFORE_CONSENT.includes(path);
};

/**
 * Consent grants an organization only to a live session it admits, for the
 * client of the authorization request being served.
 */
export const refuseConsentUnlessOrganizationAdmits = async (
  consent: Omit<OrganizationGrantLookup, "clientId">,
  request: Request | null,
): Promise<void> => {
  const lookup = {
    ...consent,
    clientId: await authorizationRequestClientId(),
  };
  if (twoFactorRefuses(await readLiveSessionTwoFactorAccess(lookup))) {
    await recordGrantRefusal(lookup, request);
    throw new APIError("FORBIDDEN", {
      error: TWO_FACTOR_SETUP_REQUIRED_CODE,
      message: TWO_FACTOR_SETUP_REQUIRED_MESSAGE,
    });
  }
  if (!beforeConsent() && (await aiClientGrantRefused(lookup))) {
    throw new APIError("FORBIDDEN", {
      error: AI_CLIENT_ACCESS_NOT_ALLOWED_CODE,
      message: AI_CLIENT_ACCESS_NOT_ALLOWED_MESSAGE,
    });
  }
};

/**
 * A token, stored or signed, carries the two-factor standing of the
 * session that granted it: refused when that session would be refused, or
 * when its row is gone and the account has not set up two-factor. It is
 * refused too when the organization does not allow the member to connect
 * the client. The request is the token endpoint's, when one is being
 * served.
 */
export const refuseGrantUnlessOrganizationAdmits = async (
  lookup: OrganizationGrantLookup,
  request: Request | null,
): Promise<void> => {
  if (twoFactorRefuses(await readGrantTwoFactorAccess(lookup))) {
    await recordGrantRefusal(lookup, request);
    throw new APIError("BAD_REQUEST", {
      error: "invalid_grant",
      error_description: TWO_FACTOR_SETUP_REQUIRED_MESSAGE,
    });
  }
  if (await aiClientGrantRefused(lookup)) {
    throw new APIError("BAD_REQUEST", {
      error: "invalid_grant",
      error_description: AI_CLIENT_ACCESS_NOT_ALLOWED_MESSAGE,
    });
  }
};
