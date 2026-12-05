import {
  DOCUMENT_OPEN_OUTSTANDING_DATE_INDEX,
  DOCUMENT_OPEN_OUTSTANDING_INDEX,
} from "@/api/lib/legal-search/sk-document-outstanding-index";

import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-document-open-outstanding-indexes",
  revision: 1640,
  lifecycle: "pending",
  type: "indexes",
  values: [
    DOCUMENT_OPEN_OUTSTANDING_INDEX,
    DOCUMENT_OPEN_OUTSTANDING_DATE_INDEX,
  ],
} satisfies OnlineMigrationEntry;
