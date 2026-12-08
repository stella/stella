import { LOCAL_RUN_NETWORK_POLICY_CONSTRAINTS } from "../local-run-network-policy-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-local-run-network-policy-constraints",
  introducedBy: "20261208100546_local_run_network_policy",
  lifecycle: "pending",
  type: "constraints",
  values: [...LOCAL_RUN_NETWORK_POLICY_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
