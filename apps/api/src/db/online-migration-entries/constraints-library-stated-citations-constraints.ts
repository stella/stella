import { LIBRARY_STATED_CITATIONS_CONSTRAINTS } from "../library-stated-citations-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-library-stated-citations-constraints",
  introducedBy: "20261222152000_library_stated_citations",
  lifecycle: "pending",
  type: "constraints",
  values: LIBRARY_STATED_CITATIONS_CONSTRAINTS,
} satisfies OnlineMigrationEntry;
