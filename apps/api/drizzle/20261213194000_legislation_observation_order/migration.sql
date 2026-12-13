SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "legislation_sources" ADD COLUMN "observation_order" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "legislation_documents" ADD COLUMN "source_observation_order" bigint DEFAULT 0 NOT NULL;
