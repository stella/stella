SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "legislation_documents" ADD COLUMN "claim_cutoff" date;--> statement-breakpoint
GRANT SELECT (claim_cutoff) ON TABLE "legislation_documents" TO stella_public_law_reader;
