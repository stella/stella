import { CASE_LAW_SHARED_TEXT_RULE_EPOCH_INDEX } from "../case-law-parsed-input-state";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-case-law-decisions-shared-rule-epoch-idx",
  revision: 1639,
  lifecycle: "pending",
  type: "indexes",
  values: [CASE_LAW_SHARED_TEXT_RULE_EPOCH_INDEX],
} satisfies OnlineMigrationEntry;
