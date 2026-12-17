SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '10s';--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON agent_skill_grants TO stella;--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_select keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_select ON agent_skills USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND ((scope = 'team' AND agent_skill_has_tier(organization_id, id, 'view')) OR (scope = 'private' AND user_id =
  (SELECT current_setting(
    'app.user_id', true
  ))))
  AND (
  (agent_skills.bound_workspace_id IS NULL
    OR CASE
  WHEN agent_skills.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE agent_skills.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (agent_skills.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = agent_skills.organization_id
      AND bound_matter.client_id = agent_skills.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_update keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_update ON agent_skills USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND (
    (
      (agent_skills.scope = 'team' AND agent_skill_has_tier(agent_skills.organization_id, agent_skills.id, 'edit'))
      OR (agent_skills.scope = 'private' AND agent_skills.user_id = (SELECT current_setting(
    'app.user_id', true
  )) AND (
        agent_skills.bound_client_id IS NULL OR EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
      ))
    )
    AND (
  (agent_skills.bound_workspace_id IS NULL
    OR CASE
  WHEN agent_skills.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE agent_skills.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (agent_skills.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = agent_skills.organization_id
      AND bound_matter.client_id = agent_skills.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
)) WITH CHECK ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND (
    (
      (agent_skills.scope = 'team' AND agent_skill_has_tier(agent_skills.organization_id, agent_skills.id, 'edit'))
      OR (agent_skills.scope = 'private' AND agent_skills.user_id = (SELECT current_setting(
    'app.user_id', true
  )) AND (
        agent_skills.bound_client_id IS NULL OR EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
      ))
    )
    AND (
  (agent_skills.bound_workspace_id IS NULL
    OR CASE
  WHEN agent_skills.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE agent_skills.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (agent_skills.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = agent_skills.organization_id
      AND bound_matter.client_id = agent_skills.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_delete keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_delete ON agent_skills USING ((organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND (
    (
      (agent_skills.scope = 'team' AND agent_skill_has_tier(agent_skills.organization_id, agent_skills.id, 'admin'))
      OR (agent_skills.scope = 'private' AND agent_skills.user_id = (SELECT current_setting(
    'app.user_id', true
  )) AND (
        agent_skills.bound_client_id IS NULL OR EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
      ))
    )
    AND (
  (agent_skills.bound_workspace_id IS NULL
    OR CASE
  WHEN agent_skills.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE agent_skills.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (agent_skills.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = agent_skills.organization_id
      AND bound_matter.client_id = agent_skills.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_citation_select keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_citation_select ON agent_skill_citations USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1
    FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_citations.organization_id
      AND ((s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'view')) OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
        'app.user_id', true
      ))))
      AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_citation_insert keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_citation_insert ON agent_skill_citations WITH CHECK ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_citations.organization_id
      AND (
    (
      (s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'edit'))
      OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )) AND (
        s.bound_client_id IS NULL OR EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
      ))
    )
    AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
  )
));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_citation_delete keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_citation_delete ON agent_skill_citations USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_citations.organization_id
      AND (
    (
      (s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'edit'))
      OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )) AND (
        s.bound_client_id IS NULL OR EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
      ))
    )
    AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
  )
));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_resource_select keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_resource_select ON agent_skill_resources USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1
    FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_resources.organization_id
      AND ((s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'view')) OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
        'app.user_id', true
      ))))
      AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_resource_insert keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_resource_insert ON agent_skill_resources WITH CHECK ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_resources.organization_id
      AND (
    (
      (s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'edit'))
      OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )) AND (
        s.bound_client_id IS NULL OR EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
      ))
    )
    AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
  )
));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_resource_update keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_resource_update ON agent_skill_resources USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_resources.organization_id
      AND (
    (
      (s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'edit'))
      OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )) AND (
        s.bound_client_id IS NULL OR EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
      ))
    )
    AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
  )
)) WITH CHECK ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_resources.organization_id
      AND (
    (
      (s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'edit'))
      OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )) AND (
        s.bound_client_id IS NULL OR EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
      ))
    )
    AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
  )
));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_resource_delete keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_resource_delete ON agent_skill_resources USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_resources.organization_id
      AND (
    (
      (s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'edit'))
      OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )) AND (
        s.bound_client_id IS NULL OR EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
      ))
    )
    AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
  )
));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_revision_select keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_revision_select ON agent_skill_revisions USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1
    FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_revisions.organization_id
      AND ((s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'view')) OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
        'app.user_id', true
      ))))
      AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_proposal_select keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_proposal_select ON agent_skill_proposals USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1
    FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_proposals.organization_id
      AND ((s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'view')) OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
        'app.user_id', true
      ))))
      AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_proposal_insert keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_proposal_insert ON agent_skill_proposals WITH CHECK ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1
    FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_proposals.organization_id
      AND ((s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'view')) OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
        'app.user_id', true
      ))))
      AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_proposal_update keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_proposal_update ON agent_skill_proposals USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1
    FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_proposals.organization_id
      AND ((s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'view')) OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
        'app.user_id', true
      ))))
      AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
)) WITH CHECK ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1
    FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_proposals.organization_id
      AND ((s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'view')) OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
        'app.user_id', true
      ))))
      AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_proposal_delete keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_proposal_delete ON agent_skill_proposals USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1
    FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_proposals.organization_id
      AND ((s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'view')) OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
        'app.user_id', true
      ))))
      AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_comment_select keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_comment_select ON agent_skill_comments USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1
    FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_comments.organization_id
      AND ((s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'view')) OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
        'app.user_id', true
      ))))
      AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_comment_insert keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_comment_insert ON agent_skill_comments WITH CHECK ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1
    FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_comments.organization_id
      AND ((s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'view')) OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
        'app.user_id', true
      ))))
      AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_comment_update keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_comment_update ON agent_skill_comments USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1
    FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_comments.organization_id
      AND ((s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'view')) OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
        'app.user_id', true
      ))))
      AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
)) WITH CHECK ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1
    FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_comments.organization_id
      AND ((s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'view')) OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
        'app.user_id', true
      ))))
      AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - agent_skill_comment_delete keeps organization, private author and binding checks and adds the team tier. Restore the prior policy before reverting the grants schema.
ALTER POLICY agent_skill_comment_delete ON agent_skill_comments USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1
    FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_comments.organization_id
      AND ((s.scope = 'team' AND agent_skill_has_tier(s.organization_id, s.id, 'view')) OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
        'app.user_id', true
      ))))
      AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
));--> statement-breakpoint
CREATE POLICY skill_grant_insert ON agent_skill_grants FOR INSERT TO stella WITH CHECK ((organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND (
  (skill_id IS NULL AND EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
))
  OR EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = agent_skill_grants.skill_id
      AND s.organization_id = agent_skill_grants.organization_id
      AND s.scope = 'team'
      AND agent_skill_has_tier(s.organization_id, s.id, 'admin')
  )
)));--> statement-breakpoint
CREATE POLICY skill_grant_update ON agent_skill_grants FOR UPDATE TO stella USING ((organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND (
  (skill_id IS NULL AND EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
))
  OR EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = agent_skill_grants.skill_id
      AND s.organization_id = agent_skill_grants.organization_id
      AND s.scope = 'team'
      AND agent_skill_has_tier(s.organization_id, s.id, 'admin')
  )
))) WITH CHECK ((organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND (
  (skill_id IS NULL AND EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
))
  OR EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = agent_skill_grants.skill_id
      AND s.organization_id = agent_skill_grants.organization_id
      AND s.scope = 'team'
      AND agent_skill_has_tier(s.organization_id, s.id, 'admin')
  )
)));--> statement-breakpoint
CREATE POLICY skill_grant_delete ON agent_skill_grants FOR DELETE TO stella USING ((organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND (
  (skill_id IS NULL AND EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
))
  OR EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = agent_skill_grants.skill_id
      AND s.organization_id = agent_skill_grants.organization_id
      AND s.scope = 'team'
      AND agent_skill_has_tier(s.organization_id, s.id, 'admin')
  )
)));
