SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Which kind of pair an alias joins. An alias recorded before keeps a null
-- kind, which no reverse takes.
ALTER TABLE case_law_decision_aliases
 ADD COLUMN pair_kind text,
 ADD CONSTRAINT case_law_decision_aliases_pair_kind_check CHECK (pair_kind IN ('republished', 'collection-part')) NOT VALID;
