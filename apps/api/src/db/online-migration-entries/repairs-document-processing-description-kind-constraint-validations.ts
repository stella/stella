import { DOCUMENT_PROCESSING_DESCRIPTION_KIND_CONSTRAINT_VALIDATIONS } from "../document-processing-description-kind-constraints";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-document-processing-description-kind-constraint-validations",
  revision: 1630,
  lifecycle: "pending",
  type: "repairs",
  values: [...DOCUMENT_PROCESSING_DESCRIPTION_KIND_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
