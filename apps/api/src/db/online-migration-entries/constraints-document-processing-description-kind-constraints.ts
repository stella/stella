import { DOCUMENT_PROCESSING_DESCRIPTION_KIND_CONSTRAINTS } from "../document-processing-description-kind-constraints";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-document-processing-description-kind-constraints",
  revision: 1628,
  lifecycle: "pending",
  type: "constraints",
  values: [...DOCUMENT_PROCESSING_DESCRIPTION_KIND_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
