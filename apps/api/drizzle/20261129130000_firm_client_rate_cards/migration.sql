SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Rate tables gain an owner scope (the firm, one client, or one matter) and
-- billing codes a firm or matter scope. Only adds: each scope column has a
-- constant default (catalog-only, no rewrite), so every existing row reads as
-- a matter row and keeps its matter; workspace_id loses NOT NULL only so new
-- firm and client rows can omit it. The owner checks and the client foreign
-- key arrive NOT VALID and are validated by their own online entry; every
-- existing row already passes them (scope 'matter', a matter set, and a
-- client_id no release has ever written).
ALTER TABLE "billing_codes" ADD COLUMN "scope" text DEFAULT 'matter' NOT NULL;--> statement-breakpoint
-- Previous builds write and filter by workspace_id, so rows without one never reach them.
-- squawk-ignore ban-drop-not-null
ALTER TABLE "billing_codes" ALTER COLUMN "workspace_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_codes" ADD CONSTRAINT "billing_codes_scope_owner_check" CHECK (("scope" = 'organization' AND "workspace_id" IS NULL) OR ("scope" = 'matter' AND "workspace_id" IS NOT NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "rate_tables" ADD COLUMN "scope" text DEFAULT 'matter' NOT NULL;--> statement-breakpoint
-- Previous builds write and filter by workspace_id, so rows without one never reach them.
-- squawk-ignore ban-drop-not-null
ALTER TABLE "rate_tables" ALTER COLUMN "workspace_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "rate_tables" ADD CONSTRAINT "rate_tables_client_id_contacts_id_fk" FOREIGN KEY ("client_id") REFERENCES "contacts"("id") ON DELETE cascade NOT VALID;--> statement-breakpoint
-- A client card names a contact of its own organization (as invoices do).
ALTER TABLE "rate_tables" ADD CONSTRAINT "rate_tables_client_organization_fk" FOREIGN KEY ("organization_id","client_id") REFERENCES "contacts"("organization_id","id") ON DELETE cascade NOT VALID;--> statement-breakpoint
ALTER TABLE "rate_tables" ADD CONSTRAINT "rate_tables_scope_owner_check" CHECK (("scope" = 'organization' AND "workspace_id" IS NULL AND "client_id" IS NULL) OR ("scope" = 'client' AND "workspace_id" IS NULL AND "client_id" IS NOT NULL) OR ("scope" = 'matter' AND "workspace_id" IS NOT NULL AND "client_id" IS NULL)) NOT VALID;--> statement-breakpoint
-- Previous builds write and filter by workspace_id, so rows without one never reach them.
-- squawk-ignore ban-drop-not-null
ALTER TABLE "rate_entries" ALTER COLUMN "workspace_id" DROP NOT NULL;--> statement-breakpoint

-- Rows without a matter are organization data. These policies sit beside the
-- existing workspace policies, which keep authorizing matter rows unchanged;
-- a row with a matter never passes them. The predicates are the rendering of
-- organizationOwnedRowPolicies() and rateTableOwnedEntryPolicies() in
-- apps/api/src/db/rls.ts.
CREATE POLICY "billing_codes_organization_select" ON "billing_codes" AS PERMISSIVE FOR SELECT TO stella USING ((workspace_id IS NULL AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  ))));--> statement-breakpoint
CREATE POLICY "billing_codes_organization_insert" ON "billing_codes" AS PERMISSIVE FOR INSERT TO stella WITH CHECK ((workspace_id IS NULL AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  ))));--> statement-breakpoint
CREATE POLICY "billing_codes_organization_update" ON "billing_codes" AS PERMISSIVE FOR UPDATE TO stella USING ((workspace_id IS NULL AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )))) WITH CHECK ((workspace_id IS NULL AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  ))));--> statement-breakpoint
CREATE POLICY "billing_codes_organization_delete" ON "billing_codes" AS PERMISSIVE FOR DELETE TO stella USING ((workspace_id IS NULL AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  ))));--> statement-breakpoint
CREATE POLICY "rate_tables_organization_select" ON "rate_tables" AS PERMISSIVE FOR SELECT TO stella USING ((workspace_id IS NULL AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  ))));--> statement-breakpoint
CREATE POLICY "rate_tables_organization_insert" ON "rate_tables" AS PERMISSIVE FOR INSERT TO stella WITH CHECK ((workspace_id IS NULL AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  ))));--> statement-breakpoint
CREATE POLICY "rate_tables_organization_update" ON "rate_tables" AS PERMISSIVE FOR UPDATE TO stella USING ((workspace_id IS NULL AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )))) WITH CHECK ((workspace_id IS NULL AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  ))));--> statement-breakpoint
CREATE POLICY "rate_tables_organization_delete" ON "rate_tables" AS PERMISSIVE FOR DELETE TO stella USING ((workspace_id IS NULL AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  ))));--> statement-breakpoint
CREATE POLICY "rate_entries_owner_table_select" ON "rate_entries" AS PERMISSIVE FOR SELECT TO stella USING ((workspace_id IS NULL AND EXISTS (
  SELECT 1 FROM public.rate_tables rt
  WHERE rt.id = rate_entries.rate_table_id AND rt.workspace_id IS NULL
)));--> statement-breakpoint
CREATE POLICY "rate_entries_owner_table_insert" ON "rate_entries" AS PERMISSIVE FOR INSERT TO stella WITH CHECK ((workspace_id IS NULL AND EXISTS (
  SELECT 1 FROM public.rate_tables rt
  WHERE rt.id = rate_entries.rate_table_id AND rt.workspace_id IS NULL
)));--> statement-breakpoint
CREATE POLICY "rate_entries_owner_table_update" ON "rate_entries" AS PERMISSIVE FOR UPDATE TO stella USING ((workspace_id IS NULL AND EXISTS (
  SELECT 1 FROM public.rate_tables rt
  WHERE rt.id = rate_entries.rate_table_id AND rt.workspace_id IS NULL
))) WITH CHECK ((workspace_id IS NULL AND EXISTS (
  SELECT 1 FROM public.rate_tables rt
  WHERE rt.id = rate_entries.rate_table_id AND rt.workspace_id IS NULL
)));--> statement-breakpoint
CREATE POLICY "rate_entries_owner_table_delete" ON "rate_entries" AS PERMISSIVE FOR DELETE TO stella USING ((workspace_id IS NULL AND EXISTS (
  SELECT 1 FROM public.rate_tables rt
  WHERE rt.id = rate_entries.rate_table_id AND rt.workspace_id IS NULL
)));
