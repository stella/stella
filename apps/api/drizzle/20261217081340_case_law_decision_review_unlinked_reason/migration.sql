SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A remedy that is linked to no ruling states why. The column is new and null
-- in every row, so both checks hold for every row; the online entries
-- validate them.
ALTER TABLE "case_law_decision_reviews" ADD COLUMN "unlinked_reason" text;--> statement-breakpoint
ALTER TABLE "case_law_decision_reviews" ADD CONSTRAINT "case_law_decision_reviews_unlinked_reason_values" CHECK ("unlinked_reason" IN ('deciding_ruling_absent', 'deciding_ruling_withheld', 'deciding_ruling_unidentified', 'several_deciding_rulings')) NOT VALID;--> statement-breakpoint
ALTER TABLE "case_law_decision_reviews" ADD CONSTRAINT "case_law_decision_reviews_unlinked_reason_unlinked" CHECK ("unlinked_reason" IS NULL OR "reviewed_decision_id" IS NULL) NOT VALID;
