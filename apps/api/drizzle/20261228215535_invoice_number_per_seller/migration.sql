-- An invoice number is used once by a seller for each document type. This adds
-- what the check reads. Invoices issued before it keep their numbers: the
-- online repair marks the later ones of a repeated number. The index behind
-- the check is built concurrently in the online phase.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- A constant default, so adding the column rewrites no row.
ALTER TABLE "invoices" ADD COLUMN "number_duplicate" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- How two numbers are compared: a to z like A to Z, without white space.
-- translate() depends on no collation, so an index over it never goes stale.
CREATE FUNCTION public.stella_invoice_number_key(invoice_number text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog
AS $$ SELECT translate(
  invoice_number,
  'abcdefghijklmnopqrstuvwxyz' || U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000',
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
) $$;--> statement-breakpoint
-- A person may lack access to the matter whose invoice holds a number, so the
-- check cannot read the invoices as that person. It says which of the asked
-- numbers are taken, and nothing about the invoices holding them.
-- stella-migration-safety: reviewed security-definer - reads the session organization's invoices only and returns a subset of the numbers passed in; the caller must be a member of that organization and search_path is fixed
CREATE FUNCTION public.stella_taken_invoice_numbers(seller_id uuid, number_document_type text, numbers text[])
RETURNS SETOF text LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  org_id text := current_setting('app.organization_id', true);
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.member m
    WHERE m.organization_id = org_id
      AND m.user_id = current_setting('app.user_id', true)
  ) THEN
    RAISE EXCEPTION 'Invoice numbers are checked by a member of the organization' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT asked.number FROM unnest(numbers) AS asked(number)
    WHERE EXISTS (
      SELECT 1 FROM public.invoices i
      WHERE i.organization_id = org_id
        AND i.seller_profile_id = seller_id
        AND i.document_type = number_document_type
        AND public.stella_invoice_number_key(i.invoice_number) COLLATE "C"
          = public.stella_invoice_number_key(asked.number) COLLATE "C"
        AND i.invoice_number IS NOT NULL
        AND (i.status <> 'draft' OR i.finalized_at IS NOT NULL)
    );
END $$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.stella_taken_invoice_numbers(uuid,text,text[]) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.stella_taken_invoice_numbers(uuid,text,text[]) TO stella;
