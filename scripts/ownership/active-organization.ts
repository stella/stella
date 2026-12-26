import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "active-organization",
  capability: "Changing the active organization in the web app",
  owner: ["apps/web/src/lib/account/session-change.ts"],
  summary:
    "Another organization replaces the page like a sign-out does, so " +
    "`changeActiveOrganization` takes the `SettledWork` that only " +
    "`settleBeforeSessionChange` makes, after every open editor has saved or " +
    "was asked about.",
  enforcement: {
    kind: "member-call",
    method: "setActive",
    on: "organization",
    within: ["apps/web/src/"],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
