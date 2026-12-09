import type { OnlineMigrationEntry } from "../online-migration-entry";

const INTRODUCED_BY = "20261209102620_sharepoint_file_link_sync";

export default {
  id: "indexes-sharepoint-file-link-sync-idx",
  introducedBy: INTRODUCED_BY,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql: `CREATE INDEX CONCURRENTLY "sharepoint_file_links_sync_due_idx" ON public."sharepoint_file_links" USING btree ("next_check_at") WHERE "mode" = 'synced' AND "sync_user_id" IS NOT NULL`,
      definitionBody:
        "ON public.sharepoint_file_links USING btree (next_check_at) WHERE ((mode = 'synced'::text) AND (sync_user_id IS NOT NULL))",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "sharepoint_file_links_sync_due_idx",
      tableName: "sharepoint_file_links",
    },
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "sharepoint_file_links_sync_user_idx" ON public."sharepoint_file_links" USING btree ("sync_user_id")',
      definitionBody:
        "ON public.sharepoint_file_links USING btree (sync_user_id)",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "sharepoint_file_links_sync_user_idx",
      tableName: "sharepoint_file_links",
    },
  ],
} satisfies OnlineMigrationEntry;
