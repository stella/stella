import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-skill-law-signals",
  introducedBy: "20261217121621_agent_skill_citations",
  lifecycle: "pending",
  type: "constraints",
  values: [
    { tableName: "signals", constraintName: "signals_kind_check" },
    { tableName: "signals", constraintName: "signals_kind_origin_check" },
  ],
} satisfies OnlineMigrationEntry;
