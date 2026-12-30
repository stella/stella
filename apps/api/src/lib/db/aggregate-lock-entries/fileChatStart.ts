import type { SafeId } from "@/api/lib/branded-types";

import type { AggregateLockDefinition } from "../aggregate-lock-definition";

export default {
  rank: 116,
  kind: "advisory",
} as const satisfies AggregateLockDefinition;

/** A member's chat about one file column of a document, on any version. */
export type Identity = {
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
  userId: SafeId<"user">;
};
