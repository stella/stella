import { CASE_LAW_SOURCE_READ_STATE_CONSTRAINT } from "../case-law-source-read-state-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-sources-reported-total-unreadable-pair",
  revision: 1632,
  lifecycle: "pending",
  type: "constraints",
  values: [CASE_LAW_SOURCE_READ_STATE_CONSTRAINT],
} satisfies OnlineMigrationEntry;
