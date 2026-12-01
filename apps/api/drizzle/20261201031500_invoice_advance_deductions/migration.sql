SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Paid advances a final invoice deducts, one row per VAT bucket of the
-- advance. Additive: a new, empty table; no existing invoice, line or
-- payment row is read or changed.
CREATE TABLE "invoice_advance_deductions" (
  "id" uuid PRIMARY KEY NOT NULL,
  "organization_id" varchar(128) NOT NULL,
  "invoice_id" uuid NOT NULL,
  "advance_invoice_id" uuid NOT NULL,
  "advance_number" varchar(64) NOT NULL,
  "advance_issue_date" date NOT NULL,
  "vat_rate_bps" integer NOT NULL,
  "vat_treatment" text NOT NULL,
  "net_amount" bigint NOT NULL,
  "vat_amount" bigint NOT NULL,
  "gross_amount" bigint NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "invoice_advance_deductions_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE,
  CONSTRAINT "invoice_advance_deductions_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE CASCADE,
  CONSTRAINT "invoice_advance_deductions_advance_invoice_id_invoices_id_fk" FOREIGN KEY ("advance_invoice_id") REFERENCES "invoices"("id") ON DELETE NO ACTION,
  CONSTRAINT "invoice_advance_deductions_amounts_check" CHECK ("net_amount" >= 0 AND "vat_amount" >= 0 AND "gross_amount" > 0 AND "gross_amount" = "net_amount" + "vat_amount"),
  CONSTRAINT "invoice_advance_deductions_rate_check" CHECK ("vat_rate_bps" >= 0),
  CONSTRAINT "invoice_advance_deductions_vat_treatment_check" CHECK ("vat_treatment" in ('domestic_vat', 'not_vat_payer', 'reverse_charge', 'outside_scope', 'exempt')),
  CONSTRAINT "invoice_advance_deductions_distinct_check" CHECK ("invoice_id" <> "advance_invoice_id")
);--> statement-breakpoint

CREATE UNIQUE INDEX "invoice_advance_deductions_bucket_uidx" ON "invoice_advance_deductions" ("invoice_id", "advance_invoice_id", "vat_treatment", "vat_rate_bps");--> statement-breakpoint
CREATE INDEX "invoice_advance_deductions_advance_idx" ON "invoice_advance_deductions" ("advance_invoice_id");--> statement-breakpoint
CREATE INDEX "invoice_advance_deductions_organization_idx" ON "invoice_advance_deductions" ("organization_id");--> statement-breakpoint

GRANT SELECT, INSERT, UPDATE, DELETE ON "invoice_advance_deductions" TO stella;--> statement-breakpoint
ALTER TABLE "invoice_advance_deductions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "invoice_advance_deductions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- Part of the final invoice's content: visible and writable only while that
-- invoice is, as its lines are. The advance number and date are copied onto
-- the row, so the final invoice reads whole through its own policy.
CREATE POLICY "invoice_advance_deductions_complete_invoice" ON "invoice_advance_deductions" AS RESTRICTIVE FOR ALL TO stella
  USING (EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = invoice_id))
  WITH CHECK (EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = invoice_id));--> statement-breakpoint
CREATE POLICY "organization_select" ON "invoice_advance_deductions" AS PERMISSIVE FOR SELECT TO stella USING (organization_id = (SELECT current_setting('app.organization_id', true)));--> statement-breakpoint
CREATE POLICY "organization_insert" ON "invoice_advance_deductions" AS PERMISSIVE FOR INSERT TO stella WITH CHECK (organization_id = (SELECT current_setting('app.organization_id', true)));--> statement-breakpoint
CREATE POLICY "organization_update" ON "invoice_advance_deductions" AS PERMISSIVE FOR UPDATE TO stella USING (organization_id = (SELECT current_setting('app.organization_id', true)));--> statement-breakpoint
CREATE POLICY "organization_delete" ON "invoice_advance_deductions" AS PERMISSIVE FOR DELETE TO stella USING (organization_id = (SELECT current_setting('app.organization_id', true)));--> statement-breakpoint

-- The review reset clears billing as the table owner, which the forced
-- policies otherwise refuse.
CREATE POLICY "review_reset_owner_select" ON "invoice_advance_deductions" FOR SELECT TO PUBLIC USING (
  current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.invoice_advance_deductions'::regclass)
  AND organization_id = nullif(current_setting('app.correspondence_review_reset_organization_id', true), '')
);--> statement-breakpoint
CREATE POLICY "review_reset_owner_delete" ON "invoice_advance_deductions" FOR DELETE TO PUBLIC USING (
  current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.invoice_advance_deductions'::regclass)
  AND organization_id = nullif(current_setting('app.correspondence_review_reset_organization_id', true), '')
);--> statement-breakpoint

-- One guard for every writer, whatever row it changes: a deduction, a
-- payment on a deducted advance, or either invoice. Each check runs after
-- the row is written, so the sums include it. The advance row is locked
-- first, which serializes deductions and payment writes of one advance (the
-- payment owner locks the same row before it reads the paid sum). A payment
-- write locks it FOR NO KEY UPDATE, which the key-share lock a concurrent
-- payment insert takes through its foreign key does not conflict with.
-- Deletes reached by a cascade from a deleted invoice or organization run
-- below the statement that deleted it and are not refused.
-- stella-migration-safety: reviewed security-definer - Reads only the two linked invoices, their payments and deductions to refuse an inconsistent write; fixed search path and trigger-only use.
CREATE FUNCTION public.stella_invoice_advance_deduction_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  advance_id uuid;
  touched uuid[];
  advance_row public.invoices;
  final_row public.invoices;
  deducted bigint;
  paid bigint;
BEGIN
  IF TG_TABLE_NAME = 'invoice_advance_deductions' AND TG_OP = 'DELETE' THEN
    -- An issued invoice keeps its deductions: only a draft that was never
    -- issued replaces them.
    IF pg_catalog.pg_trigger_depth() = 1 AND EXISTS (SELECT 1 FROM public.invoices f
      WHERE f.id = OLD.invoice_id AND f.finalized_at IS NOT NULL) THEN
      RAISE EXCEPTION 'The deductions of an issued invoice cannot be removed' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
  ELSIF TG_TABLE_NAME = 'invoice_advance_deductions' THEN
    advance_id := NEW.advance_invoice_id;
    SELECT * INTO advance_row FROM public.invoices WHERE id = advance_id FOR UPDATE;
    SELECT * INTO final_row FROM public.invoices WHERE id = NEW.invoice_id;
    IF advance_row.id IS NULL OR final_row.id IS NULL
      OR advance_row.organization_id <> NEW.organization_id
      OR final_row.organization_id <> NEW.organization_id
      OR final_row.document_type <> 'invoice'
      OR final_row.status <> 'draft' OR final_row.finalized_at IS NOT NULL
      OR advance_row.document_type <> 'advance'
      OR advance_row.status NOT IN ('finalized', 'sent', 'paid')
      OR final_row.seller_profile_id IS NULL
      OR final_row.seller_profile_id IS DISTINCT FROM advance_row.seller_profile_id
      OR final_row.client_id IS DISTINCT FROM advance_row.client_id
      OR final_row.workspace_id IS DISTINCT FROM advance_row.workspace_id
      OR final_row.currency <> advance_row.currency
      OR advance_row.invoice_number IS DISTINCT FROM NEW.advance_number
      OR advance_row.invoice_date <> NEW.advance_issue_date THEN
      RAISE EXCEPTION 'An advance deduction links a draft final invoice to an issued advance of the same seller, client, matter and currency' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM public.invoices credit WHERE credit.original_invoice_id = advance_id
      AND credit.document_type = 'credit_note' AND credit.status <> 'void') THEN
      RAISE EXCEPTION 'A credited advance cannot be deducted' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'invoice_payments' THEN
    IF TG_OP = 'DELETE' AND pg_catalog.pg_trigger_depth() > 1 THEN
      RETURN NULL;
    END IF;
    -- The invoice the payment is on, and the one it left when it moved or
    -- was deleted; OLD exists only on an update or delete.
    IF TG_OP <> 'DELETE' THEN
      touched := touched || NEW.invoice_id;
    END IF;
    IF TG_OP <> 'INSERT' THEN
      touched := touched || OLD.invoice_id;
    END IF;
    FOREACH advance_id IN ARRAY ARRAY(SELECT DISTINCT t FROM pg_catalog.unnest(touched) t ORDER BY t) LOOP
      PERFORM 1 FROM public.invoices WHERE id = advance_id FOR NO KEY UPDATE;
      IF EXISTS (SELECT 1 FROM public.invoice_advance_deductions d WHERE d.advance_invoice_id = advance_id) THEN
        SELECT COALESCE(SUM(d.gross_amount), 0) INTO deducted FROM public.invoice_advance_deductions d
          JOIN public.invoices f ON f.id = d.invoice_id
          WHERE d.advance_invoice_id = advance_id AND f.status <> 'void';
        SELECT COALESCE(SUM(p.amount), 0) INTO paid FROM public.invoice_payments p
          WHERE p.invoice_id = advance_id AND p.voided_at IS NULL;
        IF deducted > paid THEN
          RAISE EXCEPTION 'Deductions of an advance cannot exceed its payments' USING ERRCODE = '23514';
        END IF;
      END IF;
    END LOOP;
    RETURN NULL;
  ELSE
    -- An advance with live deductions keeps its issued state and identity.
    -- A new row has no deductions yet, and OLD exists only on an update.
    IF TG_OP = 'UPDATE' AND EXISTS (SELECT 1 FROM public.invoice_advance_deductions d JOIN public.invoices f ON f.id = d.invoice_id
      WHERE d.advance_invoice_id = NEW.id AND f.status <> 'void')
      AND (NEW.status NOT IN ('finalized', 'sent', 'paid') OR NEW.document_type <> 'advance'
        OR NEW.organization_id <> OLD.organization_id
        OR NEW.seller_profile_id IS DISTINCT FROM OLD.seller_profile_id
        OR NEW.client_id IS DISTINCT FROM OLD.client_id
        OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
        OR NEW.currency <> OLD.currency
        OR NEW.invoice_number IS DISTINCT FROM OLD.invoice_number
        OR NEW.invoice_date <> OLD.invoice_date) THEN
      RAISE EXCEPTION 'An advance deducted on a live invoice cannot be voided, reverted or moved' USING ERRCODE = '23514';
    END IF;
    -- A live final invoice keeps the seller, client, matter and currency of
    -- every advance it deducts.
    IF NEW.status <> 'void' AND EXISTS (SELECT 1 FROM public.invoice_advance_deductions d JOIN public.invoices a ON a.id = d.advance_invoice_id
      WHERE d.invoice_id = NEW.id AND (NEW.document_type <> 'invoice'
        OR a.organization_id <> NEW.organization_id
        OR a.seller_profile_id IS DISTINCT FROM NEW.seller_profile_id
        OR a.client_id IS DISTINCT FROM NEW.client_id
        OR a.workspace_id IS DISTINCT FROM NEW.workspace_id
        OR a.currency <> NEW.currency)) THEN
      RAISE EXCEPTION 'A final invoice keeps the seller, client, matter and currency of the advances it deducts' USING ERRCODE = '23514';
    END IF;
    -- A live credit note cannot take back an advance a live invoice deducts.
    IF NEW.document_type = 'credit_note' AND NEW.status <> 'void' AND NEW.original_invoice_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM public.invoice_advance_deductions d JOIN public.invoices f ON f.id = d.invoice_id
        WHERE d.advance_invoice_id = NEW.original_invoice_id AND f.status <> 'void') THEN
      RAISE EXCEPTION 'An advance deducted on a live invoice cannot be credited' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
  END IF;
  SELECT COALESCE(SUM(d.gross_amount), 0) INTO deducted FROM public.invoice_advance_deductions d
    JOIN public.invoices f ON f.id = d.invoice_id
    WHERE d.advance_invoice_id = advance_id AND f.status <> 'void';
  SELECT COALESCE(SUM(p.amount), 0) INTO paid FROM public.invoice_payments p
    WHERE p.invoice_id = advance_id AND p.voided_at IS NULL;
  IF deducted > paid THEN
    RAISE EXCEPTION 'Deductions of an advance cannot exceed its payments' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.stella_invoice_advance_deduction_guard() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER invoice_advance_deductions_guard AFTER INSERT OR UPDATE OR DELETE ON invoice_advance_deductions FOR EACH ROW EXECUTE FUNCTION public.stella_invoice_advance_deduction_guard();--> statement-breakpoint
CREATE TRIGGER invoice_payments_advance_deduction_guard AFTER INSERT OR UPDATE OF amount, invoice_id, voided_at OR DELETE ON invoice_payments FOR EACH ROW EXECUTE FUNCTION public.stella_invoice_advance_deduction_guard();--> statement-breakpoint
CREATE TRIGGER invoices_advance_deduction_guard AFTER INSERT OR UPDATE OF status, document_type, organization_id, seller_profile_id, client_id, workspace_id, currency, original_invoice_id, invoice_number, invoice_date ON invoices FOR EACH ROW EXECUTE FUNCTION public.stella_invoice_advance_deduction_guard();
--> statement-breakpoint

-- A shared invoice link shows the deductions as part of the document.
-- stella-migration-safety: reviewed security-definer - fixed search path and app-only execute; the live token hash authorizes only this invoice's document projection
CREATE FUNCTION "invoice_link_advance_deductions"(p_token_hash text)
RETURNS TABLE ("id" uuid, "advance_invoice_id" uuid, "advance_number" varchar(64), "advance_issue_date" date, "vat_rate_bps" integer, "vat_treatment" text, "net_amount" bigint, "vat_amount" bigint, "gross_amount" bigint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$ SELECT r."id", r."advance_invoice_id", r."advance_number", r."advance_issue_date", r."vat_rate_bps", r."vat_treatment", r."net_amount", r."vat_amount", r."gross_amount" FROM public.invoice_advance_deductions r JOIN public.invoice_link_scope(p_token_hash) s ON r.invoice_id = s.invoice_id AND r.organization_id = s.organization_id $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "invoice_link_advance_deductions"(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "invoice_link_advance_deductions"(text) TO stella;
