import type { OnlineMigrationEntry } from "../online-migration-entry";

const INTRODUCED_BY = "20261227210531_account_deletion_remainders";

export default {
  id: "indexes-pending-uploads-user-idx",
  introducedBy: INTRODUCED_BY,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "pending_uploads_user_idx" ON public."pending_uploads" USING btree ("user_id")',
      definitionBody: "ON public.pending_uploads USING btree (user_id)",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "pending_uploads_user_idx",
      tableName: "pending_uploads",
    },
  ],
} satisfies OnlineMigrationEntry;
