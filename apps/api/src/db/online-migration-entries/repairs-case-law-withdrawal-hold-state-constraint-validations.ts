import { CASE_LAW_WITHDRAWAL_HOLD_STATE_CONSTRAINT_VALIDATIONS } from "../case-law-withdrawal-hold-state-constraints";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-withdrawal-hold-state-constraint-validations",
  introducedBy: "20261216130215_case_law_withdrawal_hold_refused",
  lifecycle: "pending",
  type: "repairs",
  values: [...CASE_LAW_WITHDRAWAL_HOLD_STATE_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
