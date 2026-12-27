import type { OnlineMigrationEntry } from "../online-migration-entry";

const INTRODUCED_BY = "20261227174246_account_deletion_remainders";

export default {
  id: "indexes-pdf-signing-sessions-created-by-idx",
  introducedBy: INTRODUCED_BY,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "pdf_signing_sessions_created_by_idx" ON public."pdf_signing_sessions" USING btree ("created_by")',
      definitionBody: "ON public.pdf_signing_sessions USING btree (created_by)",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "pdf_signing_sessions_created_by_idx",
      tableName: "pdf_signing_sessions",
    },
  ],
} satisfies OnlineMigrationEntry;
