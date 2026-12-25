import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "sign-out",
  capability: "Signing out in the web app",
  owner: ["apps/web/src/lib/account/session-change.ts"],
  summary:
    "A sign-out takes the page with it, so `signOutAndRelease` takes the " +
    "`SettledWork` that only `settleBeforeSessionChange` makes, after every " +
    "open editor has saved or was asked about. It also clears what the browser " +
    "keeps of the user and tells the other tabs.",
  enforcement: {
    kind: "member-call",
    method: "signOut",
    within: ["apps/web/src/"],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
