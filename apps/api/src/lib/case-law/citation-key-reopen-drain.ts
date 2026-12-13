import { panic } from "better-result";
import { getColumns, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { isCaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";

import {
  caseLawCitationKeyReopens,
  caseLawCitations,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { caseNumberMatchKeySql } from "@/api/lib/case-law/case-number-match-key";
import { queueCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import type { ExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import type { CitationHostReopenFailure } from "@/api/lib/case-law/citation-host-reopen-consts";
import { coalescedGraphCitationReachFor } from "@/api/lib/case-law/citation-jurisdiction-policy";
import { CASE_LAW_CITATION_KEY_REOPEN_TRANSITIONS } from "@/api/lib/case-law/citation-key-reopen-transitions";
import {
  citationReopenBackoff,
  nextCitationReopen,
} from "@/api/lib/case-law/citation-reopen-claim";
import {
  reopenCitations,
  settleReopenedCitations,
} from "@/api/lib/case-law/citation-resolution";
import {
  CITATION_RESOLUTION_STATUS,
  citationReopenableByKeySql,
} from "@/api/lib/case-law/citation-resolution-status";
import { executedRows } from "@/api/lib/db/executed-rows";
import { asIngestionRole } from "@/api/lib/db/ingestion-role";
import { timestampPrecedesCasToken } from "@/api/lib/db/timestamp-cas";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import { transitionScopedCount } from "@/api/lib/db/transitions";
import {
  brandPersistedCaseLawCitationId,
  brandPersistedCaseLawDecisionId,
} from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

export type ClaimedKeyReopen = { id: string; version: number };

const keyIndexReady = sql`EXISTS (
      SELECT 1 FROM pg_index
       WHERE indexrelid = to_regclass('public.case_law_citations_reopenable_match_key_page_idx')
         AND indrelid = 'public.case_law_citations'::regclass AND indisvalid AND indisready
    )`;

export const keyReopenIndexHeld = async (tx: Transaction) =>
  await asIngestionRole(tx, async () => {
    const [queued] = await tx
      .select({ id: caseLawCitationKeyReopens.id })
      .from(caseLawCitationKeyReopens)
      .where(sql`NOT ${keyIndexReady}`)
      .limit(1);
    return queued !== undefined;
  });

export const claimNextKeyReopen = async (
  tx: Transaction,
): Promise<ClaimedKeyReopen | null> => {
  const next = nextCitationReopen({
    queue: caseLawCitationKeyReopens,
    order: sql`next_attempt_at, id`,
    ready: keyIndexReady,
  });
  const claimed = await asIngestionRole(
    tx,
    async () =>
      await tx.execute(sql`
      ${next}
      UPDATE ${caseLawCitationKeyReopens} queued
         SET claim_version = queued.claim_version + 1, ${citationReopenBackoff}
        FROM next
       WHERE queued.id = next.id
      RETURNING queued.id::text AS id, queued.claim_version AS version
    `),
  );
  const row = executedRows(claimed).at(0);
  if (row === undefined) {
    return null;
  }
  return isRecord(row) &&
    typeof row["id"] === "string" &&
    typeof row["version"] === "number"
    ? { id: row["id"], version: row["version"] }
    : panic("Malformed citation key claim");
};

const claimFence = ({ id, version }: ClaimedKeyReopen) =>
  sql`id = ${id}::bigint AND claim_version = ${version}`;

export const releaseKeyReopenClaim = async (
  tx: Transaction,
  claim: ClaimedKeyReopen,
) =>
  await asIngestionRole(
    tx,
    async () =>
      await tx.execute(sql`
    UPDATE ${caseLawCitationKeyReopens}
       SET attempts = greatest(attempts - 1, 0), next_attempt_at = now(),
           claim_version = claim_version + 1
     WHERE ${claimFence(claim)}
  `),
  );

export const recordKeyReopenFailure = async (
  tx: Transaction,
  claim: ClaimedKeyReopen,
  failure: CitationHostReopenFailure,
) =>
  await asIngestionRole(
    tx,
    async () =>
      await tx.execute(sql`
    UPDATE ${caseLawCitationKeyReopens}
       SET last_failure = ${failure}, claim_version = claim_version + 1
     WHERE ${claimFence(claim)}
  `),
  );

type Scan = typeof caseLawCitationKeyReopens.$inferSelect;

export const HOLDER_SEEK_SIZE = 32;

type KeyReopenQuery =
  | {
      type: "holders";
      scan: Pick<
        Scan,
        "matchKey" | "holderCountry" | "holderDate" | "soleHolderId"
      > & {
        holderId: string | null;
      };
    }
  | {
      type: "citations";
      scan: Pick<Scan, "matchKey" | "decisionDate" | "earliestKnownDate"> & {
        cursorCitationId: string | null;
        activatedAt: TimestampCasToken;
      };
      targetId: string | null;
      reach: NonNullable<ReturnType<typeof coalescedGraphCitationReachFor>>;
      size: number;
    };

/** Sorts before every citation id: a page from its first citation. */
const BEFORE_FIRST_CITATION = "00000000-0000-0000-0000-000000000000";

/**
 * Read one citation page through its (key, id) index, whatever the statistics
 * say. An index on the key alone needs a sort, and a planner that expects few
 * rows takes it: it then reads every citation under the key for a page of any
 * size. With sorts off, the index in page order is the one plan left.
 */
export const inCitationPageOrder = async <T>(
  tx: Pick<Transaction, "execute">,
  read: () => Promise<T>,
): Promise<T> => {
  await tx.execute(sql`
    SELECT set_config('enable_sort', 'off', true),
           set_config('enable_incremental_sort', 'off', true)
  `);
  const page = await read();
  // A read that fails takes the settings with its transaction.
  await tx.execute(sql`
    SELECT set_config('enable_sort', (
             SELECT reset_val FROM pg_settings WHERE name = 'enable_sort'
           ), true),
           set_config('enable_incremental_sort', (
             SELECT reset_val FROM pg_settings WHERE name = 'enable_incremental_sort'
           ), true)
  `);
  return page;
};

// A citation page is a range of its (key, id) index, ordered by both columns.
// An equality on the key would leave `ORDER BY id` to the primary key too, and
// a walk of that reads every later citation once the key's own rows run out.
//
// The match-key index orders null dates last. A tuple comparison with null
// could lose every remaining undated holder, so seek each suffix separately.
// A left join keeps uncited positions in the walk, including tombstones.
// Only the target of an existing edge needs a contest page, and the sole
// changed holder needs none: its own write decided its edges.
export const keyReopenQuery = (options: KeyReopenQuery): SQL => {
  switch (options.type) {
    case "holders": {
      const { scan } = options;
      const { holderId, holderCountry, holderDate } = scan;
      const seek = (after: SQL) => sql`(
    SELECT linked.country, linked.decision_date, linked.id, edge.cited_decision_id IS NOT NULL
           AND linked.id IS DISTINCT FROM ${scan.soleHolderId}::uuid AS cited
      FROM ${caseLawDecisions} linked
      LEFT JOIN LATERAL (
        SELECT cited_decision_id FROM ${caseLawCitations}
         WHERE cited_decision_id = linked.id LIMIT 1
      ) edge ON linked.id = edge.cited_decision_id
     WHERE ${caseNumberMatchKeySql(sql.raw("linked.citation_key"))} = ${scan.matchKey}
       AND ${after}
     ORDER BY country, decision_date, id LIMIT ${sql.raw(String(HOLDER_SEEK_SIZE))}
  )`;
      const ranges =
        holderId === null
          ? [seek(sql`true`)]
          : [
              ...(holderDate === null
                ? []
                : [
                    seek(
                      sql`country = ${holderCountry} AND (decision_date,id) > (${holderDate}::date,${holderId}::uuid)`,
                    ),
                  ]),
              seek(sql`country = ${holderCountry} AND decision_date IS NULL
      ${holderDate === null ? sql`AND id > ${holderId}::uuid` : sql``}`),
              seek(sql`country > ${holderCountry}`),
            ];
      return sql`
    SELECT id::text AS id, country, decision_date::text AS day, cited
      FROM (${sql.join(ranges, sql` UNION ALL `)}) candidates
     ORDER BY country, decision_date, candidates.id LIMIT ${sql.raw(String(HOLDER_SEEK_SIZE))}
  `;
    }
    case "citations": {
      const { scan, targetId, reach, size } = options;
      const { axis, value, among } =
        targetId === null
          ? {
              axis: caseNumberMatchKeySql(caseLawCitations.citationKey),
              value: sql`${scan.matchKey}::text`,
              among: sql`AND ${citationReopenableByKeySql(caseLawCitations.resolutionStatus)}`,
            }
          : {
              axis: sql`cited_decision_id`,
              value: sql`${targetId}::uuid`,
              among: sql``,
            };
      const after = sql`${scan.cursorCitationId ?? BEFORE_FIRST_CITATION}::uuid`;
      const citingNotBefore = (bound: string | null) =>
        bound === null
          ? sql``
          : sql`AND (d.decision_date IS NULL OR d.decision_date >= ${bound}::date)`;
      const cue = sql`(d.country || ':' || p.cited_court_country)`;
      return sql`
    WITH page AS MATERIALIZED (
      SELECT id, citing_decision_id, cited_court_country, resolution_status,
             resolution_attempted_at
        FROM ${caseLawCitations}
       WHERE (${axis}, id) > (${value}, ${after}) AND ${axis} <= ${value}
         ${among}
       ORDER BY ${axis}, id LIMIT ${size}
    )
    SELECT p.id::text AS id, (
      ${targetId === null ? sql`true` : sql`p.resolution_status = ${CITATION_RESOLUTION_STATUS.RESOLVED}`}
      AND ${timestampPrecedesCasToken(sql`p.resolution_attempted_at`, scan.activatedAt)}
      AND ((((p.cited_court_country IS NULL AND d.country = ANY(${reachArray(reach.citingCountries)}))
             OR ${cue} = ANY(${reachArray(reach.courtCountryCues)}))
            ${citingNotBefore(scan.decisionDate)})
        OR (${cue} = ANY(${reachArray(reach.historicalCourtCountryCues)})
            ${citingNotBefore(scan.earliestKnownDate)}))
    ) IS TRUE AS eligible
    FROM page p CROSS JOIN LATERAL (
      SELECT country, decision_date FROM ${caseLawDecisions} citing
       WHERE citing.id = p.citing_decision_id LIMIT 1
    ) d ORDER BY p.id
  `;
    }
    default:
      options satisfies never;
      return panic("Unknown citation key query");
  }
};

// Stop at the first cited position. A wholly uncited batch still checkpoints
// its final position so the next step cannot revisit it.
const nextHolder = async (
  tx: ExclusiveCitationGraphTransaction,
  scan: Omit<Scan, "activatedAt">,
) => {
  if (scan.phase === "revive") {
    return null;
  }
  const { holderId, holderCountry, holderDate } = scan;
  if (holderId !== null && scan.cursorCitationId !== null) {
    return { holderId, holderCountry, holderDate, hasEdges: true };
  }
  const rows = executedRows(
    await tx.execute(keyReopenQuery({ type: "holders", scan })),
  );
  const row =
    rows.find(
      (candidate) => isRecord(candidate) && candidate["cited"] === true,
    ) ?? rows.at(-1);
  if (row === undefined) {
    return null;
  }
  if (
    !isRecord(row) ||
    typeof row["id"] !== "string" ||
    typeof row["country"] !== "string" ||
    typeof row["cited"] !== "boolean" ||
    !(row["day"] === null || typeof row["day"] === "string")
  ) {
    return panic("Malformed citation key holder");
  }
  return {
    holderId: brandPersistedCaseLawDecisionId(row["id"]),
    holderCountry: row["country"],
    holderDate: row["day"],
    hasEdges: row["cited"],
  };
};

const reachArray = (values: readonly string[]) =>
  sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::varchar[]`;

const advance = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  claim: ClaimedKeyReopen,
  size: number,
) => {
  // Consuming the version also locks the cursor. Rollback restores both. The
  // first page is admitted after every change the event holds, so it dates
  // the scan: a citation decided since is never decided twice for one event.
  const [scan] = await tx
    .update(caseLawCitationKeyReopens)
    .set({ claimVersion: sql`claim_version + 1` })
    .where(claimFence(claim))
    .returning({
      ...getColumns(caseLawCitationKeyReopens),
      activatedAt: sql<TimestampCasToken>`coalesce(activated_at, statement_timestamp())::text`,
    });
  if (scan === undefined) {
    return { type: "gone" } as const;
  }
  if (!isCaseLawJurisdiction(scan.jurisdiction)) {
    return panic("Undeclared citation key jurisdiction");
  }
  const reach = coalescedGraphCitationReachFor({
    jurisdiction: scan.jurisdiction,
    earliestKnownDate: scan.earliestKnownDate,
  });
  const holder = reach === null ? null : await nextHolder(tx, scan);
  // The cursor follows the last raw ID even when reach rejects the entire page.
  const rows =
    reach === null || holder?.hasEdges === false
      ? []
      : executedRows(
          await inCitationPageOrder(
            tx,
            async () =>
              await tx.execute(
                keyReopenQuery({
                  type: "citations",
                  scan,
                  targetId: holder?.holderId ?? null,
                  reach,
                  size,
                }),
              ),
          ),
        );
  const candidates = rows.map((row) =>
    isRecord(row) &&
    typeof row["id"] === "string" &&
    typeof row["eligible"] === "boolean"
      ? {
          id: brandPersistedCaseLawCitationId(row["id"]),
          eligible: row["eligible"],
        }
      : panic("Malformed citation key page"),
  );
  const citationIds = candidates.flatMap(({ id, eligible }) =>
    eligible ? [id] : [],
  );
  const reopened = await reopenCitations(tx, citationIds);
  if (reopened !== citationIds.length) {
    return panic("Citation key page changed under exclusive admission");
  }
  // Coalesced bounds can contest a link no single change could answer
  // differently, so the page that clears a link also decides it again.
  const { scanned: settled } = await settleReopenedCitations(
    tx,
    [{ reopened, citationIds, queuedHosts: 0 }],
    size,
  );
  const more = candidates.length === size;
  const drained = holder === null && !more;
  if (drained) {
    await tx.execute(sql`
      WITH finished AS (
        DELETE FROM ${caseLawCitationKeyReopens} WHERE id = ${claim.id}::bigint
        RETURNING match_key, jurisdiction
      )
      UPDATE ${caseLawCitationKeyReopens} successor SET next_attempt_at = now()
        FROM finished
       WHERE successor.match_key = finished.match_key AND successor.jurisdiction = finished.jurisdiction
         AND successor.phase = 'queued' AND successor.id <> ${claim.id}::bigint
    `);
  } else {
    const position = {
      activatedAt: sql`${scan.activatedAt}::timestamptz`,
      cursorCitationId: more ? candidates.at(-1)?.id : null,
      attempts: 0,
      lastFailure: null,
      nextAttemptAt: sql`now()`,
    };
    const moved = await transitionScopedCount({
      tx,
      spec: CASE_LAW_CITATION_KEY_REOPEN_TRANSITIONS,
      where: claimFence({ id: claim.id, version: scan.claimVersion }),
      options:
        holder === null
          ? {
              from: ["queued", "contest", "revive"],
              to: "revive",
              set: {
                ...position,
                holderId: null,
                holderCountry: null,
                holderDate: null,
              },
            }
          : {
              from: ["queued", "contest"],
              to: "contest",
              set: {
                ...position,
                holderId: holder.holderId,
                holderCountry: holder.holderCountry,
                holderDate: holder.holderDate,
              },
            },
      // The scheduler audits each page's outcome with its citation counts.
      recordTransitionAuditEvent: () => undefined,
    });
    // This transaction consumed the claim and holds the row, so a miss is a
    // defect. The panic rolls the page back with its citation changes.
    if (moved !== 1) {
      return panic("Citation key reopen moved without its claimed row");
    }
  }
  return { type: "paged", reopened, citationIds, drained, settled } as const;
};

export const drainKeyReopenPage = async (
  tx: Transaction,
  claim: ClaimedKeyReopen,
  { size }: { size: number },
) => {
  if (!Number.isSafeInteger(size) || size < 1 || size > 1000) {
    return panic("Invalid citation key page size");
  }
  const page = await queueCitationGraphTransaction<
    Transaction,
    Awaited<ReturnType<typeof advance>>
  >(
    async (run) => await run(tx),
    async (graphTx) =>
      await asIngestionRole(
        graphTx,
        async () => await advance(graphTx, claim, size),
      ),
  );
  return page ?? ({ type: "busy" } as const);
};
