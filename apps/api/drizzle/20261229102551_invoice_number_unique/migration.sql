SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The index that keeps an invoice number to one invoice of a seller for each
-- document type, `invoices_seller_number_uidx`, is declared in
-- src/db/schema/billing.ts and built concurrently after deploy by its online
-- migration entry,
-- src/db/online-migration-entries/indexes-invoices-seller-number-uidx.ts.
-- This migration introduces that entry.
--
-- `invoices_client_number_uidx` is no longer an online step, so that a server
-- starts without it. A database that has it keeps it, and nothing here locks
-- the table then. Only a new database, whose table is still empty, builds it.
-- The size on disk decides, because row security could hide rows from a count.
DO $$
BEGIN
  IF to_regclass('public.invoices_client_number_uidx') IS NULL THEN
    IF pg_relation_size('public.invoices'::regclass) = 0 THEN
      -- squawk-ignore require-concurrent-index-creation
      CREATE UNIQUE INDEX IF NOT EXISTS "invoices_client_number_uidx" ON "invoices" ("organization_id", "client_id", "invoice_number") WHERE "workspace_id" IS NULL;
    END IF;
  END IF;
END
$$;
