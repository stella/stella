import { panic } from "better-result";
import { and, eq, getColumnTable, getTableName, sql } from "drizzle-orm";
import type { AnyPgTable, PgColumn } from "drizzle-orm/pg-core";

import {
  OBSERVATION_DETAIL,
  PARTIAL_OBSERVATION_KEY,
} from "@stll/case-law-ingestion-core/partial-observation";
import { CZ_ISIR_METADATA_KEY } from "@stll/legal-ast/cz-isir-decision";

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
  caseLawDecisions,
  caseLawProvisionCitations,
  caseLawSearchDocumentPreviewPassages,
  caseLawSearchDocuments,
  caseLawStatuteCitationMemberships,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { italianWithdrawalArchive } from "@/api/handlers/case-law/ingestion/italian-delivery";
import type { SafeId } from "@/api/lib/branded-types";
import type { ExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { settleReopenedCitations } from "@/api/lib/case-law/citation-resolution";
import {
  recordCitationReopenRun,
  withdrawCitationsResolvedTo,
} from "@/api/lib/case-law/citation-resolution-transitions";
import {
  ABSORBED_INTO_METADATA_KEY,
  readDecisionAbsorption,
} from "@/api/lib/case-law/decision-absorption";
import type { DecisionResolutionWriteTransaction } from "@/api/lib/case-law/decision-resolution-write";
import { preserveRemovalFingerprintTx } from "@/api/lib/case-law/decision-storage-identity";
import {
  decisionWorkIdArraySql,
  workAnchoredCitationsSql,
} from "@/api/lib/case-law/decision-work";
import { CITATION_REVIEW_ORIGIN } from "@/api/lib/case-law/polarity/consts";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { lockCaseLawSearchDocument } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { czIsirProceedingFromMetadata } from "@/api/lib/legal-search/cz-isir-proceeding-store";
import {
  decisionIdentifiersFromPersistedMetadata,
  storeDecisionIdentifiersInMetadata,
} from "@/api/lib/legal-search/decision-identifier-metadata";
import { partialObservationFromMetadata } from "@/api/lib/legal-search/ingestion-normalization";
import { isRecord } from "@/api/lib/type-guards";

import { DOCUMENT_SUPPLEMENTS_METADATA_KEY } from "./ingestion/supplement-composition";
import { getCaseLawIngestionMetadata } from "./metadata";

/**
 * The removed decision's resolution write: its identifiers leave under it,
 * which reopens what they made ambiguous or answered.
 */
export type CaseLawRemovalTransaction = DecisionResolutionWriteTransaction<
  ExclusiveCitationGraphTransaction<Transaction>
>;

const generated = sql`origin <> ${CITATION_REVIEW_ORIGIN.HUMAN_REVIEW}`;
const withdrawalFilters = {
  remove: sql`true`,
  keep: sql`false`,
  generated,
  "quoted-or-generated": sql`(${generated} OR evidence_quote IS NOT NULL)`,
};

const copies = <Owner extends PgColumn>(
  owner: Owner,
  withdrawal: keyof typeof withdrawalFilters = "remove",
) =>
  ({
    type: "copies",
    owner,
    table: getColumnTable<AnyPgTable<{ name: Owner["_"]["tableName"] }>>(owner),
    withdrawal,
  }) as const;

export const REMOVAL_PAGE = 1000;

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
  case_law_decision_anchor_redirects: copies(
    caseLawDecisionAnchorRedirects.decisionId,
  ),
  case_law_decision_judges: copies(caseLawDecisionJudges.decisionId, "keep"),
  case_law_decision_massime: copies(caseLawDecisionMassime.decisionId),
  // Drain before the publication trigger and preview cascade can fan out.
  case_law_statute_citation_memberships: copies(
    caseLawStatuteCitationMemberships.decisionId,
  ),
  case_law_provision_citations: copies(caseLawProvisionCitations.decisionId),
  case_law_search_document_preview_passages: copies(
    caseLawSearchDocumentPreviewPassages.decisionId,
  ),
  case_law_search_documents: copies(caseLawSearchDocuments.decisionId),
  case_law_citation_reviews: copies(
    caseLawCitationReviews.citingDecisionId,
    "generated",
  ),
  case_law_citation_doctrine_reviews: copies(
    caseLawCitationDoctrineReviews.citingDecisionId,
    "quoted-or-generated",
  ),
  citation_authority: {
    type: "remove",
    erase: async (tx: Transaction, decisionId: SafeId<"caseLawDecision">) => {
      // Counts belong to every version of the citing and cited works. Resolve
      // them before the removal drops the outgoing edges.
      const touched = sql`SELECT unnest(${decisionWorkIdArraySql(sql`touched.id`)})
        FROM (
          SELECT ${decisionId}::uuid AS id
          UNION
          SELECT anchored.cited_decision_id
            FROM ${workAnchoredCitationsSql({
              direction: "outgoing",
              workIds: decisionWorkIdArraySql(sql`${decisionId}::uuid`),
            })}
           WHERE anchored.cited_decision_id IS NOT NULL
        ) touched`;
      const reset = replayWrite(caseLawDecisions, {
        citationAuthority: 0,
        citationCount: 0,
      });
      // audit: skip — derived ranking invalidation belongs to the canonical removal audit.
      await tx
        .update(caseLawDecisions)
        .set(reset.set)
        .where(
          and(reset.setWhere, sql`${caseLawDecisions.id} IN (${touched})`),
        );
    },
  },
  // An erased decision's identifiers answer no citation, so the arrivals
  // queued under it are withdrawn with them rather than drained; the removal
  // queues them again without a holder. One for a number it gave up earlier
  // names no holder and stays for the drain.
  case_law_citation_arrivals: {
    type: "remove",
    erase: async (
      tx: ExclusiveCitationGraphTransaction<Transaction>,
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
    ...copies(caseLawCitations.citingDecisionId),
    erase: async (
      tx: CaseLawRemovalTransaction,
      id: SafeId<"caseLawDecision">,
    ) => {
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
    ...copies(caseLawDecisionReviews.reviewingDecisionId),
    erase: async (tx: Transaction, id: SafeId<"caseLawDecision">) => {
      const unlink = replayWrite(caseLawDecisionReviews, {
        reviewedDecisionId: null,
      });
      // audit: skip — derived rows belong to the canonical redaction audit.
      await tx
        .update(caseLawDecisionReviews)
        .set(unlink.set)
        .where(
          and(
            unlink.setWhere,
            eq(caseLawDecisionReviews.reviewedDecisionId, id),
          ),
        );
    },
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

type Removal = "erasure" | "withdrawal";

const retainedMetadata = (
  metadata: Record<string, unknown>,
  event: Removal,
) => {
  const proceeding = czIsirProceedingFromMetadata(metadata);
  const sheet = metadata["sheetNumber"];
  const identifiers = decisionIdentifiersFromPersistedMetadata(metadata)?.map(
    ({ type, value }) => ({ type, value }),
  );
  const first = identifiers?.at(0);
  const retained = storeDecisionIdentifiersInMetadata(
    {
      ...(typeof sheet === "string" &&
        /^\d{1,32}$/u.test(sheet) && { sheetNumber: sheet }),
      ...(proceeding?.courtCode &&
        /^[A-Z0-9]{2,64}$/u.test(proceeding.courtCode) &&
        /^INS \d{1,20}\/\d{4}$/u.test(proceeding.fileMark) && {
          [CZ_ISIR_METADATA_KEY]: proceeding,
        }),
    },
    first && identifiers ? [first, ...identifiers.slice(1)] : undefined,
  );
  if (event === "withdrawal") {
    const archive = italianWithdrawalArchive(metadata["italianArchive"]);
    if (archive) {
      retained["italianArchive"] = archive;
    }
    // A second removal must still find this holder until its rebuild commits.
    // Only the publisher IDs participate in discovery, never the source URLs.
    const composed = metadata[DOCUMENT_SUPPLEMENTS_METADATA_KEY];
    if (Array.isArray(composed)) {
      const members = composed.flatMap((entry: unknown) =>
        isRecord(entry) && typeof entry["sourceDocumentId"] === "string"
          ? [{ sourceDocumentId: entry["sourceDocumentId"] }]
          : [],
      );
      if (members.length > 0) {
        retained[DOCUMENT_SUPPLEMENTS_METADATA_KEY] = members;
      }
    }
    const absorption = readDecisionAbsorption(
      metadata[ABSORBED_INTO_METADATA_KEY],
    );
    if (absorption) {
      retained[ABSORBED_INTO_METADATA_KEY] = absorption;
    }
    if (PARTIAL_OBSERVATION_KEY in metadata) {
      const flags = partialObservationFromMetadata(metadata);
      retained[PARTIAL_OBSERVATION_KEY] = {
        ...flags,
        isListingOnly: flags.detail === OBSERVATION_DETAIL.LISTING_ONLY,
      };
    }
    const ingestion = getCaseLawIngestionMetadata(metadata);
    if (ingestion) {
      const provenance = Object.fromEntries(
        Object.entries(ingestion).filter(
          ([key, value]) =>
            key === "sourceTier" || /^[a-f0-9]{64}$/u.test(value),
        ),
      );
      if (Object.keys(provenance).length > 0) {
        retained["ingestion"] = provenance;
      }
    }
  }
  return retained;
};

export const clearMarkedDecisionTx = async (
  tx: CaseLawRemovalTransaction,
  id: SafeId<"caseLawDecision">,
  event: Removal,
) => {
  const [row] = await tx
    .select()
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, id))
    .limit(1);
  if (!row) {
    return panic("Missing locked decision");
  }
  const preserved = await preserveRemovalFingerprintTx(tx, row);
  const write = replayWrite(caseLawDecisions, {
    metadata: retainedMetadata(row.metadata ?? {}, event),
    extractionWarnings: [],
    sharedTextRuleEvidence: null,
    reviewExtractionVersion: null,
    citationExtractionVersion: null,
    nssRegistryReferral: null,
    nssRegistryAgainstCases: null,
    nssRegistryAnnotation: null,
  });
  const removed = await removeCaseLawDerivedRowsTx(tx, id, event);
  // audit: skip — recorded by the owning removal.
  const changed = await tx
    .update(caseLawDecisions)
    .set(write.set)
    .where(and(eq(caseLawDecisions.id, id), write.setWhere))
    .returning({ id: caseLawDecisions.id });
  return preserved + removed + changed.length;
};

export const removeCaseLawDerivedRowsTx = async (
  tx: CaseLawRemovalTransaction,
  decisionId: SafeId<"caseLawDecision">,
  event: Removal | "removal" = "removal",
) => {
  await lockCaseLawSearchDocument(tx, decisionId);
  // Keep the targets visible to the deletion census inside the graph transaction.
  const deleteFrom = {
    [getTableName(caseLawDecisionAnchorRedirects)]:
      sql`DELETE FROM ${caseLawDecisionAnchorRedirects}`,
    [getTableName(caseLawDecisionJudges)]:
      sql`DELETE FROM ${caseLawDecisionJudges}`,
    [getTableName(caseLawDecisionMassime)]:
      sql`DELETE FROM ${caseLawDecisionMassime}`,
    [getTableName(caseLawStatuteCitationMemberships)]:
      sql`DELETE FROM ${caseLawStatuteCitationMemberships}`,
    [getTableName(caseLawProvisionCitations)]:
      sql`DELETE FROM ${caseLawProvisionCitations}`,
    [getTableName(caseLawSearchDocumentPreviewPassages)]:
      sql`DELETE FROM ${caseLawSearchDocumentPreviewPassages}`,
    [getTableName(caseLawSearchDocuments)]:
      sql`DELETE FROM ${caseLawSearchDocuments}`,
    [getTableName(caseLawCitationReviews)]:
      sql`DELETE FROM ${caseLawCitationReviews}`,
    [getTableName(caseLawCitationDoctrineReviews)]:
      sql`DELETE FROM ${caseLawCitationDoctrineReviews}`,
    [getTableName(caseLawCitations)]: sql`DELETE FROM ${caseLawCitations}`,
    [getTableName(caseLawDecisionReviews)]:
      sql`DELETE FROM ${caseLawDecisionReviews}`,
  };
  let total = 0;
  for (const store of Object.values(CASE_LAW_REMOVAL_STORES)) {
    if (event === "removal" && "erase" in store) {
      // db-await-in-loop: fixed store order preserves trigger and row-lock order.
      await store.erase(tx, decisionId);
    }
    if (store.type !== "copies") {
      continue;
    }
    const { owner, withdrawal } = store;
    const predicate =
      event === "withdrawal" ? withdrawalFilters[withdrawal] : sql`true`;
    for (;;) {
      // The physical address is consumed in the same statement under the owner lock.
      // audit: skip — covered by the removal audit.
      const rows = executedRows(
        // db-await-in-loop: each page removes its own continuation.
        await tx.execute(sql`
        ${deleteFrom[getTableName(store.table)]} WHERE ${store.table}.ctid IN (
          SELECT ctid FROM ${store.table}
          WHERE ${owner} = ${decisionId} AND ${predicate}
          LIMIT ${REMOVAL_PAGE}
        ) RETURNING 1
      `),
      );
      total += rows.length;
      if (rows.length < REMOVAL_PAGE) {
        break;
      }
    }
  }
  return total;
};
