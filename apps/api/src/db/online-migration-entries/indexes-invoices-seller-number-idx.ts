import type { OnlineMigrationEntry } from "../online-migration-entry";

const INTRODUCED_BY = "20261228030000_invoice_number_per_seller";

export default {
  id: "indexes-invoices-seller-number-idx",
  introducedBy: INTRODUCED_BY,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "invoices_seller_number_idx" ON public."invoices" USING btree ("organization_id", "seller_profile_id", "document_type", (stella_invoice_number_key("invoice_number") COLLATE "C")) WHERE "invoice_number" IS NOT NULL AND "seller_profile_id" IS NOT NULL AND ("status" <> \'draft\' OR "finalized_at" IS NOT NULL)',
      definitionBody:
        "ON public.invoices USING btree (organization_id, seller_profile_id, document_type, stella_invoice_number_key((invoice_number)::text) COLLATE \"C\") WHERE ((invoice_number IS NOT NULL) AND (seller_profile_id IS NOT NULL) AND ((status <> 'draft'::text) OR (finalized_at IS NOT NULL)))",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "invoices_seller_number_idx",
      tableName: "invoices",
    },
  ],
} satisfies OnlineMigrationEntry;
