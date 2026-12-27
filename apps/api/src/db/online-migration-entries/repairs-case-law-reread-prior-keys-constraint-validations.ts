import { CASE_LAW_REREAD_PRIOR_KEYS_CONSTRAINT_VALIDATIONS } from "../case-law-reread-prior-keys-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-reread-prior-keys-constraint-validations",
  introducedBy: "20261226223220_case_law_reread_prior_keys",
  lifecycle: "pending",
  type: "repairs",
  values: [...CASE_LAW_REREAD_PRIOR_KEYS_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
