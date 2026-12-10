import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SHAREPOINT_FILE_LINK_PUSH_CONSTRAINT_VALIDATIONS } from "../sharepoint-file-link-push-constraint-validation";

export default {
  id: "repairs-sharepoint-file-link-push-constraint-validation",
  introducedBy: "20261212003239_sharepoint_file_link_push_states",
  lifecycle: "pending",
  type: "repairs",
  values: [...SHAREPOINT_FILE_LINK_PUSH_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
