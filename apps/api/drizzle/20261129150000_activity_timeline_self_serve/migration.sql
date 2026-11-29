SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint
-- A member can now turn the desktop activity timeline on under Beta Features,
-- so the enrolment feature check gains the feature. Dropped by name and re-added
-- in one statement, so no running API task observes the column unconstrained.
-- It only widens the accepted set, so every stored row already satisfies it;
-- feature_enrolments holds one row per member and enrolled feature, so
-- validating it here reads them within the timeouts above.
-- stella-migration-safety: reviewed drop-constraint - drops only this check constraint by name and re-adds it with activity-timeline added in the same statement; no row data is touched.
ALTER TABLE "feature_enrolments"
  DROP CONSTRAINT IF EXISTS "feature_enrolments_feature_id_check",
  -- squawk-ignore constraint-missing-not-valid
  ADD CONSTRAINT "feature_enrolments_feature_id_check"
  CHECK ("feature_id" IN ('time-billing', 'activity-timeline', 'local-agents'));
