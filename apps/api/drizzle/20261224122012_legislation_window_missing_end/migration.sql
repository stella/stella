SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- An `invalid-window` version may also have a start and no end its source can
-- state: `missing-end`. Every pair accepted before is accepted still, so no
-- stored row is read or changed; the online phase validates the new check.
-- stella-migration-safety: reviewed drop-constraint - replaced in this statement by a check that admits every existing pair and adds one. A failed statement keeps the former check.
ALTER TABLE "legislation_documents"
  DROP CONSTRAINT IF EXISTS "legislation_documents_window_disposition_basis_pairing",
  ADD CONSTRAINT "legislation_documents_window_disposition_basis_pairing"
  CHECK (
    (window_disposition = 'effective' AND window_disposition_basis IS NULL)
    OR (window_disposition = 'never-in-force' AND (window_disposition_basis IS NOT NULL AND window_disposition_basis IN ('publisher-flag','replaced-same-day')))
    OR (window_disposition = 'invalid-window' AND (window_disposition_basis IS NOT NULL AND window_disposition_basis IN ('zero-length-window','reversed','missing-start','missing-end')))
    OR (window_disposition = 'withdrawn' AND (window_disposition_basis IS NOT NULL AND window_disposition_basis IN ('publisher-unlisted','listed-not-stored','deferred-promulgated')))
  )
  NOT VALID;
