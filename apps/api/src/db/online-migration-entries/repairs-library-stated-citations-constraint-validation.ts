import { LIBRARY_STATED_CITATIONS_CONSTRAINT_VALIDATIONS } from "../library-stated-citations-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-library-stated-citations-constraint-validation",
  introducedBy: "20261222152000_library_stated_citations",
  lifecycle: "pending",
  type: "repairs",
  values: LIBRARY_STATED_CITATIONS_CONSTRAINT_VALIDATIONS,
} satisfies OnlineMigrationEntry;
