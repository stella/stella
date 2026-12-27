import type { OnlineMigrationEntry } from "../online-migration-entry";

const INTRODUCED_BY = "20261227210531_account_deletion_remainders";

export default {
  id: "indexes-desktop-edit-handoffs-created-by-idx",
  introducedBy: INTRODUCED_BY,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "desktop_edit_handoffs_created_by_idx" ON public."desktop_edit_handoffs" USING btree ("created_by")',
      definitionBody:
        "ON public.desktop_edit_handoffs USING btree (created_by)",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "desktop_edit_handoffs_created_by_idx",
      tableName: "desktop_edit_handoffs",
    },
  ],
} satisfies OnlineMigrationEntry;
