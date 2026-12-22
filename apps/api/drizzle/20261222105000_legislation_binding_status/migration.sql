SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- Whether a legislation version's text is the legally binding one, as its
-- source states. Additive only: every existing row reads as a version whose
-- source makes no such statement. The check is added NOT VALID; the online
-- phase validates it outside this migration.

-- A constant default is kept in the catalog, so no row is rewritten.
ALTER TABLE "legislation_documents"
  ADD COLUMN "binding_status" varchar(32) DEFAULT 'not-stated' NOT NULL;--> statement-breakpoint

ALTER TABLE "legislation_documents"
  ADD CONSTRAINT "legislation_documents_binding_status_values"
  CHECK ("binding_status" IN ('binding','non-binding','not-stated'))
  NOT VALID;
