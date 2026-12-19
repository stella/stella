SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

CREATE TABLE "case_law_decision_massime" (
  "decision_id" uuid NOT NULL,
  "massima_id" text NOT NULL,
  "payload" jsonb NOT NULL,
  CONSTRAINT "case_law_decision_massime_pk" PRIMARY KEY ("decision_id", "massima_id"),
  CONSTRAINT "case_law_decision_massime_decision_fk"
    FOREIGN KEY ("decision_id") REFERENCES "case_law_decisions" ("id") ON DELETE CASCADE
);--> statement-breakpoint

ALTER TABLE "case_law_decision_massime" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_decision_massime" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_decision_massime"
  AS PERMISSIVE FOR ALL TO "stella_ingestion" USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_decision_massime" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_decision_massime" FROM stella;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "case_law_decision_massime" TO "stella_ingestion";
