SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '60s';
--> statement-breakpoint
CREATE TABLE "library_collections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" varchar(128) NOT NULL,
	"parent_id" uuid,
	"name" varchar(120) NOT NULL,
	"color" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "library_collections_not_self_parent_check" CHECK ("library_collections"."parent_id" IS NULL OR "library_collections"."parent_id" <> "library_collections"."id"),
	CONSTRAINT "library_collections_color_check" CHECK ("library_collections"."color" IS NULL OR "library_collections"."color" IN ('slate', 'blue', 'emerald', 'amber', 'rose', 'violet', 'teal', 'orange'))
);
--> statement-breakpoint
ALTER TABLE "library_collections" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE "library_collection_works" (
	"organization_id" varchar(128) NOT NULL,
	"collection_id" uuid NOT NULL,
	"work_id" uuid NOT NULL,
	"added_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "library_collection_works_pk" PRIMARY KEY("collection_id","work_id")
);
--> statement-breakpoint
ALTER TABLE "library_collection_works" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "library_collections" ADD CONSTRAINT "library_collections_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "library_collections" ADD CONSTRAINT "library_collections_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "library_collections_org_id_uidx" ON "library_collections" USING btree ("organization_id","id");
--> statement-breakpoint
CREATE INDEX "library_collections_org_parent_idx" ON "library_collections" USING btree ("organization_id","parent_id");
--> statement-breakpoint
ALTER TABLE "library_collections" ADD CONSTRAINT "library_collections_org_parent_fk" FOREIGN KEY ("organization_id","parent_id") REFERENCES "public"."library_collections"("organization_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "library_collection_works" ADD CONSTRAINT "library_collection_works_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "library_collection_works" ADD CONSTRAINT "library_collection_works_added_by_user_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "library_collection_works" ADD CONSTRAINT "library_collection_works_org_collection_fk" FOREIGN KEY ("organization_id","collection_id") REFERENCES "public"."library_collections"("organization_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "library_collection_works" ADD CONSTRAINT "library_collection_works_org_work_fk" FOREIGN KEY ("organization_id","work_id") REFERENCES "public"."library_works"("organization_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "library_collection_works_org_work_idx" ON "library_collection_works" USING btree ("organization_id","work_id");
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "library_collections" TO stella;
--> statement-breakpoint
CREATE POLICY "organization_select" ON "library_collections" AS PERMISSIVE FOR SELECT TO "stella" USING (organization_id = (SELECT current_setting('app.organization_id', true)));
--> statement-breakpoint
CREATE POLICY "organization_insert" ON "library_collections" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (organization_id = (SELECT current_setting('app.organization_id', true)));
--> statement-breakpoint
CREATE POLICY "organization_update" ON "library_collections" AS PERMISSIVE FOR UPDATE TO "stella" USING (organization_id = (SELECT current_setting('app.organization_id', true)));
--> statement-breakpoint
CREATE POLICY "organization_delete" ON "library_collections" AS PERMISSIVE FOR DELETE TO "stella" USING (organization_id = (SELECT current_setting('app.organization_id', true)));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "library_collection_works" TO stella;
--> statement-breakpoint
CREATE POLICY "organization_select" ON "library_collection_works" AS PERMISSIVE FOR SELECT TO "stella" USING (organization_id = (SELECT current_setting('app.organization_id', true)));
--> statement-breakpoint
CREATE POLICY "organization_insert" ON "library_collection_works" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (organization_id = (SELECT current_setting('app.organization_id', true)));
--> statement-breakpoint
CREATE POLICY "organization_update" ON "library_collection_works" AS PERMISSIVE FOR UPDATE TO "stella" USING (organization_id = (SELECT current_setting('app.organization_id', true)));
--> statement-breakpoint
CREATE POLICY "organization_delete" ON "library_collection_works" AS PERMISSIVE FOR DELETE TO "stella" USING (organization_id = (SELECT current_setting('app.organization_id', true)));
--> statement-breakpoint
CREATE TRIGGER "library_collections_parent_acyclic"
AFTER INSERT OR UPDATE OF "parent_id" ON "library_collections"
FOR EACH ROW EXECUTE FUNCTION "guard_tree_parent"('organization_id', 'advisory', '1279411020', 'library_collections_parent_acyclic');
