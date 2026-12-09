SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A link can follow its SharePoint file: the member who keeps it up to date,
-- when it is next checked, and what the last check found. Existing links are
-- snapshots in sync with the bytes they copied, which the defaults record.
-- The due and member indexes are built concurrently by their online entry.
ALTER TABLE "sharepoint_file_links"
  ADD COLUMN "remote_ctag" text,
  ADD COLUMN "mode" text DEFAULT 'snapshot' NOT NULL,
  ADD COLUMN "sync_user_id" text,
  ADD COLUMN "next_check_at" timestamp with time zone,
  ADD COLUMN "status" text DEFAULT 'in_sync' NOT NULL,
  ADD COLUMN "seen_etag" text,
  ADD COLUMN "seen_at" timestamp with time zone,
  ADD COLUMN "observed_at" timestamp with time zone,
  ADD COLUMN "generation" integer DEFAULT 0 NOT NULL,
  ADD COLUMN "check_failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- A member whose check Graph throttled is left alone until this time.
ALTER TABLE "sharepoint_connections" ADD COLUMN "link_checks_resume_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" ADD CONSTRAINT "sharepoint_file_links_sync_user_id_user_id_fkey" FOREIGN KEY ("sync_user_id") REFERENCES "user"("id") ON DELETE SET NULL NOT VALID;--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" ADD CONSTRAINT "sharepoint_file_links_mode_check" CHECK ("mode" IN ('snapshot', 'synced')) NOT VALID;--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" ADD CONSTRAINT "sharepoint_file_links_status_check" CHECK ("status" IN ('in_sync', 'remote_ahead', 'remote_unavailable', 'access_lost')) NOT VALID;--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" ADD CONSTRAINT "sharepoint_file_links_mode_fields_check" CHECK (("mode" = 'snapshot' AND "sync_user_id" IS NULL AND "next_check_at" IS NULL) OR ("mode" = 'synced' AND "next_check_at" IS NOT NULL) OR ("mode" NOT IN ('snapshot', 'synced'))) NOT VALID;--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" ADD CONSTRAINT "sharepoint_file_links_snapshot_status_check" CHECK ("mode" = 'synced' OR "status" = 'in_sync') NOT VALID;--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" ADD CONSTRAINT "sharepoint_file_links_status_fields_check" CHECK (("status" = 'in_sync' AND "seen_etag" IS NULL AND "seen_at" IS NULL AND "observed_at" IS NULL) OR ("status" = 'remote_ahead' AND "seen_etag" IS NOT NULL AND "seen_at" IS NOT NULL AND "observed_at" IS NULL) OR ("status" = 'remote_unavailable' AND "observed_at" IS NOT NULL AND "seen_etag" IS NULL AND "seen_at" IS NULL) OR ("status" = 'access_lost' AND "observed_at" IS NOT NULL AND "seen_etag" IS NULL AND "seen_at" IS NULL) OR ("status" NOT IN ('in_sync', 'remote_ahead', 'remote_unavailable', 'access_lost'))) NOT VALID;--> statement-breakpoint

-- The scheduled check claims due links across organizations as the table
-- owner, which forced row-level security otherwise shuts out.
CREATE POLICY "sharepoint_file_links_owner" ON "sharepoint_file_links" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.sharepoint_file_links'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.sharepoint_file_links'::regclass));
