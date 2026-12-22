import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SKILL_GRANT_TENANT_KEY } from "../skill-grant-backfill";

export default {
  id: "constraints-agent-skill-grants",
  introducedBy: "20261222023132_agent_skill_grants",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: SKILL_GRANT_TENANT_KEY.tableName,
      constraintName: SKILL_GRANT_TENANT_KEY.foreignKey.name,
    },
  ],
} satisfies OnlineMigrationEntry;
