SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The template that lays out an issuer profile's invoice PDFs. A constant
-- default makes the new column catalog-only: existing rows read 'clarity',
-- the layout they printed with, without being rewritten. The check is added
-- NOT VALID and validated online.
ALTER TABLE "seller_profiles" ADD COLUMN "invoice_layout" varchar(16) DEFAULT 'clarity' NOT NULL;--> statement-breakpoint
ALTER TABLE "seller_profiles" ADD CONSTRAINT "seller_profiles_invoice_layout_check"
  CHECK ("invoice_layout" IN ('clarity', 'chambers')) NOT VALID;

--> statement-breakpoint
-- An invoice opened by link prints in its issuer's layout, so the link's
-- seller projection returns it. A function's result columns cannot change in
-- place: it is dropped and created again in this transaction with the same
-- signature, rights and grants.
-- stella-migration-safety: reviewed drop-object - recreated below in this transaction with the same signature and grants, adding the invoice layout column
DROP FUNCTION "invoice_link_seller"(text);
--> statement-breakpoint
-- stella-migration-safety: reviewed security-definer - fixed search path and app-only execute; the live token hash authorizes only this invoice's document projection
CREATE FUNCTION "invoice_link_seller"(p_token_hash text)
RETURNS TABLE ("id" uuid, "legal_name" varchar(512), "registration_id" varchar(64), "tax_id" varchar(64), "vat_id" varchar(64), "register_entry" text, "bar_registration" text, "vat_payer" boolean, "address_line_1" varchar(512), "address_line_2" varchar(512), "city" varchar(256), "postal_code" varchar(32), "country" varchar(128), "iban" varchar(34), "bic" varchar(11), "account_number" varchar(64), "default_currency" varchar(3), "footer_notes" text, "invoice_layout" varchar(16))
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$ SELECT r."id", r."legal_name", r."registration_id", r."tax_id", r."vat_id", r."register_entry", r."bar_registration", r."vat_payer", r."address_line_1", r."address_line_2", r."city", r."postal_code", r."country", r."iban", r."bic", r."account_number", r."default_currency", r."footer_notes", r."invoice_layout" FROM public.seller_profiles r JOIN public.invoices i ON r.id = i.seller_profile_id AND r.organization_id = i.organization_id JOIN public.invoice_link_scope(p_token_hash) s ON i.id = s.invoice_id AND i.organization_id = s.organization_id $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "invoice_link_seller"(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "invoice_link_seller"(text) TO stella;
