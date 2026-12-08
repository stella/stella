import { LOCAL_RUN_NETWORK_POLICY_CONSTRAINT_VALIDATIONS } from "../local-run-network-policy-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-local-run-network-policy-constraint-validations",
  introducedBy: "20261208132315_local_run_network_policy",
  lifecycle: "pending",
  type: "repairs",
  values: [...LOCAL_RUN_NETWORK_POLICY_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
