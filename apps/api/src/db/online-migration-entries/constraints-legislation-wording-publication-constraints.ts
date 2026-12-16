import { LEGISLATION_WORDING_PUBLICATION_CONSTRAINTS } from "../legislation-wording-publication-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-legislation-wording-publication-constraints",
  introducedBy: "20261216125426_legislation_wording_publication",
  lifecycle: "pending",
  type: "constraints",
  values: [...LEGISLATION_WORDING_PUBLICATION_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
