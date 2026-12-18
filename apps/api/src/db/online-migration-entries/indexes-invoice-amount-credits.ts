import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-invoice-amount-credits",
  introducedBy: "20261218161500_invoice_amount_credits",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "invoice_lines_amount_credited_line_idx" ON public."invoice_lines" USING btree ("amount_credited_line_id") WHERE "amount_credited_line_id" IS NOT NULL',
      definitionBody:
        "ON public.invoice_lines USING btree (amount_credited_line_id) WHERE (amount_credited_line_id IS NOT NULL)",
      introducedBy: "20261218161500_invoice_amount_credits",
      isUnique: false,
      name: "invoice_lines_amount_credited_line_idx",
      tableName: "invoice_lines",
    },
  ],
} satisfies OnlineMigrationEntry;
