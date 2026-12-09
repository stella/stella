SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Official interest-rate series statutory calculations read (the ČNB repo
-- rate, the ECB main refinancing rate), filled by a scheduled refresh.
CREATE TABLE "reference_rate_series" (
  "id" text PRIMARY KEY NOT NULL,
  "source_url" text NOT NULL,
  "last_checked_at" timestamp with time zone,
  "last_success_at" timestamp with time zone,
  "last_failure_at" timestamp with time zone,
  "last_failure_code" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "reference_rate_series_failure_code_allowed" CHECK (
    "last_failure_code" IS NULL OR "last_failure_code" IN (
      'fetch-failed', 'parse-failed', 'history-diverged', 'unexpected-error'
    )
  ),
  CONSTRAINT "reference_rate_series_failure_pair" CHECK (
    ("last_failure_at" IS NULL) = ("last_failure_code" IS NULL)
  )
);--> statement-breakpoint
CREATE TABLE "reference_rate_changes" (
  "series_id" text NOT NULL REFERENCES "reference_rate_series"("id") ON DELETE restrict,
  "effective_from" date NOT NULL,
  "rate_percent" numeric(9, 4) NOT NULL,
  "fetched_at" timestamp with time zone NOT NULL,
  CONSTRAINT "reference_rate_changes_pkey" PRIMARY KEY("series_id", "effective_from"),
  CONSTRAINT "reference_rate_changes_rate_range" CHECK (
    "rate_percent" > -100 AND "rate_percent" < 100
  )
);--> statement-breakpoint
ALTER TABLE "reference_rate_series" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "reference_rate_changes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "reference_rate_series" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "reference_rate_changes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY "case_law_global_access" ON "reference_rate_series"
  AS PERMISSIVE FOR SELECT TO "stella" USING (true);--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "reference_rate_series"
  AS PERMISSIVE FOR ALL TO "stella_ingestion" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "case_law_global_access" ON "reference_rate_changes"
  AS PERMISSIVE FOR SELECT TO "stella" USING (true);--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "reference_rate_changes"
  AS PERMISSIVE FOR ALL TO "stella_ingestion" USING (true) WITH CHECK (true);--> statement-breakpoint

GRANT SELECT ON "reference_rate_series", "reference_rate_changes"
  TO "stella";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "reference_rate_series", "reference_rate_changes"
  TO "stella_ingestion";
