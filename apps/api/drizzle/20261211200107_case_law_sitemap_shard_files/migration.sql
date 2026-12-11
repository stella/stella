SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- Public case-law sitemap files rendered ahead of their request, one per
-- listed shard, each with the shard state it was rendered for. A new, empty
-- table with no foreign key; nothing in an existing table changes.
CREATE TABLE "case_law_sitemap_shard_files" (
  "country" varchar(3) NOT NULL,
  "year" varchar(7) NOT NULL,
  "month" varchar(2) NOT NULL,
  "bucket" varchar(4) NOT NULL,
  "total" integer NOT NULL,
  "last_modified_at" timestamptz NOT NULL,
  "range_start_date" date,
  "range_start_id" uuid,
  "range_end_date" date,
  "range_end_id" uuid,
  "body_format" varchar(32) NOT NULL,
  "body" bytea NOT NULL,
  "rendered_at" timestamptz NOT NULL,
  CONSTRAINT "case_law_sitemap_shard_files_pkey" PRIMARY KEY ("country", "year", "month", "bucket"),
  CONSTRAINT "case_law_sitemap_shard_files_total_positive" CHECK ("total" > 0)
);--> statement-breakpoint

ALTER TABLE "case_law_sitemap_shard_files" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_sitemap_shard_files" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Row security is forced, so the owner-run renderer is bound by policy too.
-- The owner role is named per deployment, so the policy cannot name it; table
-- privileges decide who reaches the rows.
-- stella-migration-safety: reviewed permissive-policy - privileges, not this policy, decide access: the owner holds them all, stella none (revoked below), the public-law reader SELECT on the listed columns and the ingestion role SELECT and DELETE for a removal
CREATE POLICY "case_law_sitemap_shard_file_owner_access" ON "case_law_sitemap_shard_files"
  AS PERMISSIVE FOR ALL TO public USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "public_law_reader_access" ON "case_law_sitemap_shard_files"
  AS PERMISSIVE FOR SELECT TO "stella_public_law_reader" USING (true);--> statement-breakpoint
-- A removal discards the files of the country it removes from, as it does the
-- shards they were rendered for.
CREATE POLICY "case_law_removal_ingestion_select" ON "case_law_sitemap_shard_files"
  FOR SELECT TO stella_ingestion USING (true);--> statement-breakpoint
CREATE POLICY "case_law_removal_ingestion_delete" ON "case_law_sitemap_shard_files"
  FOR DELETE TO stella_ingestion USING (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_sitemap_shard_files" FROM stella;--> statement-breakpoint
GRANT SELECT, DELETE ON TABLE "case_law_sitemap_shard_files" TO stella_ingestion;--> statement-breakpoint
-- The shard read serves a file only while it was rendered for the listed
-- shard's row as it is now: its range, count and last modification.
GRANT SELECT ("country", "year", "month", "bucket", "total", "last_modified_at", "range_start_date", "range_start_id", "range_end_date", "range_end_id", "body_format", "body")
  ON TABLE "case_law_sitemap_shard_files"
  TO "stella_public_law_reader";--> statement-breakpoint
-- Nor while the change log holds a row for the file's month, its country or
-- every country: a write no recount has followed yet. The month key is all
-- the read probes; which transaction logged a row stays with the refresh.
CREATE POLICY "public_law_reader_access" ON "case_law_sitemap_changes"
  AS PERMISSIVE FOR SELECT TO "stella_public_law_reader" USING (true);--> statement-breakpoint
GRANT SELECT ("country", "year", "month")
  ON TABLE "case_law_sitemap_changes"
  TO "stella_public_law_reader";
