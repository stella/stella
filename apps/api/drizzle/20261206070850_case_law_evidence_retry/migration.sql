SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Unclassified legacy observations are visible for review without admission.
ALTER TABLE "case_law_ingestion_failure_evidence"
  ADD COLUMN "retry_class" text DEFAULT 'unclassified' NOT NULL,
  ADD COLUMN "retry_state" text DEFAULT 'pending' NOT NULL,
  ADD COLUMN "retry_attempts" integer DEFAULT 0 NOT NULL,
  ADD COLUMN "retry_readmissions" integer DEFAULT 0 NOT NULL,
  ADD COLUMN "retry_at" timestamptz,
  ADD COLUMN "retry_rule_version" integer,
  ADD COLUMN "retry_claim_order" bigint,
  ADD COLUMN "retry_hold_reason" text,
  ADD CONSTRAINT "case_law_failure_evidence_retry_values_check" CHECK (
    "retry_class" IN ('unclassified', 'transient', 'internal', 'permanent')
    AND "retry_state" IN ('pending', 'reserved', 'waiting', 'held')
    AND "retry_hold_reason" IN ('exhausted', 'missing-input', 'unsupported-source', 'invalid-evidence', 'permanent-refusal', 'superseded')
    AND "retry_attempts" >= 0 AND "retry_readmissions" >= 0
    AND ("retry_state" = 'reserved') = ("retry_claim_order" IS NOT NULL)
    AND ("retry_state" = 'held') = ("retry_hold_reason" IS NOT NULL)
  ) NOT VALID;--> statement-breakpoint

CREATE TABLE "case_law_replay_evidence_daily_rows" (
  "source_id" uuid NOT NULL,
  "budget_day" date NOT NULL,
  "claim_id" varchar(64) NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "case_law_replay_evidence_daily_rows_pkey"
    PRIMARY KEY ("source_id", "budget_day", "claim_id"),
  CONSTRAINT "case_law_replay_evidence_daily_rows_source_fk"
    FOREIGN KEY ("source_id") REFERENCES "public"."case_law_sources"("id") ON DELETE RESTRICT
);--> statement-breakpoint
ALTER TABLE "case_law_replay_evidence_daily_rows" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_replay_evidence_daily_rows" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_replay_evidence_daily_rows_owner_access" ON "case_law_replay_evidence_daily_rows"
  AS PERMISSIVE FOR ALL TO public
  USING ((SELECT current_user = pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_replay_evidence_daily_rows'::regclass))
  WITH CHECK ((SELECT current_user = pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_replay_evidence_daily_rows'::regclass));--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_replay_evidence_daily_rows" FROM stella;

-- The evidence due index is built concurrently by its online entry.
