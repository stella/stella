import { CASE_LAW_REPLAY_BLOCKED_REASON_CONSTRAINT_VALIDATIONS } from "../case-law-replay-blocked-reason-constraints";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-replay-blocked-reason-constraint-validations",
  introducedBy: "20261225122553_case_law_replay_unsettled_document",
  lifecycle: "pending",
  type: "repairs",
  values: [...CASE_LAW_REPLAY_BLOCKED_REASON_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
