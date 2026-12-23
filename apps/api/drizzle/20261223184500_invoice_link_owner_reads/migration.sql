SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Like invoice_lines_owner_select, permit definer reads under FORCE RLS.
-- Request-role row visibility and owner write policies stay unchanged.
CREATE POLICY seller_profiles_owner_select ON public.seller_profiles FOR SELECT TO PUBLIC
USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.seller_profiles'::regclass));--> statement-breakpoint
CREATE POLICY invoice_advance_deductions_owner_select ON public.invoice_advance_deductions FOR SELECT TO PUBLIC
USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.invoice_advance_deductions'::regclass));
