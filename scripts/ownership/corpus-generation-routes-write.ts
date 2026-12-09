import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "corpus-generation-routes-write",
  capability: "Recording how far a serving route has proved the change log",
  owner: [],
  summary:
    "A route's proved position bounds what the change-log prune may delete, so one tailer owns every write to it. No application module writes a route yet.",
  enforcement: {
    kind: "table-column-write",
    specifiers: ["@/api/db/schema", "@/api/db/schema/corpus-index-generations"],
    table: "corpusGenerationRoutes",
    columns: [
      "family",
      "generation",
      "route",
      "snapshotVersion",
      "provedThrough",
      "provedXid",
      "winners",
      "timeline",
      "updatedAt",
      "createdXid",
    ],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
