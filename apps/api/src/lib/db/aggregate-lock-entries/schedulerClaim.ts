import type { AggregateLockDefinition } from "../aggregate-lock-definition";

export default {
  rank: 20,
  kind: "row",
  holder: "owner",
} as const satisfies AggregateLockDefinition;

export type Identity = { id: string };
