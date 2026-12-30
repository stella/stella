import { getAuth, readActiveOrganizationTwoFactorAccess } from "@/api/lib/auth";
import { toSafeId } from "@/api/lib/branded-types";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";

/** What the two-factor status route reads for the session of these cookies. */
export const readTwoFactorAccessOf = async (headers: Headers) => {
  const auth = getAuth();
  const cached = await auth.api.getSession({ headers });
  if (!cached) {
    return null;
  }
  const { session, user } = cached;
  const userId = toSafeId<"user">(user.id);
  const signInScope = await auth.readLiveSessionScope({
    sessionId: session.id,
    userId,
  });
  if (!signInScope) {
    return null;
  }
  const open = session.activeOrganizationId;
  return await readActiveOrganizationTwoFactorAccess({
    userId,
    scope: {
      signInScope,
      type: "active-organization",
      sessionId: session.id,
      organizationId: open ? brandPersistedOrganizationId(open) : null,
    },
  });
};
