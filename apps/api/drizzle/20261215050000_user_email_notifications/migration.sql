SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- Whether notifications also reach a person by email; on until they turn it off.
ALTER TABLE "user" ADD COLUMN "email_notifications" boolean DEFAULT true NOT NULL;--> statement-breakpoint
GRANT SELECT (email_notifications) ON TABLE "user" TO stella;
