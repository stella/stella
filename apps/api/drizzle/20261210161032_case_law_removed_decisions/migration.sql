-- requires: 20261209044827_case_law_decision_text_withdrawal
SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- Each decision row the removal owner deleted: the id and when, nothing the
-- publisher supplied. The removal writes it in the transaction that deletes
-- the row, so every copy that names the decision stays withdrawn.
CREATE TABLE "case_law_removed_decisions" (
  "decision_id" uuid PRIMARY KEY,
  "removed_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
-- Not forced: the withdrawal status view reads it as the table's owner.
ALTER TABLE "case_law_removed_decisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_removed_decisions"
  AS PERMISSIVE FOR ALL TO "stella_ingestion" USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_removed_decisions" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_removed_decisions" FROM stella;--> statement-breakpoint
GRANT INSERT ON TABLE "case_law_removed_decisions" TO "stella_ingestion";--> statement-breakpoint

-- Every copy kept outside the decision is masked through this view. A
-- removed decision stays withdrawn there, even if a row with its id is
-- written again; a withdrawn row of its own lists it instead, so each id
-- appears once. An id no decision ever had is not listed. The columns and
-- their grants are unchanged.
CREATE OR REPLACE VIEW "case_law_withdrawal_status" AS
SELECT id AS decision_id, 'withdrawn'::text AS status,
  coalesce(redacted_at, text_withdrawn_at) AS withdrawn_at
FROM "case_law_decisions"
WHERE redacted_at IS NOT NULL OR text_withdrawn_at IS NOT NULL
UNION ALL
SELECT removed.decision_id, 'withdrawn'::text AS status,
  removed.removed_at AS withdrawn_at
FROM "case_law_removed_decisions" removed
WHERE NOT EXISTS (
  SELECT 1 FROM "case_law_decisions" decision
  WHERE decision.id = removed.decision_id
    AND (decision.redacted_at IS NOT NULL OR decision.text_withdrawn_at IS NOT NULL)
);
