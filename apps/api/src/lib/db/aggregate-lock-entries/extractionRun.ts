import type { SafeId } from "@/api/lib/branded-types";

import type { AggregateLockDefinition } from "../aggregate-lock-definition";

export default {
  rank: 210,
  kind: "advisory",
} as const satisfies AggregateLockDefinition;

/**
 * Whether a run goes on: shared by its workers while they claim cells,
 * exclusive for whoever ends it from outside. The run's row is not theirs to
 * lock, and its progress is written beside them.
 */
export type Identity = SafeId<"extractionRun">;
