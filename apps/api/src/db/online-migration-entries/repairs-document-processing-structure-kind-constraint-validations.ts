import { DOCUMENT_PROCESSING_STRUCTURE_KIND_CONSTRAINT_VALIDATIONS } from "../document-processing-structure-kind-constraints";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-document-processing-structure-kind-constraint-validations",
  revision: 1625,
  lifecycle: "pending",
  type: "repairs",
  values: [...DOCUMENT_PROCESSING_STRUCTURE_KIND_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
