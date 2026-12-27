-- requires: 20261227155954_sso_pending_member_route
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Who an administrator removed from an organization, until an administrator
-- lets them back in. Created empty: nobody who is a member today is affected.
CREATE TABLE "organization_member_removal" (
  "organization_id" text NOT NULL,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "removed_by" text REFERENCES "user"("id") ON DELETE SET NULL,
  "removed_at" timestamp with time zone NOT NULL,
  CONSTRAINT "organization_member_removal_pk" PRIMARY KEY ("organization_id", "user_id"),
  CONSTRAINT "organization_member_removal_org_fk" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX "organization_member_removal_user_id_idx"
  ON "organization_member_removal" ("user_id");--> statement-breakpoint
CREATE INDEX "organization_member_removal_removed_by_idx"
  ON "organization_member_removal" ("removed_by");--> statement-breakpoint
ALTER TABLE "organization_member_removal" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_member_removal" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "organization_member_removal_owner_access"
  ON "organization_member_removal" FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.organization_member_removal'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.organization_member_removal'::regclass));--> statement-breakpoint
CREATE POLICY "auth_no_stella_access" ON "organization_member_removal"
  AS PERMISSIVE FOR ALL TO "stella"
  USING (false) WITH CHECK (false);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "organization_member_removal" FROM stella;--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - Replaced in the next statement by a wider check; every existing row and every running writer satisfies it.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "organization_sso_pending_member" DROP CONSTRAINT IF EXISTS "organization_sso_pending_member_requested_through_check";--> statement-breakpoint
ALTER TABLE "organization_sso_pending_member"
  ADD CONSTRAINT "organization_sso_pending_member_requested_through_check"
  CHECK ("requested_through" IN ('company_sign_in', 'auto_connect', 'directory')) NOT VALID;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - Replaced in the next statement by a wider check; every existing row and every running writer satisfies it.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "organization_sso_pending_member" DROP CONSTRAINT IF EXISTS "organization_sso_pending_member_reason_check";--> statement-breakpoint
ALTER TABLE "organization_sso_pending_member"
  ADD CONSTRAINT "organization_sso_pending_member_reason_check"
  CHECK ("reason" IN ('admin_approval', 'seat_limit_reached', 'member_limit_reached')) NOT VALID;--> statement-breakpoint

-- Every way into an organization inserts a member. The one that lets a removed
-- person back in deletes the record first, in the same transaction.
-- stella-migration-safety: reviewed security-definer - fixed search path, PUBLIC execute revoked; executes only as a member trigger and reads one removal record by the new row's key
CREATE FUNCTION "enforce_organization_member_removal"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  -- The insert has waited for a removal of the same member. Only a read
  -- committed snapshot taken now sees what that removal committed.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'membership inserts require read committed transactions'
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'member_organization_removal_read_committed';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.organization_member_removal
    WHERE organization_id = NEW.organization_id AND user_id = NEW.user_id
  ) THEN
    RAISE EXCEPTION 'an administrator removed this person from the organization'
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'member_organization_removal';
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION "enforce_organization_member_removal"() FROM PUBLIC;--> statement-breakpoint

-- Last, so that writes to members wait for this statement and the commit only.
CREATE TRIGGER "member_organization_removal"
AFTER INSERT ON "member"
FOR EACH ROW EXECUTE FUNCTION "enforce_organization_member_removal"();
