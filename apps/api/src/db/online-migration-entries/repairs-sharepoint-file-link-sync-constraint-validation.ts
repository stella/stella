import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SHAREPOINT_FILE_LINK_SYNC_CONSTRAINT_VALIDATIONS } from "../sharepoint-file-link-sync-constraint-validation";

export default {
  id: "repairs-sharepoint-file-link-sync-constraint-validation",
  introducedBy: "20261209075610_sharepoint_file_link_sync",
  lifecycle: "pending",
  type: "repairs",
  values: [...SHAREPOINT_FILE_LINK_SYNC_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
