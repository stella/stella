import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SHAREPOINT_FILE_WRITE_POLICY_CONSTRAINTS } from "../sharepoint-file-write-policy-constraint-validation";

export default {
  id: "constraints-sharepoint-file-write-policy-constraints",
  introducedBy: "20261210041354_sharepoint_file_write_policy",
  lifecycle: "pending",
  type: "constraints",
  values: [...SHAREPOINT_FILE_WRITE_POLICY_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
