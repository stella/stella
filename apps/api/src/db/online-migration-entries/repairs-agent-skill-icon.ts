import { constraintRepairs } from "../constraint-repairs";
import type { OnlineMigrationEntry } from "../online-migration-entry";
import constraints from "./constraints-agent-skill-icon";

export default {
  id: "repairs-agent-skill-icon",
  introducedBy: "20261227101753_skill_icon_and_citation_check",
  lifecycle: "pending",
  type: "repairs",
  values: constraintRepairs(constraints.introducedBy, constraints.values),
} satisfies OnlineMigrationEntry;
