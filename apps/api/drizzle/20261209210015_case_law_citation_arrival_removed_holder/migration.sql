SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '10s';--> statement-breakpoint

-- An identifier a removed decision held still answers citations differently:
-- a key it shared with another decision may now have one holder. Its arrival
-- names no decision, since nothing holds it any more. Every existing row
-- names one, and every released writer still stores one.
-- squawk-ignore ban-drop-not-null
ALTER TABLE "case_law_citation_arrivals" ALTER COLUMN "decision_id" DROP NOT NULL;
