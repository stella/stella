import { panic } from "better-result";
import { eq } from "drizzle-orm";

import {
  caseLawCitationArrivals,
  caseLawCitationDoctrineReviews,
  caseLawCitationHostReopens,
  caseLawCitationReviews,
  caseLawCitations,
  caseLawDecisionAnchorRedirects,
  caseLawDecisionCitationStats,
  caseLawDecisionCitationStatsState,
  caseLawDecisionIdentifiers,
  caseLawDecisionJudges,
  caseLawDecisionMassime,
  caseLawDecisionReviews,
  caseLawProvisionCitations,
  caseLawStatuteCitationMemberships,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { invalidateRemovedCitationAuthorityTx } from "@/api/lib/case-law/citation-authority";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { settleReopenedCitations } from "@/api/lib/case-law/citation-resolution";
import {
  recordCitationReopenRun,
  withdrawCitationsResolvedTo,
} from "@/api/lib/case-law/citation-resolution-transitions";
import type { DecisionResolutionWriteTransaction } from "@/api/lib/case-law/decision-resolution-write";

/**
 * The removed decision's resolution write: its identifiers leave under it,
 * which reopens what they made ambiguous or answered.
 */
export type CaseLawRemovalTransaction = DecisionResolutionWriteTransaction<
  CitationGraphTransaction<Transaction>
>;

/** Retained records refer to the fenced identity; they cannot republish it. */

/** The erasure owner executes every removable entry under its decision fence. */

export const CASE_LAW_REMOVAL_STORES = {
  case_law_decisions: { type: "tombstone", owner: "erasure" },
  case_law_decision_identifiers: {
    type: "remove",
    erase: async (
      tx: CaseLawRemovalTransaction,
      id: SafeId<"caseLawDecision">,
    ) =>
      // audit: skip — derived rows belong to the canonical redaction audit.
      await tx
        .delete(caseLawDecisionIdentifiers)
        .where(eq(caseLawDecisionIdentifiers.decisionId, id)),
  },
  // Anchor ids are derived from the erased document's text.
  case_law_decision_anchor_redirects: {
    type: "remove",
    erase: async (tx: Transaction, id: SafeId<"caseLawDecision">) =>
      // audit: skip — derived rows belong to the canonical redaction audit.
      await tx
        .delete(caseLawDecisionAnchorRedirects)
        .where(eq(caseLawDecisionAnchorRedirects.decisionId, id)),
  },
  case_law_decision_judges: {
    type: "remove",
    erase: async (tx: Transaction, id: SafeId<"caseLawDecision">) =>
      // audit: skip — derived rows belong to the canonical redaction audit.
      await tx
        .delete(caseLawDecisionJudges)
        .where(eq(caseLawDecisionJudges.decisionId, id)),
  },
  case_law_decision_massime: {
    type: "remove",
    erase: async (tx: Transaction, id: SafeId<"caseLawDecision">) =>
      // audit: skip — derived rows belong to the canonical redaction audit.
      await tx
        .delete(caseLawDecisionMassime)
        .where(eq(caseLawDecisionMassime.decisionId, id)),
  },
  citation_authority: {
    type: "remove",
    erase: invalidateRemovedCitationAuthorityTx,
  },
  // An erased decision's identifiers answer no citation, so the arrivals
  // queued under it are withdrawn with them rather than drained; the removal
  // queues them again without a holder. One for a number it gave up earlier
  // names no holder and stays for the drain.
  case_law_citation_arrivals: {
    type: "remove",
    erase: async (
      tx: CitationGraphTransaction<Transaction>,
      id: SafeId<"caseLawDecision">,
    ) =>
      // audit: skip — derived rows belong to the canonical redaction audit.
      await tx
        .delete(caseLawCitationArrivals)
        .where(eq(caseLawCitationArrivals.decisionId, id)),
  },
  // The erased decision's own citations go. The citations other decisions
  // make to it are their references: they lose the link and are answered
  // again among the decisions that remain, the first page in this write.
  case_law_citations: {
    type: "remove",
    erase: async (
      tx: CaseLawRemovalTransaction,
      id: SafeId<"caseLawDecision">,
    ) => {
      // audit: skip — derived rows belong to the canonical redaction audit.
      await tx
        .delete(caseLawCitations)
        .where(eq(caseLawCitations.citingDecisionId, id));
      await settleReopenedCitations(tx, [
        await withdrawCitationsResolvedTo(tx, [id], recordCitationReopenRun),
      ]);
    },
  },
  // No citation is resolved to the erased decision any more (above), so a
  // queued page of them has nothing left to decide; its entry is withdrawn.
  case_law_citation_host_reopens: {
    type: "remove",
    erase: async (tx: Transaction, id: SafeId<"caseLawDecision">) =>
      // audit: skip — derived rows belong to the canonical redaction audit.
      await tx
        .delete(caseLawCitationHostReopens)
        .where(eq(caseLawCitationHostReopens.hostDecisionId, id)),
  },
  // The erasure queues the decision's keys here itself, so the rows stay for
  // the drain, which deletes each once its key's citations are reopened. A
  // row's holder is a position in that walk, never a link to the decision.
  case_law_citation_key_reopens: {
    type: "removed-by-owner",
    owner: "citation key reopen drain",
  },
  // The erased decision's own review evidence goes; a review of it by another
  // decision keeps that decision's evidence but no longer links the erased one.
  case_law_decision_reviews: {
    type: "remove",
    erase: async (tx: Transaction, id: SafeId<"caseLawDecision">) => {
      // audit: skip — derived rows belong to the canonical redaction audit.
      await tx
        .delete(caseLawDecisionReviews)
        .where(eq(caseLawDecisionReviews.reviewingDecisionId, id));
      // audit: skip — derived rows belong to the canonical redaction audit.
      await tx
        .update(caseLawDecisionReviews)
        .set({ reviewedDecisionId: null })
        .where(eq(caseLawDecisionReviews.reviewedDecisionId, id));
    },
  },
  case_law_provision_citations: {
    type: "remove",
    erase: async (tx: Transaction, id: SafeId<"caseLawDecision">) =>
      // audit: skip — derived rows belong to the canonical redaction audit.
      await tx
        .delete(caseLawProvisionCitations)
        .where(eq(caseLawProvisionCitations.decisionId, id)),
  },
  case_law_statute_citation_memberships: {
    type: "remove",
    erase: async (tx: Transaction, id: SafeId<"caseLawDecision">) =>
      // audit: skip — derived rows belong to the canonical redaction audit.
      await tx
        .delete(caseLawStatuteCitationMemberships)
        .where(eq(caseLawStatuteCitationMemberships.decisionId, id)),
  },
  case_law_citation_reviews: {
    type: "remove",
    erase: async (tx: Transaction, id: SafeId<"caseLawDecision">) =>
      // audit: skip — derived rows belong to the canonical redaction audit.
      await tx
        .delete(caseLawCitationReviews)
        .where(eq(caseLawCitationReviews.citingDecisionId, id)),
  },
  case_law_citation_doctrine_reviews: {
    type: "remove",
    erase: async (tx: Transaction, id: SafeId<"caseLawDecision">) =>
      // audit: skip — derived rows belong to the canonical redaction audit.
      await tx
        .delete(caseLawCitationDoctrineReviews)
        .where(eq(caseLawCitationDoctrineReviews.citingDecisionId, id)),
  },
  case_law_provision_extractions: {
    type: "tombstone",
    owner: "provision-extraction lifecycle trigger",
  },
  case_law_decision_citation_stats: {
    type: "remove",
    erase: async (tx: Transaction, id: SafeId<"caseLawDecision">) =>
      // audit: skip — derived rows belong to the canonical redaction audit.
      await tx
        .delete(caseLawDecisionCitationStats)
        .where(eq(caseLawDecisionCitationStats.decisionId, id)),
  },
  case_law_decision_citation_stats_state: {
    type: "remove",
    erase: async (tx: Transaction, id: SafeId<"caseLawDecision">) =>
      // audit: skip — derived rows belong to the canonical redaction audit.
      await tx
        .delete(caseLawDecisionCitationStatsState)
        .where(eq(caseLawDecisionCitationStatsState.decisionId, id)),
  },
  case_law_decision_aliases: {
    type: "tombstone",
    owner: "erasure alias fence",
  },
  case_law_decision_alias_moved_identities: {
    type: "tombstone",
    owner: "erasure alias fence",
  },
  case_law_decision_source_identities: {
    type: "tombstone",
    owner: "erasure raw pointer cleanup",
  },
  case_law_decision_supplements: {
    type: "removed-by-owner",
    owner: "erasure supplement cleanup",
  },
  case_law_held_decision_attachments: {
    type: "tombstone",
    owner: "erasure held-decision attachment park",
  },
  case_law_search_documents: {
    type: "removed-by-owner",
    owner: "removeDecisionFromIndex",
  },
  case_law_search_document_preview_passages: {
    type: "removed-by-owner",
    owner: "search document cascade",
  },
  case_law_search_backfill_failures: {
    type: "removed-by-owner",
    owner: "removeDecisionFromIndex",
  },
  case_law_analysis_failures: {
    type: "tombstone",
    owner: "public decision fence; reader-scoped diagnostics",
  },
  case_law_index_jobs: { type: "tombstone", owner: "erasure audit" },
  case_law_corpus_upload_intents: {
    type: "removed-by-owner",
    owner: "erasure upload cancellation and cleanup",
  },
  case_law_corpus_pack_refs: {
    type: "removed-by-owner",
    owner: "corpus tombstone writer",
  },
  case_law_corpus_tombstones: {
    type: "tombstone",
    owner: "corpus tombstone writer",
  },
  case_law_raw_sweeps: { type: "tombstone", owner: "raw sweep owner" },
  case_law_dropped_copies: {
    type: "tombstone",
    owner: "eraseCaseLawCopiesTx",
  },
  case_law_saved_states: { type: "tombstone", owner: "eraseCaseLawCopiesTx" },
  corpus_objects: { type: "tombstone", owner: "eraseCorpusObjects" },
  raw_objects: { type: "removed-by-owner", owner: "sweepCaseLawRawDecision" },
  corpus_index_projection_states: {
    type: "tombstone",
    owner: "projection erasure settlement",
  },
  corpus_index_projection_intents: {
    type: "tombstone",
    owner: "projection erasure settlement",
  },
  corpus_index: {
    type: "tombstone",
    owner: "synchronizeLockedCorpusProjectionDesiredStateTx",
  },
  case_law_browse_facet_counts: {
    type: "removed-by-owner",
    owner: "invalidateCaseLawRemovalSnapshotsTx",
  },
  case_law_source_arrivals: {
    type: "removed-by-owner",
    owner: "invalidateCaseLawRemovalSnapshotsTx",
  },
  case_law_sitemap_country_generations: {
    type: "tombstone",
    owner: "country generation invalidation",
  },
  case_law_sitemap_shards: {
    type: "removed-by-owner",
    owner: "invalidateCaseLawRemovalSnapshotsTx",
  },
  case_law_sitemap_shard_files: {
    type: "removed-by-owner",
    owner: "invalidateCaseLawRemovalSnapshotsTx",
  },
  case_law_sitemap_shard_counts: {
    type: "removed-by-owner",
    owner: "invalidateCaseLawRemovalSnapshotsTx",
  },
  case_law_coverage_summaries: {
    type: "removed-by-owner",
    owner: "invalidateCaseLawRemovalSnapshotsTx",
  },
  case_law_removal_reconciliation_items: {
    type: "tombstone",
    owner: "removal-reconciliation-store",
  },
  // A hold names who holds a decision's text back and carries no text. An
  // erasure's holds name the erased decision as their owner and outlive its
  // redaction until each judgment it withheld is rebuilt.
  case_law_withdrawal_holds: {
    type: "tombstone",
    owner: "withdrawal-hold-store",
  },
  case_law_reconciliation_items: {
    type: "removed-by-owner",
    owner: "eraseDecisionReconciliationPayloadsTx",
  },
  case_law_sources: {
    type: "tombstone",
    owner: "invalidateCaseLawRemovalSnapshotsTx",
  },
  case_law_statute_citation_counts: {
    type: "removed-by-owner",
    owner: "statute membership delete triggers",
  },
} as const;

export const removeCaseLawDerivedRowsTx = async (
  tx: CaseLawRemovalTransaction,
  decisionId: SafeId<"caseLawDecision">,
) => {
  for (const store of Object.values(CASE_LAW_REMOVAL_STORES)) {
    switch (store.type) {
      case "remove":
        // db-await-in-loop: fixed store order preserves trigger and row-lock order.
        await store.erase(tx, decisionId);
        break;
      case "removed-by-owner":
      case "tombstone":
        break;
      default:
        store satisfies never;
        panic("Unhandled case-law removal store");
    }
  }
};
