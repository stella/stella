import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "correspondence-content-write",
  capability: "Filing a message as correspondence",
  owner: ["apps/api/src/lib/email/correspondence/uploaded-content.ts"],
  summary:
    "Every filed message, delivered or uploaded, is written by `persistCorrespondenceContent`, which also tells the open views of the matter in the same transaction. A new way for messages to arrive files through `createCorrespondence`.",
  enforcement: {
    kind: "table-column-write",
    specifiers: ["@/api/db/schema", "@/api/db/schema/correspondence"],
    table: "correspondence",
    columns: ["contentHash", "dedupKey"],
    allowed: [
      {
        path: "apps/api/scripts/seed-route-smoke-correspondence.ts",
        reason: "Seeds a record before any view of its matter is open.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
