import { WITHDRAWN_DECISION_SOURCE_INDEX } from "@/api/lib/legal-search/withdrawn-decision-index";

import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-withdrawn-decision-source-index",
  revision: 1642,
  lifecycle: "pending",
  type: "indexes",
  values: [WITHDRAWN_DECISION_SOURCE_INDEX],
} satisfies OnlineMigrationEntry;
