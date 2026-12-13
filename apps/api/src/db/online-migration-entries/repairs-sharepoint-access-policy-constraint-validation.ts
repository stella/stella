import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SHAREPOINT_ACCESS_POLICY_CONSTRAINT_VALIDATIONS } from "../sharepoint-access-policy-constraint-validation";

export default {
  id: "repairs-sharepoint-access-policy-constraint-validation",
  introducedBy: "20261213095727_sharepoint_access_policy",
  lifecycle: "pending",
  type: "repairs",
  values: [...SHAREPOINT_ACCESS_POLICY_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
