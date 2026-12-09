import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SHAREPOINT_FILE_LINK_SYNC_CONSTRAINTS } from "../sharepoint-file-link-sync-constraint-validation";

export default {
  id: "constraints-sharepoint-file-link-sync-constraints",
  introducedBy: "20261209102620_sharepoint_file_link_sync",
  lifecycle: "pending",
  type: "constraints",
  values: [...SHAREPOINT_FILE_LINK_SYNC_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
