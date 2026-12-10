import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SHAREPOINT_FILE_LINK_PUSH_CONSTRAINTS } from "../sharepoint-file-link-push-constraint-validation";

export default {
  id: "constraints-sharepoint-file-link-push-constraints",
  introducedBy: "20261212003239_sharepoint_file_link_push_states",
  lifecycle: "pending",
  type: "constraints",
  values: [...SHAREPOINT_FILE_LINK_PUSH_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
