SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '10s';--> statement-breakpoint

-- When the member asked to stop what each run left running in the background
-- on the computer, by run id, and what the desktop said it can do in its
-- latest `hello`. A desktop that did not say takes no such stop. Constant
-- defaults add both columns in the catalog without rewriting a row.
ALTER TABLE "desktop_runners" ADD COLUMN IF NOT EXISTS "background_stops" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "desktop_runners" ADD COLUMN IF NOT EXISTS "capabilities" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
