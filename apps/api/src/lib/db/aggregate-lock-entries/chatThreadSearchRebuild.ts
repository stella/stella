import type { SafeId } from "@/api/lib/branded-types";

import type { AggregateLockDefinition } from "../aggregate-lock-definition";

// Rebuilds of one chat's search documents, one behind the other. An edit of
// the chat never takes it, so no send waits for a rebuild.
export default {
  rank: 545,
  kind: "advisory",
} as const satisfies AggregateLockDefinition;

export type Identity = SafeId<"chatThread">;
