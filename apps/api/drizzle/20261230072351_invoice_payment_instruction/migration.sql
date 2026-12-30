SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- An absent instruction retains the existing seller details. A recorded
-- payment never changes the invoice's request.
ALTER TABLE "invoices" ADD COLUMN "payment_instruction" text;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_payment_instruction_check"
  CHECK ("payment_instruction" IS NULL OR ("document_type" = 'invoice'
    AND "payment_instruction" IN ('cash', 'card'))) NOT VALID;
--> statement-breakpoint
-- The existing document function should be executable only by its owner
-- and the application role. Stop rather than discarding other grants or
-- changing whose privileges apply to the link.
DO $invoice_link_acl$
DECLARE
  prior pg_catalog.pg_proc%ROWTYPE;
BEGIN
  SELECT * INTO STRICT prior FROM pg_catalog.pg_proc
  WHERE oid = 'public.invoice_link_invoice(text)'::regprocedure;
  IF prior.proowner <> CURRENT_USER::regrole OR NOT prior.prosecdef
    OR prior.proacl IS NULL
    OR NOT EXISTS (
      SELECT FROM pg_catalog.aclexplode(prior.proacl)
      WHERE grantee = 'stella'::regrole AND privilege_type = 'EXECUTE'
    )
    OR EXISTS (
      SELECT FROM pg_catalog.aclexplode(prior.proacl)
      WHERE grantee NOT IN (prior.proowner, 'stella'::regrole)
         OR grantor <> prior.proowner OR is_grantable
    )
  THEN
    RAISE EXCEPTION 'Unexpected invoice link owner or privileges';
  END IF;
  PERFORM pg_catalog.set_config('stella.invoice_link_acl', prior.proacl::text, true);
END
$invoice_link_acl$;
--> statement-breakpoint
-- Existing readers select named fields. Append one column, leaving the
-- live-link scope and all preceding columns intact.
-- stella-migration-safety: reviewed drop-object - recreated in this transaction with the same argument, owner and grants to extend the result columns
DROP FUNCTION public."invoice_link_invoice"(text);
--> statement-breakpoint
-- stella-migration-safety: reviewed security-definer - fixed search path and existing application-only execute for the same live invoice token
CREATE FUNCTION public."invoice_link_invoice"(p_token_hash text)
RETURNS TABLE ("id" uuid, "organization_id" varchar(128), "workspace_id" uuid, "client_id" uuid, "seller_profile_id" uuid, "original_invoice_id" uuid, "status" text, "document_type" text, "invoice_number" varchar(64), "invoice_date" date, "due_date" date, "taxable_supply_date" date, "currency" varchar(3), "language" text, "reference" varchar(256), "notes" text, "vat_exchange_rate" numeric(24, 12), "vat_exchange_rate_source" varchar(8), "vat_exchange_rate_date" date, "vat_exchange_rate_reference" varchar(64), "vat_exchange_rate_tax_point" date, "buyer_name" varchar(512), "buyer_registration_id" varchar(64), "buyer_tax_id" varchar(64), "buyer_vat_id" varchar(64), "buyer_address_line_1" varchar(512), "buyer_address_line_2" varchar(512), "buyer_city" varchar(256), "buyer_postal_code" varchar(32), "buyer_country" varchar(128), "net_amount" bigint, "total_amount" bigint, "paid_at" timestamp with time zone, "payment_instruction" text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$ SELECT r."id", r."organization_id", r."workspace_id", r."client_id", r."seller_profile_id", r."original_invoice_id", r."status", r."document_type", r."invoice_number", r."invoice_date", r."due_date", r."taxable_supply_date", r."currency", r."language", r."reference", r."notes", r."vat_exchange_rate", r."vat_exchange_rate_source", r."vat_exchange_rate_date", r."vat_exchange_rate_reference", r."vat_exchange_rate_tax_point", r."buyer_name", r."buyer_registration_id", r."buyer_tax_id", r."buyer_vat_id", r."buyer_address_line_1", r."buyer_address_line_2", r."buyer_city", r."buyer_postal_code", r."buyer_country", r."net_amount", r."total_amount", r."paid_at", r."payment_instruction" FROM public.invoices r JOIN public.invoice_link_scope(p_token_hash) s ON r.id = s.invoice_id AND r.organization_id = s.organization_id $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public."invoice_link_invoice"(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public."invoice_link_invoice"(text) TO stella;
--> statement-breakpoint
-- New default grants would widen access. Refuse them before commit.
DO $invoice_link_acl$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_proc
    WHERE oid = 'public.invoice_link_invoice(text)'::regprocedure
      AND proacl::text = pg_catalog.current_setting('stella.invoice_link_acl')
  ) THEN
    RAISE EXCEPTION 'Invoice link privileges changed';
  END IF;
END
$invoice_link_acl$;
