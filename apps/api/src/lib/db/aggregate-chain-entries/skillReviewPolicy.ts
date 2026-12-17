import type { AggregateName } from "../aggregate-lock";

export default [
  "skillReviewPolicyCapacity",
  "agentSkill",
] as const satisfies readonly AggregateName[];
