-- requires: 20261124200000_matter_visibility
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The matter access rule is unchanged; only the order of its assignment
-- branch is fixed. It reads the member's own assignments first and then
-- their matters by key in one scan of the whole list. The firm is compared on
-- the matters that scan returns: `OFFSET 0` keeps the comparison outside, so
-- the key is the only condition an index can serve, whatever the sizes of the
-- firms. The plan mode stays pinned to the stored plan because that saves
-- planning the statement on each call. Replacing the function keeps its owner
-- and privileges and locks only the function's own catalogue row: no table is
-- locked and no view or policy is rebuilt.
-- stella-migration-safety: reviewed security-definer - same signature, owner, privileges and trusted search path; read-only; returns the same matters for every member
CREATE OR REPLACE FUNCTION public.stella_authorized_workspace_ids(
  p_organization_id text,
  p_user_id text
)
RETURNS TABLE (workspace_id uuid, workspace_status text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET plan_cache_mode = force_generic_plan
AS $$
  WITH assigned AS MATERIALIZED (
    SELECT wm.workspace_id
    FROM public.member m
    JOIN public.workspace_members wm
      ON wm.user_id = m.user_id
    WHERE m.organization_id = p_organization_id
      AND m.user_id = p_user_id
  )
  SELECT matter.id, matter.status
  FROM (
    SELECT w.id, w.organization_id, w.status::text AS status
    FROM public.workspaces w
    WHERE w.id = ANY (ARRAY(SELECT assigned.workspace_id FROM assigned))
    OFFSET 0
  ) matter
  WHERE matter.organization_id = p_organization_id
  UNION
  SELECT w.id, w.status::text
  FROM public.member m
  JOIN public.workspaces w
    ON w.organization_id = m.organization_id
  WHERE m.organization_id = p_organization_id
    AND m.user_id = p_user_id
    AND m.role IN ('owner', 'admin')
    AND (
      w.visibility IN ('admins_and_assigned', 'all_members')
      OR (w.visibility IS NULL AND w.client_id IS NOT NULL)
    )
  UNION
  SELECT w.id, w.status::text
  FROM public.member m
  JOIN public.workspaces w
    ON w.organization_id = m.organization_id
  WHERE m.organization_id = p_organization_id
    AND m.user_id = p_user_id
    AND m.role IN ('owner', 'admin', 'member', 'intern')
    AND w.visibility = 'all_members'
$$;
