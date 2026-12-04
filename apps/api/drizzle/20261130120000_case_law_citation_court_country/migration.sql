SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The country a citing sentence marks the cited court as belonging to
-- ("Najvyššieho súdu Českej republiky"). Czech and Slovak courts share docket
-- shapes, so this marker decides which corpus one citation resolves against.
-- Nullable with no default, so adding it rewrites no stored row;
-- ingestion writes it with every citation row it writes from now on.
ALTER TABLE "case_law_citations"
  ADD COLUMN "cited_court_country" varchar(3);--> statement-breakpoint

-- NOT VALID, with no VALIDATE to follow: every stored row has NULL here, a
-- CHECK is satisfied by NULL, and this table is registered high-volume, so a
-- validating scan is exactly what must not run here. The constraint applies to
-- every later INSERT and UPDATE, which is every row that can carry a value.
ALTER TABLE "case_law_citations"
  ADD CONSTRAINT "citations_cited_court_country_values"
  CHECK ("cited_court_country" IN ('CZE', 'SVK', 'CSK')) NOT VALID;
