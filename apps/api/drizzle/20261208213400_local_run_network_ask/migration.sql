SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- Adds the `ask` network mode: listed hosts are reached without asking, any
-- other only once the member allows it. Both checks only widen what they
-- accept, so every stored row already satisfies them. Each is dropped by name
-- and re-added in one statement, so no running API task observes the column
-- unconstrained. organization_settings holds one row per organization, so
-- validating them here reads them within the timeouts above.
-- stella-migration-safety: reviewed drop-constraint - drops only this check constraint by name and re-adds it with `ask` added in the same statement; no row data is touched. Rollback is the previous check, which is safe once no row holds `ask`.
ALTER TABLE "organization_settings"
  DROP CONSTRAINT IF EXISTS "organization_settings_local_run_network_mode_check",
  -- squawk-ignore constraint-missing-not-valid
  ADD CONSTRAINT "organization_settings_local_run_network_mode_check"
  CHECK ("local_run_network_mode" IN ('open', 'closed', 'allowlist', 'ask'));--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - drops only this check constraint by name and re-adds it, allowing hosts with `ask`, in the same statement; no row data is touched. Rollback is the previous check, which is safe once no row holds `ask`.
ALTER TABLE "organization_settings"
  DROP CONSTRAINT IF EXISTS "organization_settings_local_run_network_domains_check",
  -- squawk-ignore constraint-missing-not-valid
  ADD CONSTRAINT "organization_settings_local_run_network_domains_check"
  CHECK (("local_run_network_mode" <> 'allowlist' OR cardinality("local_run_network_domains") > 0) AND ("local_run_network_mode" IN ('allowlist', 'ask') OR cardinality("local_run_network_domains") = 0) AND cardinality("local_run_network_domains") <= 200);
