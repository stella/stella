import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-desktop-runner-access-ended",
  introducedBy: "20261225034352_desktop_runner_access_ended",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "desktop_runner_runs",
      constraintName: "desktop_runner_runs_lost_reason_check",
    },
  ],
} satisfies OnlineMigrationEntry;
