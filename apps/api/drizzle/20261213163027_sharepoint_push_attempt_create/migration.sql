SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- An attempt also records a document saved to SharePoint as a new file
-- (`create`): it names the document and the destination folder and name
-- instead of a link and a base tag, since the link is written once the file
-- exists. Every existing row is an `update` naming both, so the new checks
-- hold for every row; their online entry validates them, and the online
-- index entry builds the indexes.
ALTER TABLE "sharepoint_push_attempts" ADD COLUMN "kind" text DEFAULT 'update' NOT NULL;--> statement-breakpoint
ALTER TABLE "sharepoint_push_attempts" ADD COLUMN "entity_id" uuid;--> statement-breakpoint
ALTER TABLE "sharepoint_push_attempts" ADD COLUMN "drive_id" text;--> statement-breakpoint
ALTER TABLE "sharepoint_push_attempts" ADD COLUMN "parent_item_id" text;--> statement-breakpoint
ALTER TABLE "sharepoint_push_attempts" ADD COLUMN "file_name" text;--> statement-breakpoint
ALTER TABLE "sharepoint_push_attempts" ADD COLUMN "content_hash" varchar(64);--> statement-breakpoint
-- A create attempt has no link or base tag until its file exists. Every
-- released build reads attempts by their link, or by an id such a read
-- returned, and writes only update attempts naming both, so a row without
-- them never reaches it. The kind check below holds both on every new update.
-- squawk-ignore ban-drop-not-null
ALTER TABLE "sharepoint_push_attempts" ALTER COLUMN "link_id" DROP NOT NULL;--> statement-breakpoint
-- squawk-ignore ban-drop-not-null
ALTER TABLE "sharepoint_push_attempts" ALTER COLUMN "base_etag" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "sharepoint_push_attempts" ADD CONSTRAINT "sharepoint_push_attempts_entity_workspace_fk" FOREIGN KEY ("entity_id","workspace_id") REFERENCES "entities"("id","workspace_id") ON DELETE CASCADE NOT VALID;--> statement-breakpoint
ALTER TABLE "sharepoint_push_attempts" ADD CONSTRAINT "sharepoint_push_attempts_kind_check" CHECK ("kind" IN ('update', 'create')) NOT VALID;--> statement-breakpoint
ALTER TABLE "sharepoint_push_attempts" ADD CONSTRAINT "sharepoint_push_attempts_content_hash_check" CHECK ("content_hash" ~ '^[0-9a-f]{64}$') NOT VALID;--> statement-breakpoint
ALTER TABLE "sharepoint_push_attempts" ADD CONSTRAINT "sharepoint_push_attempts_kind_fields_check" CHECK (("kind" = 'update' AND "link_id" IS NOT NULL AND "base_etag" IS NOT NULL AND "entity_id" IS NULL AND "drive_id" IS NULL AND "parent_item_id" IS NULL AND "file_name" IS NULL AND "content_hash" IS NULL) OR ("kind" = 'create' AND "entity_id" IS NOT NULL AND "drive_id" IS NOT NULL AND "parent_item_id" IS NOT NULL AND "file_name" IS NOT NULL AND "content_hash" IS NOT NULL AND "link_id" IS NULL AND "base_etag" IS NULL) OR ("kind" NOT IN ('update', 'create'))) NOT VALID;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - replaced in this transaction by a check that admits every existing error code and adds name_taken. A failed migration rolls back both statements.
ALTER TABLE "sharepoint_push_attempts" DROP CONSTRAINT "sharepoint_push_attempts_error_code_check";--> statement-breakpoint
ALTER TABLE "sharepoint_push_attempts" ADD CONSTRAINT "sharepoint_push_attempts_error_code_check" CHECK ("error_code" IN ('remote_changed', 'remote_locked', 'remote_unavailable', 'access_denied', 'quota_exceeded', 'reconnect_required', 'throttled', 'upstream', 'name_taken')) NOT VALID;
