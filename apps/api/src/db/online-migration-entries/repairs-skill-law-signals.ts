import { constraintRepairs } from "../constraint-repairs";
import type { OnlineMigrationEntry } from "../online-migration-entry";
import constraints from "./constraints-skill-law-signals";

export default {
  id: "repairs-skill-law-signals",
  introducedBy: "20261217121621_agent_skill_citations",
  lifecycle: "pending",
  type: "repairs",
  values: constraintRepairs(constraints.introducedBy, constraints.values),
} satisfies OnlineMigrationEntry;
