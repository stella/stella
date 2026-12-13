SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '10s';--> statement-breakpoint

-- case_law_citations_reopenable_match_key_page_idx builds online.
-- Holder ids survive removal. They are positions, not references.
CREATE TABLE "case_law_citation_key_reopens" (
  "id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  "match_key" varchar(128) NOT NULL,
  "jurisdiction" varchar(3) NOT NULL,
  "decision_date" date,
  "earliest_known_date" date,
  "sole_holder_id" uuid,
  "phase" text DEFAULT 'queued' NOT NULL,
  "activated_at" timestamptz,
  "holder_country" varchar(3),
  "holder_date" date,
  "holder_id" uuid,
  "cursor_citation_id" uuid,
  "claim_version" integer DEFAULT 0 NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "last_failure" text,
  "next_attempt_at" timestamptz DEFAULT now() NOT NULL,
  "last_stepped_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "case_law_citation_key_reopens_phase" CHECK (
    CASE "phase"
      WHEN 'queued' THEN "activated_at" IS NULL AND "holder_id" IS NULL AND "holder_country" IS NULL
        AND "holder_date" IS NULL AND "cursor_citation_id" IS NULL
      WHEN 'contest' THEN "activated_at" IS NOT NULL AND "holder_id" IS NOT NULL AND "holder_country" IS NOT NULL
      WHEN 'revive' THEN "activated_at" IS NOT NULL AND "holder_id" IS NULL AND "holder_country" IS NULL
        AND "holder_date" IS NULL AND "cursor_citation_id" IS NOT NULL
      ELSE false
    END
  ),
  CONSTRAINT "case_law_citation_key_reopens_failure_values" CHECK (
    "last_failure" IS NULL OR "last_failure" IN ('statement-timeout', 'unexpected')
  ),
  CONSTRAINT "case_law_citation_key_reopens_attempts_nonnegative" CHECK ("attempts" >= 0)
);--> statement-breakpoint
CREATE UNIQUE INDEX "case_law_citation_key_reopens_queued_uidx" ON "case_law_citation_key_reopens" ("match_key", "jurisdiction") WHERE "phase" = 'queued';--> statement-breakpoint
CREATE UNIQUE INDEX "case_law_citation_key_reopens_active_uidx" ON "case_law_citation_key_reopens" ("match_key", "jurisdiction") WHERE "phase" <> 'queued';--> statement-breakpoint
CREATE INDEX "case_law_citation_key_reopens_due_idx" ON "case_law_citation_key_reopens" ("next_attempt_at", "id");--> statement-breakpoint
CREATE INDEX "case_law_citation_key_reopens_age_idx" ON "case_law_citation_key_reopens" ("created_at");--> statement-breakpoint
CREATE INDEX "case_law_citation_key_reopens_failed_idx" ON "case_law_citation_key_reopens" ("id") WHERE "last_failure" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "case_law_citation_key_reopens" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_citation_key_reopens" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_citation_key_reopens"
  AS PERMISSIVE FOR ALL TO stella_ingestion USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_citation_key_reopens" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_citation_key_reopens" FROM stella;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "case_law_citation_key_reopens" TO stella_ingestion;
