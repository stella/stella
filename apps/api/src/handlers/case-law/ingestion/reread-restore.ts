import { and, eq, getColumns, sql } from "drizzle-orm";

import { replacedBlockAnchorsOf } from "@stll/legal-ast/anchor-redirects";
import { CitationDocument } from "@stll/legal-ast/document-ast";

import {
  caseLawDecisions as d,
  caseLawRereadItems as items,
  systemAuditRuns as audits,
} from "@/api/db/schema";
import { runExclusiveCitationGraphTransactionAfter } from "@/api/lib/case-law/citation-graph-transaction";
import { planDecisionAnchorMove } from "@/api/lib/case-law/decision-anchor-redirects";
import { writeDecisionResolution } from "@/api/lib/case-law/decision-resolution-write";
import { loadableDecisionSql } from "@/api/lib/case-law/loadable-decision";
import { replayRawWrite } from "@/api/lib/case-law/replay-write";
import { savedRows } from "@/api/lib/case-law/saved-decision-state";
import {
  lockCaseLawDecisionRowsForRemoval,
  lockCaseLawSourceRows,
} from "@/api/lib/db/aggregate-lock";
import { timestampMatchesCasToken } from "@/api/lib/db/timestamp-cas";
import { lockCorpusAddressesTx } from "@/api/lib/legal-search/corpus-address-holds";
import type { CorpusPayload } from "@/api/lib/legal-search/corpus-content-hash";
import { lockActiveCorpusProjectionSourceByIdTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";

import { settleCaseLawCorpusMirrorTx } from "./pipeline/corpus-mirror";
import { storedScopeState } from "./pipeline/decision-plan";
import { hasPreparedUsableAst } from "./pipeline/decision-projection";
import { PRIOR_ROW_COLUMNS } from "./pipeline/prior-decision-state";
import { restoreSettledDecisions } from "./pipeline/settled-decision-restorer";
import {
  allocateSourceObservationOrder,
  BULK_LOAD_OBSERVATION,
} from "./pipeline/source-observation";
import {
  AUDIT_ACTOR,
  digest,
  type Phase,
  receipt,
  recordRereadTx,
  type RereadItem,
  savedProof,
  state,
} from "./reread-proof";
import type { RereadContext } from "./reread-run";

type Entry = typeof items.$inferSelect;
const columns = getColumns(d);
type RestoreOptions = RereadItem & {
  apply: boolean;
  prior: Entry["priorSnapshot"];
  reason: Entry["priorClearReason"];
  payload: CorpusPayload | null | undefined;
};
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
          token: stored.row.updateToken,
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
        await lockCaseLawDecisionRowsForRemoval({ tx, decisionIds });
      }
      const order = sql`(i.prior_state->>'newObservationOrder')::bigint`;
      const proof = (phase: Phase) =>
        sql`(select subject from ${audits} where id=${receipt(runId, decisionId, phase)} and actor=${AUDIT_ACTOR})`;
      const [row] = await tx
        .select({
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
     when ${d.redactedAt} is not null then 'erased'
     when ${d.textWithdrawnAt} is not null then 'withdrawn'
     when not ${loadableDecisionSql(d)} then 'retired'
     when ${items.priorClearReason} is not null then ${items.priorClearReason}
     when ${items.priorExpiresAt}<=clock_timestamp() then 'expired'
     when ${items.priorSnapshot}->>'decisionState' is distinct from ${prior.decisionState} then 'newer_write'
     when ${proof("restored")} is not null then 'already_restored'
     when exists(select from later where subject is null) then 'later_reread'
     when exists(select from successor where subject <> run_id::text || '/' || ${digest(state)}) then 'newer_write'
     when coalesce(${proof("written")}, ${runId}::text || '/' || (${savedProof})) is distinct from ${runId}::text || '/' || ${digest(sql`coalesce((select before from successor),${state})`)} then 'newer_write'
     when ${move ? sql`not (${timestampMatchesCasToken(d.updatedAt, move.token)})` : false} then 'newer_write'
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
      if (!apply) {
        return "eligible";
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
      const save = { decisionId, state: prior.decisionState };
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
      // The settled writer owns its columns and satellites. Return the remaining
      // schema columns too, except the index fence and trigger-owned clock.
      const {
        projectionEpoch: _epoch,
        contentChangedAt: _clock,
        ...rest
      } = columns;
      const saved = savedRows([save], rest);
      const values = Object.fromEntries(
        Object.keys(rest)
          .filter((k) => !(k in PRIOR_ROW_COLUMNS))
          .map((k) => [k, sql`prior.${sql.identifier(k)}`]),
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
      await recordRereadTx(tx, item, "restored");
      return "restored";
    },
  );
}
