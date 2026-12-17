import type { SafeId } from "@/api/lib/branded-types";

import type { AggregateLockDefinition } from "../aggregate-lock-definition";

export default {
  rank: 710,
  kind: "row",
  holder: "application",
} as const satisfies AggregateLockDefinition;

export type Identity = {
  id: SafeId<"agentSkillProposal">;
  skillId: SafeId<"agentSkill">;
  organizationId: SafeId<"organization">;
};
