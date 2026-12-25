import { constraintRepairs } from "../constraint-repairs";
import type { OnlineMigrationEntry } from "../online-migration-entry";
import constraints from "./constraints-desktop-runner-access-ended";

export default {
  id: "repairs-desktop-runner-access-ended",
  introducedBy: "20261225062608_desktop_runner_access_ended",
  lifecycle: "pending",
  type: "repairs",
  values: constraintRepairs(constraints.introducedBy, constraints.values),
} satisfies OnlineMigrationEntry;
