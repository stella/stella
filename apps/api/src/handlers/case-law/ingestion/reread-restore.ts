import { panic } from "better-result";
import { and, eq, getColumns, sql } from "drizzle-orm";
import * as v from "valibot";

import { isOwnKey } from "@stll/api-contract/own-key";
import { replacedBlockAnchorsOf } from "@stll/legal-ast/anchor-redirects";
import { CitationDocument } from "@stll/legal-ast/document-ast";

import {
  caseLawCitations,
  caseLawDecisionReviews,
  caseLawDecisions as d,
  caseLawDecisionSupplements,
  caseLawRereadItems as items,
  systemAuditRuns as audits,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  applyCitationReviews,
  applyDoctrineReviews,
} from "@/api/handlers/case-law/polarity/reviews";
import {
  type ExclusiveCitationGraphTransaction,
  runExclusiveCitationGraphTransactionAfter,
} from "@/api/lib/case-law/citation-graph-transaction";
import { citationIdentifierMatchKeySql } from "@/api/lib/case-law/citation-identifier-match-key";
import { resolvableHolderSql } from "@/api/lib/case-law/citation-resolution";
import { CITATION_RESOLUTION_STATUS } from "@/api/lib/case-law/citation-resolution-status";
import { citationTextRevisionFingerprintSql } from "@/api/lib/case-law/citation-text-revision";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";
import { planDecisionAnchorMove } from "@/api/lib/case-law/decision-anchor-redirects";
import { writeDecisionResolution } from "@/api/lib/case-law/decision-resolution-write";
import { replayRawWrite } from "@/api/lib/case-law/replay-write";
import { rereadRefusal } from "@/api/lib/case-law/reread-store";
import {
  currentRowSql,
  savedRows,
} from "@/api/lib/case-law/saved-decision-state";
import {
  lockCaseLawDecisionRowsForRemoval,
  lockCaseLawOutgoingFormat,
  lockCaseLawSourceRows,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { lockCorpusAddressesTx } from "@/api/lib/legal-search/corpus-address-holds";
import type { CorpusPayload } from "@/api/lib/legal-search/corpus-content-hash";
import { lockActiveCorpusProjectionSourceByIdTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";

import { settleRuleVerdicts } from "./pipeline/citations";
import { settleCaseLawCorpusMirrorTx } from "./pipeline/corpus-mirror";
import { storedScopeState } from "./pipeline/decision-plan";
import { hasPreparedUsableAst } from "./pipeline/decision-projection";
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
  liveMetadataKeys,
  outgoingFormat,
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
// The bulk restorer also writes sync watermarks. Supply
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
const columns = v.pipe(
  v.array(v.tupleWithRest([v.string()], v.unknown())),
  v.transform((rows) => rows.map(([name]) => name)),
);
const format = v.object({ citations: columns, reviews: columns });

// Only the writer's inputs cross into JS. Overlay its decisions on the
// original composite rows so timestamps and numeric values stay lossless.
async function verdicts(tx: Transaction, decisionState: string) {
  const state = sql`${decisionState}::text::jsonb`;
  const rows = await tx
    .select({
      id: sql`s.id`.mapWith(caseLawCitations.id),
      citingDecisionId: sql`s.citing_decision_id`.mapWith(
        caseLawCitations.citingDecisionId,
      ),
      citationText: sql<string>`s.citation_text`,
      citationKey: sql`s.citation_key`.mapWith(caseLawCitations.citationKey),
      polarityRuleId: sql`s.polarity_rule_id`.mapWith(
        caseLawCitations.polarityRuleId,
      ),
    })
    .from(
      sql`jsonb_populate_recordset(null::${caseLawCitations},${state}->'citations') s`,
    );
  // Preview still sees the replacement in the decisions table.
  const revision = citationTextRevisionFingerprintSql({
    contentHash: sql`${state}->'row'->>'contentHash'`,
    sections: sql`${state}->'row'->'sections'`,
  });
  const reviewed = await applyDoctrineReviews(
    tx,
    await applyCitationReviews(tx, rows, revision),
    revision,
  );
  const settled = await settleRuleVerdicts(tx, reviewed, null);
  const fields = getColumns(caseLawCitations);
  return JSON.stringify(
    Object.fromEntries(
      settled.map((row) => [
        row.id,
        Object.fromEntries(
          Object.entries(row).map(([key, value]) => [
            isOwnKey(fields, key)
              ? fields[key].name
              : panic("Unknown citation field"),
            value,
          ]),
        ),
      ]),
    ),
  );
}

async function compareOutgoing(
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  {
    decisionId,
    decisionState,
    layout,
    apply,
  }: Pick<RestoreOptions, "decisionId" | "apply"> & {
    decisionState: string;
    layout: v.InferOutput<typeof format>;
  },
) {
  const labels = await verdicts(tx, decisionState);
  const compare = async (kind: "citations" | "reviews") => {
    const citation = kind === "citations";
    const table = citation ? caseLawCitations : caseLawDecisionReviews;
    const owner = citation
      ? caseLawCitations.citingDecisionId
      : caseLawDecisionReviews.reviewingDecisionId;
    const match = citation
      ? sql`s.id=l.id`
      : sql`s.reviewing_decision_id=l.reviewing_decision_id
      and s.reviewed_court=l.reviewed_court and s.reviewed_case_number=l.reviewed_case_number
      and coalesce(s.reviewed_decision_date,'-infinity'::date)=coalesce(l.reviewed_decision_date,'-infinity'::date)`;
    const target = citation
      ? sql`s.cited_decision_id`
      : sql`s.reviewed_decision_id`;
    const keep = citation
      ? sql`jsonb_build_object('cited_decision_id',l.cited_decision_id,'resolution_status',l.resolution_status,
        'resolution_attempted_at',l.resolution_attempted_at,'resolution_rule_id',l.resolution_rule_id)`
      : sql`jsonb_build_object('reviewed_decision_id',l.reviewed_decision_id)`;
    const unlink = citation
      ? sql`jsonb_build_object('cited_decision_id',null,'resolution_status',${CITATION_RESOLUTION_STATUS.PENDING}::text,
      'resolution_attempted_at',null,'resolution_rule_id',null)`
      : sql`jsonb_build_object('reviewed_decision_id',null)`;
    const names = layout[kind].map((name) => sql.identifier(name));
    const values = names.map((name) => sql`(diff.wanted).${name}`);
    const removal = citation
      ? sql`delete from ${caseLawCitations}`
      : sql`delete from ${caseLawDecisionReviews}`;
    const writes = sql`, removed as (
      ${removal} where ${owner}=${decisionId} and ctid in (select live from diff where wanted is null)
    ), changed as (
      update ${table} set (${sql.join(names, sql`,`)})=row(${sql.join(values, sql`,`)}) from diff
      where ${owner}=${decisionId} and ctid=diff.live and diff.changed
    ), inserted as (
      insert into ${table} select (wanted).* from diff where live is null
    )`;
    // Freeze the complete expected multiset before writing. A trigger changing
    // even a link field must fail readback, not redefine the exception.
    // audit: skip — recordRereadTx records both deltas in this transaction.
    const result = await tx.execute(sql`
      with pairs as (
        select l.ctid as live,to_jsonb(l)-'ctid' as actual,
          case when s is distinct from null then jsonb_populate_record(s,
            ${
              // The trigger folds this key on every write, also for a row saved without one.
              citation
                ? sql`(${labels}::text::jsonb->s.id::text) || jsonb_build_object('identifier_match_key',${citationIdentifierMatchKeySql(
                    {
                      normalizedIdentifierValue: sql`s.normalized_identifier_value`,
                      citationKey: sql`s.citation_key`,
                    },
                  )}) ||`
                : sql``
            }
            case when l.ctid is not null then ${keep}
            when ${target} is not null and not exists (
              select from ${d} holder where holder.id=${target}
                and ${resolvableHolderSql(sql`holder`)} and holder.id=${canonicalDecisionIdSql(sql`holder.id`)}
            ) then ${unlink} else '{}'::jsonb end) end as wanted
        from jsonb_populate_recordset(null::${table},${decisionState}::text::jsonb->${kind}::text) s
        full join (select ctid,* from ${table} where ${owner}=${decisionId}) l on ${match}
      ), diff as (
        select *, actual <> to_jsonb(wanted) as changed from pairs
      ) ${apply ? writes : sql``}
      select count(wanted) filter(where live is not null)::int as kept,
        count(*) filter(where changed)::int as updated,
        count(*) filter(where live is null)::int as "putBack",
        count(*) filter(where wanted is null)::int as removed,
        coalesce(jsonb_agg(wanted order by to_jsonb(wanted)) filter(where wanted is distinct from null),'[]')::text as expected from diff
    `);
    const { expected, ...counts } = v.parse(
      v.object({
        kept: v.number(),
        updated: v.number(),
        putBack: v.number(),
        removed: v.number(),
        expected: v.string(),
      }),
      executedRows(result).at(0),
    );
    const matches = sql`(select coalesce(jsonb_agg(t order by to_jsonb(t)),'[]')=${expected}::text::jsonb from ${table} t where t.${sql.identifier(owner.name)}=${decisionId})`;
    return { counts, matches };
  };
  const citations = await compare("citations");
  const reviews = await compare("reviews");
  if (apply) {
    const [check] = await tx
      .select({ ok: sql<boolean>`${citations.matches} and ${reviews.matches}` })
      .from(d)
      .where(eq(d.id, decisionId));
    if (!check?.ok) {
      return tx.rollback();
    }
  }
  return {
    reason: "restored",
    citations: citations.counts,
    reviews: reviews.counts,
  };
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
const savedState = sql`(${items.priorSnapshot}->>'decisionState')::jsonb`;
const priorMetadata = sql`nullif(${savedState}->'row'->'metadata','null'::jsonb) - ${liveMetadataKeys}`;
const liveMetadata = sql`(select jsonb_object_agg(key,value) from jsonb_each(${d.metadata})
  where key=any(${liveMetadataKeys}))`;

async function planMove(
  { scopedDb, corpus }: RereadContext,
  { decisionId, payload }: RestoreOptions,
) {
  const stored = await storedScopeState({ decisionId, scopedDb, corpus });
  return stored.type === "read" &&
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
}

export async function restoreDecision(
  ctx: RereadContext,
  item: RestoreOptions,
) {
  const { sourceId, scopedDb, corpus } = ctx;
  const { decisionId, runId, apply, prior, payload } = item;
  if (!prior) {
    return item.reason ?? "missing";
  }
  const move = await planMove(ctx, item);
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
      await lockCaseLawOutgoingFormat(tx);
      const order = sql`(i.prior_state->>'newObservationOrder')::bigint`;
      const proof = (phase: Phase) =>
        sql`(select subject from ${audits} where id=${receipt(runId, decisionId, phase)} and actor=${AUDIT_ACTOR})`;
      const [row] = await tx
        .select({
          layout: sql`${outgoingFormat}`.mapWith((value) =>
            v.parse(format, value),
          ),
          restoreState: sql<string>`jsonb_set(${savedState}, '{row}',
            (${savedState}->'row') || jsonb_build_object('metadata',
              coalesce(coalesce(${priorMetadata},'{}'::jsonb) || ${liveMetadata}, ${priorMetadata})) || ${currentRowSql(liveColumns)})::text`,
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
     when jsonb_typeof(${savedState}->'citations') is distinct from 'array'
       or jsonb_typeof(${savedState}->'reviews') is distinct from 'array'
       or jsonb_typeof(${savedState}->'format') is distinct from 'object' then 'unreadable'
     when ${savedState}->'format' is distinct from ${outgoingFormat} then 'saved_format_changed'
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
      const snapshot = {
        decisionId,
        decisionState: prior.decisionState,
        layout: row.layout,
        apply,
      };
      if (!apply) {
        return await compareOutgoing(tx, snapshot);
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
      const outcome = await compareOutgoing(tx, snapshot);
      await recordRereadTx(tx, item, outcome);
      return outcome;
    },
  );
}
