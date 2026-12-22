SET lock_timeout = '5s';
SET statement_timeout = '30s';
--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "check_citations_while_writing" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
GRANT SELECT (check_citations_while_writing) ON TABLE "user" TO stella;
