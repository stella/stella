import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-invoice-lines-credited-line-uidx",
  revision: 1610,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      // Each original line is credited in full by at most one credit-note line.
      introducedBy: { type: "code", owner: "src/db/online-migrations.ts" },
      createSql:
        'CREATE UNIQUE INDEX CONCURRENTLY "invoice_lines_credited_line_uidx" ON public."invoice_lines" USING btree ("credited_line_id") WHERE "credited_line_id" IS NOT NULL',
      definitionBody:
        "ON public.invoice_lines USING btree (credited_line_id) WHERE (credited_line_id IS NOT NULL)",
      isUnique: true,
      name: "invoice_lines_credited_line_uidx",
      tableName: "invoice_lines",
    },
  ],
} satisfies OnlineMigrationEntry;
