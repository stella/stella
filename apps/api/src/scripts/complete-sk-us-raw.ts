import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
/**
 * Complete older stored SK ÚS payloads from publisher search rows.
 * bun run src/scripts/complete-sk-us-raw.ts --checkpoint <path> [--dry-run|--apply] [--limit 200]
 * Checkpoints belong to one source and one operator; dry runs write nothing.
 */
import * as v from "valibot";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { SOURCE_RAW_ENVELOPE_CONTENT_TYPE } from "@stll/case-law-ingestion-core/ingestion-types";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { setSharedStatementTimeout } from "@/api/db/shared-pool-timeouts";
import { fetchSkUsListing } from "@/api/handlers/case-law/ingestion/adapters/sk-us";
import { isStoredPayloadMismatch } from "@/api/lib/case-law/checked-payload-reader";
import {
  enterCaseLawMaintenanceLane,
  openCaseLawReadOnlySession,
} from "@/api/lib/case-law/maintenance-lane";
import {
  caseLawPayloadOwnerFromSelection,
  readAdmittedCaseLawPayload,
} from "@/api/lib/case-law/payload-read-admission";
import { executedRows } from "@/api/lib/db/executed-rows";
import { errorTag } from "@/api/lib/errors/error-tag";
import { recordCorpusPackRefsTx } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  openRawSourceWriteWindow,
  RAW_SOURCE_FAMILY,
  rawCopyTargetMismatchKey,
  writeCaseLawRawPayload,
  writeSourceBinary,
} from "@/api/lib/legal-search/raw-source-storage";
import { registerSharedPublisherGate } from "@/api/lib/rate-limit/publisher-request-gate";
import {
  brandPersistedCaseLawDecisionId,
  brandPersistedCaseLawSourceId,
} from "@/api/lib/safe-id-boundaries";
import {
  journalSkUsRawOutcome,
  persistSkUsRawCheckpoint,
  readSkUsRawCheckpoint,
} from "@/api/scripts/complete-sk-us-raw-checkpoint";
import {
  completedSkUsRawEnvelope,
  completeSkUsRawObservation,
  completeSkUsRawTx,
  readByPage,
  readSkUsPayload,
  runSkUsRawBatch,
  selectSkUsRawPageStatement,
  SK_US_RAW_OUTCOME_DISPOSITIONS,
} from "@/api/scripts/complete-sk-us-raw-plan";
import type {
  SkUsRawCursor,
  SkUsRawOutcome,
} from "@/api/scripts/complete-sk-us-raw-plan";
import {
  flagInteger,
  readApplyFlag,
  rejectUnknownFlags,
  requiredFlagValue,
} from "@/api/scripts/repair-flags";

// Paces the publisher requests against live ingestion through the shared gate.
registerSharedPublisherGate();

const USAGE =
  "complete-sk-us-raw.ts --checkpoint <path> [--dry-run|--apply] [--limit 200] [--page 200]";
rejectUnknownFlags({ known: ["checkpoint", "limit", "page"], usage: USAGE });
const apply = readApplyFlag(USAGE);
const limit = flagInteger({ name: "limit", fallback: 200, usage: USAGE });
const pageSize = flagInteger({ name: "page", fallback: 200, usage: USAGE });
const checkpointPath = requiredFlagValue({ name: "checkpoint", usage: USAGE });
const mode = apply ? "apply" : "dry-run";
const STATEMENT_TIMEOUT_MS = 15_000;
const ROW_EVENT = "sk_us_raw_row";
const { ingestionDb } = apply
  ? await enterCaseLawMaintenanceLane()
  : await openCaseLawReadOnlySession({ reads: "paged" });
// Reads run under the ingestion role as well as the write: a scoped login
// that is not the tables' owner sees case-law rows only through that role's
// policy, so it needs no grants of its own.
const execute = async (statement: SQLWrapper) =>
  await ingestionDb(async (tx) => {
    await setSharedStatementTimeout(tx, STATEMENT_TIMEOUT_MS);
    await tx.execute(sql`SET LOCAL max_parallel_workers_per_gather = 0`);
    return await tx.execute(statement);
  });
const sourceRows = v.parse(
  v.array(v.object({ id: v.pipe(v.string(), v.uuid()) })),
  executedRows(
    await execute(
      sql`SELECT id FROM case_law_sources WHERE adapter_key = ${ADAPTER_KEYS.SK_US}`,
    ),
  ),
);
const source = sourceRows.at(0);
if (source === undefined) {
  console.info("No sk-us source is registered.");
  process.exit(0);
}
const sourceId = brandPersistedCaseLawSourceId(source.id);
const rowSchema = v.object({
  id: v.pipe(v.string(), v.uuid()),
  source_document_id: v.nullable(v.string()),
  case_number: v.string(),
  source_url: v.nullable(v.string()),
  source_raw_s3_key: v.nullable(v.string()),
  source_raw_content_type: v.nullable(v.string()),
  payload_generation: v.string(),
});
const readCurrentRaws = async (ids: readonly SkUsRawCursor["id"][]) =>
  v.parse(
    v.array(rowSchema),
    executedRows(
      await execute(sql`
  SELECT id, source_document_id, case_number, source_url, source_raw_s3_key, source_raw_content_type,
    updated_at::text AS payload_generation
  FROM case_law_decisions WHERE id IN (${sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}) AND source_id = ${sourceId}::uuid AND redacted_at IS NULL AND text_withdrawn_at IS NULL
`),
    ),
  );

const writeSkUsRawCompletion = async ({
  completion,
  cursor,
  oldKey,
  row,
  window,
}: {
  completion: Parameters<
    Parameters<typeof completeSkUsRawObservation>[0]["writeCompletion"]
  >[0];
  cursor: SkUsRawCursor;
  oldKey: string;
  row: {
    id: string;
    source_raw_content_type: string | null;
  };
  window: ReturnType<typeof openRawSourceWriteWindow>;
}): Promise<"completed" | "concurrent_write" | "retry_later"> => {
  const owner = {
    family: RAW_SOURCE_FAMILY.CASE_LAW,
    sourceId,
    documentId: row.id,
  } as const;
  if (completion.file !== null) {
    const binary = await writeSourceBinary({
      ...owner,
      bytes: completion.file,
      contentType: "application/pdf",
      window,
    });
    if (Result.isError(binary)) {
      const mismatched = rawCopyTargetMismatchKey(binary);
      if (mismatched !== null) {
        console.info(
          JSON.stringify({
            id: row.id,
            outcome: "retry_later",
            error: errorTag(binary.error),
            mismatched,
          }),
        );
      }
      return "retry_later";
    }
    completion.objects = {
      ...completion.objects,
      "document-file": binary.value,
    };
  }
  const written = await writeCaseLawRawPayload({
    owner,
    window,
    data: completedSkUsRawEnvelope(completion),
    contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    storedKey: oldKey,
    storedContentType: row.source_raw_content_type,
  });
  if (Result.isError(written)) {
    const mismatched = rawCopyTargetMismatchKey(written);
    if (mismatched !== null) {
      console.info(
        JSON.stringify({
          id: row.id,
          outcome: "retry_later",
          error: errorTag(written.error),
          mismatched,
        }),
      );
    }
    return "retry_later";
  }
  const changed = await ingestionDb(async (tx) => {
    await setSharedStatementTimeout(tx, STATEMENT_TIMEOUT_MS);
    await tx.execute(sql`SET LOCAL max_parallel_workers_per_gather = 0`);
    return await completeSkUsRawTx(
      tx,
      {
        sourceId,
        id: cursor.id,
        oldKey,
        oldContentType: row.source_raw_content_type,
        newKey: written.value,
      },
      recordCorpusPackRefsTx,
    );
  });
  return changed.length === 1 ? "completed" : "concurrent_write";
};

await runScriptWithErrorOutput(async () => {
  const after = await readSkUsRawCheckpoint({ checkpointPath, sourceId });
  const persistCheckpoint = async (
    cursor: SkUsRawCursor,
    outcome: SkUsRawOutcome,
  ) =>
    await persistSkUsRawCheckpoint({
      checkpointPath,
      sourceId,
      cursor,
      outcome,
    });

  const complete = async (
    cursor: SkUsRawCursor,
    operation: "apply" | "dry-run",
    readCurrentRaw: (
      id: SkUsRawCursor["id"],
    ) => Promise<
      Awaited<ReturnType<typeof readCurrentRaws>>[number] | undefined
    >,
  ): Promise<SkUsRawOutcome> => {
    const window = openRawSourceWriteWindow();
    const row = await readCurrentRaw(cursor.id);
    if (row === undefined) {
      return "raw_unavailable";
    }
    if (row.source_raw_s3_key === null) {
      return "raw_unavailable";
    }
    const oldKey = row.source_raw_s3_key;
    // Older identities were keyed by the publisher's download URL, not docket.
    const documentId =
      row.source_document_id ??
      /^https:\/\/www\.ustavnysud\.sk\/docDownload\/(?<id>[^/?#]+)$/u.exec(
        row.source_url ?? "",
      )?.groups?.["id"];
    if (documentId === undefined) {
      return "listing_identity_mismatch";
    }
    const raw = await readAdmittedCaseLawPayload(
      caseLawPayloadOwnerFromSelection({
        decisionId: row.id,
        generation: row.payload_generation,
        // The current pointer was selected only while the decision was shown.
      }),
      async ({ readStoredRawFromS3 }) =>
        await readSkUsPayload(oldKey, { readStoredRaw: readStoredRawFromS3 }),
    );
    const outcome = await completeSkUsRawObservation({
      raw,
      contentType: row.source_raw_content_type,
      documentId,
      caseNumber: row.case_number,
      fetchListing: async (identity) => await fetchSkUsListing(identity),
      mode: operation,
      writeCompletion: async (completion) =>
        await writeSkUsRawCompletion({
          completion,
          cursor,
          oldKey,
          row,
          window,
        }),
    });
    if (Result.isError(raw)) {
      const error = errorTag(raw.error);
      const mismatched = isStoredPayloadMismatch(raw.error) ? oldKey : null;
      console.info(JSON.stringify({ id: row.id, outcome, error, mismatched }));
    }
    return outcome;
  };

  // Select the invocation's bounded cursor list once; per-item work of an apply
  // run rereads the live pointer before its guarded write, and checkpoints still
  // advance per item.
  const selection = selectSkUsRawPageStatement({ sourceId, after, limit });
  const explain = executedRows(await execute(sql`EXPLAIN ${selection}`));
  const plan = v
    .parse(v.array(v.object({ "QUERY PLAN": v.string() })), explain)
    .map((row) => row["QUERY PLAN"])
    .join("\n");
  if (
    plan.includes("Seq Scan") ||
    plan.includes("Sort") ||
    !plan.includes("Index Only Scan")
  ) {
    panic(`Selection requires an ordered index-only plan: ${plan}`);
  }
  const selected = v.parse(
    v.array(
      v.object({
        id: v.pipe(v.string(), v.uuid()),
        created_at: v.pipe(v.string(), v.isoTimestamp()),
      }),
    ),
    executedRows(await execute(selection)),
  );
  const cursors = selected.map((row) => ({
    id: brandPersistedCaseLawDecisionId(row.id),
    createdAt: row.created_at,
  }));
  const readCurrentRaw = apply
    ? async (id: SkUsRawCursor["id"]) => (await readCurrentRaws([id])).at(0)
    : readByPage({
        ids: cursors.map(({ id }) => id),
        pageSize,
        readRows: readCurrentRaws,
      });
  const {
    scanned,
    counts,
    cursor: finalCursor,
    stopped,
  } = await runSkUsRawBatch({
    rows: cursors,
    pageSize,
    after,
    mode,
    complete: async (row, operation) => {
      const completed = await Result.tryPromise({
        try: async () => await complete(row, operation, readCurrentRaw),
        catch: (cause) => cause,
      });
      if (Result.isOk(completed)) {
        return completed.value;
      }
      console.info(
        JSON.stringify({
          id: row.id,
          outcome: "retry_later",
          error: errorTag(completed.error),
        }),
      );
      return "retry_later";
    },
    // One line per attempted row (ids and outcome, never content): in a task,
    // the log stream keeps it after the task's local journal is gone.
    record: (cursor, outcome) => {
      console.info(
        JSON.stringify({
          event: ROW_EVENT,
          mode,
          sourceId,
          id: cursor.id,
          createdAt: cursor.createdAt,
          outcome,
          disposition: SK_US_RAW_OUTCOME_DISPOSITIONS[outcome],
        }),
      );
    },
    journal: async (cursor, outcome) =>
      await journalSkUsRawOutcome({
        checkpointPath,
        sourceId,
        cursor,
        outcome,
      }),
    checkpoint: persistCheckpoint,
  });
  console.info(
    JSON.stringify({ mode, scanned, counts, cursor: finalCursor, stopped }),
  );
  process.exit(stopped ? 2 : 0);
});
