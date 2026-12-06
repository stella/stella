-- requires: 20260516000000_case_law_ingestion_role
SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

CREATE TABLE "case_law_isir_struck_off_proceedings" (
  "source_id" uuid NOT NULL,
  "file_mark" varchar(128) NOT NULL,
  "court_code" varchar(64) NOT NULL,
  "action_id" bigint NOT NULL,
  CONSTRAINT "case_law_isir_struck_off_source_fk"
    FOREIGN KEY ("source_id") REFERENCES "case_law_sources"("id") ON DELETE CASCADE,
  CONSTRAINT "case_law_isir_struck_off_proceedings_pk"
    PRIMARY KEY ("source_id", "file_mark", "court_code")
);--> statement-breakpoint
ALTER TABLE "case_law_isir_struck_off_proceedings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_isir_struck_off_proceedings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_isir_struck_off_proceedings"
  AS PERMISSIVE FOR ALL TO "stella_ingestion" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "case_law_isir_struck_off_owner_read" ON "case_law_isir_struck_off_proceedings"
  FOR SELECT TO PUBLIC USING (current_user = (
    SELECT pg_catalog.pg_get_userbyid(relowner)
    FROM pg_catalog.pg_class WHERE oid = 'public.case_law_isir_struck_off_proceedings'::regclass
  ));--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_isir_struck_off_proceedings" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_isir_struck_off_proceedings" FROM stella;--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "case_law_isir_struck_off_proceedings" TO "stella_ingestion";--> statement-breakpoint

-- stella-migration-safety: reviewed security-definer - pinned search path, named ingestion caller only, exact alias of a redacted ISIR decision with a matching stored withdrawal key
CREATE FUNCTION public.withdraw_isir_retired_alias(retired_id uuid, canonical_id uuid)
RETURNS SETOF uuid
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  DELETE FROM public.case_law_decision_aliases AS alias
  USING public.case_law_decisions AS retired, public.case_law_sources AS source,
        public.case_law_isir_struck_off_proceedings AS fence
  WHERE alias.retired_decision_id = retired_id
    AND alias.canonical_decision_id = canonical_id
    AND retired.id = alias.retired_decision_id
    AND retired.redacted_at IS NOT NULL
    AND source.id = retired.source_id
    AND source.adapter_key = 'cz-isir'
    AND fence.source_id = source.id
    AND fence.court_code = retired.metadata->'czIsir'->>'courtCode'
    AND fence.file_mark = retired.metadata->'czIsir'->>'fileMark'
  RETURNING alias.retired_decision_id;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.withdraw_isir_retired_alias(uuid, uuid) FROM PUBLIC, stella;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.withdraw_isir_retired_alias(uuid, uuid) TO stella_ingestion;
