import { LEGISLATION_WORDING_PUBLICATION_CONSTRAINT_VALIDATIONS } from "../legislation-wording-publication-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-legislation-wording-publication-constraint-validation",
  introducedBy: "20261216185608_legislation_wording_publication",
  lifecycle: "pending",
  type: "repairs",
  values: [...LEGISLATION_WORDING_PUBLICATION_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
