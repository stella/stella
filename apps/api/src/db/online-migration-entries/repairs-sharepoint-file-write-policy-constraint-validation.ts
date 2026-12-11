import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SHAREPOINT_FILE_WRITE_POLICY_CONSTRAINT_VALIDATIONS } from "../sharepoint-file-write-policy-constraint-validation";

export default {
  id: "repairs-sharepoint-file-write-policy-constraint-validation",
  introducedBy: "20261211161750_sharepoint_file_write_policy",
  lifecycle: "pending",
  type: "repairs",
  values: [...SHAREPOINT_FILE_WRITE_POLICY_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
