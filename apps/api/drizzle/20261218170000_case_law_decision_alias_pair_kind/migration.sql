SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Which kind of pair an alias joins. Every alias recorded so far folds a
-- collection part into its host; the default records that for them, and is
-- dropped at once so that every later alias states its own kind.
ALTER TABLE case_law_decision_aliases
 ADD COLUMN pair_kind text NOT NULL DEFAULT 'collection-part'
 CONSTRAINT case_law_decision_aliases_pair_kind_check CHECK (pair_kind IN ('republished', 'collection-part'));--> statement-breakpoint
-- An alias writer that names no kind is refused by design: none may record one.
-- squawk-ignore ban-drop-default
ALTER TABLE case_law_decision_aliases ALTER COLUMN pair_kind DROP DEFAULT;
