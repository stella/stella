SET LOCAL lock_timeout = '1s';--> statement-breakpoint

SET LOCAL statement_timeout = '5s';--> statement-breakpoint

ALTER TABLE public.properties ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();--> statement-breakpoint

-- Editors exchange millisecond timestamps. Even a writer that omits the
-- timestamp, reuses it, or has an older clock must invalidate the old reading.
CREATE FUNCTION public.advance_editor_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  previous_version timestamptz := OLD.updated_at;
BEGIN
  -- Tasks created before their first timestamp use created_at on read.
  IF previous_version IS NULL AND TG_TABLE_NAME = 'entities' THEN
    previous_version := OLD.created_at;
  END IF;
  IF previous_version IS NULL THEN
    NEW.updated_at := coalesce(NEW.updated_at, clock_timestamp());
  ELSIF NEW.updated_at IS NULL OR date_trunc('milliseconds', NEW.updated_at) <= date_trunc('milliseconds', previous_version) THEN
    NEW.updated_at := greatest(date_trunc('milliseconds', clock_timestamp()),
                               date_trunc('milliseconds', previous_version) + interval '1 millisecond');
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.properties
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_version();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.contacts
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_version();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.legal_reader_annotations
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_version();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.entities
FOR EACH ROW WHEN (NEW.kind = 'task' OR OLD.kind = 'task') EXECUTE FUNCTION public.advance_editor_version();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.entity_views
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_version();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE OF updated_at, name, category_id, file_name, s3_key, size_bytes, manifest, field_count, current_version, tags, languages, when_to_use, when_not_to_use ON public.templates
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_version();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE OF updated_at, name, file_name, s3_key, size_bytes, deleted_at ON public.style_sets
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_version();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE OF updated_at, title, description, category_id, usage_notes, language, body, metadata, current_version ON public.clauses
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_version();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.clause_variants
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_version();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.playbook_definitions
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_version();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.flow_definitions
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_version();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.saved_searches
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_version();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.agent_skill_proposals
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_version();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.skill_builds
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_version();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.organization_settings
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_version();
