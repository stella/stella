SET lock_timeout = '5s';
SET statement_timeout = '30s';
--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "memory_in_answers" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
GRANT SELECT (memory_in_answers) ON TABLE "user" TO stella;
