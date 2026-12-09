import type { OnlineMigrationEntry } from "../online-migration-entry";

const introducedBy = "20261209045252_case_law_unread_index_retirement";

export default {
  id: "replacements-case-law-unread-indexes",
  introducedBy,
  lifecycle: "pending",
  type: "replacements",
  // Each index is maintained on every write to its table and read by
  // nothing: no caller filters or orders by its key, and no query-plan
  // contract scans it.
  values: [
    {
      introducedBy,
      legacyName: "case_law_decisions_authority_due_idx",
      replacementNames: [],
      tableName: "case_law_decisions",
      unread:
        "the authority sweep's previous order, kept for one rollout; the sweep walks by keyset now and citation_authority_computed_at is only selected as a column",
    },
    {
      introducedBy,
      legacyName: "case_law_decisions_citation_candidate_idx",
      replacementNames: [],
      tableName: "case_law_decisions",
      unread:
        "raw citation-key reads; every decision key read compares the match key, which case_law_decisions_citation_match_key_all_idx serves",
    },
    {
      introducedBy,
      legacyName: "case_law_decisions_citation_candidate_published_idx",
      replacementNames: [],
      tableName: "case_law_decisions",
      unread:
        "published raw citation-key reads; every decision key read compares the match key",
    },
    {
      introducedBy,
      legacyName: "case_law_statute_citation_memberships_source_idx",
      replacementNames: [],
      tableName: "case_law_statute_citation_memberships",
      unread:
        "no read selects memberships by source; it served only the foreign-key check on deleting a case-law source, which no application path does",
    },
    {
      introducedBy,
      legacyName: "case_law_statute_citation_memberships_target_idx",
      replacementNames: [],
      tableName: "case_law_statute_citation_memberships",
      unread:
        "every membership read and delete leads by decision id (the primary key); provision pages read case_law_provision_citations",
    },
    {
      introducedBy,
      legacyName: "case_law_citations_reopenable_identifier_idx",
      replacementNames: [],
      tableName: "case_law_citations",
      unread:
        "reopen statements match citations by identifier match key, never by the raw identifier type and value",
    },
  ],
} satisfies OnlineMigrationEntry;
