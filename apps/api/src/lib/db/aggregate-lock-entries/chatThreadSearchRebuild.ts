import type { SafeId } from "@/api/lib/branded-types";

import type { AggregateLockDefinition } from "../aggregate-lock-definition";

// Rebuilds of one chat's search documents, one behind the other. A step takes
// this lock first and the chat's row after it (`lockChatThreadAgainstDeletionOnTx`),
// so a rebuild that waits here holds nothing. Whoever holds the chat's row
// never asks for this lock: an edit that locks the row can wait for the step
// under way, never for the whole rebuild.
export default {
  rank: 545,
  kind: "advisory",
} as const satisfies AggregateLockDefinition;

export type Identity = SafeId<"chatThread">;
