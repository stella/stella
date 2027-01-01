SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

CREATE TABLE "settlement_accounts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" varchar(128) NOT NULL,
	"seller_profile_id" uuid NOT NULL,
	"label" varchar(128) NOT NULL,
	"currency" varchar(3) NOT NULL,
	"scheme" text NOT NULL,
	"iban" varchar(34),
	"bic" varchar(11),
	"account_number" varchar(64),
	"sort_code" varchar(6),
	"routing_number" varchar(9),
	"account_type" text,
	"bank_name" varchar(256),
	"is_default" boolean DEFAULT false NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "settlement_accounts_currency_check" CHECK ("settlement_accounts"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "settlement_accounts_archived_default_check" CHECK ("settlement_accounts"."archived_at" IS NULL OR NOT "settlement_accounts"."is_default"),
	CONSTRAINT "settlement_accounts_scheme_check" CHECK ("settlement_accounts"."scheme" IN ('iban', 'uk_domestic', 'us_domestic')),
	CONSTRAINT "settlement_accounts_coordinates_check" CHECK (("settlement_accounts"."scheme" = 'iban' AND "settlement_accounts"."iban" IS NOT NULL AND "settlement_accounts"."sort_code" IS NULL AND "settlement_accounts"."routing_number" IS NULL AND "settlement_accounts"."account_type" IS NULL) OR ("settlement_accounts"."scheme" = 'uk_domestic' AND "settlement_accounts"."iban" IS NULL AND "settlement_accounts"."sort_code" ~ '^[0-9]{6}$' AND "settlement_accounts"."account_number" ~ '^[0-9]{8}$' AND "settlement_accounts"."routing_number" IS NULL AND "settlement_accounts"."account_type" IS NULL) OR ("settlement_accounts"."scheme" = 'us_domestic' AND "settlement_accounts"."iban" IS NULL AND "settlement_accounts"."sort_code" IS NULL AND "settlement_accounts"."routing_number" ~ '^[0-9]{9}$' AND "settlement_accounts"."account_number" ~ '^[0-9]{4,17}$' AND "settlement_accounts"."account_type" IN ('checking', 'savings')))
);--> statement-breakpoint
ALTER TABLE "settlement_accounts" ADD CONSTRAINT "settlement_accounts_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_accounts" ADD CONSTRAINT "settlement_accounts_seller_profile_id_seller_profiles_id_fk" FOREIGN KEY ("seller_profile_id") REFERENCES "public"."seller_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "settlement_accounts_seller_created_idx" ON "settlement_accounts" USING btree ("organization_id","seller_profile_id","created_at","id") WHERE "settlement_accounts"."archived_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "settlement_accounts_seller_currency_default_uidx" ON "settlement_accounts" USING btree ("seller_profile_id","currency") WHERE "settlement_accounts"."is_default" AND "settlement_accounts"."archived_at" IS NULL;--> statement-breakpoint
ALTER TABLE "settlement_accounts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "settlement_accounts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "settlement_accounts" TO stella;--> statement-breakpoint
CREATE POLICY "settlement_accounts_owner_select" ON "settlement_accounts" AS PERMISSIVE FOR SELECT TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.settlement_accounts'::regclass));--> statement-breakpoint
CREATE POLICY "settlement_accounts_owner_backfill_insert" ON "settlement_accounts" AS PERMISSIVE FOR INSERT TO public WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.settlement_accounts'::regclass));--> statement-breakpoint
CREATE POLICY "review_reset_owner_select" ON "settlement_accounts" AS PERMISSIVE FOR SELECT TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.settlement_accounts'::regclass)
    AND organization_id = nullif(current_setting('app.correspondence_review_reset_organization_id', true), ''));--> statement-breakpoint
CREATE POLICY "review_reset_owner_delete" ON "settlement_accounts" AS PERMISSIVE FOR DELETE TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.settlement_accounts'::regclass)
    AND organization_id = nullif(current_setting('app.correspondence_review_reset_organization_id', true), ''));--> statement-breakpoint
CREATE POLICY "organization_select" ON "settlement_accounts" AS PERMISSIVE FOR SELECT TO "stella" USING (organization_id = (select current_setting('app.organization_id', true)));--> statement-breakpoint
CREATE POLICY "organization_insert" ON "settlement_accounts" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (organization_id = (select current_setting('app.organization_id', true)));--> statement-breakpoint
CREATE POLICY "organization_update" ON "settlement_accounts" AS PERMISSIVE FOR UPDATE TO "stella" USING (organization_id = (select current_setting('app.organization_id', true)));--> statement-breakpoint
CREATE POLICY "organization_delete" ON "settlement_accounts" AS PERMISSIVE FOR DELETE TO "stella" USING (organization_id = (select current_setting('app.organization_id', true)));--> statement-breakpoint

-- Invoice settlement account selection and first-finalize coordinate snapshot.
ALTER TABLE "invoices" ADD COLUMN "settlement_account_id" uuid;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "settlement_scheme" text;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "settlement_iban" varchar(34);--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "settlement_bic" varchar(11);--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "settlement_account_number" varchar(64);--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "settlement_sort_code" varchar(6);--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "settlement_routing_number" varchar(9);--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "settlement_account_type" text;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "settlement_bank_name" varchar(256);--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "settlement_snapshotted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_settlement_account_id_settlement_accounts_id_fk" FOREIGN KEY ("settlement_account_id") REFERENCES "public"."settlement_accounts"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_settlement_scheme_check" CHECK ("settlement_scheme" IS NULL OR "settlement_scheme" IN ('iban', 'uk_domestic', 'us_domestic')) NOT VALID;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_settlement_account_type_check" CHECK ("settlement_account_type" IS NULL OR "settlement_account_type" IN ('checking', 'savings')) NOT VALID;--> statement-breakpoint

-- Preserve exact ACLs on invoice_link_invoice and invoice_link_seller while
-- switching link reads to snapshotted settlement coordinates on invoices.
DO $invoice_link_acl$
DECLARE
  prior_invoice pg_catalog.pg_proc%ROWTYPE;
  prior_seller pg_catalog.pg_proc%ROWTYPE;
BEGIN
  SELECT * INTO STRICT prior_invoice FROM pg_catalog.pg_proc
  WHERE oid = 'public.invoice_link_invoice(text)'::regprocedure;
  IF prior_invoice.proowner <> CURRENT_USER::regrole OR NOT prior_invoice.prosecdef
    OR prior_invoice.proacl IS NULL
    OR NOT EXISTS (
      SELECT FROM pg_catalog.aclexplode(prior_invoice.proacl)
      WHERE grantee = 'stella'::regrole AND privilege_type = 'EXECUTE'
    )
    OR EXISTS (
      SELECT FROM pg_catalog.aclexplode(prior_invoice.proacl)
      WHERE grantee NOT IN (prior_invoice.proowner, 'stella'::regrole)
         OR grantor <> prior_invoice.proowner OR is_grantable
    )
  THEN
    RAISE EXCEPTION 'Unexpected invoice_link_invoice owner or privileges';
  END IF;
  PERFORM pg_catalog.set_config('stella.invoice_link_invoice_acl', prior_invoice.proacl::text, true);

  SELECT * INTO STRICT prior_seller FROM pg_catalog.pg_proc
  WHERE oid = 'public.invoice_link_seller(text)'::regprocedure;
  IF prior_seller.proowner <> CURRENT_USER::regrole OR NOT prior_seller.prosecdef
    OR prior_seller.proacl IS NULL
    OR NOT EXISTS (
      SELECT FROM pg_catalog.aclexplode(prior_seller.proacl)
      WHERE grantee = 'stella'::regrole AND privilege_type = 'EXECUTE'
    )
    OR EXISTS (
      SELECT FROM pg_catalog.aclexplode(prior_seller.proacl)
      WHERE grantee NOT IN (prior_seller.proowner, 'stella'::regrole)
         OR grantor <> prior_seller.proowner OR is_grantable
    )
  THEN
    RAISE EXCEPTION 'Unexpected invoice_link_seller owner or privileges';
  END IF;
  PERFORM pg_catalog.set_config('stella.invoice_link_seller_acl', prior_seller.proacl::text, true);
END
$invoice_link_acl$;
--> statement-breakpoint
-- stella-migration-safety: reviewed drop-object - recreated in this transaction with the same argument, owner and grants to append settlement snapshot columns
DROP FUNCTION public."invoice_link_invoice"(text);
--> statement-breakpoint
-- stella-migration-safety: reviewed security-definer - fixed search path and existing application-only execute for the same live invoice token
CREATE FUNCTION public."invoice_link_invoice"(p_token_hash text)
RETURNS TABLE ("id" uuid, "organization_id" varchar(128), "workspace_id" uuid, "client_id" uuid, "seller_profile_id" uuid, "original_invoice_id" uuid, "status" text, "document_type" text, "invoice_number" varchar(64), "invoice_date" date, "due_date" date, "taxable_supply_date" date, "currency" varchar(3), "language" text, "reference" varchar(256), "notes" text, "vat_exchange_rate" numeric(24, 12), "vat_exchange_rate_source" varchar(8), "vat_exchange_rate_date" date, "vat_exchange_rate_reference" varchar(64), "vat_exchange_rate_tax_point" date, "buyer_name" varchar(512), "buyer_registration_id" varchar(64), "buyer_tax_id" varchar(64), "buyer_vat_id" varchar(64), "buyer_address_line_1" varchar(512), "buyer_address_line_2" varchar(512), "buyer_city" varchar(256), "buyer_postal_code" varchar(32), "buyer_country" varchar(128), "net_amount" bigint, "total_amount" bigint, "paid_at" timestamp with time zone, "payment_instruction" text, "settlement_account_id" uuid, "settlement_scheme" text, "settlement_iban" varchar(34), "settlement_bic" varchar(11), "settlement_account_number" varchar(64), "settlement_sort_code" varchar(6), "settlement_routing_number" varchar(9), "settlement_account_type" text, "settlement_bank_name" varchar(256), "settlement_snapshotted_at" timestamp with time zone)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$ SELECT r."id", r."organization_id", r."workspace_id", r."client_id", r."seller_profile_id", r."original_invoice_id", r."status", r."document_type", r."invoice_number", r."invoice_date", r."due_date", r."taxable_supply_date", r."currency", r."language", r."reference", r."notes", r."vat_exchange_rate", r."vat_exchange_rate_source", r."vat_exchange_rate_date", r."vat_exchange_rate_reference", r."vat_exchange_rate_tax_point", r."buyer_name", r."buyer_registration_id", r."buyer_tax_id", r."buyer_vat_id", r."buyer_address_line_1", r."buyer_address_line_2", r."buyer_city", r."buyer_postal_code", r."buyer_country", r."net_amount", r."total_amount", r."paid_at", r."payment_instruction", r."settlement_account_id", r."settlement_scheme", r."settlement_iban", r."settlement_bic", r."settlement_account_number", r."settlement_sort_code", r."settlement_routing_number", r."settlement_account_type", r."settlement_bank_name", r."settlement_snapshotted_at" FROM public.invoices r JOIN public.invoice_link_scope(p_token_hash) s ON r.id = s.invoice_id AND r.organization_id = s.organization_id $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public."invoice_link_invoice"(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public."invoice_link_invoice"(text) TO stella;
--> statement-breakpoint
-- stella-migration-safety: reviewed drop-object - recreated in this transaction with the same argument, owner and grants to read snapshotted settlement coordinates from invoices
DROP FUNCTION "invoice_link_seller"(text);
--> statement-breakpoint
-- stella-migration-safety: reviewed security-definer - fixed search path and existing application-only execute; reads snapshotted settlement coordinates from the live invoice row
CREATE FUNCTION "invoice_link_seller"(p_token_hash text)
RETURNS TABLE ("id" uuid, "legal_name" varchar(512), "registration_id" varchar(64), "tax_id" varchar(64), "vat_id" varchar(64), "register_entry" text, "bar_registration" text, "vat_payer" boolean, "address_line_1" varchar(512), "address_line_2" varchar(512), "city" varchar(256), "postal_code" varchar(32), "country" varchar(128), "iban" varchar(34), "bic" varchar(11), "account_number" varchar(64), "default_currency" varchar(3), "footer_notes" text, "invoice_layout" varchar(16), "logo_s3_key" varchar(512), "logo_format" varchar(8), "settlement_scheme" text, "settlement_sort_code" varchar(6), "settlement_routing_number" varchar(9), "settlement_account_type" text, "settlement_bank_name" varchar(256))
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$ SELECT r."id", r."legal_name", r."registration_id", r."tax_id", r."vat_id", r."register_entry", r."bar_registration", r."vat_payer", r."address_line_1", r."address_line_2", r."city", r."postal_code", r."country", CASE WHEN i."settlement_snapshotted_at" IS NOT NULL THEN i."settlement_iban" ELSE r."iban" END AS "iban", CASE WHEN i."settlement_snapshotted_at" IS NOT NULL THEN i."settlement_bic" ELSE r."bic" END AS "bic", CASE WHEN i."settlement_snapshotted_at" IS NOT NULL THEN i."settlement_account_number" ELSE r."account_number" END AS "account_number", r."default_currency", r."footer_notes", r."invoice_layout", r."logo_s3_key", r."logo_format", CASE WHEN i."settlement_snapshotted_at" IS NOT NULL THEN i."settlement_scheme" ELSE NULL END AS "settlement_scheme", CASE WHEN i."settlement_snapshotted_at" IS NOT NULL THEN i."settlement_sort_code" ELSE NULL END AS "settlement_sort_code", CASE WHEN i."settlement_snapshotted_at" IS NOT NULL THEN i."settlement_routing_number" ELSE NULL END AS "settlement_routing_number", CASE WHEN i."settlement_snapshotted_at" IS NOT NULL THEN i."settlement_account_type" ELSE NULL END AS "settlement_account_type", CASE WHEN i."settlement_snapshotted_at" IS NOT NULL THEN i."settlement_bank_name" ELSE NULL END AS "settlement_bank_name" FROM public.seller_profiles r JOIN public.invoices i ON r.id = i.seller_profile_id AND r.organization_id = i.organization_id JOIN public.invoice_link_scope(p_token_hash) s ON i.id = s.invoice_id AND i.organization_id = s.organization_id $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "invoice_link_seller"(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "invoice_link_seller"(text) TO stella;
--> statement-breakpoint
DO $invoice_link_acl$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_proc
    WHERE oid = 'public.invoice_link_invoice(text)'::regprocedure
      AND proacl::text = pg_catalog.current_setting('stella.invoice_link_invoice_acl')
  ) THEN
    RAISE EXCEPTION 'invoice_link_invoice privileges changed';
  END IF;
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_proc
    WHERE oid = 'public.invoice_link_seller(text)'::regprocedure
      AND proacl::text = pg_catalog.current_setting('stella.invoice_link_seller_acl')
  ) THEN
    RAISE EXCEPTION 'invoice_link_seller privileges changed';
  END IF;
END
$invoice_link_acl$;
