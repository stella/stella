import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-agent-skill-review-policy",
  introducedBy: "20261217220218_agent_skill_review_policy",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "agent_skills",
      constraintName: "agent_skills_review_policy_check",
    },
  ],
} satisfies OnlineMigrationEntry;
