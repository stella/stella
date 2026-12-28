/**
 * The one way a case-law decision row is removed.
 *
 * Stella never removes a decision it serves: a publisher's takedown redacts
 * the row and keeps it as a tombstone, and a republished duplicate is retired
 * behind an alias. Removal is for a row that should never have existed, such
 * as an import that is rolled back. The publisher may list that record again,
 * and a fresh import must then be able to write it. A redacted row would answer
 * that import as taken down, so the row itself has to go.
 *
 * The caller runs the public erasure (`redactCaseLawDecision`) first, so the
 * row arrives redacted, with its search documents, corpus objects and
 * projection desired state already erased. This removal then, in the caller's
 * transaction (admitted to the citation graph exclusive, as publisher
 * removal is), takes the locks in the erasure's and ingestion's order
 * (republication, the identities ingestion can resolve to the row, the row)
 * and refuses if those identities moved meanwhile. Under them it:
 *
 * 1. refuses a row that is not erased, whose erasure recorded a cause other
 *    than an import rollback (a takedown or personal data are final, and an
 *    erasure recorded before causes were is not removable), whose erasure
 *    left work behind
 *    (stored object pointers, recovery items, owned withdrawal holds, pack
 *    pointers, an active upload), that is part of an alias, that holds
 *    content another publisher record supplies (supplements, hosted
 *    attachments), or that a matter links (`decisionMatterLinkExistsSql`, an
 *    owner-side read across every tenant: a link and its note are the user's,
 *    and its key restricts the delete as well);
 * 2. refuses while any registered projection generation still has the
 *    decision's erasure pending (`corpusProjectionRemovalIsPendingTx`). The
 *    projection worker can settle an erasure only while it is still desired,
 *    and an index document whose row is gone could still be served;
 * 3. inside the decision's resolution write (`writeDecisionResolution`),
 *    removes the derived rows (`removeCaseLawDerivedRowsTx`, which withdraws
 *    the citations other decisions resolved to it and answers them again
 *    among the decisions that remain) and the publisher identities that name
 *    the decision. Those carry no foreign key. Left behind, a fallback
 *    identity pointing at a missing row and a later import's row for the same
 *    key make identity resolution refuse that key for good;
 * 4. deletes the row in the same resolution write, so the owner sees the
 *    holder go and queues its old identifiers as arrivals. Foreign keys
 *    cascade to the remaining dependants, and `CASE_LAW_DECISION_ROW_REMOVAL`
 *    records what happens to each reference that has no foreign key. The
 *    same write records the id in `case_law_removed_decisions`, so
 *    `case_law_withdrawal_status` keeps listing the decision as withdrawn,
 *    and writes the removal's `remove` row on `case_law_index_jobs`,
 *    naming the caller's run and the erasure it relied on. The trail has no
 *    key on the decision, so the erasure's own rows stay too.
 *
 * Tenant rows never go with the row: a matter link refuses the removal, and
 * the copies that name the decision without a foreign key (chat subjects,
 * reader annotations and answers, research answers) keep the id and their
 * content, and their readers keep masking it as withdrawn through the
 * recorded id. A refusal writes nothing.
 */

import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";

import {
  caseLawCorpusPackRefs,
  caseLawDecisionAliases,
  caseLawDecisionFallbackIdentities,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawDecisionSupplements,
  caseLawHeldDecisionAttachments,
  caseLawIndexJobs,
  caseLawRemovalReconciliationItems,
  caseLawRemovedDecisions,
  caseLawWithdrawalHolds,
} from "@/api/db/schema";
import type { CaseLawErasureReason } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { lockSourceIdentitiesTx } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import { decisionMatterLinkExistsSql } from "@/api/handlers/case-law/matter-links/decision-reference";
import { removeCaseLawDerivedRowsTx } from "@/api/handlers/case-law/removal-stores";
import type { SafeId } from "@/api/lib/branded-types";
import type { ExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import {
  lockCaseLawDecisionRowsForRemoval,
  lockCaseLawFallbackIdentities,
  lockCaseLawRepublication,
} from "@/api/lib/db/aggregate-lock";
import { activeCaseLawCorpusUploadExistsSql } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { recordCaseLawDecisionRemovalAuditEvent } from "@/api/lib/legal-search/corpus-index-job-audit";
import { corpusProjectionRemovalIsPendingTx } from "@/api/lib/legal-search/corpus-index-projection-erasure-store";
import { WITHDRAWAL_HOLD_OWNERS } from "@/api/lib/legal-search/withdrawal-hold-state";

const CASE_LAW_DECISION_REMOVAL_REFUSALS = [
  "not-found",
  "identities-changed",
  "not-erased",
  "not-import-rollback",
  "erasure-unsettled",
  "aliased",
  "holds-publisher-content",
  "matter-linked",
  "removal-pending",
] as const;

type CaseLawDecisionRemovalRefusal =
  (typeof CASE_LAW_DECISION_REMOVAL_REFUSALS)[number];

export type CaseLawDecisionRemoval =
  | { type: "removed" }
  | { type: "refused"; reason: CaseLawDecisionRemovalRefusal };

/**
 * Why the caller removes the row. Only an import rolled back: its run is
 * recorded on the removal's `remove` row, and the decision's erasure must
 * have recorded the same cause (`import_rollback`).
 */
export type CaseLawDecisionRemovalCause = {
  type: "import-rollback";
  runId: SafeId<"systemScriptRun">;
};

type RowRemovalDisposition =
  | "removed"
  | "refused-while-present"
  | "settled-first"
  | "cleared-by-erasure"
  | "kept";

type RowRemovalEntry = {
  table: string;
  type: RowRemovalDisposition;
  reason: string;
};

/**
 * What removing the row does to each table that names a decision without a
 * foreign key, to each tenant table that names one at all, and to each store
 * the erasure keeps as a tombstone. Corpus foreign-key dependants follow their
 * `ON DELETE` action; a tenant's foreign key restricts the delete and refuses
 * the removal. `decision-removal.test.ts` fails when such a table has no row
 * here, so a new reference cannot be left behind silently.
 */
export const CASE_LAW_DECISION_ROW_REMOVAL: readonly RowRemovalEntry[] = [
  {
    table: "case_law_decisions",
    type: "removed",
    reason: "The row itself, deleted last.",
  },
  {
    table: "case_law_decision_source_identities",
    type: "removed",
    reason:
      "Deleted here, so a later import of the publisher id inserts a fresh row instead of resolving to the missing one.",
  },
  {
    table: "case_law_decision_fallback_identities",
    type: "removed",
    reason:
      "Deleted here: a fallback key left pointing at a missing row would conflict with a later import's row for the same key.",
  },
  {
    table: "case_law_decision_retired_slugs",
    type: "cleared-by-erasure",
    reason:
      "The slug trigger clears the history at redaction. Physical removal also cascades.",
  },
  {
    table: "case_law_decision_aliases",
    type: "refused-while-present",
    reason:
      "An alias keeps the id resolvable, so a retired or canonical decision is retired, never removed.",
  },
  {
    table: "case_law_decision_alias_moved_identities",
    type: "refused-while-present",
    reason: "Written only together with an alias, which refuses the removal.",
  },
  {
    table: "case_law_matter_links",
    type: "refused-while-present",
    reason:
      "A link and its note are the user's: the removal refuses while any matter links the decision, and the key restricts the delete.",
  },
  ...[
    "case_law_research_answers",
    "chat_message_revisions",
    "chat_message_search_documents",
    "chat_messages",
    "chat_run_log_entries",
    "chat_run_logs",
    "chat_subagent_runs",
    "chat_thread_compactions",
    "chat_thread_search_documents",
    "chat_thread_search_preview_passages",
    "chat_threads",
    "legal_reader_annotations",
    "legal_reader_answer_messages",
    "legal_reader_answers",
    "skill_builds",
  ].map((table): RowRemovalEntry => ({
    table,
    type: "kept",
    reason:
      "A tenant's copy names the decision without a foreign key, so no delete reaches it: the row and its content stay, read as withdrawn through the recorded removal.",
  })),
  {
    table: "case_law_reread_items",
    type: "kept",
    reason:
      "Listed decision ids in sealed re-read runs outlive a deleted decision without a foreign key; a trigger clears kept prior_state on delete.",
  },
  {
    table: "case_law_held_decision_attachments",
    type: "refused-while-present",
    reason:
      "Another publisher record supplies the attachment the decision hosts.",
  },
  {
    table: "case_law_removal_reconciliation_items",
    type: "refused-while-present",
    reason: "The erasure still has recovery work; it settles first.",
  },
  {
    table: "case_law_withdrawal_holds",
    type: "refused-while-present",
    reason:
      "Holds the decision owns outlive its redaction until each judgment it withheld is rebuilt. Holds on the decision itself cascade.",
  },
  {
    table: "case_law_corpus_pack_refs",
    type: "refused-while-present",
    reason:
      "The erasure's pointer cleanup drops them; one left means its corpus work is unfinished.",
  },
  {
    table: "case_law_corpus_upload_intents",
    type: "refused-while-present",
    reason:
      "An active upload means the erasure's corpus work is unfinished. Cleanup intents name objects for their worker and never read the row.",
  },
  {
    table: "corpus_index_projection_states",
    type: "settled-first",
    reason:
      "Removal waits until every registered generation has settled the erasure (`corpusProjectionRemovalIsPendingTx`); the settled states stay as its record.",
  },
  {
    table: "corpus_index_projection_intents",
    type: "settled-first",
    reason: "Removal waits until no intent for the decision is outstanding.",
  },
  {
    table: "corpus_index",
    type: "settled-first",
    reason: "The index documents are gone once the projection erasure settled.",
  },
  {
    table: "case_law_calendar_projections",
    type: "removed",
    reason:
      "Keeps an unpublished entry for the redacted row; its `AFTER DELETE` trigger on `case_law_decisions` deletes it with the row.",
  },
  {
    table: "case_law_population_projections",
    type: "removed",
    reason:
      "Keeps an unpublished entry for the redacted row; its `AFTER DELETE` trigger on `case_law_decisions` deletes it with the row.",
  },
  {
    table: "case_law_search_document_preview_passages",
    type: "cleared-by-erasure",
    reason: "Cascades from the search documents the erasure removed.",
  },
  {
    table: "case_law_citation_key_reopens",
    type: "kept",
    reason:
      "A queued key's holder is a position in the drain's walk, which continues past a missing row; the drain deletes the entry when the key is done.",
  },
  {
    table: "case_law_removed_decisions",
    type: "kept",
    reason:
      "The removal's record of the id, written with the delete; it keeps every copy of the decision withdrawn.",
  },
  {
    table: "case_law_sources",
    type: "kept",
    reason: "The source outlives its decisions.",
  },
  {
    table: "case_law_corpus_tombstones",
    type: "kept",
    reason: "Records the erased corpus objects; it must outlive the row.",
  },
  {
    table: "corpus_objects",
    type: "kept",
    reason: "Erased or tombstoned by `eraseCorpusObjects` before removal.",
  },
  {
    table: "case_law_dropped_copies",
    type: "kept",
    reason:
      "The erasure denied what it could; a row left names an object whose removal is still owed.",
  },
  {
    table: "case_law_saved_states",
    type: "kept",
    reason:
      "A row left names a saved state the erased decision is still to be taken out of.",
  },
  {
    table: "case_law_raw_sweeps",
    type: "kept",
    reason: "The raw sweep ledger names objects, not the row.",
  },
  {
    table: "case_law_isir_attachment_raw",
    type: "kept",
    reason:
      "Its sweep deletes an object no live decision references; a removed host leaves none.",
  },
  {
    table: "case_law_sitemap_country_generations",
    type: "kept",
    reason: "Invalidated by the erasure; it names no decision row.",
  },
  {
    table: "case_law_analysis_failures",
    type: "kept",
    reason: "Diagnostics; the foreign key cascades them with the row.",
  },
  {
    table: "case_law_index_jobs",
    type: "kept",
    reason:
      "The append-only trail of what left the corpus, the removal's own row included; it has no key on the decision.",
  },
  {
    table: "case_law_provision_extractions",
    type: "kept",
    reason: "Lifecycle state; the foreign key cascades it.",
  },
  {
    table: "case_law_sitemap_touches",
    type: "kept",
    reason:
      "A change log; its fold reads the row through a left join and treats a missing row as unpublished.",
  },
  {
    table: "document_citations",
    type: "kept",
    reason:
      "The citation text belongs to the matter document; reads left-join published decisions by nullable decision_id so withdrawn decisions yield no link or id.",
  },
  {
    table: "library_citation_occurrences",
    type: "kept",
    reason:
      "Internal library citation reference; stores the book's own citation text and left-joins published decisions by nullable target_decision_id.",
  },
  {
    table: "case_law_ranking_signal_changes",
    type: "kept",
    reason:
      "A change log; its drain drops a claimed decision the source read no longer finds.",
  },
  {
    table: "corpus_change_log",
    type: "kept",
    reason:
      "Append-only and pruned below the routes' proved horizon; it records changes by decision id, not the row.",
  },
  {
    table: "case_law_replay_blocked",
    type: "kept",
    reason:
      "The raw key suppresses retries of that exact generation. Replay reads only the shown decision's current key.",
  },
  {
    table: "case_law_replay_batches",
    type: "kept",
    reason:
      "The raw key binds the reservation to its input. Replay requires a shown decision with the same current key.",
  },
  {
    table: "eu_completion_receipts",
    type: "kept",
    reason:
      "Its runner stops a receipt for review once the decision is missing or redacted; erasure already did the latter.",
  },
  {
    table: "case_law_citation_authority_sweep",
    type: "kept",
    reason:
      "A walk cursor and the ids its last pass skipped; the next pass drops an id that is gone.",
  },
  ...[
    "case_law_citation_resolution_census_runs",
    "case_law_citation_resolution_progress",
    "case_law_decision_identifier_backfills",
    "case_law_provision_repair_cursors",
    "case_law_provision_scope_transitions",
    "case_law_statute_citation_count_state",
  ].map((table): RowRemovalEntry => ({
    table,
    type: "kept",
    reason: "A walk cursor, not a reference.",
  })),
];

const refused = (
  reason: CaseLawDecisionRemovalRefusal,
): CaseLawDecisionRemoval => ({
  type: "refused",
  reason,
});

const exists = (query: SQLWrapper) => sql<boolean>`EXISTS (${query})`;

type IdentityKey = {
  kind: "source" | "fallback";
  sourceId: SafeId<"caseLawSource">;
  key: string;
};

/**
 * Every identity ingestion can resolve to the decision: its own publisher
 * document id, its publisher identities and its fallback keys, sorted. `null`
 * when the row is gone.
 */
const readIdentityKeysTx = async (
  tx: Transaction,
  decisionId: SafeId<"caseLawDecision">,
): Promise<IdentityKey[] | null> => {
  const [decision] = await tx
    .select({
      sourceId: caseLawDecisions.sourceId,
      sourceDocumentId: caseLawDecisions.sourceDocumentId,
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, decisionId));
  if (decision === undefined) {
    return null;
  }
  const [sources, fallbacks] = await Promise.all([
    tx
      .select({
        sourceId: caseLawDecisionSourceIdentities.sourceId,
        key: caseLawDecisionSourceIdentities.sourceDocumentId,
      })
      .from(caseLawDecisionSourceIdentities)
      .where(eq(caseLawDecisionSourceIdentities.decisionId, decisionId)),
    tx
      .select({
        sourceId: caseLawDecisionFallbackIdentities.sourceId,
        key: caseLawDecisionFallbackIdentities.identityKey,
      })
      .from(caseLawDecisionFallbackIdentities)
      .where(eq(caseLawDecisionFallbackIdentities.decisionId, decisionId)),
  ]);
  const keys = new Map<string, IdentityKey>();
  for (const identity of [
    ...(decision.sourceDocumentId === null
      ? []
      : [
          {
            kind: "source" as const,
            sourceId: decision.sourceId,
            key: decision.sourceDocumentId,
          },
        ]),
    ...sources.map((row) => ({ kind: "source" as const, ...row })),
    ...fallbacks.map((row) => ({ kind: "fallback" as const, ...row })),
  ]) {
    keys.set(JSON.stringify(identity), identity);
  }
  return [...keys.entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([, identity]) => identity);
};

/**
 * Lock the identities in ingestion's order (publisher identities, then
 * fallback keys, each source's keys sorted), so an import resolving one of
 * them either finishes before the removal reads them or starts after the
 * row is gone.
 */
const lockIdentityKeysTx = async (
  tx: Transaction,
  identities: readonly IdentityKey[],
): Promise<void> => {
  for (const kind of ["source", "fallback"] as const) {
    const bySource = Map.groupBy(
      identities.filter((identity) => identity.kind === kind),
      ({ sourceId }) => sourceId,
    );
    const groups = [...bySource].toSorted(([a], [b]) => (a < b ? -1 : 1));
    for (const [sourceId, group] of groups) {
      const keys = group.map(({ key }) => key);
      // One bounded lock set per source, sources in sorted order.
      await (kind === "source"
        ? lockSourceIdentitiesTx(tx, sourceId, keys.toSorted())
        : lockCaseLawFallbackIdentities({
            tx,
            sourceId,
            identityKeys: keys,
          }));
    }
  }
};

/**
 * Remove an erased decision row and the identities that name it. Runs inside
 * the caller's transaction, admitted to the citation graph exclusive before
 * any lock here; a refusal leaves every row as it was.
 */
const IMPORT_ROLLBACK =
  "import_rollback" as const satisfies CaseLawErasureReason;

/** A succeeded `redact` row of the decision `decisionId` names. */
const succeededErasureOf = (decisionId: SQLWrapper) =>
  and(
    sql`${caseLawIndexJobs.decisionId} = ${decisionId}`,
    eq(caseLawIndexJobs.operation, "redact"),
    eq(caseLawIndexJobs.status, "succeeded"),
  );

type DeleteErasedDecisionOptions = {
  tx: ExclusiveCitationGraphTransaction<Transaction>;
  decisionId: SafeId<"caseLawDecision">;
  runId: SafeId<"systemScriptRun">;
  erasureJobId: SafeId<"caseLawIndexJob">;
};

const deleteErasedDecisionTx = async ({
  tx,
  decisionId,
  runId,
  erasureJobId,
}: DeleteErasedDecisionOptions): Promise<void> => {
  // The derived rows, the identities and the row go in one resolution write:
  // the owner sees the holder leave, so citations of it are answered again
  // among the decisions that remain and its old identifiers queue as arrivals.
  await writeDecisionResolution(
    tx,
    [decisionId],
    async (removalTx) => {
      await removeCaseLawDerivedRowsTx(removalTx, decisionId);
      await removalTx
        .delete(caseLawDecisionSourceIdentities)
        .where(eq(caseLawDecisionSourceIdentities.decisionId, decisionId));
      await removalTx
        .delete(caseLawDecisionFallbackIdentities)
        .where(eq(caseLawDecisionFallbackIdentities.decisionId, decisionId));
      const removed = await removalTx
        .delete(caseLawDecisions)
        .where(eq(caseLawDecisions.id, decisionId))
        .returning({ id: caseLawDecisions.id });
      if (removed.length > 0) {
        // Copies that name the decision read it as withdrawn from here on
        // (`case_law_withdrawal_status`), as they did while the row was erased.
        await removalTx
          .insert(caseLawRemovedDecisions)
          .values(removed.map(({ id }) => ({ decisionId: id })))
          // No target: one needs SELECT, which the ingestion role lacks.
          .onConflictDoNothing();
        // The trail keeps the erasure's rows, and records the removal beside
        // them: the run and the erasure it relied on.
        await recordCaseLawDecisionRemovalAuditEvent(removalTx, {
          operation: "remove",
          decisionId,
          runId,
          erasureJobId,
        });
      }
      return { value: undefined, written: writtenDecisions(removed) };
    },
    { countedInputs: "kept" },
  );
};

export const removeErasedCaseLawDecisionTx = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  decisionId: SafeId<"caseLawDecision">,
  cause: CaseLawDecisionRemovalCause,
): Promise<CaseLawDecisionRemoval> => {
  // After the graph, the erasure's order: republication, identities, then
  // the row.
  await lockCaseLawRepublication({ tx, mode: "shared" });
  const identities = await readIdentityKeysTx(tx, decisionId);
  if (identities === null) {
    return refused("not-found");
  }
  await lockIdentityKeysTx(tx, identities);
  await lockCaseLawDecisionRowsForRemoval({ tx, decisionIds: [decisionId] });
  const locked = await readIdentityKeysTx(tx, decisionId);
  if (locked === null) {
    return refused("not-found");
  }
  if (JSON.stringify(locked) !== JSON.stringify(identities)) {
    return refused("identities-changed");
  }
  const probe = { one: sql`1` };
  const [state] = await tx
    .select({
      erased: sql<boolean>`${caseLawDecisions.redactedAt} IS NOT NULL`,
      // The erasure's latest success, and whether any success recorded a
      // cause other than an import rollback (none, on erasures recorded
      // before the cause was).
      erasureJobId: sql<SafeId<"caseLawIndexJob"> | null>`(${tx
        .select({ id: caseLawIndexJobs.id })
        .from(caseLawIndexJobs)
        .where(succeededErasureOf(caseLawDecisions.id))
        .orderBy(desc(caseLawIndexJobs.createdAt), desc(caseLawIndexJobs.id))
        .limit(1)})`,
      erasedOtherwise: exists(
        tx
          .select(probe)
          .from(caseLawIndexJobs)
          .where(
            and(
              succeededErasureOf(caseLawDecisions.id),
              sql`${caseLawIndexJobs.erasureReason} IS DISTINCT FROM ${IMPORT_ROLLBACK}`,
            ),
          ),
      ),
      objectPointers: sql<boolean>`(
        ${caseLawDecisions.textS3Key} IS NOT NULL
        OR ${caseLawDecisions.normalizedS3Key} IS NOT NULL
        OR ${caseLawDecisions.astS3Key} IS NOT NULL
        OR ${caseLawDecisions.sourceRawS3Key} IS NOT NULL
      )`,
      identityRaw: exists(
        tx
          .select(probe)
          .from(caseLawDecisionSourceIdentities)
          .where(
            and(
              eq(
                caseLawDecisionSourceIdentities.decisionId,
                caseLawDecisions.id,
              ),
              isNotNull(caseLawDecisionSourceIdentities.sourceRawS3Key),
            ),
          ),
      ),
      recoveryItems: exists(
        tx
          .select(probe)
          .from(caseLawRemovalReconciliationItems)
          .where(
            and(
              eq(
                caseLawRemovalReconciliationItems.sourceId,
                caseLawDecisions.sourceId,
              ),
              eq(
                caseLawRemovalReconciliationItems.decisionId,
                caseLawDecisions.id,
              ),
            ),
          ),
      ),
      ownedHolds: exists(
        tx
          .select(probe)
          .from(caseLawWithdrawalHolds)
          .where(
            and(
              inArray(caseLawWithdrawalHolds.ownerKind, WITHDRAWAL_HOLD_OWNERS),
              eq(caseLawWithdrawalHolds.ownerDecisionId, caseLawDecisions.id),
            ),
          ),
      ),
      packRefs: exists(
        tx
          .select(probe)
          .from(caseLawCorpusPackRefs)
          .where(eq(caseLawCorpusPackRefs.decisionId, caseLawDecisions.id)),
      ),
      activeUpload: activeCaseLawCorpusUploadExistsSql(caseLawDecisions.id),
      retired: exists(
        tx
          .select(probe)
          .from(caseLawDecisionAliases)
          .where(
            eq(caseLawDecisionAliases.retiredDecisionId, caseLawDecisions.id),
          ),
      ),
      canonical: exists(
        tx
          .select(probe)
          .from(caseLawDecisionAliases)
          .where(
            eq(caseLawDecisionAliases.canonicalDecisionId, caseLawDecisions.id),
          ),
      ),
      supplements: exists(
        tx
          .select(probe)
          .from(caseLawDecisionSupplements)
          .where(
            eq(caseLawDecisionSupplements.decisionId, caseLawDecisions.id),
          ),
      ),
      matterLinked: decisionMatterLinkExistsSql(caseLawDecisions.id),
      hostedAttachments: exists(
        tx
          .select(probe)
          .from(caseLawHeldDecisionAttachments)
          .where(
            eq(
              caseLawHeldDecisionAttachments.hostDecisionId,
              caseLawDecisions.id,
            ),
          ),
      ),
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, decisionId));
  if (state === undefined) {
    return refused("not-found");
  }
  if (!state.erased) {
    return refused("not-erased");
  }
  if (state.erasedOtherwise) {
    return refused("not-import-rollback");
  }
  const { erasureJobId } = state;
  if (erasureJobId === null) {
    // Erased, but its success is not recorded yet.
    return refused("erasure-unsettled");
  }
  if (
    state.objectPointers ||
    state.identityRaw ||
    state.recoveryItems ||
    state.ownedHolds ||
    state.packRefs ||
    state.activeUpload
  ) {
    return refused("erasure-unsettled");
  }
  if (state.retired || state.canonical) {
    return refused("aliased");
  }
  if (state.supplements || state.hostedAttachments) {
    return refused("holds-publisher-content");
  }
  if (state.matterLinked) {
    return refused("matter-linked");
  }
  if (await corpusProjectionRemovalIsPendingTx(tx, [decisionId])) {
    return refused("removal-pending");
  }

  await deleteErasedDecisionTx({
    tx,
    decisionId,
    runId: cause.runId,
    erasureJobId,
  });
  return { type: "removed" };
};
