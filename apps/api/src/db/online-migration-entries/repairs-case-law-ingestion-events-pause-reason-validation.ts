import { CASE_LAW_INGESTION_PAUSE_REASON_CONSTRAINT_VALIDATIONS } from "../case-law-source-stored-total-outcome-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-ingestion-events-pause-reason-validation",
  revision: 1637,
  lifecycle: "pending",
  type: "repairs",
  values: CASE_LAW_INGESTION_PAUSE_REASON_CONSTRAINT_VALIDATIONS,
} satisfies OnlineMigrationEntry;
