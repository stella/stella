SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- How each kind of notification reaches a person: only what they changed from the defaults.
ALTER TABLE "user" ADD COLUMN "notification_overrides" text;--> statement-breakpoint
GRANT SELECT (notification_overrides) ON TABLE "user" TO stella;--> statement-breakpoint
-- Whether a notification shows in its recipient's inbox: false for a kind they turned off in the app.
ALTER TABLE "notifications" ADD COLUMN "in_inbox" boolean DEFAULT true NOT NULL;
