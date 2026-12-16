SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- NULL says that the citation sweep has not counted the decision yet, which
-- zero does not: a counted decision nobody cites holds zero. Both statements
-- change the catalog only. A count stored before this stays until the next
-- pass reaches its decision, and every reader takes the column through
-- `stored-citation-count.ts`, which names the uncounted case.
-- squawk-ignore ban-drop-not-null
ALTER TABLE "case_law_decisions" ALTER COLUMN "citation_count" DROP NOT NULL;--> statement-breakpoint
-- squawk-ignore ban-drop-default -- an old release inserting during the rollout gets NULL, which readers treat as uncounted
ALTER TABLE "case_law_decisions" ALTER COLUMN "citation_count" DROP DEFAULT;
