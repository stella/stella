import { CASE_LAW_SOURCE_READ_STATE_CONSTRAINT_VALIDATION } from "../case-law-source-read-state-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-sources-reported-total-unreadable-pair-validation",
  revision: 1633,
  lifecycle: "pending",
  type: "repairs",
  values: [CASE_LAW_SOURCE_READ_STATE_CONSTRAINT_VALIDATION],
} satisfies OnlineMigrationEntry;
