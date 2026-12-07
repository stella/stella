import { CASE_LAW_REPLAY_FAILURE_CODE_CONSTRAINT_VALIDATIONS } from "../case-law-replay-failure-code-constraints";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-replay-failure-code-constraint-validations",
  revision: 1658,
  lifecycle: "pending",
  type: "repairs",
  values: [...CASE_LAW_REPLAY_FAILURE_CODE_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
