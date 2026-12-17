import { CASE_LAW_WITHDRAWAL_HOLD_STATE_CONSTRAINTS } from "../case-law-withdrawal-hold-state-constraints";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-withdrawal-hold-state-constraints",
  introducedBy: "20261217003104_case_law_withdrawal_hold_refused",
  lifecycle: "pending",
  type: "constraints",
  values: [...CASE_LAW_WITHDRAWAL_HOLD_STATE_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
