import { CASE_LAW_REPLAY_FAILURE_CODE_CONSTRAINTS } from "../case-law-replay-failure-code-constraints";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-replay-failure-code-constraints",
  revision: 1655,
  lifecycle: "pending",
  type: "constraints",
  values: [...CASE_LAW_REPLAY_FAILURE_CODE_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
