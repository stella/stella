import { CITATION_RULE_STATE_REPAIR } from "../citation-rule-state-repair";
import type { OnlineMigrationEntry } from "../online-migration-entry";

// One unit, so the CHECK is installed only after its stored rows are clear.
export default {
  id: "repairs-case-law-citation-rule-state",
  revision: 1653,
  lifecycle: "pending",
  type: "repairs",
  values: [CITATION_RULE_STATE_REPAIR],
} satisfies OnlineMigrationEntry;
