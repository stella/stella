import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "corpus-address-holds",
  capability:
    "Holding a corpus object's address while the object is being removed",
  owner: ["apps/api/src/lib/legal-search/corpus-address-holds.ts"],
  summary:
    "A delete request can be applied after its sender gave up on it, so a pack or standalone object is held from before the " +
    "first request until none can still land and the object is confirmed absent. Every writer that can meet a held address " +
    "asks the owner under the address lock before it uploads there or points a row at it. Raw addresses are copied without " +
    "asking, so a pack with raw members is never deleted. The owner sends every delete.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/db/schema", "@/api/db/schema/corpus-address-holds"],
    names: ["corpusAddressHolds", "corpusAddressHoldReports"],
    allowed: [
      {
        path: "apps/api/src/db/entity-feature-gate-repair.ts",
        reason:
          "Full-schema policy introspection: renders the entity feature policies the online cutover installs; reads no rows.",
      },
      {
        path: "apps/api/src/lib/legal-search/corpus-address-holds.db.test.ts",
        reason: "Tests the owner, and ages its holds as the test's clock.",
      },
      {
        path: "apps/api/src/lib/legal-search/corpus-address-holds.postgres.test.ts",
        reason:
          "Tests the owner on two connections, and ages its holds as the test's clock.",
      },
      {
        path: "apps/api/src/lib/legal-search/corpus-pack-batch.db.test.ts",
        reason:
          "Ages a hold to prove a page retried after its cleanup waits for the removal to end.",
      },
      {
        path: "apps/api/src/tests/query-plans/seed.ts",
        reason: "Seeds a backlog of holds for the plan of the age report.",
      },
      {
        path: "apps/api/src/handlers/legislation/ingestion.test.ts",
        reason:
          "Ends a hold to prove the statute page it kept back is stored on the next pass.",
      },
      {
        path: "apps/api/src/handlers/legislation/ingestion-projection.db.test.ts",
        reason:
          "Ends a hold to prove the statute it kept back is stored on the next pass.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
