import { CASE_LAW_ABSORBED_COUNTS_REPAIR } from "../case-law-absorbed-counts-repair";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-absorbed-counts",
  introducedBy: "20261217003103_decision_absorption_one_hop",
  lifecycle: "finalized",
  type: "repairs",
  values: [CASE_LAW_ABSORBED_COUNTS_REPAIR],
} satisfies OnlineMigrationEntry;
