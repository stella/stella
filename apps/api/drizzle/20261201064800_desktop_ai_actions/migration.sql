SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- Whether the organization's AI actions run on the acting member's connected
-- computer when it can take them. A constant default puts every existing
-- organization on 'preferred' and rewrites no rows; the previous release's
-- writes name no value and stay valid. The check is validated online after
-- deployment (desktop-ai-actions-constraint-validation.ts).
ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "desktop_ai_actions" text DEFAULT 'preferred' NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD CONSTRAINT "organization_settings_desktop_ai_actions_check" CHECK ("desktop_ai_actions" IN ('preferred', 'off')) NOT VALID;
