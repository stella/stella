SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '10s';--> statement-breakpoint

-- Decisions whose resolved citations are still being decided again, past the
-- one page the write that changed the decision settled itself. Written by
-- ingestion only; the drain deletes a row with its host's last page, and a
-- deleted decision takes its row with it.
CREATE TABLE "case_law_citation_host_reopens" (
  "id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  "host_decision_id" uuid NOT NULL,
  "reason" text NOT NULL,
  "cursor_citation_id" uuid NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "last_failure" text,
  "next_attempt_at" timestamptz DEFAULT now() NOT NULL,
  "last_stepped_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "case_law_citation_host_reopens_host_decision_id_case_law_decisions_id_fk"
    FOREIGN KEY ("host_decision_id") REFERENCES "case_law_decisions"("id") ON DELETE CASCADE,
  CONSTRAINT "case_law_citation_host_reopens_reason_values"
    CHECK ("reason" IN ('identifier-withdrawn','identity-moved','supplement-absorbed','date-repaired')),
  CONSTRAINT "case_law_citation_host_reopens_failure_values"
    CHECK ("last_failure" IS NULL OR "last_failure" IN ('statement-timeout','unexpected')),
  CONSTRAINT "case_law_citation_host_reopens_attempts_nonnegative"
    CHECK ("attempts" >= 0)
);--> statement-breakpoint

CREATE UNIQUE INDEX "case_law_citation_host_reopens_host_uidx"
  ON "case_law_citation_host_reopens" ("host_decision_id");--> statement-breakpoint
CREATE INDEX "case_law_citation_host_reopens_due_idx"
  ON "case_law_citation_host_reopens" ("next_attempt_at", "last_stepped_at");--> statement-breakpoint

ALTER TABLE "case_law_citation_host_reopens" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_citation_host_reopens" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_citation_host_reopens"
  AS PERMISSIVE FOR ALL TO stella_ingestion USING (true) WITH CHECK (true);--> statement-breakpoint
-- FORCE RLS applies to the table owner, which runs the definer below: without
-- this policy it would see no queued host and every citation would show.
-- Writers, the scheduler's included, take the ingestion role.
CREATE POLICY "case_law_citation_host_reopens_owner_select" ON "case_law_citation_host_reopens"
  AS PERMISSIVE FOR SELECT TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_citation_host_reopens'::regclass));--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_citation_host_reopens" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_citation_host_reopens" FROM stella;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE "case_law_citation_host_reopens" TO stella_ingestion;--> statement-breakpoint

-- Whether the drain still decides a decision's citations. The citation
-- readers call it from their policies, so they read nothing of the queue but
-- this answer for a public decision id.
-- stella-migration-safety: reviewed security-definer - Answers only whether one decision id is queued; reads one unique-index row, writes nothing, and its search_path is fixed and ends with pg_temp.
CREATE FUNCTION public.case_law_citation_host_queued(host uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.case_law_citation_host_reopens queued
     WHERE queued.host_decision_id = host
  )
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.case_law_citation_host_queued(uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.case_law_citation_host_queued(uuid) TO stella_caselaw_reader;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.case_law_citation_host_queued(uuid) TO stella_public_law_reader;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.case_law_citation_host_queued(uuid) TO stella_case_law_analysis_reader;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.case_law_citation_host_queued(uuid) TO stella_corpus_sample_reader;--> statement-breakpoint

-- Every citation reader stops seeing the citations of a queued host, link
-- included, until the drain has decided them. In place before any write can
-- queue a host.
-- stella-migration-safety: reviewed alter-policy - Narrows the legacy reader's citations to rows whose host is not queued; it widens nothing. Rollback restores USING (true).
ALTER POLICY "case_law_reader_access" ON "case_law_citations"
  USING (cited_decision_id IS NULL OR NOT public.case_law_citation_host_queued(cited_decision_id));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - Narrows the public reader's citations to rows whose host is not queued; it widens nothing. Rollback restores USING (true).
ALTER POLICY "public_law_reader_access" ON "case_law_citations"
  USING (cited_decision_id IS NULL OR NOT public.case_law_citation_host_queued(cited_decision_id));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - Narrows the analysis reader's citations to rows whose host is not queued; it widens nothing. Rollback restores USING (true).
ALTER POLICY "case_law_analysis_reader_read" ON "case_law_citations"
  USING (cited_decision_id IS NULL OR NOT public.case_law_citation_host_queued(cited_decision_id));--> statement-breakpoint
-- stella-migration-safety: reviewed alter-policy - Narrows the sample reader's citations to rows whose host is not queued; it widens nothing. Rollback restores USING (true).
ALTER POLICY "corpus_sample_reader_read" ON "case_law_citations"
  USING (cited_decision_id IS NULL OR NOT public.case_law_citation_host_queued(cited_decision_id));
