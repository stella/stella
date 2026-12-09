import {
  DOCUMENT_OPEN_OUTSTANDING_DATE_INDEX,
  DOCUMENT_OPEN_OUTSTANDING_INDEX,
} from "@/api/lib/legal-search/sk-document-outstanding-index";

import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-document-open-outstanding-indexes",
  introducedBy: "20261209044828_case_law_document_open_outstanding_idx",
  lifecycle: "pending",
  type: "indexes",
  values: [
    DOCUMENT_OPEN_OUTSTANDING_INDEX,
    DOCUMENT_OPEN_OUTSTANDING_DATE_INDEX,
  ],
} satisfies OnlineMigrationEntry;
