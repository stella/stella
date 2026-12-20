SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Editors round-trip milliseconds. An update from any writer must
-- consume the previous revision even if the writer's clock is behind.
CREATE FUNCTION public.advance_editor_revision() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  NEW.updated_at := greatest(NEW.updated_at, OLD.updated_at + interval '1 millisecond');
  RETURN NEW;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.advance_editor_revision() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER organization_settings_advance_editor_revision
  BEFORE UPDATE ON public.organization_settings
  FOR EACH ROW EXECUTE FUNCTION public.advance_editor_revision();--> statement-breakpoint
CREATE TRIGGER playbook_definitions_advance_editor_revision
  BEFORE UPDATE ON public.playbook_definitions
  FOR EACH ROW EXECUTE FUNCTION public.advance_editor_revision();
