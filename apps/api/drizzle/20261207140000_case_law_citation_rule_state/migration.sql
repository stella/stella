SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- citations_resolution_rule_requires_resolved is installed by the online
-- phase (case-law-citation-rule-state) after the stored rows are cleared,
-- then validated; no table-wide statement runs here.
