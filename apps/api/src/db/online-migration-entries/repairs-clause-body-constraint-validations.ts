import { CLAUSE_BODY_CONSTRAINT_VALIDATIONS } from "../clause-body-constraints";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-clause-body-constraint-validations",
  introducedBy: "20261228000500_clause_autosave_history",
  lifecycle: "pending",
  type: "repairs",
  values: [...CLAUSE_BODY_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
