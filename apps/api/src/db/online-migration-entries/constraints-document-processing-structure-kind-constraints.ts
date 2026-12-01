import { DOCUMENT_PROCESSING_STRUCTURE_KIND_CONSTRAINTS } from "../document-processing-structure-kind-constraints";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-document-processing-structure-kind-constraints",
  revision: 1624,
  lifecycle: "pending",
  type: "constraints",
  values: [...DOCUMENT_PROCESSING_STRUCTURE_KIND_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
