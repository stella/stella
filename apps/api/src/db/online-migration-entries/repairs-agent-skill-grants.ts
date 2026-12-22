import type { OnlineMigrationEntry } from "../online-migration-entry";
import {
  createSkillGrantBackfill,
  skillGrantKeyRepair,
} from "../skill-grant-backfill";

export default {
  id: "repairs-agent-skill-grants",
  introducedBy: "20261222023132_agent_skill_grants",
  lifecycle: "pending",
  type: "repairs",
  values: [skillGrantKeyRepair, createSkillGrantBackfill()],
} satisfies OnlineMigrationEntry;
