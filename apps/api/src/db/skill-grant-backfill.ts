import {
  LIBRARY_USAGE_ORGANIZATION_KEYS,
  organizationKeyRepair,
} from "./library-usage-org-keys";

const MIGRATION = "20261217215456_agent_skill_grants";

// A fresh database only has the skill's composite key after the online
// index phase. The grant trigger checks both columns from the first insert.
export const SKILL_GRANT_TENANT_KEY = {
  ...LIBRARY_USAGE_ORGANIZATION_KEYS[0],
  tableName: "agent_skill_grants",
  foreignKey: {
    name: "agent_skill_grants_skill_fk",
    column: "skill_id",
    onDelete: "cascade",
  },
  replaces: "agent_skill_grants_skill_id_fk",
} as const;

export const skillGrantKeyRepair = organizationKeyRepair(
  SKILL_GRANT_TENANT_KEY,
  MIGRATION,
);
