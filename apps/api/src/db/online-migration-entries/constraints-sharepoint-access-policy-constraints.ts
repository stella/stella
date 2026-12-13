import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SHAREPOINT_ACCESS_POLICY_CONSTRAINTS } from "../sharepoint-access-policy-constraint-validation";

export default {
  id: "constraints-sharepoint-access-policy-constraints",
  introducedBy: "20261213095727_sharepoint_access_policy",
  lifecycle: "pending",
  type: "constraints",
  values: [...SHAREPOINT_ACCESS_POLICY_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
