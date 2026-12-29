-- requires: 20261228215535_invoice_number_per_seller
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- Deleting an invoice says what becomes of its number. The series steps over a
-- number another invoice of the seller has, in a matter the person may not
-- open, so the answer cannot be read as that person. It is asked for one
-- invoice the person can read and says yes or no, never which other invoice.
-- stella-migration-safety: reviewed security-definer - reads the session organization's invoices only, refuses an invoice the caller cannot read and returns a single boolean; search_path is fixed
CREATE FUNCTION public.stella_invoice_number_on_other(p_invoice_id uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  org_id text := current_setting('app.organization_id', true);
  asked record;
BEGIN
  SELECT i.id, i.seller_profile_id, i.document_type, i.invoice_number INTO asked
  FROM public.invoices i
  WHERE i.id = p_invoice_id
    AND i.organization_id = org_id
    AND public.stella_invoice_access(i.id, i.organization_id, i.workspace_id, i.client_id, i.original_invoice_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'An invoice number is checked for an invoice the member can read' USING ERRCODE = '42501';
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.invoices i
    WHERE i.organization_id = org_id
      AND i.seller_profile_id = asked.seller_profile_id
      AND i.document_type = asked.document_type
      AND public.stella_invoice_number_key(i.invoice_number) COLLATE "C"
        = public.stella_invoice_number_key(asked.invoice_number) COLLATE "C"
      AND i.invoice_number IS NOT NULL
      AND (i.status <> 'draft' OR i.finalized_at IS NOT NULL)
      AND i.id <> asked.id
  );
END $$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.stella_invoice_number_on_other(uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.stella_invoice_number_on_other(uuid) TO stella;
