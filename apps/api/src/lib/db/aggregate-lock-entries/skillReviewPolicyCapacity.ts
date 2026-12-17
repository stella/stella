import type { SafeId } from "@/api/lib/branded-types";

import type { AggregateLockDefinition } from "../aggregate-lock-definition";

/** Serialize changes to skill review policies and effective administrators. */
export default {
  rank: 700,
  kind: "advisory",
} as const satisfies AggregateLockDefinition;

export type Identity = { organizationId: SafeId<"organization"> };
