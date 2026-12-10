/**
 * The drain of `case_law_citation_host_reopens`: decides, page by page, the
 * resolved citations of hosts whose write reopened more than its own budget.
 *
 * A step claims one due host in a transaction of its own, which counts the
 * attempt and backs the host off, so a host that keeps failing goes behind
 * the others instead of in front of them. The page itself runs in the graph
 * transaction: it reopens the host's next citations after its cursor, decides
 * them, and either moves the cursor or, with the last page, deletes the row
 * and recomputes the host's citation count and authority. A page that ran
 * resets the backoff; a refused graph lock, a lost lock wait or a run the
 * load governor holds back hands the attempt back. There is no terminal
 * state: the health invariant reports a host that stays queued.
 *
 * The scheduler connects as the table owner; every queue and graph write
 * here takes the ingestion role, which the forced row security admits.
 */
import { sql } from "drizzle-orm";

import { caseLawCitationHostReopens } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { recomputeCitationAuthorityBatch } from "@/api/lib/case-law/citation-authority";
import { queueCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import type { CitationHostReopenFailure } from "@/api/lib/case-law/citation-host-reopen-consts";
import { settleReopenedCitations } from "@/api/lib/case-law/citation-resolution";
import { reopenHostPage } from "@/api/lib/case-law/citation-resolution-transitions";
import type { CourtWeightEntry } from "@/api/lib/case-law/court-weights";
import {
  caseLawCitationHostReopenClaimLock,
  lockCaseLawCitationHostReopen,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { asIngestionRole } from "@/api/lib/db/ingestion-role";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import {
  brandPersistedCaseLawCitationId,
  brandPersistedCaseLawDecisionId,
} from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

/** A queued host one step owns until it commits or hands it back. */
export type ClaimedHostReopen = {
  /** The queue row's bigint identity, kept as its text. */
  id: string;
  host: SafeId<"caseLawDecision">;
};

/**
 * Claim the due host stepped least recently, counting the attempt and
 * backing it off (one minute, doubling, at most an hour) before the page
 * runs, so a step that fails in any way leaves the host behind the rest.
 */
export const claimNextHostReopen = async (
  tx: Transaction,
): Promise<ClaimedHostReopen | null> => {
  const claimed = await asIngestionRole(
    tx,
    async () =>
      await tx.execute(sql`
    WITH next AS (
      SELECT id FROM ${caseLawCitationHostReopens}
       WHERE next_attempt_at <= now()
       ORDER BY last_stepped_at NULLS FIRST, id
       LIMIT 1
       ${caseLawCitationHostReopenClaimLock()}
    )
    UPDATE ${caseLawCitationHostReopens} queued
       SET attempts = queued.attempts + 1,
           last_stepped_at = now(),
           next_attempt_at = now() + least(
             interval '1 minute' * power(2, least(queued.attempts, 6)),
             interval '1 hour'
           )
      FROM next
     WHERE queued.id = next.id
    RETURNING queued.id::text AS id, queued.host_decision_id::text AS host
  `),
  );
  const row = executedRows(claimed).at(0);
  if (
    !isRecord(row) ||
    typeof row["id"] !== "string" ||
    typeof row["host"] !== "string"
  ) {
    return null;
  }
  return {
    id: row["id"],
    host: brandPersistedCaseLawDecisionId(row["host"]),
  };
};

/** The step did not run its page: the attempt it counted is handed back. */
export const releaseHostReopenClaim = async (
  tx: Transaction,
  claim: ClaimedHostReopen,
): Promise<void> => {
  await asIngestionRole(
    tx,
    async () =>
      await tx.execute(sql`
        UPDATE ${caseLawCitationHostReopens}
           SET attempts = greatest(attempts - 1, 0),
               next_attempt_at = now()
         WHERE id = ${claim.id}::bigint
      `),
  );
};

/** Record why the claimed step failed; its attempt and backoff stand. */
export const recordHostReopenFailure = async (
  tx: Transaction,
  claim: ClaimedHostReopen,
  failure: CitationHostReopenFailure,
): Promise<void> => {
  await asIngestionRole(
    tx,
    async () =>
      await tx.execute(sql`
        UPDATE ${caseLawCitationHostReopens}
           SET last_failure = ${failure}
         WHERE id = ${claim.id}::bigint
      `),
  );
};

/** A lost lock wait never gets here: the task hands that attempt back. */
export const classifyHostReopenFailure = (
  cause: unknown,
): CitationHostReopenFailure =>
  isPgError(cause, PG_ERROR.QUERY_CANCELED)
    ? "statement-timeout"
    : "unexpected";

export type HostReopenPageStep =
  /** Another transaction holds the citation graph; nothing ran. */
  | { type: "busy" }
  /** The host left the queue (its decision was deleted) before the page. */
  | { type: "gone" }
  | {
      type: "paged";
      reopened: number;
      settled: number;
      /** This page was the host's last: its row is deleted. */
      drained: boolean;
    };

/**
 * One page of the claimed host, in the caller's transaction under the graph
 * lock: at most `size` citations reopened and decided. The cursor is read
 * here, under the row lock, so a re-enqueue that reset it is honoured.
 */
export const drainHostReopenPage = async (
  tx: Transaction,
  claim: ClaimedHostReopen,
  {
    size,
    courtWeightEntries,
  }: { size: number; courtWeightEntries: readonly CourtWeightEntry[] },
): Promise<HostReopenPageStep> => {
  const step = await queueCitationGraphTransaction<
    Transaction,
    HostReopenPageStep
  >(
    async (run) => await run(tx),
    async (graphTx) =>
      await asIngestionRole(graphTx, async () => {
        const locked = await lockCaseLawCitationHostReopen({
          tx: graphTx,
          id: claim.id,
        });
        if (!isRecord(locked) || typeof locked["cursor"] !== "string") {
          return { type: "gone" } as const;
        }
        const page = await reopenHostPage(graphTx, {
          host: claim.host,
          cursor: brandPersistedCaseLawCitationId(locked["cursor"]),
          limit: size,
          // The drain's run record carries the count.
          recordReopened: () => undefined,
        });
        await settleReopenedCitations(
          graphTx,
          [{ ...page, queuedHosts: 0 }],
          Math.max(page.citationIds.length, 1),
        );
        if (page.more) {
          await graphTx.execute(sql`
          UPDATE ${caseLawCitationHostReopens}
             SET cursor_citation_id = ${page.cursor}::uuid,
                 attempts = 0,
                 last_failure = NULL,
                 next_attempt_at = now()
           WHERE id = ${claim.id}::bigint
        `);
        } else {
          // The last page is decided in this transaction, so the host's
          // citations go from hidden to decided with nothing in between.
          await graphTx.execute(sql`
          DELETE FROM ${caseLawCitationHostReopens} WHERE id = ${claim.id}::bigint
        `);
          await recomputeCitationAuthorityBatch(graphTx, {
            after: null,
            limit: 1,
            decisionIds: [claim.host],
            now: { type: "database" },
            courtWeightEntries,
          });
        }
        return {
          type: "paged",
          reopened: page.reopened,
          settled: page.citationIds.length,
          drained: !page.more,
        } as const;
      }),
  );
  return step ?? { type: "busy" };
};
