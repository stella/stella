-- requires: 20261205215710_case_law_document_open_outstanding_idx
SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint
-- Who holds a withdrawn decision's text back: one row per owner and decision,
-- written by the owner in the transaction that marks the decision. A new,
-- empty table; nothing in an existing table changes.
CREATE TABLE "case_law_withdrawal_holds" (
  "id" uuid PRIMARY KEY,
  "decision_id" uuid NOT NULL CONSTRAINT "case_law_withdrawal_holds_decision_fk" REFERENCES "case_law_decisions"("id") ON DELETE CASCADE,
  "source_id" uuid NOT NULL CONSTRAINT "case_law_withdrawal_holds_source_fk" REFERENCES "case_law_sources"("id") ON DELETE CASCADE,
  "since" timestamptz NOT NULL,
  "owner_kind" varchar(32) NOT NULL,
  "owner_decision_id" uuid NOT NULL CONSTRAINT "case_law_withdrawal_holds_owner_fk" REFERENCES "case_law_decisions"("id") ON DELETE CASCADE,
  "state" varchar(32) NOT NULL,
  "cannot_rebuild_reason" varchar(32),
  "attempts" integer NOT NULL DEFAULT 0,
  "next_attempt_at" timestamptz NOT NULL,
  "last_error" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "case_law_withdrawal_holds_owner_values" CHECK ("owner_kind" IN ('erasure', 'absorption')),
  CONSTRAINT "case_law_withdrawal_holds_state_values" CHECK ("state" IN ('pending', 'absorbed', 'cannot-rebuild')),
  CONSTRAINT "case_law_withdrawal_holds_reason_values" CHECK ("cannot_rebuild_reason" IS NULL OR "cannot_rebuild_reason" IN ('no-stored-payload', 'no-rebuilding-adapter', 'stored-payload-rejected')),
  CONSTRAINT "case_law_withdrawal_holds_reason_state" CHECK (("state" = 'cannot-rebuild') = ("cannot_rebuild_reason" IS NOT NULL)),
  CONSTRAINT "case_law_withdrawal_holds_attempts_nonnegative" CHECK ("attempts" >= 0)
);--> statement-breakpoint
CREATE UNIQUE INDEX "case_law_withdrawal_holds_owner_decision_idx" ON "case_law_withdrawal_holds" ("decision_id", "owner_kind", "owner_decision_id");--> statement-breakpoint
CREATE INDEX "case_law_withdrawal_holds_owner_idx" ON "case_law_withdrawal_holds" ("owner_kind", "owner_decision_id");--> statement-breakpoint
CREATE INDEX "case_law_withdrawal_holds_due_idx" ON "case_law_withdrawal_holds" ("source_id", "owner_kind", "state", "next_attempt_at", "id");--> statement-breakpoint
ALTER TABLE "case_law_withdrawal_holds" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_withdrawal_holds" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_global_access" ON "case_law_withdrawal_holds" FOR SELECT TO stella USING (true);--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_withdrawal_holds" FOR ALL TO stella_ingestion USING (true) WITH CHECK (true);--> statement-breakpoint
GRANT SELECT ON TABLE "case_law_withdrawal_holds" TO stella;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "case_law_withdrawal_holds" TO stella_ingestion;
