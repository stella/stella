-- requires: 20261003123000_case_law_decision_aliases
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A public read of a retired decision answers with its canonical copy, so the
-- public-law reader reads where an alias points. An alias holds two decision
-- ids; whether the canonical copy may be read is decided on its own row.
CREATE POLICY "public_law_reader_access" ON "case_law_decision_aliases"
  AS PERMISSIVE FOR SELECT TO stella_public_law_reader USING (true);--> statement-breakpoint
GRANT SELECT (retired_decision_id, canonical_decision_id)
  ON TABLE "case_law_decision_aliases" TO stella_public_law_reader;
