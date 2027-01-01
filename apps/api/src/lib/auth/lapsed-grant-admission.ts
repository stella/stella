import { askStoredTokenSso, readStandingMember } from "@/api/db/root";
import type { LapsedGrant } from "@/api/lib/auth/lapsed-sign-in-answer";
import {
  ENFORCED_GRANT_RULES,
  organizationGrantRefusal,
} from "@/api/lib/auth/organization-grant-guard";
import { refuseTokenUnlessSsoAdmits } from "@/api/lib/auth/sso-organization-guard";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";

/**
 * Whether the person a lapsed token stood for would be given a new one now,
 * had it not lapsed. It asks what issuing a refreshed token asks, through
 * the same functions, so a new reason to refuse a token is one here too.
 */
export const lapsedGrantStillAdmitted = async ({
  clientId,
  referenceId,
  scopes,
  sessionId,
  userId: storedUserId,
}: LapsedGrant): Promise<boolean> => {
  const organizationId = brandPersistedOrganizationId(referenceId);
  const userId = brandPersistedUserId(storedUserId);
  const grant = { clientId, organizationId, sessionId, userId };
  if (!(await readStandingMember({ organizationId, userId }))) {
    return false;
  }
  if ((await organizationGrantRefusal(grant, ENFORCED_GRANT_RULES)) !== null) {
    return false;
  }
  const sso = await askStoredTokenSso({
    token: { ...grant, body: { grant_type: "refresh_token" }, scopes },
    refuseUnlessAdmits: refuseTokenUnlessSsoAdmits,
  });
  return sso.isOk();
};
