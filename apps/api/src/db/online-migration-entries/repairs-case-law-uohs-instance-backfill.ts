import { CASE_LAW_UOHS_INSTANCE_BACKFILL } from "../case-law-uohs-instance-backfill";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-uohs-instance-backfill",
  introducedBy: "20261208234305_case_law_court_weight_instance",
  lifecycle: "pending",
  type: "repairs",
  values: [CASE_LAW_UOHS_INSTANCE_BACKFILL],
} satisfies OnlineMigrationEntry;
