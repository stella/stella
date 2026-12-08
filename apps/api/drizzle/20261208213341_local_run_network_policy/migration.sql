SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- What the coding agents on members' computers may reach on the internet.
-- Constant defaults keep every existing organization where it was (no limit)
-- and rewrite no rows; nothing reads the columns until this release. The
-- checks are validated online after deployment
-- (local-run-network-policy-constraint-validation.ts).
ALTER TABLE "organization_settings" ADD COLUMN "local_run_network_mode" text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD COLUMN "local_run_network_domains" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD CONSTRAINT "organization_settings_local_run_network_mode_check" CHECK ("local_run_network_mode" IN ('open', 'closed', 'allowlist')) NOT VALID;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD CONSTRAINT "organization_settings_local_run_network_domains_check" CHECK (("local_run_network_mode" = 'allowlist') = (cardinality("local_run_network_domains") > 0) AND cardinality("local_run_network_domains") <= 200) NOT VALID;--> statement-breakpoint

-- A desktop now refuses a run whose network is limited when its harness
-- cannot keep the limit, which DESKTOP_RUNNER_STORED_REJECT_REASONS lists.
-- Dropped by name and re-added in one statement, so no running API task
-- observes the column unconstrained. It only widens the accepted set, so
-- every stored row already satisfies it; desktop_runner_runs holds few rows
-- (ended runs are pruned), so validating it here reads them within the
-- timeouts above.
-- stella-migration-safety: reviewed drop-constraint - drops only this check constraint by name and re-adds it with `network_policy_unsupported` added in the same statement; no row data is touched. Rollback is the same statement without it, which is safe once no row holds that value.
ALTER TABLE "desktop_runner_runs"
  DROP CONSTRAINT IF EXISTS "desktop_runner_runs_reject_reason_check",
  -- squawk-ignore constraint-missing-not-valid
  ADD CONSTRAINT "desktop_runner_runs_reject_reason_check"
  CHECK (("state" = 'rejected') = ("reject_reason" IS NOT NULL) AND ("reject_reason" IS NULL OR "reject_reason" IN ('harness_not_installed','harness_needs_login','harness_limited','harness_unsupported','harness_unavailable','harness_version_unavailable','model_unavailable','policy_unsupported','network_policy_unsupported','at_capacity','run_too_large','unknown_run','folder_busy','folder_unlinked','folder_offline','folder_moved','folder_protected','folder_unreadable')));
