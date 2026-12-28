SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- No SQL change here. The index that keeps an invoice number to one invoice of
-- a seller for each document type, `invoices_seller_number_uidx`, is declared
-- in src/db/schema/billing.ts and built concurrently after deploy by its online
-- migration entry,
-- src/db/online-migration-entries/indexes-invoices-seller-number-uidx.ts.
-- This migration records the schema change and introduces that entry.
