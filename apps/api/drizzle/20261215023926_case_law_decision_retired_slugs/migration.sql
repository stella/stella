SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '30s';--> statement-breakpoint

-- The slugs a decision held before its current one. An old link resolves
-- through its row to the decision, never to another slug, so a decision that
-- changed slug twice leads both old slugs straight to its current one. No
-- other decision may take a retired slug. Created empty: existing slugs are
-- not changed here. Corpus data: readable by the request and public-law
-- reader roles, written by ingestion through the trigger below.
CREATE TABLE "case_law_decision_retired_slugs" (
  "slug" varchar(256) PRIMARY KEY,
  "decision_id" uuid NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "case_law_decision_retired_slugs_decision_id_fk"
    FOREIGN KEY ("decision_id") REFERENCES "case_law_decisions"("id") ON DELETE CASCADE,
  CONSTRAINT "case_law_decision_retired_slugs_slug_shape" CHECK ("slug" <> '')
);--> statement-breakpoint
CREATE INDEX "case_law_decision_retired_slugs_decision_idx"
  ON "case_law_decision_retired_slugs" ("decision_id");--> statement-breakpoint

ALTER TABLE "case_law_decision_retired_slugs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_decision_retired_slugs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_decision_retired_slugs"
  AS PERMISSIVE FOR ALL TO stella_ingestion USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "case_law_global_access" ON "case_law_decision_retired_slugs"
  AS PERMISSIVE FOR SELECT TO stella USING (true);--> statement-breakpoint
CREATE POLICY "public_law_reader_access" ON "case_law_decision_retired_slugs"
  AS PERMISSIVE FOR SELECT TO stella_public_law_reader USING (true);--> statement-breakpoint
-- The slug trigger runs for the owner's decision writes too.
CREATE POLICY "case_law_decision_retired_slugs_owner" ON "case_law_decision_retired_slugs"
  AS PERMISSIVE FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_decision_retired_slugs'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_decision_retired_slugs'::regclass));--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_decision_retired_slugs" FROM PUBLIC;--> statement-breakpoint
GRANT SELECT ON TABLE "case_law_decision_retired_slugs" TO stella;--> statement-breakpoint
-- Exactly the columns the public slug read answers from.
GRANT SELECT (slug, decision_id)
  ON TABLE "case_law_decision_retired_slugs" TO stella_public_law_reader;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE
  ON TABLE "case_law_decision_retired_slugs" TO stella_ingestion;--> statement-breakpoint

-- Records the slug a decision gives up and refuses a slug another decision
-- gave up, under the retired table's key name so a writer can tell that race
-- from a taken slug. A decision taking back its own retired slug makes it
-- current again. The check runs after the row is in: a writer taking a slug
-- another transaction is giving up waits on the slug index for that
-- transaction, so under read committed the check's fresh snapshot sees its
-- retired row.
CREATE FUNCTION public.case_law_decision_retire_slug() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.slug IS NOT NULL THEN
    INSERT INTO public.case_law_decision_retired_slugs (slug, decision_id)
      VALUES (OLD.slug, NEW.id);
  END IF;
  IF NEW.slug IS NULL THEN
    RETURN NULL;
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Assign case-law decision slugs in a read committed transaction'
      USING ERRCODE = '25001';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    DELETE FROM public.case_law_decision_retired_slugs
      WHERE slug = NEW.slug AND decision_id = NEW.id;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.case_law_decision_retired_slugs WHERE slug = NEW.slug
  ) THEN
    RAISE EXCEPTION 'Case-law decision slug is retired by another decision'
      USING ERRCODE = '23505', CONSTRAINT = 'case_law_decision_retired_slugs_pkey';
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER case_law_decision_retire_slug_insert
  AFTER INSERT ON "case_law_decisions"
  FOR EACH ROW WHEN (NEW.slug IS NOT NULL)
  EXECUTE FUNCTION public.case_law_decision_retire_slug();--> statement-breakpoint
CREATE TRIGGER case_law_decision_retire_slug_update
  AFTER UPDATE OF slug ON "case_law_decisions"
  FOR EACH ROW WHEN (OLD.slug IS DISTINCT FROM NEW.slug)
  EXECUTE FUNCTION public.case_law_decision_retire_slug();
