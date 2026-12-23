SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- Every stored object a decision, its publisher identities, its supplements
-- and its attachments no longer name. An erasure reads the addresses here
-- that the rows have forgotten. Written by the triggers below and by nothing
-- else. No foreign key: the record outlives the row it came from.
CREATE TABLE "case_law_dropped_copies" (
  "id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  "decision_id" uuid,
  "source_id" uuid NOT NULL,
  "source_document_id" varchar(256),
  "host_source_id" uuid,
  "kind" varchar(16) NOT NULL,
  "address" varchar(512) NOT NULL,
  "dropped_at" timestamptz DEFAULT now() NOT NULL,
  "owed_since" timestamptz,
  "next_attempt_at" timestamptz,
  "attempt_count" integer DEFAULT 0 NOT NULL,
  CONSTRAINT "case_law_dropped_copies_kind_values"
    CHECK ("kind" IN ('text', 'sections', 'ast', 'raw', 'parsed-raw', 'body')),
  CONSTRAINT "case_law_dropped_copies_owed_whole"
    CHECK (("owed_since" IS NULL) = ("next_attempt_at" IS NULL)),
  CONSTRAINT "case_law_dropped_copies_attempts_nonnegative"
    CHECK ("attempt_count" >= 0)
);--> statement-breakpoint
CREATE INDEX "case_law_dropped_copies_decision_idx"
  ON "case_law_dropped_copies" ("decision_id");--> statement-breakpoint
CREATE INDEX "case_law_dropped_copies_document_idx"
  ON "case_law_dropped_copies" ("source_id", "source_document_id");--> statement-breakpoint
CREATE INDEX "case_law_dropped_copies_due_idx"
  ON "case_law_dropped_copies" ("next_attempt_at", "id")
  WHERE "next_attempt_at" IS NOT NULL;--> statement-breakpoint

-- Which saved states of a replacing load hold a decision, recorded before the
-- object is uploaded.
CREATE TABLE "case_law_saved_states" (
  "decision_id" uuid NOT NULL,
  "save_key" varchar(512) NOT NULL,
  "saved_at" timestamptz DEFAULT now() NOT NULL,
  "owed_since" timestamptz,
  "next_attempt_at" timestamptz,
  "attempt_count" integer DEFAULT 0 NOT NULL,
  CONSTRAINT "case_law_saved_states_pk" PRIMARY KEY ("decision_id", "save_key"),
  CONSTRAINT "case_law_saved_states_owed_whole"
    CHECK (("owed_since" IS NULL) = ("next_attempt_at" IS NULL)),
  CONSTRAINT "case_law_saved_states_attempts_nonnegative"
    CHECK ("attempt_count" >= 0)
);--> statement-breakpoint
CREATE INDEX "case_law_saved_states_due_idx"
  ON "case_law_saved_states" ("next_attempt_at", "decision_id", "save_key")
  WHERE "next_attempt_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "case_law_saved_states_saved_idx"
  ON "case_law_saved_states" ("saved_at")
  WHERE "next_attempt_at" IS NULL;--> statement-breakpoint

-- Addresses expose where a decision's text lies: no request role reads them.
-- The ingestion role may not insert dropped copies; the triggers do.
ALTER TABLE "case_law_dropped_copies" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_dropped_copies" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Row security is forced, so the owner's trigger functions are bound by policy
-- too; a constant one costs an insert nothing.
-- stella-migration-safety: reviewed permissive-policy - privileges, not this policy, decide access: the owner's trigger functions insert, stella_ingestion holds the grants below, and no other role is granted
CREATE POLICY "case_law_dropped_copy_owner_access" ON "case_law_dropped_copies"
  AS PERMISSIVE FOR ALL TO public USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_dropped_copies"
  AS PERMISSIVE FOR ALL TO stella_ingestion
  USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_dropped_copies" FROM stella;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_dropped_copies" FROM stella_ingestion;--> statement-breakpoint
GRANT SELECT, UPDATE, DELETE
  ON TABLE "case_law_dropped_copies" TO stella_ingestion;--> statement-breakpoint
ALTER TABLE "case_law_saved_states" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_saved_states" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_saved_states"
  AS PERMISSIVE FOR ALL TO stella_ingestion
  USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_saved_states" FROM stella;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE "case_law_saved_states" TO stella_ingestion;--> statement-breakpoint

-- One row per address the decision stops naming. The publisher's original has
-- two columns, usually equal: it is dropped once neither names it. On a
-- delete NEW is null, so every address is.
-- stella-migration-safety: reviewed security-definer - trigger-only function with a fixed search path and PUBLIC execute revoked below; it only appends the written row's former addresses to case_law_dropped_copies
CREATE FUNCTION "record_case_law_decision_dropped_copies"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  INSERT INTO public.case_law_dropped_copies
    (decision_id, source_id, source_document_id, kind, address)
  SELECT OLD.id, OLD.source_id, OLD.source_document_id, dropped.kind, dropped.address
  FROM (VALUES
    ('text', OLD.text_s3_key, OLD.text_s3_key IS DISTINCT FROM NEW.text_s3_key),
    ('sections', OLD.normalized_s3_key, OLD.normalized_s3_key IS DISTINCT FROM NEW.normalized_s3_key),
    ('ast', OLD.ast_s3_key, OLD.ast_s3_key IS DISTINCT FROM NEW.ast_s3_key),
    ('raw', OLD.source_raw_s3_key,
      OLD.source_raw_s3_key IS DISTINCT FROM NEW.source_raw_s3_key
      AND OLD.source_raw_s3_key IS DISTINCT FROM NEW.parsed_source_raw_s3_key),
    ('parsed-raw', OLD.parsed_source_raw_s3_key,
      OLD.parsed_source_raw_s3_key IS DISTINCT FROM NEW.parsed_source_raw_s3_key
      AND OLD.parsed_source_raw_s3_key IS DISTINCT FROM NEW.source_raw_s3_key
      AND OLD.parsed_source_raw_s3_key IS DISTINCT FROM OLD.source_raw_s3_key)
  ) AS dropped (kind, address, is_dropped)
  WHERE dropped.address IS NOT NULL AND dropped.is_dropped;
  RETURN NULL;
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "record_case_law_decision_dropped_copies"() FROM PUBLIC;--> statement-breakpoint

-- For the two tables that name one original of a publisher document. The
-- owner that leaves is recorded even where the address stays, and with it the
-- source of the decision it joined, which may be gone when the copy is
-- removed. A packed address names its own object, so it needs neither.
-- stella-migration-safety: reviewed security-definer - trigger-only function with a fixed search path and PUBLIC execute revoked below; it only appends the written row's former address to case_law_dropped_copies
CREATE FUNCTION "record_case_law_document_dropped_raw"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  INSERT INTO public.case_law_dropped_copies
    (decision_id, source_id, source_document_id, host_source_id, kind, address)
  VALUES (
    OLD.decision_id, OLD.source_id, OLD.source_document_id,
    CASE WHEN NOT starts_with(OLD.source_raw_s3_key, 'pack:') THEN (
      SELECT host.source_id FROM public.case_law_decisions AS host
      WHERE host.id = OLD.decision_id
    ) END,
    'raw', OLD.source_raw_s3_key
  );
  RETURN NULL;
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "record_case_law_document_dropped_raw"() FROM PUBLIC;--> statement-breakpoint

-- stella-migration-safety: reviewed security-definer - trigger-only function with a fixed search path and PUBLIC execute revoked below; it only appends the written row's former addresses to case_law_dropped_copies
CREATE FUNCTION "record_case_law_attachment_dropped_copies"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  INSERT INTO public.case_law_dropped_copies
    (decision_id, source_id, source_document_id, host_source_id, kind, address)
  SELECT OLD.host_decision_id, OLD.source_id, OLD.source_document_id,
    CASE WHEN NOT starts_with(dropped.address, 'pack:') THEN (
      SELECT host.source_id FROM public.case_law_decisions AS host
      WHERE host.id = OLD.host_decision_id
    ) END,
    dropped.kind, dropped.address
  FROM (VALUES
    ('raw', OLD.source_raw_s3_key, OLD.source_raw_s3_key IS DISTINCT FROM NEW.source_raw_s3_key),
    ('body', OLD.document_body_s3_key, OLD.document_body_s3_key IS DISTINCT FROM NEW.document_body_s3_key)
  ) AS dropped (kind, address, is_dropped)
  WHERE dropped.address IS NOT NULL
    AND (dropped.is_dropped OR OLD.host_decision_id IS DISTINCT FROM NEW.host_decision_id);
  RETURN NULL;
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "record_case_law_attachment_dropped_copies"() FROM PUBLIC;--> statement-breakpoint

-- No column list: a BEFORE trigger may clear the parsed original of a write
-- that does not name that column. An erased row's addresses were denied when
-- it was erased, so clearing them records nothing.
CREATE TRIGGER "case_law_decisions_dropped_copies_update"
AFTER UPDATE ON "case_law_decisions"
FOR EACH ROW
WHEN (
  NEW.redacted_at IS NULL
  AND (
    (OLD.text_s3_key IS NOT NULL AND OLD.text_s3_key IS DISTINCT FROM NEW.text_s3_key)
    OR (OLD.normalized_s3_key IS NOT NULL AND OLD.normalized_s3_key IS DISTINCT FROM NEW.normalized_s3_key)
    OR (OLD.ast_s3_key IS NOT NULL AND OLD.ast_s3_key IS DISTINCT FROM NEW.ast_s3_key)
    OR (OLD.source_raw_s3_key IS NOT NULL AND OLD.source_raw_s3_key IS DISTINCT FROM NEW.source_raw_s3_key)
    OR (OLD.parsed_source_raw_s3_key IS NOT NULL AND OLD.parsed_source_raw_s3_key IS DISTINCT FROM NEW.parsed_source_raw_s3_key)
  )
)
EXECUTE FUNCTION "record_case_law_decision_dropped_copies"();--> statement-breakpoint
CREATE TRIGGER "case_law_decisions_dropped_copies_delete"
AFTER DELETE ON "case_law_decisions"
FOR EACH ROW
WHEN (OLD.redacted_at IS NULL)
EXECUTE FUNCTION "record_case_law_decision_dropped_copies"();--> statement-breakpoint

CREATE TRIGGER "case_law_decision_source_identities_dropped_raw_update"
AFTER UPDATE ON "case_law_decision_source_identities"
FOR EACH ROW
WHEN (
  OLD.source_raw_s3_key IS NOT NULL
  AND (
    OLD.source_raw_s3_key IS DISTINCT FROM NEW.source_raw_s3_key
    OR OLD.decision_id IS DISTINCT FROM NEW.decision_id
  )
)
EXECUTE FUNCTION "record_case_law_document_dropped_raw"();--> statement-breakpoint
CREATE TRIGGER "case_law_decision_source_identities_dropped_raw_delete"
AFTER DELETE ON "case_law_decision_source_identities"
FOR EACH ROW
WHEN (OLD.source_raw_s3_key IS NOT NULL)
EXECUTE FUNCTION "record_case_law_document_dropped_raw"();--> statement-breakpoint

CREATE TRIGGER "case_law_decision_supplements_dropped_raw_update"
AFTER UPDATE ON "case_law_decision_supplements"
FOR EACH ROW
WHEN (
  OLD.source_raw_s3_key IS NOT NULL
  AND (
    OLD.source_raw_s3_key IS DISTINCT FROM NEW.source_raw_s3_key
    OR (OLD.decision_id IS NOT NULL AND OLD.decision_id IS DISTINCT FROM NEW.decision_id)
  )
)
EXECUTE FUNCTION "record_case_law_document_dropped_raw"();--> statement-breakpoint
CREATE TRIGGER "case_law_decision_supplements_dropped_raw_delete"
AFTER DELETE ON "case_law_decision_supplements"
FOR EACH ROW
WHEN (OLD.source_raw_s3_key IS NOT NULL)
EXECUTE FUNCTION "record_case_law_document_dropped_raw"();--> statement-breakpoint

CREATE TRIGGER "case_law_held_decision_attachments_dropped_copies_update"
AFTER UPDATE ON "case_law_held_decision_attachments"
FOR EACH ROW
WHEN (
  (
    OLD.source_raw_s3_key IS NOT NULL
    AND OLD.source_raw_s3_key IS DISTINCT FROM NEW.source_raw_s3_key
  )
  OR (
    OLD.document_body_s3_key IS NOT NULL
    AND OLD.document_body_s3_key IS DISTINCT FROM NEW.document_body_s3_key
  )
  OR (
    OLD.host_decision_id IS NOT NULL
    AND OLD.host_decision_id IS DISTINCT FROM NEW.host_decision_id
    AND (OLD.source_raw_s3_key IS NOT NULL OR OLD.document_body_s3_key IS NOT NULL)
  )
)
EXECUTE FUNCTION "record_case_law_attachment_dropped_copies"();--> statement-breakpoint
CREATE TRIGGER "case_law_held_decision_attachments_dropped_copies_delete"
AFTER DELETE ON "case_law_held_decision_attachments"
FOR EACH ROW
WHEN (OLD.source_raw_s3_key IS NOT NULL OR OLD.document_body_s3_key IS NOT NULL)
EXECUTE FUNCTION "record_case_law_attachment_dropped_copies"();
