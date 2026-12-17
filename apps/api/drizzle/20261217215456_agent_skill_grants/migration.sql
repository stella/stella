SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '10s';--> statement-breakpoint
-- The online phase replaces the bootstrap skill reference with its tenant
-- key once agent_skills_id_org_uidx exists, then fills pre-existing skills.
CREATE TABLE agent_skill_grants (
  organization_id varchar(128) NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  skill_id uuid,
  grantee_type text NOT NULL,
  grantee_group_id uuid,
  grantee_user_id text,
  tier text NOT NULL,
  created_by text REFERENCES "user"(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_skill_grants_target_check CHECK (
    (grantee_type = 'organization' AND grantee_group_id IS NULL AND grantee_user_id IS NULL)
    OR (grantee_type = 'group' AND grantee_group_id IS NOT NULL AND grantee_user_id IS NULL)
    OR (grantee_type = 'user' AND grantee_group_id IS NULL AND grantee_user_id IS NOT NULL)
  ),
  CONSTRAINT agent_skill_grants_tier_check CHECK (tier IN ('view', 'edit', 'admin')),
  CONSTRAINT agent_skill_grants_target_unique UNIQUE NULLS NOT DISTINCT
    (organization_id, skill_id, grantee_type, grantee_group_id, grantee_user_id),
  CONSTRAINT agent_skill_grants_skill_id_fk FOREIGN KEY (skill_id) REFERENCES agent_skills(id) ON DELETE CASCADE,
  CONSTRAINT agent_skill_grants_group_fk FOREIGN KEY (grantee_group_id, organization_id)
    REFERENCES organization_groups(id, organization_id) ON DELETE CASCADE,
  CONSTRAINT agent_skill_grants_member_fk FOREIGN KEY (organization_id, grantee_user_id)
    REFERENCES member(organization_id, user_id) ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX agent_skill_grants_org_skill_idx ON agent_skill_grants(organization_id, skill_id);--> statement-breakpoint
CREATE INDEX agent_skill_grants_org_group_idx ON agent_skill_grants(organization_id, grantee_group_id) WHERE grantee_group_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX agent_skill_grants_org_user_idx ON agent_skill_grants(organization_id, grantee_user_id) WHERE grantee_user_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE agent_skill_grants ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_skill_grants FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT ON agent_skill_grants TO stella;--> statement-breakpoint
CREATE POLICY skill_grant_owner ON agent_skill_grants FOR ALL TO PUBLIC
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_grants'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_grants'::regclass));--> statement-breakpoint
CREATE POLICY skill_grant_select ON agent_skill_grants FOR SELECT TO stella USING (
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND EXISTS (SELECT 1 FROM member m
    WHERE m.organization_id = (SELECT current_setting('app.organization_id', true))
      AND m.user_id = (SELECT current_setting('app.user_id', true)))
);--> statement-breakpoint
CREATE FUNCTION check_agent_skill_grant_scope() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.skill_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.agent_skills s WHERE s.id = NEW.skill_id
      AND s.organization_id = NEW.organization_id AND s.scope = 'team' FOR SHARE
  ) THEN
    RAISE EXCEPTION 'A grant must name a team skill in its organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION check_agent_skill_grant_scope() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER agent_skill_grants_check_scope BEFORE INSERT OR UPDATE ON agent_skill_grants
  FOR EACH ROW EXECUTE FUNCTION check_agent_skill_grant_scope();--> statement-breakpoint
-- stella-migration-safety: reviewed security-definer - Only skill insert and scope transition triggers call this fixed-path function. The application cannot write grants or execute the function directly.
CREATE FUNCTION seed_agent_skill_grants() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.scope = 'private' THEN
    DELETE FROM public.agent_skill_grants
      WHERE organization_id = NEW.organization_id AND skill_id = NEW.id;
    RETURN NEW;
  END IF;
  INSERT INTO public.agent_skill_grants (organization_id, skill_id, grantee_type, tier, created_by)
  VALUES (NEW.organization_id, NEW.id, 'organization', 'view', NEW.user_id);
  IF NEW.bound_workspace_id IS NOT NULL THEN
    INSERT INTO public.agent_skill_grants (organization_id, skill_id, grantee_type, grantee_user_id, tier, created_by)
    SELECT NEW.organization_id, NEW.id, 'user', m.user_id, 'admin', NEW.user_id
      FROM public.member m WHERE m.organization_id = NEW.organization_id AND m.user_id = NEW.user_id
      AND m.role IN ('owner', 'admin', 'member');
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION seed_agent_skill_grants() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER agent_skills_seed_grants AFTER INSERT ON agent_skills
  FOR EACH ROW WHEN (NEW.scope = 'team') EXECUTE FUNCTION seed_agent_skill_grants();--> statement-breakpoint
CREATE TRIGGER agent_skills_scope_grants AFTER UPDATE OF scope ON agent_skills
  FOR EACH ROW WHEN (OLD.scope IS DISTINCT FROM NEW.scope) EXECUTE FUNCTION seed_agent_skill_grants();--> statement-breakpoint
-- Team skills only. The caller checks scope and binding reach on the skill.
CREATE FUNCTION agent_skill_has_tier(p_organization_id text, p_skill_id uuid, min_tier text)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.member m
    WHERE m.organization_id = p_organization_id
      AND p_organization_id = current_setting('app.organization_id', true)
      AND m.user_id = current_setting('app.user_id', true)
      AND min_tier IN ('view', 'edit', 'admin')
      AND (min_tier = 'view' OR m.role IN ('owner','admin','member'))
      AND (m.role IN ('owner','admin') OR EXISTS (
        SELECT 1 FROM public.agent_skill_grants g
         WHERE g.organization_id = p_organization_id
           AND (g.skill_id IS NULL OR g.skill_id = p_skill_id)
           AND (g.grantee_type = 'organization' OR g.grantee_user_id = m.user_id OR EXISTS (
             SELECT 1 FROM public.organization_group_members gm
              WHERE gm.organization_id = g.organization_id AND gm.group_id = g.grantee_group_id
                AND gm.user_id = m.user_id))
           AND (min_tier = 'view' OR g.tier = 'admin' OR (min_tier = 'edit' AND g.tier = 'edit'))
      ))
  )
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION agent_skill_has_tier(text, uuid, text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION agent_skill_has_tier(text, uuid, text) TO stella;
