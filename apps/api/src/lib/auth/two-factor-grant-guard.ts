import { APIError } from "@better-auth/core/error";

import { TWO_FACTOR_SETUP_REQUIRED_CODE } from "@stll/api-contract/two-factor-policy";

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
