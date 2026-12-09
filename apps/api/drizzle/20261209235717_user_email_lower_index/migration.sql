SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- No SQL change here. The account lookup by address, `user_email_lower_idx`
-- on lower(email), serves every `emailColumnMatches(user.email, ...)` read.
-- It is declared in src/db/auth-schema.ts and built concurrently after deploy
-- by its online migration entry in src/db/online-migration-entries/. This
-- migration records the schema change and introduces that entry.
