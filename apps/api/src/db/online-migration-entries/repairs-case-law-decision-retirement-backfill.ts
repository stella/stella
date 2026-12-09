import { CASE_LAW_DECISION_RETIREMENT_BACKFILL } from "../case-law-decision-retirement-backfill";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-decision-retirement-backfill",
  introducedBy: "20261209092745_case_law_decision_retired_at",
  lifecycle: "pending",
  type: "repairs",
  values: [CASE_LAW_DECISION_RETIREMENT_BACKFILL],
} satisfies OnlineMigrationEntry;
