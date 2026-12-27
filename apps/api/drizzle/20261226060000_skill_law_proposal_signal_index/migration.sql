SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- No SQL change here. The index that keeps one proposal per law signal,
-- `agent_skill_proposals_law_signal_uidx`, is declared in
-- src/db/schema/skills.ts and built concurrently after deploy by its online
-- migration entry,
-- src/db/online-migration-entries/indexes-agent-skill-proposals-law-signal-uidx.ts.
-- This migration records the schema change and introduces that entry.
