SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The document requests a source's whole-source slice reserved on one UTC
-- day, against the daily ceiling its adapter declares. Written together by
-- the reconciliation walk's reservation alone; null on every other slice.
-- Nullable with no default, so adding them rewrites no stored row.
ALTER TABLE "case_law_coverage_slices" ADD COLUMN "document_request_day" date;--> statement-breakpoint
ALTER TABLE "case_law_coverage_slices" ADD COLUMN "document_requests" integer;
