import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-skill-law-proposals",
  introducedBy: "20261217121927_skill_law_proposals",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "agent_skill_proposals",
      constraintName: "agent_skill_proposals_status_check",
    },
    {
      tableName: "agent_skill_proposals",
      constraintName: "agent_skill_proposals_decision_timing_check",
    },
    {
      tableName: "agent_skill_proposals",
      constraintName: "agent_skill_proposals_law_check",
    },
    {
      tableName: "agent_skill_proposals",
      constraintName: "agent_skill_proposals_law_signal_fk",
    },
  ],
} satisfies OnlineMigrationEntry;
