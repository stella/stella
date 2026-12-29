SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

CREATE TABLE "organization_tool_credentials" (
  "organization_id" varchar(128) NOT NULL REFERENCES "organization"("id") ON DELETE CASCADE,
  "supplier" text NOT NULL,
  "ciphertext" bytea NOT NULL,
  "iv" bytea NOT NULL,
  "region" text,
  "updated_by" text REFERENCES "user"("id") ON DELETE SET NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  PRIMARY KEY ("organization_id", "supplier"),
  CONSTRAINT "organization_tool_credentials_region_check" CHECK ("supplier" = 'exa' AND "region" IS NOT NULL AND "region" IN ('eu','standard'))
);--> statement-breakpoint
CREATE INDEX "organization_tool_credentials_actor_idx" ON "organization_tool_credentials" ("updated_by");--> statement-breakpoint
ALTER TABLE "organization_tool_credentials" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "organization_tool_credentials" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT ON TABLE "organization_tool_credentials" TO "stella";--> statement-breakpoint
CREATE POLICY "organization_select" ON "organization_tool_credentials" FOR SELECT TO "stella" USING (organization_id = (SELECT current_setting('app.organization_id', true)));
--> statement-breakpoint

ALTER TABLE "organization_settings"
  ADD COLUMN "translate_service" text,
  ADD COLUMN "search_service" text,
  ADD COLUMN "read_service" text;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD CONSTRAINT "organization_settings_tool_services_check"
  CHECK ("translate_service" IN ('deepl') AND
    "search_service" IN ('tavily','exa') AND
    "read_service" IN ('native','jina','exa')) NOT VALID;
