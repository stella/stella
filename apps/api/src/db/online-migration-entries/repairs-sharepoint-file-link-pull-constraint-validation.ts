import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SHAREPOINT_FILE_LINK_PULL_CONSTRAINT_VALIDATIONS } from "../sharepoint-file-link-pull-constraint-validation";

export default {
  id: "repairs-sharepoint-file-link-pull-constraint-validation",
  introducedBy: "20261210041307_sharepoint_file_link_pull",
  lifecycle: "pending",
  type: "repairs",
  values: [...SHAREPOINT_FILE_LINK_PULL_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
