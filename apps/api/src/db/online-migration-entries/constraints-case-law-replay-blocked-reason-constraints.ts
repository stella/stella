import { CASE_LAW_REPLAY_BLOCKED_REASON_CONSTRAINTS } from "../case-law-replay-blocked-reason-constraints";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-replay-blocked-reason-constraints",
  introducedBy: "20261225122553_case_law_replay_unsettled_document",
  lifecycle: "pending",
  type: "constraints",
  values: [...CASE_LAW_REPLAY_BLOCKED_REASON_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
