import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-agent-skill-publication",
  introducedBy: "20261223010000_agent_skill_drafts",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "agent_skills",
      constraintName: "agent_skills_publication_check",
    },
    {
      tableName: "agent_skills",
      constraintName: "agent_skills_unpublished_off_check",
    },
  ],
} satisfies OnlineMigrationEntry;
