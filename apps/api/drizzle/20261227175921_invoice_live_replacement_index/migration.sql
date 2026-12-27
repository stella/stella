SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Record the release that lets a corrected invoice be corrected again once its
-- replacement was voided: only a replacement that is not void is unique per
-- original. The online runner builds invoices_live_replacement_uidx with
-- CREATE UNIQUE INDEX CONCURRENTLY (indexes-invoices-live-replacement-uidx),
-- then drops invoices_corrects_invoice_idx with DROP INDEX CONCURRENTLY once
-- the new index is valid (replacements-invoices-corrects-invoice-idx). This
-- migration changes nothing itself, but stays: a deployment tells by it that the
-- database is on this release.
SELECT 1;
