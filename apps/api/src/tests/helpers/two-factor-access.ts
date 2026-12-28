import { panic } from "better-result";

import { getAuth, readActiveOrganizationTwoFactorAccess } from "@/api/lib/auth";
import { toSafeId } from "@/api/lib/branded-types";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";

/** What the two-factor status route reads for the session of these cookies. */
export const readTwoFactorAccessOf = async (headers: Headers) => {
  const { session, user } =
    (await getAuth().api.getSession({ headers })) ??
    panic("The browser is signed in");
  const open = session.activeOrganizationId;
  return await readActiveOrganizationTwoFactorAccess({
    userId: toSafeId<"user">(user.id),
    scope: {
      signInScope:
        (await getAuth().readLiveSessionScope({
          sessionId: session.id,
          userId: toSafeId<"user">(user.id),
        })) ?? panic("Expected a live session"),
      type: "active-organization",
      sessionId: session.id,
      organizationId: open ? brandPersistedOrganizationId(open) : null,
    },
  });
};
