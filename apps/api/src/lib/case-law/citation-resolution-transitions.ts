// parser-output-unchanged: [case-law-citations] citation pages are read through the shared index-order read; extracted citations are unchanged.
// parser-output-unchanged: [case-law-citations] the host drain pages linked citations through their index; extracted citations are unchanged.
// parser-output-unchanged: [case-law-citations] hosts are queued through a lateral page per host; extracted citations are unchanged.
/**
 * A citation's resolution lifecycle, owned by the transitions owner: the
 * resolver answers a pending row, and a change to what a decision is puts
 * the citations resolved to it back in the queue.
 */
import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { caseLawCitationHostReopens, caseLawCitations } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CitationGraphTransaction,
  ExclusiveCitationGraphTransaction,
} from "@/api/lib/case-law/citation-graph-transaction";
import type { CitationHostReopenReason } from "@/api/lib/case-law/citation-host-reopen-consts";
import {
  BEFORE_FIRST_CITATION,
  citationPageSql,
} from "@/api/lib/case-law/citation-page-read";
import { CITATION_RESOLUTION_STATUS } from "@/api/lib/case-law/citation-resolution-status";
import { replayRawWrite } from "@/api/lib/case-law/replay-write";
import { executedRows } from "@/api/lib/db/executed-rows";
import { readInIndexOrder } from "@/api/lib/db/index-order-read";
import {
  defineScopedTransitions,
  transitionScopedSample,
} from "@/api/lib/db/transitions";
import { brandPersistedCaseLawCitationId } from "@/api/lib/safe-id-boundaries";
import { recordSystemAudit } from "@/api/lib/system-audit/record";
import { isRecord } from "@/api/lib/type-guards";

export const CASE_LAW_CITATION_RESOLUTION_TRANSITIONS = defineScopedTransitions(
  {
    table: caseLawCitations,
    key: "id",
    scope: [],
    stateColumn: "resolutionStatus",
    edges: {
      pending: ["resolved", "unmatched", "ambiguous"],
      // The resolver also re-answers a resolved row whose target was deleted.
      resolved: ["pending", "unmatched", "ambiguous"],
      unmatched: ["pending"],
      ambiguous: ["pending"],
    },
    // Ingestion classifies a citation before it is written.
    initial: ["pending", "resolved", "unmatched", "ambiguous"],
  },
);

/**
 * How many reopened citations a write answers itself.
 *
 * A reopened citation is one indexed candidate lookup to answer, and the write
 * that reopened it already holds the graph. So the write answers them, and a
 * citation is linked when the decision it names is stored rather than when the
 * standing walk next comes round. The bound keeps one write's cost independent
 * of how often its decision is cited: the rows past it stay pending, which is
 * what the walk is for.
 */
export const CITATION_ARRIVAL_SETTLE_CAP = 200;

/** What a reopen put back in the queue. */
export type ReopenedCitations = {
  /** Every row reopened. */
  reopened: number;
  /** Every reopened row, for the write to settle itself. */
  citationIds: readonly SafeId<"caseLawCitation">[];
  /** Hosts whose remaining resolved citations the drain decides. */
  queuedHosts: number;
};

/**
 * The resolved citations after a cursor of a host the statement joins in. The
 * planner cannot see which host that is and takes the cited index for it. A
 * loop that pages one named host reads `hostReopenPageSql`.
 */
const hostPageSql = (host: SQL, after: SQL, limit: number): SQL => sql`
  SELECT c.id FROM ${caseLawCitations} c
   WHERE c.cited_decision_id IS NOT NULL
     AND c.cited_decision_id = ${host}
     AND c.resolution_status = 'resolved'
     AND c.id > ${after}
   ORDER BY c.id
   LIMIT ${limit}`;

const reopenSelected = async <TTx extends CitationGraphTransaction>(
  tx: TTx,
  selected: SQL,
  sample: number,
  recordReopened: (tx: TTx, count: number) => void | Promise<void>,
): Promise<{ count: number; citationIds: SafeId<"caseLawCitation">[] }> => {
  const { count, sampled } = await transitionScopedSample({
    tx,
    spec: CASE_LAW_CITATION_RESOLUTION_TRANSITIONS,
    where: sql`${caseLawCitations.id} IN (${selected})`,
    sample,
    options: {
      from: ["resolved"],
      to: "pending",
      set: { resolutionRuleId: null },
    },
    recordTransitionAuditEvent: recordReopened,
  });
  return {
    count,
    citationIds: sampled.map((id) => brandPersistedCaseLawCitationId(id)),
  };
};

/**
 * Put every resolved citation of the holders back into the pending queue,
 * each keeping its link until the walk answers again. For a write that
 * changes a page of holders at once: most of those links still hold, and
 * hiding them would empty the decisions they point at until the walk returns.
 * Returns how many it requeued, recorded once through `recordReopened`.
 */
export const requeueCitationsResolvedTo = async <
  TTx extends CitationGraphTransaction,
>(
  tx: TTx,
  decisionIds: readonly SafeId<"caseLawDecision">[],
  recordReopened: (tx: TTx, count: number) => void | Promise<void>,
): Promise<number> => {
  if (decisionIds.length === 0) {
    return 0;
  }
  // One scalar parameter, as for `reopenCitationsResolvedTo`.
  const { count } = await transitionScopedSample({
    tx,
    spec: CASE_LAW_CITATION_RESOLUTION_TRANSITIONS,
    where: sql`${caseLawCitations.citedDecisionId} = ANY (string_to_array(${[
      ...new Set(decisionIds),
    ].join(",")}, ',')::uuid[])`,
    sample: 0,
    options: {
      from: ["resolved"],
      to: "pending",
      set: { resolutionRuleId: null, resolutionAttemptedAt: null },
    },
    recordTransitionAuditEvent: recordReopened,
  });
  return count;
};

/**
 * Re-queue the edges drawn to decisions whose identity just changed.
 *
 * A refresh rewriting the case number, the jurisdiction or the date changes
 * what a decision is, and each is a filter in the candidate join; an
 * identifier withdrawn from a decision removes a key a citation may have
 * matched it by. These edges must be re-decided. The link stays until the
 * resolver answers: clearing it empties the decision's incoming citations for
 * as long as the queue takes, and most rows resolve to the same decision.
 *
 * A write decides at most `CITATION_ARRIVAL_SETTLE_CAP` of them itself,
 * however often its decisions are cited: hosts fill that budget in order,
 * each from its first citation. Every host with resolved citations past it
 * goes to `case_law_citation_host_reopens` with its cursor, readers stop
 * seeing those citations, and the drain decides them in pages. The caller
 * settles `citationIds` once it has stored what the candidate join reads.
 */
export const reopenCitationsResolvedTo = async <
  TTx extends CitationGraphTransaction,
>(
  tx: TTx,
  decisionIds: readonly SafeId<"caseLawDecision">[],
  {
    reason,
    recordReopened,
  }: {
    reason: CitationHostReopenReason;
    recordReopened: (tx: TTx, count: number) => void | Promise<void>;
  },
): Promise<ReopenedCitations> => {
  if (decisionIds.length === 0) {
    return { reopened: 0, citationIds: [], queuedHosts: 0 };
  }
  // One scalar parameter, so the statement text does not vary with the
  // number of decisions and binds on the migrate connection too.
  const hosts = sql`unnest(string_to_array(${[...new Set(decisionIds)].join(
    ",",
  )}, ',')::uuid[]) WITH ORDINALITY AS host(id, position)`;
  const budget = CITATION_ARRIVAL_SETTLE_CAP;
  const { count, citationIds } = await reopenSelected(
    tx,
    sql`SELECT picked.id FROM (
      SELECT page.id FROM ${hosts}
      CROSS JOIN LATERAL (${hostPageSql(
        sql`host.id`,
        sql`${BEFORE_FIRST_CITATION}::uuid`,
        budget,
      )}) page
      ORDER BY host.position, page.id
      LIMIT ${budget}
    ) picked`,
    budget,
    recordReopened,
  );
  // A reopened row keeps its link, so the newest reopened id of each host
  // is where its page ended. A host already queued starts over from there:
  // its earlier cursor may have passed citations this write moved.
  const queued = await replayRawWrite({
    table: caseLawCitationHostReopens,
    values: {
      reason: sql`excluded.reason`,
      cursorCitationId: sql`excluded.cursor_citation_id`,
      attempts: 0,
      lastFailure: null,
      nextAttemptAt: sql`now()`,
    },
    predicate: sql`true`,
    ctes: [
      {
        name: "ended",
        query: sql`
          SELECT host.id AS host_id,
                 coalesce((
                   SELECT c.id FROM ${caseLawCitations} c
                    WHERE c.id = ANY(string_to_array(${citationIds.join(",")}, ',')::uuid[])
                      AND c.cited_decision_id = host.id
                    ORDER BY c.id DESC
                    LIMIT 1
                 ), ${BEFORE_FIRST_CITATION}::uuid) AS cursor_id
            FROM ${hosts}`,
      },
    ],
    operation: {
      kind: "upsert",
      columns: [
        caseLawCitationHostReopens.hostDecisionId,
        caseLawCitationHostReopens.reason,
        caseLawCitationHostReopens.cursorCitationId,
      ],
      // Joined, not EXISTS: the planner may turn that into one pass over every
      // resolved citation, and a lateral page is always a probe per host.
      source: sql`
        SELECT ended.host_id, ${reason}, ended.cursor_id
          FROM ended
         CROSS JOIN LATERAL (${hostPageSql(
           sql`ended.host_id`,
           sql`ended.cursor_id`,
           1,
         )}) page`,
      target: [caseLawCitationHostReopens.hostDecisionId],
    },
    result: { kind: "rows", columns: sql`host_decision_id` },
  }).execute({
    kind: "drizzle",
    connection: {
      execute: async (query) => await tx.execute(query.getSQL()),
    },
  });
  return {
    reopened: count,
    citationIds,
    queuedHosts: executedRows(queued).length,
  };
};

/**
 * Take back every edge drawn to decisions that answer no citation any more
 * (a decision its publisher removed, which keeps its row): each resolved
 * citation goes back to pending without its link, so no reader follows it
 * to the tombstone while the resolver answers it again among the decisions
 * that remain. The citations are another decision's references and stay.
 *
 * Returns up to `CITATION_ARRIVAL_SETTLE_CAP` of them, with the pending rows
 * an earlier reopen left linked (unlinked here too), for the caller to
 * settle. The rest go to no host queue: `case_law_citation_host_reopens`
 * pages a host's resolved citations by their link, which these rows no longer
 * have. None needs one. Every row is pending and unlinked once this returns,
 * so no reader reaches the tombstone through it; a keyed one is exactly what
 * the walk reads (`unsettledCitationSql`), and an unkeyed one no resolver
 * could answer by any queue.
 */
export const withdrawCitationsResolvedTo = async <
  TTx extends CitationGraphTransaction,
>(
  tx: TTx,
  decisionIds: readonly SafeId<"caseLawDecision">[],
  recordReopened: (tx: TTx, count: number) => void | Promise<void>,
): Promise<ReopenedCitations> => {
  if (decisionIds.length === 0) {
    return { reopened: 0, citationIds: [], queuedHosts: 0 };
  }
  // One scalar parameter, as for `reopenCitationsResolvedTo`.
  const targets = sql`ANY (string_to_array(${[...new Set(decisionIds)].join(
    ",",
  )}, ',')::uuid[])`;
  const budget = CITATION_ARRIVAL_SETTLE_CAP;
  const { count, sampled } = await transitionScopedSample({
    tx,
    spec: CASE_LAW_CITATION_RESOLUTION_TRANSITIONS,
    where: sql`${caseLawCitations.citedDecisionId} = ${targets}`,
    sample: budget,
    options: {
      from: ["resolved"],
      to: "pending",
      set: {
        citedDecisionId: null,
        resolutionRuleId: null,
        resolutionAttemptedAt: null,
      },
    },
    recordTransitionAuditEvent: recordReopened,
  });
  // A pending row keeps the link it had before an earlier reopen, and the
  // resolver rewrites it only once it can answer the row: an unkeyed one it
  // never answers. The link goes here, whatever the row's state.
  const unlink = replayRawWrite({
    table: caseLawCitations,
    values: { citedDecisionId: null },
    predicate: sql`cited_decision_id = ${targets}`,
    operation: { kind: "update" },
    result: {
      kind: "query",
      columns: sql`id`,
      name: "unlinked",
      query: sql`
        SELECT id::text AS id FROM unlinked
         ORDER BY id
         LIMIT ${Math.max(budget - sampled.length, 0)}`,
    },
  });
  const unlinked = executedRows(
    await unlink.execute({
      kind: "drizzle",
      connection: {
        execute: async (query) => await tx.execute(query.getSQL()),
      },
    }),
  ).map((row) =>
    isRecord(row) && typeof row["id"] === "string"
      ? brandPersistedCaseLawCitationId(row["id"])
      : panic("Invalid unlinked citation row"),
  );
  return {
    reopened: count,
    citationIds: [
      ...sampled.map((id) => brandPersistedCaseLawCitationId(id)),
      ...unlinked,
    ],
    queuedHosts: 0,
  };
};

/** One drain page of a queued host: where it ended and whether more remain. */
export type HostReopenPage = {
  reopened: number;
  citationIds: readonly SafeId<"caseLawCitation">[];
  /** The last citation read, reopened or not; the same cursor when none was. */
  cursor: SafeId<"caseLawCitation">;
  /** Whether citations linked to the host remain past `cursor`. */
  more: boolean;
};

/** One page of every citation linked to a host, whatever its status. */
export const hostReopenPageSql = ({
  host,
  cursor,
  size,
}: {
  host: SafeId<"caseLawDecision">;
  cursor: SafeId<"caseLawCitation">;
  size: number;
}): SQL =>
  citationPageSql({
    columns: sql`id::text AS id,
             resolution_status = ${CITATION_RESOLUTION_STATUS.RESOLVED} AS resolved`,
    axis: sql`cited_decision_id`,
    value: sql`${host}::uuid`,
    after: sql`${cursor}::uuid`,
    size,
  });

/**
 * Read the next `limit` citations linked to a queued host after its cursor
 * and reopen the resolved ones, for the drain to settle in the same
 * transaction. The cursor passes the others too: a host whose remaining links
 * wait for the walk still ends, one bounded page at a time. Exclusive
 * admission keeps the page as read until its update.
 */
export const reopenHostPage = async <
  TTx extends ExclusiveCitationGraphTransaction,
>(
  tx: TTx,
  {
    host,
    cursor,
    limit,
    recordReopened,
  }: {
    host: SafeId<"caseLawDecision">;
    cursor: SafeId<"caseLawCitation">;
    limit: number;
    recordReopened: (tx: TTx, count: number) => void | Promise<void>;
  },
): Promise<HostReopenPage> => {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    return panic("A host reopen page takes at least one citation");
  }
  // One row past the page says whether another page follows.
  const linked = executedRows(
    await readInIndexOrder(
      tx,
      async () =>
        await tx.execute(hostReopenPageSql({ host, cursor, size: limit + 1 })),
    ),
  ).map((row) =>
    isRecord(row) &&
    typeof row["id"] === "string" &&
    typeof row["resolved"] === "boolean"
      ? {
          id: brandPersistedCaseLawCitationId(row["id"]),
          resolved: row["resolved"],
        }
      : panic("Malformed host citation page"),
  );
  const page = linked.slice(0, limit);
  const resolved = page.flatMap((row) => (row.resolved ? [row.id] : []));
  const more = linked.length > limit;
  const ended = page.at(-1)?.id ?? cursor;
  if (resolved.length === 0) {
    return { reopened: 0, citationIds: [], cursor: ended, more };
  }
  const { count, citationIds } = await reopenSelected(
    tx,
    sql`SELECT unnest(string_to_array(${resolved.join(",")}, ',')::uuid[])`,
    resolved.length,
    recordReopened,
  );
  if (count !== resolved.length) {
    return panic("Host citation page changed under the citation graph");
  }
  return { reopened: count, citationIds, cursor: ended, more };
};

/**
 * Record one reopen as its own run, for a write that has no run record to
 * carry the count.
 */
export const recordCitationReopenRun = async (
  tx: CitationGraphTransaction,
  count: number,
): Promise<void> => {
  await recordSystemAudit(tx, "system:case-law-citation-reopen", {
    subject: createSafeId<"systemScriptRun">(),
    counts: { reopenedCitations: count },
  });
};
