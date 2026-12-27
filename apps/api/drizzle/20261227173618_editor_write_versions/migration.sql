-- requires: 20261220140900_editor_write_revisions
SET LOCAL lock_timeout = '1s';--> statement-breakpoint

SET LOCAL statement_timeout = '5s';--> statement-breakpoint

ALTER TABLE public.properties ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();--> statement-breakpoint

-- Use the same millisecond revision as style sets, playbooks and organization
-- settings. Older tasks alone fall back to their creation time on first edit.
CREATE FUNCTION public.advance_task_revision() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  NEW.updated_at := greatest(NEW.updated_at, coalesce(OLD.updated_at, OLD.created_at) + interval '1 millisecond');
  RETURN NEW;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.advance_task_revision() FROM PUBLIC;--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.properties
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_revision();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.contacts
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_revision();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.legal_reader_annotations
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_revision();--> statement-breakpoint

-- Feature gate propagation updates internal columns just after insert. Those
-- writes must preserve the task's calendar date and the editor's revision.
CREATE TRIGGER advance_editor_version BEFORE UPDATE OF
  updated_at, name, kind, list_item_type, parent_id, current_version_id, status,
  priority, due_date, agenda_kind, start_at, end_at, occurred_at, remind_at,
  all_day, time_zone, location, online_meeting_url, availability, sensitivity,
  organizer, attendees, recurrence, agenda_source, external_source, external_id,
  external_change_key, external_ical_uid, external_data, read_only, sort_order, metadata
ON public.entities
FOR EACH ROW WHEN (NEW.kind = 'task' OR OLD.kind = 'task') EXECUTE FUNCTION public.advance_task_revision();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.entity_views
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_revision();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE OF updated_at, name, category_id, file_name, s3_key, size_bytes, manifest, field_count, current_version, tags, languages, when_to_use, when_not_to_use ON public.templates
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_revision();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE OF updated_at, title, description, category_id, usage_notes, language, body, metadata, current_version ON public.clauses
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_revision();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.clause_variants
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_revision();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.flow_definitions
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_revision();--> statement-breakpoint

CREATE TRIGGER advance_editor_version BEFORE UPDATE ON public.saved_searches
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_revision();--> statement-breakpoint

-- Linking the first saved skill (skill_id and check_basis) preserves the checked draft.
CREATE TRIGGER advance_editor_version BEFORE UPDATE OF
  mode, country, language, book_use, sources, folders, checks, checked_at, updated_at
ON public.skill_builds
FOR EACH ROW EXECUTE FUNCTION public.advance_editor_revision();
