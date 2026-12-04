-- requires: 20261204100000_case_law_withdrawal_holds
SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint
-- The online phase builds the withdrawn-decision index CONCURRENTLY after the
-- bookkeeping transaction commits; the per-source count of withdrawn
-- decisions reads it.
SELECT 1;
--> statement-breakpoint
