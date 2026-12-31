-- requires: 20261209044312_organization_two_factor_policy
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "oauth_consent" ADD COLUMN "independent_at" timestamptz;
