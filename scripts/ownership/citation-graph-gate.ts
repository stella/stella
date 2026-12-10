import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "citation-graph-gate",
  capability: "Taking the citation graph gate",
  owner: ["apps/api/src/lib/db/aggregate-lock.ts"],
  summary:
    "The gate's lock statements live with every other advisory lock. Only the graph owner takes the gate, so every admitted transaction carries its brand.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/lib/db/aggregate-lock"],
    names: [
      "lockCitationGraphGate",
      "lockCitationGraphGateWithin",
      "tryLockCitationGraphGate",
    ],
    allowed: [
      {
        path: "apps/api/src/lib/case-law/citation-graph-transaction.ts",
        reason: "Admits graph transactions and brands them.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
