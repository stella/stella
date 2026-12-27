import { CASE_LAW_REREAD_PRIOR_KEYS_CONSTRAINTS } from "../case-law-reread-prior-keys-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-reread-prior-keys",
  introducedBy: "20261226223220_case_law_reread_prior_keys",
  lifecycle: "pending",
  type: "constraints",
  values: [...CASE_LAW_REREAD_PRIOR_KEYS_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
