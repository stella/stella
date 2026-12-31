SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "clauses" ADD COLUMN "body_updated_by" text, ADD COLUMN "body_updated_at" timestamptz;--> statement-breakpoint
ALTER TABLE "clause_versions" ADD COLUMN "kind" text, ADD COLUMN "body_updated_by" text, ADD COLUMN "body_updated_at" timestamptz;--> statement-breakpoint
ALTER TABLE "clauses" ADD CONSTRAINT "clauses_body_updated_by_user_id_fk" FOREIGN KEY ("body_updated_by") REFERENCES "user"("id") ON DELETE SET NULL NOT VALID;--> statement-breakpoint
ALTER TABLE "clause_versions" ADD CONSTRAINT "clause_versions_body_updated_by_user_id_fk" FOREIGN KEY ("body_updated_by") REFERENCES "user"("id") ON DELETE SET NULL NOT VALID;
