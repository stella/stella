import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-signal-events",
  introducedBy: "20261227134014_signal_reopened",
  lifecycle: "pending",
  type: "constraints",
  values: [
    { tableName: "signal_events", constraintName: "signal_events_type_check" },
  ],
} satisfies OnlineMigrationEntry;
