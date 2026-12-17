-- requires: 20261217215933_skill_access
-- requires: 20261217121927_skill_law_proposals
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE agent_skills ADD COLUMN review_policy text DEFAULT 'direct' NOT NULL;--> statement-breakpoint
ALTER TABLE agent_skills ADD CONSTRAINT agent_skills_review_policy_check
 CHECK (review_policy = 'direct' OR (review_policy = 'second_admin' AND scope = 'team')) NOT VALID;--> statement-breakpoint
ALTER TABLE agent_skill_proposals
 ADD COLUMN base_skill_updated_at timestamptz,
 ADD COLUMN fields jsonb,
 ADD COLUMN files jsonb,
 ADD COLUMN original_s3_key text;--> statement-breakpoint

-- Pending uploads hold an original until a decision transfers it to the live
-- resource, or queues it just like a removed live file.
CREATE TRIGGER agent_skill_proposals_original_cleanup_delete
 AFTER DELETE ON agent_skill_proposals REFERENCING OLD TABLE AS removed_rows
 FOR EACH STATEMENT EXECUTE FUNCTION queue_agent_skill_original_cleanup();--> statement-breakpoint

-- stella-migration-safety: reviewed security-definer - only a trigger can enqueue a discarded original. Fixed search path and no public execute.
CREATE FUNCTION public.settle_skill_proposal_original() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 IF NEW.status IN ('rejected','stale') THEN
   INSERT INTO public.agent_skill_original_cleanup_requests (organization_id, s3_keys)
    VALUES (OLD.organization_id, ARRAY[OLD.original_s3_key]);
 ELSIF NEW.status = 'accepted' THEN
   -- The resource now owns the object.
 ELSE
   RETURN NEW;
 END IF;
 NEW.original_s3_key := NULL;
 RETURN NEW;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.settle_skill_proposal_original() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER agent_skill_proposals_original_decision BEFORE UPDATE OF status ON agent_skill_proposals
 FOR EACH ROW WHEN (OLD.original_s3_key IS NOT NULL)
 EXECUTE FUNCTION public.settle_skill_proposal_original();--> statement-breakpoint
CREATE POLICY skill_proposal_original_reserved ON buffer_object_cleanup_intents AS RESTRICTIVE
 FOR INSERT TO stella WITH CHECK (NOT EXISTS (
   SELECT 1 FROM agent_skill_proposals p
   WHERE p.original_s3_key = buffer_object_cleanup_intents.object_key
 ));--> statement-breakpoint

-- A group or all-skills grant can affect skills outside the manager's matter
-- list. Evaluate the proposed loss before writing, while a caller giving up
-- their own grant can still be authorized. One row per eligible administrator
-- combines every surviving grant path with implicit management access.
-- stella-migration-safety: reviewed security-definer - fixed search path, PUBLIC execute revoked, read-only boolean restricted to this transaction's organization and administrators.
CREATE FUNCTION public.skill_review_change_allowed(
  p_change text, p_skill_id uuid, p_group_id uuid, p_user_id text
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  WITH candidates AS (
    SELECT s.id, s.organization_id, s.bound_workspace_id, s.bound_client_id, s.review_policy
    FROM public.agent_skills s
    WHERE s.organization_id = current_setting('app.organization_id', true)
      AND s.scope = 'team'
      AND (p_skill_id IS NULL OR s.id = p_skill_id)
      AND (p_skill_id IS NOT NULL OR s.review_policy = 'second_admin')
  ), administrators AS (
    SELECT s.id, s.review_policy, m.user_id,
      m.role IN ('owner','admin') OR bool_or(
        CASE p_change
          -- A grant target is unique by scope and the two nullable recipient IDs.
          WHEN 'grant' THEN g.skill_id IS DISTINCT FROM p_skill_id
            OR g.grantee_group_id IS DISTINCT FROM p_group_id
            OR g.grantee_user_id IS DISTINCT FROM p_user_id
          -- Deleting a group removes every group grant. Removing one member
          -- only removes that user's path through this group.
          WHEN 'group' THEN g.grantee_group_id IS DISTINCT FROM p_group_id
            OR (p_user_id IS NOT NULL AND m.user_id <> p_user_id)
          ELSE true
        END
      ) AS retained
    FROM candidates s
    JOIN public.member m ON m.organization_id = s.organization_id
      AND m.role IN ('owner','admin','member')
    LEFT JOIN public.agent_skill_grants g ON g.organization_id = s.organization_id
      AND g.tier = 'admin' AND (g.skill_id IS NULL OR g.skill_id = s.id)
      AND (g.grantee_type = 'organization' OR g.grantee_user_id = m.user_id OR EXISTS (
        SELECT 1 FROM public.organization_group_members gm
        WHERE gm.organization_id = g.organization_id AND gm.group_id = g.grantee_group_id
          AND gm.user_id = m.user_id
      ))
    WHERE (m.role IN ('owner','admin') OR g.tier IS NOT NULL)
      AND (s.bound_workspace_id IS NULL OR public.stella_workspace_access(
        s.organization_id, m.user_id, s.bound_workspace_id))
      AND (s.bound_client_id IS NULL OR EXISTS (
        SELECT 1 FROM public.workspaces w
        WHERE w.organization_id = s.organization_id AND w.client_id = s.bound_client_id
          AND public.stella_workspace_access(s.organization_id, m.user_id, w.id)
      ))
    GROUP BY s.id, s.review_policy, m.user_id, m.role
  )
  SELECT CASE WHEN p_skill_id IS NULL THEN
    p_change IN ('grant','group') AND EXISTS (
      SELECT 1 FROM public.member actor
      WHERE actor.organization_id = current_setting('app.organization_id', true)
        AND actor.user_id = current_setting('app.user_id', true)
        AND actor.role IN ('owner','admin')
    )
  ELSE
    p_change IN ('enable','grant') AND (
      EXISTS (SELECT 1 FROM administrators WHERE user_id = current_setting('app.user_id', true))
    )
  END AND NOT EXISTS (
    SELECT 1 FROM administrators
    WHERE p_change = 'enable' OR review_policy = 'second_admin'
    GROUP BY id
    HAVING (p_change = 'enable' OR bool_or(NOT retained))
      AND count(*) FILTER (WHERE retained) < 2
  )
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.skill_review_change_allowed(text, uuid, uuid, text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.skill_review_change_allowed(text, uuid, uuid, text) TO stella;
