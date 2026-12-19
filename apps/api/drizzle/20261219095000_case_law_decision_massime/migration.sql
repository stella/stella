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
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "case_law_decision_massime" TO "stella_ingestion";--> statement-breakpoint
CREATE POLICY "public_law_reader_access" ON "case_law_decision_massime"
  FOR SELECT TO "stella_public_law_reader" USING (EXISTS (
    SELECT 1 FROM case_law_published_decisions AS d
    JOIN case_law_sources AS s ON s.id = d.source_id
    WHERE d.id = case_law_decision_massime.decision_id AND d.text_withdrawn_at IS NULL
      AND s.enabled AND (s.descriptor IS NULL OR s.descriptor->>'allowsRedistribution' = 'true')
  ));--> statement-breakpoint
GRANT SELECT (decision_id, massima_id, payload) ON "case_law_decision_massime" TO "stella_public_law_reader";
