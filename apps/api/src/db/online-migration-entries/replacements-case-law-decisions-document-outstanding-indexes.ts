import {
  DOCUMENT_OPEN_OUTSTANDING_DATE_INDEX,
  DOCUMENT_OPEN_OUTSTANDING_INDEX,
} from "@/api/lib/legal-search/sk-document-outstanding-index";

import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "replacements-case-law-decisions-document-outstanding-indexes",
  introducedBy: "20261208234308_case_law_document_open_outstanding_idx",
  lifecycle: "pending",
  type: "replacements",
  values: [
    {
      introducedBy: DOCUMENT_OPEN_OUTSTANDING_INDEX.introducedBy,
      legacyName: "case_law_decisions_document_outstanding_idx",
      replacementNames: [DOCUMENT_OPEN_OUTSTANDING_INDEX.name],
    },
    {
      introducedBy: DOCUMENT_OPEN_OUTSTANDING_DATE_INDEX.introducedBy,
      legacyName: "case_law_decisions_document_outstanding_date_idx",
      replacementNames: [DOCUMENT_OPEN_OUTSTANDING_DATE_INDEX.name],
    },
  ],
} satisfies OnlineMigrationEntry;
