import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-analysis-settings-failure",
  introducedBy: "20261228092500_analysis_settings_failure",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "case_law_analysis_failures",
      constraintName: "case_law_analysis_failures_settings_failure_values",
    },
  ],
} satisfies OnlineMigrationEntry;
