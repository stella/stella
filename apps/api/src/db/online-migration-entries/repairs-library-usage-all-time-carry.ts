import { LIBRARY_USAGE_ALL_TIME_CARRY } from "../library-usage-all-time-carry";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-library-usage-all-time-carry",
  introducedBy: "20261209093214_library_usage_all_time",
  lifecycle: "pending",
  type: "repairs",
  values: [...LIBRARY_USAGE_ALL_TIME_CARRY],
} satisfies OnlineMigrationEntry;
