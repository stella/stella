-- A deleted account with content a legal hold in one organization retains. A
-- new table: nothing existing reads or writes it. The account's deletion
-- writes the row, legalHolds.finishAccountDeletions deletes the content once
-- no hold retains it, then the row. The sweeps ask for lately released holds
-- through legal_holds_released_org_idx, and for one person's rows through an
-- index by person on each table that lacked one. Their online migration entries
-- in src/db/online-migration-entries/ build all of these concurrently after
-- deploy.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "account_deletion_remainders" (
  "user_id" text NOT NULL,
  "organization_id" varchar(128) NOT NULL,
  "deleted_at" timestamptz DEFAULT now() NOT NULL,
  "checked_at" timestamptz DEFAULT now() NOT NULL,
  "failure_reason" text,
  CONSTRAINT "account_deletion_remainders_pkey" PRIMARY KEY("user_id","organization_id")
);--> statement-breakpoint
ALTER TABLE "account_deletion_remainders" ADD CONSTRAINT "account_deletion_remainders_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "account_deletion_remainders" ADD CONSTRAINT "account_deletion_remainders_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE INDEX "account_deletion_remainders_organization_idx" ON "account_deletion_remainders" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "account_deletion_remainders_checked_at_idx" ON "account_deletion_remainders" USING btree ("checked_at","user_id","organization_id");--> statement-breakpoint
CREATE INDEX "account_deletion_remainders_failing_idx" ON "account_deletion_remainders" USING btree ("organization_id","user_id") WHERE "failure_reason" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "account_deletion_remainders" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "account_deletion_remainders" FROM stella;
