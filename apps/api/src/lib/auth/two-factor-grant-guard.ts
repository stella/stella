import { APIError } from "@better-auth/core/error";

import { TWO_FACTOR_SETUP_REQUIRED_CODE } from "@stll/api-contract/two-factor-policy";

import { JWT_BEARER_GRANT_TYPE } from "@/api/agent-auth/constants";
import {
  readGrantTwoFactorAccess,
  readLiveSessionTwoFactorAccess,
} from "@/api/db/root";
import { recordTwoFactorRefusal } from "@/api/lib/auth/two-factor-refusal-audit";
import type { SafeId } from "@/api/lib/branded-types";
import { twoFactorRefuses } from "@/api/lib/db/two-factor-access";

/**
 * The two-factor refusals OAuth raises: consent and every token, first issue
 * and refresh alike, are decided against the browser session that granted
 * them, the same decision a request from that session gets. A token in use
 * is decided again on every request (`twoFactorAccessColumn`), so a grant
 * that slips past issuance still reaches nothing.
 */

export const TWO_FACTOR_SETUP_REQUIRED_MESSAGE =
  "This organization requires two-factor authentication. Set up an authenticator app under Settings, Account, Security in stella, then try again.";

type GrantLookup = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  sessionId: string | null;
};

const recordGrantRefusal = async (
  { organizationId, userId }: GrantLookup,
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
  return admission !== undefined &&
    admission.organizationId === organizationId &&
    admission.userId === userId
    ? {
        kind: "auto_connect_exempt",
        trustedIssuerId: admission.trustedIssuerId,
      }
    : ENFORCED;
};

/** Consent grants an organization only to a live session it admits. */
export const refuseConsentUnlessTwoFactorAdmits = async (
  lookup: GrantLookup,
  request: Request | null,
): Promise<void> => {
  if (twoFactorRefuses(await readLiveSessionTwoFactorAccess(lookup))) {
    await recordGrantRefusal(lookup, request);
    throw new APIError("FORBIDDEN", {
      error: TWO_FACTOR_SETUP_REQUIRED_CODE,
      message: TWO_FACTOR_SETUP_REQUIRED_MESSAGE,
    });
  }
};

/**
 * A token, stored or signed, carries the two-factor standing of the
 * session that granted it: refused when that session would be refused, or
 * when its row is gone and the account has not set up two-factor. The
 * request is the token endpoint's, when one is being served.
 */
export const refuseGrantUnlessTwoFactorAdmits = async (
  lookup: GrantLookup,
  request: Request | null,
): Promise<void> => {
  if (twoFactorRefuses(await readGrantTwoFactorAccess(lookup))) {
    await recordGrantRefusal(lookup, request);
    throw new APIError("BAD_REQUEST", {
      error: "invalid_grant",
      error_description: TWO_FACTOR_SETUP_REQUIRED_MESSAGE,
    });
  }
};
