SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '10s';--> statement-breakpoint
CREATE TABLE organization_groups (
  id uuid PRIMARY KEY,
  organization_id varchar(128) NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  name varchar(100) NOT NULL,
  name_key text NOT NULL,
  description text,
  created_by text REFERENCES "user"(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT organization_groups_name_check CHECK (length(btrim(name)) > 0)
);--> statement-breakpoint
CREATE UNIQUE INDEX organization_groups_org_name_uidx ON organization_groups(organization_id, name_key);--> statement-breakpoint
CREATE UNIQUE INDEX organization_groups_id_org_uidx ON organization_groups(id, organization_id);--> statement-breakpoint
CREATE TABLE organization_group_members (
  group_id uuid NOT NULL,
  organization_id varchar(128) NOT NULL,
  user_id text NOT NULL,
  added_by text REFERENCES "user"(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id),
  CONSTRAINT organization_group_members_group_fk FOREIGN KEY (group_id, organization_id)
    REFERENCES organization_groups(id, organization_id) ON DELETE CASCADE,
  CONSTRAINT organization_group_members_member_fk FOREIGN KEY (organization_id, user_id)
    REFERENCES member(organization_id, user_id) ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX organization_group_members_org_user_group_idx ON organization_group_members(organization_id, user_id, group_id);--> statement-breakpoint
ALTER TABLE organization_groups ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE organization_groups FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON organization_groups TO stella;--> statement-breakpoint
CREATE POLICY organization_select ON organization_groups FOR SELECT TO stella USING (
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND EXISTS (SELECT 1 FROM member m
    WHERE m.organization_id = (SELECT current_setting('app.organization_id', true))
      AND m.user_id = (SELECT current_setting('app.user_id', true)))
);--> statement-breakpoint
CREATE POLICY admin_insert ON organization_groups FOR INSERT TO stella WITH CHECK (
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND EXISTS (SELECT 1 FROM member m
    WHERE m.organization_id = (SELECT current_setting('app.organization_id', true))
      AND m.user_id = (SELECT current_setting('app.user_id', true)) AND m.role IN ('owner', 'admin'))
);--> statement-breakpoint
CREATE POLICY admin_update ON organization_groups FOR UPDATE TO stella USING (
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND EXISTS (SELECT 1 FROM member m
    WHERE m.organization_id = (SELECT current_setting('app.organization_id', true))
      AND m.user_id = (SELECT current_setting('app.user_id', true)) AND m.role IN ('owner', 'admin'))
) WITH CHECK (
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND EXISTS (SELECT 1 FROM member m
    WHERE m.organization_id = (SELECT current_setting('app.organization_id', true))
      AND m.user_id = (SELECT current_setting('app.user_id', true)) AND m.role IN ('owner', 'admin'))
);--> statement-breakpoint
CREATE POLICY admin_delete ON organization_groups FOR DELETE TO stella USING (
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND EXISTS (SELECT 1 FROM member m
    WHERE m.organization_id = (SELECT current_setting('app.organization_id', true))
      AND m.user_id = (SELECT current_setting('app.user_id', true)) AND m.role IN ('owner', 'admin'))
);--> statement-breakpoint
ALTER TABLE organization_group_members ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE organization_group_members FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON organization_group_members TO stella;--> statement-breakpoint
CREATE POLICY organization_select ON organization_group_members FOR SELECT TO stella USING (
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND EXISTS (SELECT 1 FROM member m
    WHERE m.organization_id = (SELECT current_setting('app.organization_id', true))
      AND m.user_id = (SELECT current_setting('app.user_id', true)))
);--> statement-breakpoint
CREATE POLICY admin_insert ON organization_group_members FOR INSERT TO stella WITH CHECK (
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND EXISTS (SELECT 1 FROM member m
    WHERE m.organization_id = (SELECT current_setting('app.organization_id', true))
      AND m.user_id = (SELECT current_setting('app.user_id', true)) AND m.role IN ('owner', 'admin'))
);--> statement-breakpoint
CREATE POLICY admin_update ON organization_group_members FOR UPDATE TO stella USING (
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND EXISTS (SELECT 1 FROM member m
    WHERE m.organization_id = (SELECT current_setting('app.organization_id', true))
      AND m.user_id = (SELECT current_setting('app.user_id', true)) AND m.role IN ('owner', 'admin'))
) WITH CHECK (
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND EXISTS (SELECT 1 FROM member m
    WHERE m.organization_id = (SELECT current_setting('app.organization_id', true))
      AND m.user_id = (SELECT current_setting('app.user_id', true)) AND m.role IN ('owner', 'admin'))
);--> statement-breakpoint
CREATE POLICY admin_delete ON organization_group_members FOR DELETE TO stella USING (
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND EXISTS (SELECT 1 FROM member m
    WHERE m.organization_id = (SELECT current_setting('app.organization_id', true))
      AND m.user_id = (SELECT current_setting('app.user_id', true)) AND m.role IN ('owner', 'admin'))
);
