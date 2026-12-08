SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A library item records the person who last changed it beside when. The
-- column is nullable and starts empty: the online repairs in
-- `db/library-last-editor-backfill.ts` fill it where history names an editor.
-- Each reference follows its table's `created_by` (or owner) on user deletion,
-- and arrives NOT VALID; its own online entry validates it.
ALTER TABLE "templates" ADD COLUMN "updated_by" text;--> statement-breakpoint
ALTER TABLE "templates" ADD CONSTRAINT "templates_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "clauses" ADD COLUMN "updated_by" text;--> statement-breakpoint
ALTER TABLE "clauses" ADD CONSTRAINT "clauses_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "style_sets" ADD COLUMN "updated_by" text;--> statement-breakpoint
ALTER TABLE "style_sets" ADD CONSTRAINT "style_sets_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "agent_skills" ADD COLUMN "updated_by" text;--> statement-breakpoint
ALTER TABLE "agent_skills" ADD CONSTRAINT "agent_skills_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "playbook_definitions" ADD COLUMN "updated_by" text;--> statement-breakpoint
ALTER TABLE "playbook_definitions" ADD CONSTRAINT "playbook_definitions_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action NOT VALID;
