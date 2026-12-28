import { CLAUSE_BODY_CONSTRAINTS } from "../clause-body-constraints";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-clause-body-constraints",
  introducedBy: "20261228235815_clause_autosave_history",
  lifecycle: "pending",
  type: "constraints",
  values: [...CLAUSE_BODY_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
