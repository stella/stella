import type { OnlineMigrationEntry } from "../online-migration-entry";

const introducedBy = "20261221114000_invoice_link_refunds";

export default {
  id: "indexes-monthly-invoice-reports",
  introducedBy,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      introducedBy,
      name: "invoices_org_issue_date_idx",
      tableName: "invoices",
      isUnique: false,
      createSql:
        'CREATE INDEX CONCURRENTLY "invoices_org_issue_date_idx" ON public."invoices" USING btree ("organization_id", "invoice_date")',
      definitionBody:
        "ON public.invoices USING btree (organization_id, invoice_date)",
    },
    {
      introducedBy,
      name: "invoices_org_supply_date_idx",
      tableName: "invoices",
      isUnique: false,
      createSql:
        'CREATE INDEX CONCURRENTLY "invoices_org_supply_date_idx" ON public."invoices" USING btree ("organization_id", coalesce("taxable_supply_date", "invoice_date"))',
      definitionBody:
        "ON public.invoices USING btree (organization_id, COALESCE(taxable_supply_date, invoice_date))",
    },
    {
      introducedBy,
      name: "invoice_payments_org_paid_on_idx",
      tableName: "invoice_payments",
      isUnique: false,
      createSql:
        'CREATE INDEX CONCURRENTLY "invoice_payments_org_paid_on_idx" ON public."invoice_payments" USING btree ("organization_id", "paid_on", "invoice_id") WHERE "voided_at" IS NULL',
      definitionBody:
        "ON public.invoice_payments USING btree (organization_id, paid_on, invoice_id) WHERE (voided_at IS NULL)",
    },
  ],
} satisfies OnlineMigrationEntry;
