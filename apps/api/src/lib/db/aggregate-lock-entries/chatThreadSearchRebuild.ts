import type { SafeId } from "@/api/lib/branded-types";

import type { AggregateLockDefinition } from "../aggregate-lock-definition";

// Rebuilds of one chat's search documents, one behind the other. A step takes
// the chat's row first (`lockChatThreadForSearchOnTx`). An edit of the chat
// never takes this lock: one that locks the chat's row can wait for the step
// under way, never for the whole rebuild.
export default {
  rank: 545,
  kind: "advisory",
} as const satisfies AggregateLockDefinition;

export type Identity = SafeId<"chatThread">;
