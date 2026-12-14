import { CASE_LAW_REPLAY_BLOCKED_REASON_CONSTRAINT_VALIDATIONS } from "../case-law-replay-blocked-reason-constraints";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-replay-blocked-reason-constraint-validations",
  introducedBy: "20261214053000_case_law_replay_unresolved_overlap",
  lifecycle: "pending",
  type: "repairs",
  values: [...CASE_LAW_REPLAY_BLOCKED_REASON_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
