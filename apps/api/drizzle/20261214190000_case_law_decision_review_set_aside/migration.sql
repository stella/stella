SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A review outcome may say that a ruling was set aside without telling
-- whether entirely. No existing row has that outcome, so the widened check
-- holds for every row; its online entry validates it.
-- stella-migration-safety: reviewed drop-constraint - replaced in this transaction by a check that admits every existing outcome and adds one. A failed migration rolls back both statements.
ALTER TABLE "case_law_decision_reviews" DROP CONSTRAINT "case_law_decision_reviews_outcome_values";--> statement-breakpoint
ALTER TABLE "case_law_decision_reviews" ADD CONSTRAINT "case_law_decision_reviews_outcome_values" CHECK ("outcome" IN ('upheld', 'overturned', 'partly', 'set_aside_in_whole_or_part', 'unknown', 'pending')) NOT VALID;
