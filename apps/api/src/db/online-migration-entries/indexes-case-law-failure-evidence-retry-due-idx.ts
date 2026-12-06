import { CASE_LAW_EVIDENCE_RETRY_DUE_INDEX } from "../case-law-parsed-input-state";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-case-law-failure-evidence-retry-due-idx",
  revision: 1643,
  lifecycle: "pending",
  type: "indexes",
  values: [CASE_LAW_EVIDENCE_RETRY_DUE_INDEX],
} satisfies OnlineMigrationEntry;
