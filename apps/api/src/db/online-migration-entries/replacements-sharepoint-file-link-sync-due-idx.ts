import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "replacements-sharepoint-file-link-sync-due-idx",
  introducedBy: "20261209144500_sharepoint_file_link_sync_member_due",
  lifecycle: "pending",
  type: "replacements",
  // The check no longer walks due links across organizations in due order;
  // it claims each member's oldest due links through the member index. A
  // database that built the due index drops it; one that never did has
  // nothing to drop.
  values: [
    {
      introducedBy: "20261209144500_sharepoint_file_link_sync_member_due",
      legacyName: "sharepoint_file_links_sync_due_idx",
      replacementNames: ["sharepoint_file_links_sync_member_due_idx"],
    },
  ],
} satisfies OnlineMigrationEntry;
