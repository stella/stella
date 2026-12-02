import type { AggregateLockDefinition } from "../aggregate-lock-definition";

// Work selection precedes its public-address reservation.
export default {
  rank: 60,
  kind: "advisory",
} as const satisfies AggregateLockDefinition;

export type Identity = { country: string; slug: string };
