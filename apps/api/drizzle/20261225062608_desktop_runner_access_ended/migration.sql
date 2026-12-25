SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint
-- A run on the member's computer now ends when its access does, and records
-- why. The lost reason check gains the three reasons; it is replaced by a
-- wider NOT VALID check and validated online.
-- stella-migration-safety: reviewed drop-constraint - the lost reason check is immediately replaced by a wider NOT VALID check that also accepts the three access reasons; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "desktop_runner_runs" DROP CONSTRAINT IF EXISTS "desktop_runner_runs_lost_reason_check";--> statement-breakpoint
ALTER TABLE "desktop_runner_runs" ADD CONSTRAINT "desktop_runner_runs_lost_reason_check"
  CHECK (("lost_reason" IS NULL OR "state" = 'lost') AND ("lost_reason" IS NULL OR "lost_reason" IN ('not_reached','computer_relinked','turned_off_by_member','access_removed','computer_unlinked'))) NOT VALID;
