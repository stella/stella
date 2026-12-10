SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- Each library item's uses whatever their age, and when it was last used,
-- beside its ninety-day counts. The recount adds each recorded use once and
-- marks it counted; nothing takes one away. Constant defaults: no row is
-- rewritten. The online carry (library_usage_all_time_carry) moves each
-- template's former lifetime counter into its row.
ALTER TABLE "library_usage_items" ADD COLUMN "all_time_uses" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "library_usage_items" ADD COLUMN "last_used_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "library_usage_events" ADD COLUMN "all_time_counted" boolean DEFAULT false NOT NULL;
