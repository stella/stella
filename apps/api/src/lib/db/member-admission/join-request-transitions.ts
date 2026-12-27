import { organizationSsoPendingMember } from "@/api/db/auth-schema";
import { defineTransitions } from "@/api/lib/db/transitions";

/** Apart from the admission, which the registry of transitions must not import. */
export const SSO_PENDING_MEMBER_TRANSITIONS = defineTransitions(
  organizationSsoPendingMember,
  {
    pending: ["approved", "rejected", "pending"],
    approved: [],
    rejected: ["pending"],
  },
  { terminal: ["approved"] },
);
