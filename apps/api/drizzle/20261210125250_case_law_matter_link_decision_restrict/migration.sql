SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- A matter link and its note belong to the user, so deleting a decision row
-- must not take them along. One statement swaps the cascading key for a
-- restricting one, so a link is never unguarded. It is catalog-only: every
-- stored link names an existing decision, as the cascading key guaranteed,
-- and the online phase validates the new key
-- (case-law-matter-link-decision-constraint-validation).
-- stella-migration-safety: reviewed drop-constraint - The same reference is added back in the same statement NOT VALID with ON DELETE RESTRICT; stored links are untouched and new writes stay checked.
ALTER TABLE "case_law_matter_links"
  DROP CONSTRAINT "case_law_matter_links_decision_id_case_law_decisions_id_fkey",
  ADD CONSTRAINT "case_law_matter_links_decision_id_case_law_decisions_id_fkey" FOREIGN KEY ("decision_id") REFERENCES "case_law_decisions" ("id") ON DELETE RESTRICT NOT VALID;--> statement-breakpoint

-- Removing a decision row refuses while any matter names it. The removal runs
-- outside every tenant, so it asks the table's owner and learns only whether
-- a link exists, never which matter holds it or what it says.
-- stella-migration-safety: reviewed security-definer - pinned search path, granted to the ingestion role only, returns one boolean and no tenant column.
CREATE FUNCTION public.case_law_decision_matter_link_exists(decision uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.case_law_matter_links AS link
    WHERE link.decision_id = decision
  );
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.case_law_decision_matter_link_exists(uuid) FROM PUBLIC, stella;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.case_law_decision_matter_link_exists(uuid) TO stella_ingestion;
