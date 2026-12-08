SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- No SQL change here: the redistribution mirror's index on held-decision
-- attachments that still declare identifiers
-- (case_law_held_decision_attachments_declaring_idx) is built concurrently
-- after deploy by its online migration entry. This migration records the
-- schema change so the migration coverage guard sees it.
