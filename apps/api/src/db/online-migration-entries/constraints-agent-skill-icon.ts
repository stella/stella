import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-agent-skill-icon",
  introducedBy: "20261227101753_skill_icon_and_citation_check",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "agent_skills",
      constraintName: "agent_skills_icon_check",
    },
  ],
} satisfies OnlineMigrationEntry;
