-- requires: 20260827080000_agent_skill_revisions
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Clients round-trip millisecond timestamps. Even a second update within
-- the same transaction must invalidate the previous value on the wire.
CREATE FUNCTION public.advance_skill_write_timestamp() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  NEW.updated_at := greatest(clock_timestamp(), OLD.updated_at + interval '1 millisecond');
  RETURN NEW;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.advance_skill_write_timestamp() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER agent_skills_advance_write_timestamp
  BEFORE UPDATE ON public.agent_skills
  FOR EACH ROW EXECUTE FUNCTION public.advance_skill_write_timestamp();--> statement-breakpoint
CREATE TRIGGER agent_skill_proposals_advance_write_timestamp
  BEFORE UPDATE ON public.agent_skill_proposals
  FOR EACH ROW EXECUTE FUNCTION public.advance_skill_write_timestamp();
