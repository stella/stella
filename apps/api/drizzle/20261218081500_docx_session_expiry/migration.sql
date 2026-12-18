SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '10s';--> statement-breakpoint
ALTER TABLE desktop_edit_sessions ADD COLUMN on_expiry text NOT NULL DEFAULT 'expire';
