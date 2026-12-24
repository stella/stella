import type { SafeId } from "@/api/lib/branded-types";

import type { AggregateLockDefinition } from "../aggregate-lock-definition";

// Rebuilds of one chat's search documents, one behind the other. An edit of
// the chat never takes it: one that deletes messages can wait for the document
// rows a rebuild step is writing, never for the whole rebuild.
export default {
  rank: 545,
  kind: "advisory",
} as const satisfies AggregateLockDefinition;

export type Identity = SafeId<"chatThread">;
