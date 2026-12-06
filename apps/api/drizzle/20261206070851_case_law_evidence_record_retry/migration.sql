SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

ALTER TABLE "case_law_ingestion_failure_evidence"
  ADD COLUMN "legacy_refusal_checked_at" timestamptz;--> statement-breakpoint

CREATE TABLE "case_law_failure_evidence_retry_records" (
  "source_id" uuid NOT NULL,
  "record_key" varchar(64) NOT NULL,
  "observation_order" bigint NOT NULL,
  "payload_hash" varchar(64),
  "total_attempts" integer DEFAULT 0 NOT NULL,
  "payload_resets" integer DEFAULT 0 NOT NULL,
  "hold_reason" text,
  CONSTRAINT "case_law_failure_evidence_retry_records_pkey" PRIMARY KEY ("source_id", "record_key"),
  CONSTRAINT "case_law_failure_evidence_retry_records_source_fk"
    FOREIGN KEY ("source_id") REFERENCES "public"."case_law_sources"("id") ON DELETE CASCADE,
  CONSTRAINT "case_law_failure_evidence_retry_records_values_check" CHECK (
    "total_attempts" >= 0 AND "payload_resets" BETWEEN 0 AND 1
    AND ("hold_reason" IS NULL OR "hold_reason" IN ('exhausted', 'withdrawn'))
    AND ("payload_hash" IS NULL) = ("hold_reason" IS NOT DISTINCT FROM 'withdrawn')
  )
);--> statement-breakpoint
ALTER TABLE "case_law_failure_evidence_retry_records" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_failure_evidence_retry_records" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_failure_evidence_retry_records"
  AS PERMISSIVE FOR ALL TO stella_ingestion USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_failure_evidence_retry_records" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_failure_evidence_retry_records" FROM stella;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "case_law_failure_evidence_retry_records" TO stella_ingestion;
