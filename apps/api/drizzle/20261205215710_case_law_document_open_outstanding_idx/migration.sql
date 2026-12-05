-- requires: 20261205215709_case_law_decision_text_withdrawal
SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint
-- The online phase builds the open outstanding-document indexes, whose
-- predicate also leaves withdrawn decisions out, CONCURRENTLY after the
-- bookkeeping transaction commits. It validates each replacement before
-- concurrently retiring the outstanding-document index it replaces.
SELECT 1;
--> statement-breakpoint
