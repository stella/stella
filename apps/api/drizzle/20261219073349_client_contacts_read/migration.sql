-- Which of the given contacts a matter or an invoice names as its client. Its
-- foreign key refuses to delete such a contact, also when the deleting member
-- cannot read that matter or invoice, so a bulk deletion asks before it deletes.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- stella-migration-safety: reviewed security-definer - read-only function with a fixed search path ending in pg_temp and PUBLIC execute revoked; it answers only which contact ids the caller itself passes are a client in the caller's own organization, and names no matter or invoice. Rollback drops the function after the application stops calling it.
CREATE FUNCTION "stella_client_contacts"(contact_ids uuid[]) RETURNS uuid[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT COALESCE(array_agg(asked.id), '{}'::uuid[])
  FROM unnest(contact_ids) AS asked(id)
  WHERE EXISTS (
    SELECT 1 FROM public.workspaces matter
    WHERE matter.organization_id = current_setting('app.organization_id', true)
      AND matter.client_id = asked.id
  ) OR EXISTS (
    SELECT 1 FROM public.invoices invoice
    WHERE invoice.organization_id = current_setting('app.organization_id', true)
      AND invoice.client_id = asked.id
  );
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "stella_client_contacts"(uuid[]) FROM PUBLIC;--> statement-breakpoint
-- The request role runs the bulk deletion that calls this function.
GRANT EXECUTE ON FUNCTION "stella_client_contacts"(uuid[]) TO stella;
