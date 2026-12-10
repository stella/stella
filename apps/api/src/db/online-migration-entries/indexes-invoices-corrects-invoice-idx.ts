import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-invoices-corrects-invoice-idx",
  introducedBy: "20261210155301_invoice_corrections",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE UNIQUE INDEX CONCURRENTLY "invoices_corrects_invoice_idx" ON public."invoices" USING btree ("corrects_invoice_id") WHERE "corrects_invoice_id" IS NOT NULL',
      definitionBody:
        "ON public.invoices USING btree (corrects_invoice_id) WHERE (corrects_invoice_id IS NOT NULL)",
      isUnique: true,
      introducedBy: "20261210155301_invoice_corrections",
      name: "invoices_corrects_invoice_idx",
      tableName: "invoices",
    },
  ],
} satisfies OnlineMigrationEntry;
