import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  group: "root-connection",
  id: "owed-work-owner-attempt",
  capability: "Attempting recorded work once its request has ended",
  owner: ["apps/api/src/db/root.ts"],
  summary:
    "The first attempt at work a write recorded starts after the commit, when the request's own connection scope is over, and may concern another member. It runs `runOwedWork` on the owner connection for exactly the recorded row, and callers receive its outcome, never a database handle.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/db/root"],
    names: ["runOwnerOwedWork"],
    allowed: [
      {
        path: "apps/api/src/lib/idempotency/owed-work.ts",
        reason: "Starts the recorded work after its write has committed.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
