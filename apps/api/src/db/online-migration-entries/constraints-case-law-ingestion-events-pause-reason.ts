import { CASE_LAW_INGESTION_PAUSE_REASON_CONSTRAINTS } from "../case-law-source-stored-total-outcome-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-ingestion-events-pause-reason",
  revision: 1636,
  lifecycle: "pending",
  type: "constraints",
  values: CASE_LAW_INGESTION_PAUSE_REASON_CONSTRAINTS,
} satisfies OnlineMigrationEntry;
