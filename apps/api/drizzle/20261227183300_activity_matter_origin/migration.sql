SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "usage_events" ADD COLUMN "former_matter_use" boolean DEFAULT false NOT NULL;--> statement-breakpoint

-- The foreign key clears the reference on deletion. Preserve only whether
-- the work belonged to a matter, never which matter it was.
CREATE FUNCTION public.remember_matter_use() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.former_matter_use := true;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER remember_matter_use
BEFORE UPDATE OF workspace_id ON public.usage_events
FOR EACH ROW WHEN (OLD.workspace_id IS NOT NULL AND NEW.workspace_id IS NULL)
EXECUTE FUNCTION public.remember_matter_use();
