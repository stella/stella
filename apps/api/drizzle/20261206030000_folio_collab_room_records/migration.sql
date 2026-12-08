SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

ALTER TABLE "folio_collab_rooms" ADD COLUMN "authority_term" integer DEFAULT 0 NOT NULL;--> statement-breakpoint

CREATE TABLE "folio_collab_room_records" (
  "entity_feature_gate" text DEFAULT 'pending' NOT NULL,
  "room_id" uuid NOT NULL,
  "workspace_id" uuid NOT NULL,
  "seq" integer NOT NULL,
  "term" integer NOT NULL,
  "record" jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "folio_collab_room_records_pkey" PRIMARY KEY ("room_id", "seq"),
  CONSTRAINT "folio_collab_room_records_seq_check" CHECK ("seq" >= 0),
  CONSTRAINT "folio_collab_room_records_term_check" CHECK ("term" > 0),
  CONSTRAINT "folio_collab_room_records_room_workspace_fk"
    FOREIGN KEY ("room_id", "workspace_id") REFERENCES "folio_collab_rooms" ("id", "workspace_id") ON DELETE CASCADE
);--> statement-breakpoint
ALTER TABLE "folio_collab_room_records" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "folio_collab_room_records" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "folio_collab_room_records_owner" ON "folio_collab_room_records" AS PERMISSIVE FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.folio_collab_room_records'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.folio_collab_room_records'::regclass));--> statement-breakpoint
CREATE POLICY "workspace_select" ON "folio_collab_room_records" AS PERMISSIVE FOR SELECT TO "stella"
  USING (CASE
    WHEN workspace_id = ANY(COALESCE(
      NULLIF((SELECT pg_catalog.current_setting('app.workspace_ids', true)), '')::uuid[],
      ARRAY[]::uuid[]
    )) THEN true
    ELSE workspace_id IN (
      SELECT aw.authorized_workspace_id FROM public.stella_authorized_workspaces aw
    )
  END AND EXISTS (
    SELECT 1 FROM public.folio_collab_rooms AS room
    WHERE room.id = "folio_collab_room_records"."room_id"
      AND room.workspace_id = "folio_collab_room_records"."workspace_id"
  ));--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "folio_collab_room_records" FROM stella;--> statement-breakpoint
GRANT SELECT ON TABLE "folio_collab_room_records" TO stella;
