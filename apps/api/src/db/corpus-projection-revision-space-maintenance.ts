import { panic } from "better-result";
import * as v from "valibot";

import { initialBatchState } from "@stll/db-load-gate/health";

import { loadGateHealthConfig } from "../env-online-index";
import { tryHoldCorpusProjectionWritersForMaintenance } from "../lib/db/aggregate-lock";
import type { RequiredMigrationIndex } from "../lib/db/migration-history";
import type {
  OnlineMaintenanceUnit,
  OnlineMigrationConnection,
  OnlineMigrationOutcome,
} from "./online-migration-connection";

const NAME = "corpus-projection-revision-space";
const TABLE = "corpus_index_projection_revisions";
const SWEEP_JOB = "corpusIndex.sweepSupersededRevisions.minutely";
const RETRY_AFTER_MS = 60_000;
// A replacement can reach the original size. Leave another 4 GiB for WAL
// and unrelated storage growth while each replacement is being built.
const STORAGE_RESERVE_BYTES = 4 * 1024 ** 3;

const index = (suffix: string, lastColumn: string) =>
  ({
    name: `${TABLE}_${suffix}`,
    tableName: TABLE,
    isUnique: true,
    definitionBody: `ON public.${TABLE} USING btree (family, generation, ${lastColumn})`,
  }) satisfies RequiredMigrationIndex;

const PRIMARY = index("pkey", "revision");
const TRANSACTION = index("transaction_unique", "transaction_id");
const INDEXES = [PRIMARY, TRANSACTION] as const;

const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const indexStateSchema = v.object({ oid: count, bytes: count });
const snapshotSchema = v.object({
  contents: v.string(),
  heapBytes: count,
  totalBytes: count,
});
const receiptSchema = v.object({
  version: v.literal(1),
  originalIndexes: v.tuple([indexStateSchema, indexStateSchema]),
  completed: v.boolean(),
});
type Receipt = v.InferOutput<typeof receiptSchema>;

const readIndex = async (
  connection: OnlineMigrationConnection,
  target: RequiredMigrationIndex,
) => {
  const row = (
    await connection.query(
      `SELECT i.indexrelid::bigint::float8 AS oid,
            pg_relation_size(i.indexrelid)::float8 AS bytes
     FROM pg_catalog.pg_index AS i
     JOIN pg_catalog.pg_constraint AS c ON c.conindid = i.indexrelid
     WHERE i.indrelid = 'public.corpus_index_projection_revisions'::regclass
       AND i.indexrelid = to_regclass('public.' || $1)
       AND c.conrelid = i.indrelid AND c.conname = $1 AND c.contype = $2
       AND c.convalidated AND i.indisvalid AND i.indisready AND i.indislive AND i.indisunique
       AND substring(pg_get_indexdef(i.indexrelid) FROM position(' ON ' IN pg_get_indexdef(i.indexrelid)) + 1) = $3`,
      [
        target.name,
        target.name === PRIMARY.name ? "p" : "u",
        target.definitionBody,
      ],
    )
  ).at(0);
  return v.parse(indexStateSchema, row);
};

// The foreign key to the generation registry makes these ranges exhaustive.
const readSnapshot = async (connection: OnlineMigrationConnection) =>
  v.parse(
    snapshotSchema,
    (
      await connection.query(
        `WITH revisions AS (
       SELECT g.family, g.generation, r.rows, r.latest
       FROM public.corpus_index_generations AS g
       CROSS JOIN LATERAL (
         SELECT count(*) AS rows, max(revision)::text AS latest
         FROM public.corpus_index_projection_revisions
         WHERE family = g.family AND generation = g.generation
       ) AS r
     )
     SELECT COALESCE(jsonb_agg(jsonb_build_array(family, generation, rows, latest)
                               ORDER BY family, generation), '[]'::jsonb)::text AS contents,
            pg_relation_size('public.corpus_index_projection_revisions')::float8 AS "heapBytes",
            pg_total_relation_size('public.corpus_index_projection_revisions')::float8 AS "totalBytes"
     FROM revisions`,
      )
    ).at(0),
  );

const readReceipt = async (connection: OnlineMigrationConnection) => {
  const row = (
    await connection.query(
      "SELECT cursor AS receipt_cursor FROM public.database_backfill_states WHERE name = $1",
      [NAME],
    )
  ).at(0);
  if (row === undefined) {
    return undefined;
  }
  const { receipt_cursor: receiptCursor } = v.parse(
    v.object({ receipt_cursor: v.string() }),
    row,
  );
  const value: unknown = JSON.parse(receiptCursor);
  return v.parse(receiptSchema, value);
};

const saveReceipt = async (
  connection: OnlineMigrationConnection,
  receipt: Receipt,
) => {
  await connection.execute(
    `INSERT INTO public.database_backfill_states (name, cursor, batch)
     VALUES ($1, $2, $3::text::jsonb)
     ON CONFLICT (name) DO UPDATE SET cursor = excluded.cursor, updated_at = now()`,
    [
      NAME,
      JSON.stringify(receipt),
      JSON.stringify(initialBatchState(loadGateHealthConfig())),
    ],
  );
};

const isSweepPaused = async (connection: OnlineMigrationConnection) =>
  (
    await connection.query(
      `SELECT 1 FROM public.scheduler_jobs
     WHERE id = $1 AND paused_until >= now() + interval '50 minutes'
       AND (locked_by IS NULL OR locked_until <= now())`,
      [SWEEP_JOB],
    )
  ).length === 1;

const deferWriterWindow = (): OnlineMigrationOutcome => ({
  type: "deferred",
  step: "writer-window",
  retryAfterMs: RETRY_AFTER_MS,
});

const verifyContents = (before: string, after: string) => {
  if (before !== after) {
    panic("Corpus revision contents changed during maintenance");
  }
};

export const CORPUS_PROJECTION_REVISION_SPACE_MAINTENANCE: OnlineMaintenanceUnit =
  {
    name: NAME,
    introducedBy: {
      type: "code",
      owner: "src/db/corpus-projection-revision-space-maintenance.ts",
    },
    readCompletion: async (connection) =>
      (await readReceipt(connection))?.completed
        ? { type: "complete" }
        : { type: "incomplete", reason: "Storage maintenance is unfinished" },
    repair: async (
      connection,
      { reindex, hasIndexArtifacts, markStep, readFreeStorage },
    ) => {
      markStep("writer-window");
      if (
        !(await isSweepPaused(connection)) ||
        !(await tryHoldCorpusProjectionWritersForMaintenance(connection))
      ) {
        return deferWriterWindow();
      }
      markStep("baseline");
      const before = await readSnapshot(connection);
      let receipt = await readReceipt(connection);
      if (receipt === undefined) {
        receipt = {
          version: 1,
          completed: false,
          originalIndexes: [
            await readIndex(connection, PRIMARY),
            await readIndex(connection, TRANSACTION),
          ],
        };
        await saveReceipt(connection, receipt);
      }
      for (const [position, target] of INDEXES.entries()) {
        markStep("writer-window");
        if (!(await isSweepPaused(connection))) {
          return deferWriterWindow();
        }
        markStep(target.name);
        const original =
          receipt.originalIndexes.at(position) ??
          panic("Missing original index receipt");
        const current = await readIndex(connection, target);
        const rebuild = current.oid === original.oid;
        // A failed copy can consume the very space needed for a retry.
        // Remove a verified invalid artifact before checking room for a new copy.
        if (await hasIndexArtifacts(target)) {
          const cleaned = await reindex(target, false);
          if (cleaned.type === "deferred") {
            return cleaned;
          }
        }
        if (rebuild) {
          markStep("free-storage");
          const requiredBytes =
            Math.max(
              current.bytes,
              ...receipt.originalIndexes.map(({ bytes }) => bytes),
            ) + STORAGE_RESERVE_BYTES;
          const storage = await readFreeStorage();
          if (
            storage.type === "unavailable" ||
            storage.freeBytes < requiredBytes
          ) {
            process.stdout.write(
              `${JSON.stringify({ event: "online.maintenance_storage_deferred", index: target.name, storage, requiredBytes })}\n`,
            );
            return {
              type: "deferred",
              step: "free-storage",
              retryAfterMs: RETRY_AFTER_MS,
            };
          }
          markStep(target.name);
          const outcome = await reindex(target, true);
          if (outcome.type === "deferred") {
            return outcome;
          }
        }
        const finished = await readIndex(connection, target);
        if (
          finished.oid === original.oid ||
          finished.bytes > original.bytes ||
          (await hasIndexArtifacts(target))
        ) {
          return panic(`Concurrent rebuild of ${target.name} did not verify`);
        }
        process.stdout.write(
          `${JSON.stringify({ event: "online.maintenance_index", name: target.name, beforeBytes: original.bytes, afterBytes: finished.bytes })}\n`,
        );
      }
      markStep("verify");
      const after = await readSnapshot(connection);
      verifyContents(before.contents, after.contents);
      process.stdout.write(
        `${JSON.stringify({ event: "online.maintenance_storage", name: NAME, beforeHeapBytes: before.heapBytes, afterHeapBytes: after.heapBytes, beforeTotalBytes: before.totalBytes, afterTotalBytes: after.totalBytes })}\n`,
      );
      for (const target of INDEXES) {
        await readIndex(connection, target);
        if (await hasIndexArtifacts(target)) {
          return panic(`Concurrent rebuild of ${target.name} left artifacts`);
        }
      }
      await saveReceipt(connection, { ...receipt, completed: true });
      return { type: "complete" };
    },
  };
