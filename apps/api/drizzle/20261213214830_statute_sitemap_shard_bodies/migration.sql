SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Each statute sitemap shard's answer, stored by the refresh that writes the
-- row. Null where no body is stored, as in every row written before the
-- refresh stores one: the shard is then read live. The table holds at most a
-- few hundred rows.
ALTER TABLE "statute_sitemap_shards"
  ADD COLUMN "body" text,
  ADD COLUMN "body_format" varchar(32),
  ADD COLUMN "rendered_at" timestamp with time zone;--> statement-breakpoint

GRANT SELECT ("body", "body_format", "rendered_at")
  ON TABLE "statute_sitemap_shards"
  TO "stella_public_law_reader";
