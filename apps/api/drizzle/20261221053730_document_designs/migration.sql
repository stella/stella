SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "organization_settings" ADD COLUMN "saved_designs" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
CREATE TABLE "organization_letterheads" (
  "organization_id" varchar(128) NOT NULL,
  "id" uuid NOT NULL,
  "name" varchar(80) NOT NULL,
  "docx" bytea NOT NULL,
  CONSTRAINT "organization_letterheads_organization_id_id_pk" PRIMARY KEY ("organization_id", "id"),
  CONSTRAINT "organization_letterheads_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE cascade
);--> statement-breakpoint
CREATE UNIQUE INDEX "organization_letterheads_name_idx" ON "organization_letterheads" ("organization_id", lower("name"));--> statement-breakpoint
ALTER TABLE "organization_letterheads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_letterheads" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "organization_letterheads" TO stella;--> statement-breakpoint
CREATE POLICY "organization_select" ON "organization_letterheads" AS PERMISSIVE FOR SELECT TO "stella" USING (organization_id = (SELECT current_setting('app.organization_id', true)));--> statement-breakpoint
CREATE POLICY "organization_insert" ON "organization_letterheads" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (organization_id = (SELECT current_setting('app.organization_id', true)));--> statement-breakpoint
CREATE POLICY "organization_update" ON "organization_letterheads" AS PERMISSIVE FOR UPDATE TO "stella" USING (organization_id = (SELECT current_setting('app.organization_id', true)));--> statement-breakpoint
CREATE POLICY "organization_delete" ON "organization_letterheads" AS PERMISSIVE FOR DELETE TO "stella" USING (organization_id = (SELECT current_setting('app.organization_id', true)));--> statement-breakpoint
