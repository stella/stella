import { and, eq, sql } from "drizzle-orm";

import { replacedBlockAnchorsOf } from "@stll/legal-ast/anchor-redirects";
import { CitationDocument } from "@stll/legal-ast/document-ast";

import {
  caseLawCitationDoctrineReviews,
  caseLawCitationReviews,
  caseLawCitations,
  caseLawDecisionReviews,
  caseLawDecisions as d,
  caseLawDecisionSupplements,
  caseLawRereadItems as items,
  systemAuditRuns as audits,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { sameStoredCaseNumberKeySql } from "@/api/lib/case-law/case-number-match-key";
import {
  type ExclusiveCitationGraphTransaction,
  runExclusiveCitationGraphTransactionAfter,
} from "@/api/lib/case-law/citation-graph-transaction";
import { planDecisionAnchorMove } from "@/api/lib/case-law/decision-anchor-redirects";
import { writeDecisionResolution } from "@/api/lib/case-law/decision-resolution-write";
import { CITATION_REVIEW_ORIGIN } from "@/api/lib/case-law/polarity/consts";
import { replayRawWrite } from "@/api/lib/case-law/replay-write";
import { rereadRefusal } from "@/api/lib/case-law/reread-store";
import {
  currentRowSql,
  savedRows,
} from "@/api/lib/case-law/saved-decision-state";
import {
  lockCaseLawDecisionRowsForRemoval,
  lockCaseLawSourceRows,
} from "@/api/lib/db/aggregate-lock";
import { lockCorpusAddressesTx } from "@/api/lib/legal-search/corpus-address-holds";
import type { CorpusPayload } from "@/api/lib/legal-search/corpus-content-hash";
import { lockActiveCorpusProjectionSourceByIdTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

import { settleCaseLawCorpusMirrorTx } from "./pipeline/corpus-mirror";
import { storedScopeState } from "./pipeline/decision-plan";
import { hasPreparedUsableAst } from "./pipeline/decision-projection";
import { rewriteStoredDecisionCitationsTx } from "./pipeline/decision-row-update";
import { PRIOR_ROW_COLUMNS } from "./pipeline/prior-decision-state";
import { restoreSettledDecisions } from "./pipeline/settled-decision-restorer";
import {
  allocateSourceObservationOrder,
  BULK_LOAD_OBSERVATION,
} from "./pipeline/source-observation";
import { restoredColumns } from "./reread-columns";
import {
  AUDIT_ACTOR,
  contentDigest,
  graphDigest,
  liveMetadataKeys,
  type Phase,
  receipt,
  recordRereadTx,
  replacementProof,
  type RereadItem,
  savedProof,
} from "./reread-proof";
import type { RereadContext } from "./reread-run";
import {
  detachSupplementsLeftOut,
  lockSupplementTarget,
} from "./supplement-composition";

type Entry = typeof items.$inferSelect;
// The bulk restorer also writes graph versions and sync watermarks. Supply
// their locked values in PostgreSQL so timestamps retain microseconds.
const liveColumns = Object.fromEntries(
  Object.entries(PRIOR_ROW_COLUMNS).filter(
    ([key]) => !Object.hasOwn(restoredColumns, key),
  ),
);
const extraColumns = Object.fromEntries(
  Object.entries(restoredColumns).filter(
    ([key]) => !Object.hasOwn(PRIOR_ROW_COLUMNS, key),
  ),
);
type RestoreOptions = RereadItem & {
  apply: boolean;
  prior: Entry["priorSnapshot"];
  reason: Entry["priorClearReason"] | "alias";
  payload: CorpusPayload | null | undefined;
};
async function clearGraph(
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  { decisionId, runId }: RereadItem,
) {
  await rewriteStoredDecisionCitationsTx(tx, {
    decisionId,
    observedAt: new Date(),
    citations: {
      disposition: "legacy-graph",
      citingDecisionId: decisionId,
      references: [],
    },
  });
  const removed = await tx
    .delete(caseLawDecisionReviews)
    .where(eq(caseLawDecisionReviews.reviewingDecisionId, decisionId))
    .returning({ id: caseLawDecisionReviews.reviewingDecisionId });
  await recordSystemAudit(tx, "system:case-law-review-reconcile", {
    subject: runId,
    counts: {
      removedReviews: removed.length,
      writtenReviews: 0,
      resolvedReviews: 0,
      extractionVersions: 0,
    },
  });
}
async function restoreSupplements(
  tx: Transaction,
  sourceId: RereadContext["sourceId"],
  {
    decisionId,
    prior,
  }: RereadItem & { prior: NonNullable<Entry["priorSnapshot"]> },
) {
  await detachSupplementsLeftOut(tx, {
    decisionId,
    sourceId,
    supplements: [],
  });
  const links = sql`nullif(${prior.decisionState}::text::jsonb->'supplements','null'::jsonb)`;
  // audit: skip — restore only the original associations, never a reassigned supplement.
  const linked = await tx
    .update(caseLawDecisionSupplements)
    .set({ decisionId, mergedSourceHash: sql`link.value` })
    .from(sql`jsonb_each_text(${links}) link`)
    .where(
      and(
        eq(caseLawDecisionSupplements.sourceId, sourceId),
        sql`${caseLawDecisionSupplements.sourceDocumentId}=link.key and ${caseLawDecisionSupplements.decisionId} is null`,
      ),
    )
    .returning({ id: caseLawDecisionSupplements.sourceDocumentId });
  const [complete] = await tx
    .select({ ok: sql<boolean>`count(*)=${linked.length}` })
    .from(sql`jsonb_each_text(${links})`);
  if (!complete?.ok) {
    tx.rollback();
  }
}
const humanReview = (
  reviews:
    typeof caseLawCitationReviews | typeof caseLawCitationDoctrineReviews,
) =>
  sql`exists(select from ${reviews} where ${reviews.citingDecisionId}=${d.id}
    and ${reviews.origin}=${CITATION_REVIEW_ORIGIN.HUMAN_REVIEW}
    and exists(select from ${caseLawCitations} where ${caseLawCitations.citingDecisionId}=${d.id}
      and ${sameStoredCaseNumberKeySql(caseLawCitations.citationKey, reviews.citationKey)}))`;
const savedState = sql`(${items.priorSnapshot}->>'decisionState')::jsonb`;
const priorMetadata = sql`nullif(${savedState}->'row'->'metadata','null'::jsonb) - ${liveMetadataKeys}`;
const liveMetadata = sql`(select jsonb_object_agg(key,value) from jsonb_each(${d.metadata})
  where key=any(${liveMetadataKeys}))`;

export async function restoreDecision(
  { sourceId, scopedDb, corpus }: RereadContext,
  item: RestoreOptions,
) {
  const { decisionId, runId, apply, prior, payload } = item;
  if (!prior) {
    return item.reason ?? "missing";
  }
  const stored = await storedScopeState({ decisionId, scopedDb, corpus });
  const move =
    stored.type === "read" &&
    stored.row &&
    stored.ast &&
    hasPreparedUsableAst(stored.ast) &&
    payload &&
    hasPreparedUsableAst(payload.ast)
      ? {
          // Anchor planning depends on this AST alone. A clock bump while
          // reading objects must not invalidate an unchanged document.
          moved: stored.row.astS3Key
            ? sql`${d.astS3Key} is distinct from ${stored.row.astS3Key}`
            : sql`(${d.astS3Key} is not null or ${d.documentAst} is distinct from ${JSON.stringify(stored.row.documentAst)}::text::jsonb)`,
          anchors: planDecisionAnchorMove({
            decisionId,
            replaced: replacedBlockAnchorsOf(new CitationDocument(stored.ast)),
            current: new CitationDocument(payload.ast),
          }),
        }
      : null;
  const decisionIds = [decisionId];
  return await runExclusiveCitationGraphTransactionAfter(
    scopedDb,
    async (tx) => {
      if (apply) {
        await lockCorpusAddressesTx(tx, [
          prior.textS3Key,
          prior.normalizedS3Key,
          prior.astS3Key,
        ]);
      }
    },
    async (tx) => {
      if (apply) {
        await lockCaseLawSourceRows({
          tx,
          sourceIds: [sourceId],
          strength: "update",
        });
        const [target] = await tx
          .select({ language: d.language })
          .from(d)
          .where(eq(d.id, decisionId));
        if (target) {
          await lockSupplementTarget(tx, {
            sourceId,
            court: prior.court,
            caseNumber: prior.caseNumber,
            language: target.language,
          });
        }
        await lockCaseLawDecisionRowsForRemoval({ tx, decisionIds });
      }
      const order = sql`(i.prior_state->>'newObservationOrder')::bigint`;
      const proof = (phase: Phase) =>
        sql`(select subject from ${audits} where id=${receipt(runId, decisionId, phase)} and actor=${AUDIT_ACTOR})`;
      const changedGraph = sql<boolean>`(${savedState}->>'graph') is distinct from ${graphDigest}`;
      const [row] = await tx
        .select({
          changedGraph,
          links: sql<number>`(select count(*)::int from ${caseLawCitations} where ${caseLawCitations.citingDecisionId}=${d.id})`,
          reviews: sql<number>`(select count(*)::int from ${caseLawDecisionReviews} where ${caseLawDecisionReviews.reviewingDecisionId}=${d.id})`,
          restoreState: sql<string>`jsonb_set(${savedState}, '{row}',
            (${savedState}->'row') || jsonb_build_object('metadata',
              coalesce(coalesce(${priorMetadata},'{}'::jsonb) || ${liveMetadata}, ${priorMetadata})) || ${currentRowSql(liveColumns)} ||
              case when ${changedGraph} then '{"citationExtractionVersion":null,"reviewExtractionVersion":null}'::jsonb else '{}'::jsonb end)::text`,
          mirror: d.corpusMirrorStatus,
          persistedSourceHash: d.sourceHash,
          observationOrder: d.sourceObservationOrder,
          fulltextBytes: d.fulltextBytes,
          reason: sql<string | null>`(
   with later as (
     select i.run_id, i.prior_state->>'decisionState' as before, a.subject, ${order} as position
     from ${items} i left join ${audits} a on a.id=${receipt(sql`i.run_id`, decisionId, "restored")}
     where i.decision_id=${decisionId} and i.prior_state is not null and ${order}>${prior.newObservationOrder}::bigint
   ), successor as (select * from later order by position limit 1)
   select case
     when ${rereadRefusal} is not null then ${rereadRefusal}
     when ${changedGraph} and (${humanReview(caseLawCitationReviews)} or ${humanReview(caseLawCitationDoctrineReviews)}) then 'human_review'
     when ${items.priorClearReason} is not null then ${items.priorClearReason}
     when ${items.priorExpiresAt}<=clock_timestamp() then 'expired'
     when ${items.priorSnapshot}->>'decisionState' is distinct from ${prior.decisionState} then 'newer_write'
     when ${proof("restored")} is not null then
       case when ${proof("restored")} = ${runId}::text || '/' || ${replacementProof.writtenDigest}
         then 'already_restored' else 'changed_after_restore' end
     when exists(select from later where subject is null) then 'later_reread'
     when exists(select from successor where subject <> run_id::text || '/' || ${replacementProof.writtenDigest}) then 'newer_write'
     when coalesce(${proof("written")}, ${runId}::text || '/' || (${savedProof})) is distinct from ${runId}::text || '/' || coalesce((select ${contentDigest(sql`before::jsonb->'row'`)} from successor),${replacementProof.writtenDigest}) then 'newer_write'
     when ${d.corpusMirrorStatus}='pending' and ${d.sourceObservationOrder} is distinct from ${prior.newObservationOrder}::bigint then 'newer_write'
     when ${move?.moved ?? false} then 'newer_write'
   end)`,
        })
        .from(d)
        .innerJoin(items, eq(items.decisionId, d.id))
        .where(
          and(
            eq(items.runId, runId),
            eq(d.id, decisionId),
            eq(d.sourceId, sourceId),
          ),
        );
      if (!row || row.reason) {
        return row?.reason ?? "missing";
      }
      if (!payload || !prior.contentHash || !move) {
        return "unreadable";
      }
      const removed = row.changedGraph
        ? {
            removedLinks: row.links,
            removedReviews: row.reviews,
          }
        : null;
      if (!apply) {
        return removed
          ? { reason: "eligible_links_pending", ...removed }
          : "eligible";
      }
      const projectionLock = await lockActiveCorpusProjectionSourceByIdTx(tx, {
        family: "case_law",
        sourceId,
      });
      const observation = await allocateSourceObservationOrder({
        scopedDb: async (work) => await work(tx),
        sourceId,
        leaseToken: BULK_LOAD_OBSERVATION,
      });
      // Close the interrupted upload as inline-only. The same transaction
      // replaces it with the saved files under a newer observation fence.
      if (
        row.mirror === "pending" &&
        (row.observationOrder === null ||
          !(await settleCaseLawCorpusMirrorTx({
            tx,
            decisionId,
            sourceId,
            persistedSourceHash: row.persistedSourceHash,
            observationOrder: row.observationOrder,
            mirrorCarriesDocument: true,
            mode: corpus.mode,
            written: null,
            fulltextBytes: row.fulltextBytes,
          })))
      ) {
        return tx.rollback();
      }
      const save = { decisionId, state: row.restoreState };
      const saved = savedRows([save], extraColumns);
      const values = Object.fromEntries(
        Object.keys(extraColumns).map((k) => [
          k,
          sql`prior.${sql.identifier(k)}`,
        ]),
      );
      await writeDecisionResolution(
        tx,
        decisionIds,
        async (rowTx) => {
          // audit: skip — recordRereadTx records this restoration in the same transaction.
          await replayRawWrite({
            table: d,
            values,
            operation: { kind: "update", from: saved.relation },
            predicate: eq(d.id, decisionId),
          }).execute({ kind: "drizzle", connection: rowTx });
          return { value: null, written: new Set(decisionIds) };
        },
        { holderReopen: "keep-links" },
      );
      if (row.changedGraph) {
        await clearGraph(tx, item);
      }
      await restoreSupplements(tx, sourceId, { runId, decisionId, prior });
      const result = await restoreSettledDecisions({
        tx,
        sourceId,
        projectionLock,
        order: observation,
        restorations: [
          {
            ...save,
            payload: { ...payload, contentHash: prior.contentHash },
            redirects: { type: "restored", move: move.anchors },
          },
        ],
      });
      if (result.type !== "restored") {
        return tx.rollback();
      }
      await recordRereadTx(tx, item, removed ?? "restored");
      return removed
        ? { reason: "restored_links_pending", ...removed }
        : "restored";
    },
  );
}
