/**
 * Repair case_law_decisions rows whose JSONB columns were stored
 * as JSON-encoded strings instead of objects/arrays.
 *
 * Background: a previous version of the ingestion pipeline passed
 * objects directly to Drizzle's jsonb column on the bun-sql driver,
 * which double-stringified the payload. Affected columns:
 * document_ast, metadata, sections, analysis. The PR that
 * introduces this script also fixes the ingestion writer; the
 * analysis writer fix lives in a separate PR.
 *
 * Strategy: paginate by id (UUID asc), batch-update rows where any
 * of the four columns is a jsonb string. Each column is unwrapped
 * with `(col #>> '{}')::jsonb` only when its current jsonb_typeof
 * is 'string'; rows already correct are skipped. Idempotent — safe
 * to re-run.
 *
 * Usage:
 *   bun apps/api/src/scripts/repair-case-law-jsonb.ts
 *
 * The script runs against DATABASE_URL. In production this is meant
 * to be invoked from the utility-worker over an SSM tunnel, the
 * same way migrations run.
 *
 * Operational notes:
 * - Run only after the pipeline fix is deployed; otherwise the
 *   ingestion pipeline keeps writing new string-wrapped rows behind
 *   the cursor.
 * - Safe to run while ingestion is live. Postgres row-level locks
 *   serialize concurrent UPDATEs on the same row; with the fix
 *   deployed, any row written or refreshed after that point is an
 *   object, and the WHERE clause skips it.
 */

import { panic } from "better-result";
import { sql } from "drizzle-orm";

import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { setSharedStatementTimeout } from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type ExclusiveCitationGraphTransaction,
  runExclusiveCitationGraphTransaction,
} from "@/api/lib/case-law/citation-graph-transaction";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import type { DecisionResolutionWriteTransaction } from "@/api/lib/case-law/decision-resolution-write";
import { runDecisionWriteExtension } from "@/api/lib/case-law/decision-write-extension";
import { enterCaseLawMaintenanceLane } from "@/api/lib/case-law/maintenance-lane";
import {
  lockCaseLawDecisionRowsForRemoval,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

await runScriptWithErrorOutput(async () => {
  // Hold the maintenance lane before the first statement: operator passes over
  // the case-law tables serialize here instead of deadlocking on row locks.
  const { rootDb } = await enterCaseLawMaintenanceLane();

  const BATCH_SIZE = 2000;
  const STATEMENT_TIMEOUT_MS = 100_000;

  const extendRepairedAt = async (
    tx: Transaction,
    ids: readonly SafeId<"caseLawDecision">[],
    offset = 0,
  ): Promise<void> => {
    const id = ids.at(offset);
    if (id === undefined) {
      return;
    }
    await runDecisionWriteExtension(tx, id);
    await extendRepairedAt(tx, ids, offset + 1);
  };

  type BatchResult = {
    next_cursor: string | null;
    scanned: number;
    updated: number;
  };

  const repairBatch = async (cursorId: string | null): Promise<BatchResult> => {
    const cursorClause = cursorId ? sql`WHERE id > ${cursorId}::uuid` : sql``;

    // Exclusive, as every repair: the metadata it unwraps holds what
    // resolution reads (its sheet number), so the batch is a resolution write.
    return await runExclusiveCitationGraphTransaction(
      async <T>(run: (tx: Transaction) => Promise<T>) =>
        await withAggregateTransaction(rootDb, run),
      async (tx) => {
        await setSharedStatementTimeout(tx, STATEMENT_TIMEOUT_MS);
        // The batch, and which of its rows hold a string-wrapped column:
        // those are the rows the resolution write declares. The update
        // re-checks each row, so one repaired since is left as it is.
        const batch = await tx.execute(
          sql`
    SELECT id::text AS id,
      (
        jsonb_typeof(document_ast) = 'string'
        OR jsonb_typeof(metadata) = 'string'
        OR (sections IS NOT NULL AND jsonb_typeof(sections) = 'string')
        OR (analysis IS NOT NULL AND jsonb_typeof(analysis) = 'string')
      ) AS wrapped
    FROM case_law_decisions
    ${cursorClause}
    ORDER BY id
    LIMIT ${BATCH_SIZE}
    `,
          "objects",
        );
        const wrappedIds = batch.flatMap((row) => {
          const id = row["id"];
          if (typeof id !== "string") {
            return panic("Decision JSONB repair read an invalid ID");
          }
          return row["wrapped"] === true
            ? [brandPersistedCaseLawDecisionId(id)]
            : [];
        });
        const last = batch.at(-1)?.["id"];
        const scan = {
          next_cursor: typeof last === "string" ? last : null,
          scanned: batch.length,
        };
        if (wrappedIds.length === 0) {
          return { ...scan, updated: 0 };
        }
        // Unwrapped metadata may carry the listing-only marker, which the
        // citation statistics count by, on the neighbours too.
        await lockCaseLawDecisionRowsForRemoval({
          tx,
          decisionIds: wrappedIds,
        });
        const { value: updated } = await writeDecisionResolution(
          tx,
          wrappedIds,
          async (repairTx) => {
            const ids = await unwrapJsonbColumnsTx(repairTx, wrappedIds);
            await extendRepairedAt(repairTx, ids);
            return {
              value: ids.length,
              written: writtenDecisions(ids.map((id) => ({ id }))),
            };
          },
          { holderReopen: "keep-links" },
        );
        return { ...scan, updated };
      },
    );
  };

  /** Unwrap the declared rows' string-wrapped columns; the ids it wrote. */
  const unwrapJsonbColumnsTx = async (
    tx: DecisionResolutionWriteTransaction<
      ExclusiveCitationGraphTransaction<Transaction>
    >,
    wrappedIds: readonly SafeId<"caseLawDecision">[],
  ): Promise<SafeId<"caseLawDecision">[]> => {
    // audit: skip — operator repair of public case-law storage encoding
    const repaired = await tx.execute(
      sql`
    WITH batch AS (
      SELECT unnest(string_to_array(${wrappedIds.join(",")}, ',')::uuid[]) AS id
    ),
    updated AS (
      UPDATE case_law_decisions d
      SET
        document_ast = CASE
          WHEN jsonb_typeof(d.document_ast) = 'string'
          THEN (d.document_ast #>> '{}')::jsonb
          ELSE d.document_ast
        END,
        metadata = CASE
          WHEN jsonb_typeof(d.metadata) = 'string'
          THEN (d.metadata #>> '{}')::jsonb
          ELSE d.metadata
        END,
        sections = CASE
          WHEN d.sections IS NOT NULL
            AND jsonb_typeof(d.sections) = 'string'
          THEN (d.sections #>> '{}')::jsonb
          ELSE d.sections
        END,
        analysis = CASE
          WHEN d.analysis IS NOT NULL
            AND jsonb_typeof(d.analysis) = 'string'
          THEN (d.analysis #>> '{}')::jsonb
          ELSE d.analysis
        END
      FROM batch
      WHERE d.id = batch.id
        AND (
          jsonb_typeof(d.document_ast) = 'string'
          OR jsonb_typeof(d.metadata) = 'string'
          OR (
            d.sections IS NOT NULL
            AND jsonb_typeof(d.sections) = 'string'
          )
          OR (
            d.analysis IS NOT NULL
            AND jsonb_typeof(d.analysis) = 'string'
          )
        )
      RETURNING d.id
    )
    SELECT ARRAY(SELECT id::text FROM updated) AS updated_ids
    `,
      "objects",
    );
    const ids = repaired.at(0)?.["updated_ids"];
    if (!Array.isArray(ids)) {
      return panic("Decision JSONB repair did not return its written IDs");
    }
    return ids.map((id: unknown) => {
      if (typeof id !== "string") {
        return panic("Decision JSONB repair returned an invalid ID");
      }
      return brandPersistedCaseLawDecisionId(id);
    });
  };

  const formatDuration = (ms: number): string => {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return `${h}h${m.toString().padStart(2, "0")}m${sec.toString().padStart(2, "0")}s`;
  };

  const main = async () => {
    console.log("Starting case_law_decisions JSONB repair");
    console.log(
      `Batch size: ${BATCH_SIZE}, statement timeout: ${STATEMENT_TIMEOUT_MS}ms`,
    );

    let cursor: string | null = null;
    let totalScanned = 0;
    let totalUpdated = 0;
    let batchCount = 0;
    const startedAt = performance.now();

    while (true) {
      const batchStart = performance.now();
      // db-await-in-loop: keyset batch per iteration; each batch is one set-based repair statement
      const result = await repairBatch(cursor);

      if (result.scanned === 0) {
        break;
      }

      totalScanned += result.scanned;
      totalUpdated += result.updated;
      batchCount++;

      const batchMs = Math.round(performance.now() - batchStart);
      console.log(
        `[batch ${batchCount}] scanned=${result.scanned} ` +
          `updated=${result.updated} ` +
          `total_scanned=${totalScanned} ` +
          `total_updated=${totalUpdated} ` +
          `took=${batchMs}ms ` +
          `cursor=${result.next_cursor ?? "<end>"}`,
      );

      if (!result.next_cursor) {
        break;
      }
      cursor = result.next_cursor;
    }

    const elapsed = performance.now() - startedAt;
    console.log(
      `\nDone. Scanned ${totalScanned} rows, updated ${totalUpdated}. ` +
        `Elapsed ${formatDuration(elapsed)}.`,
    );

    process.exit(0);
  };

  await main();
});
