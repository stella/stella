SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "usage_events" ADD COLUMN "former_matter_group" text;--> statement-breakpoint

-- Keep the contributor threshold separate for each former matter after
-- ON DELETE SET NULL. The grouping key never supplies a name or a link.
CREATE FUNCTION public.remember_matter_group() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.former_matter_group := encode(sha256(uuid_send(OLD.workspace_id)), 'hex');
  RETURN NEW;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.remember_matter_group() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER remember_matter_group
BEFORE UPDATE OF workspace_id ON public.usage_events
FOR EACH ROW WHEN (OLD.workspace_id IS NOT NULL AND NEW.workspace_id IS NULL)
EXECUTE FUNCTION public.remember_matter_group();
