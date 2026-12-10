import { CASE_LAW_MATTER_LINK_DECISION_CONSTRAINT } from "../case-law-matter-link-decision-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-matter-link-decision-constraints",
  introducedBy: "20261210125250_case_law_matter_link_decision_restrict",
  lifecycle: "pending",
  type: "constraints",
  values: [CASE_LAW_MATTER_LINK_DECISION_CONSTRAINT],
} satisfies OnlineMigrationEntry;
