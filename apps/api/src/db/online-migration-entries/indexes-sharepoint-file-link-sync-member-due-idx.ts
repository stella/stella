import type { OnlineMigrationEntry } from "../online-migration-entry";

const INTRODUCED_BY = "20261209144500_sharepoint_file_link_sync_member_due";

export default {
  id: "indexes-sharepoint-file-link-sync-member-due-idx",
  introducedBy: INTRODUCED_BY,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql: `CREATE INDEX CONCURRENTLY "sharepoint_file_links_sync_member_due_idx" ON public."sharepoint_file_links" USING btree ("organization_id", "sync_user_id", "next_check_at", "id") WHERE "mode" = 'synced' AND "sync_user_id" IS NOT NULL`,
      definitionBody:
        "ON public.sharepoint_file_links USING btree (organization_id, sync_user_id, next_check_at, id) WHERE ((mode = 'synced'::text) AND (sync_user_id IS NOT NULL))",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "sharepoint_file_links_sync_member_due_idx",
      tableName: "sharepoint_file_links",
    },
  ],
} satisfies OnlineMigrationEntry;
