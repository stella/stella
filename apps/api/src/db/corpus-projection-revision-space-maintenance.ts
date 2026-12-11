import { panic } from "better-result";
import * as v from "valibot";

import { initialBatchState } from "@stll/db-load-gate/health";

import { loadGateHealthConfig } from "../env-online-index";
import type { RequiredMigrationIndex } from "../lib/db/required-migration-index";
import type {
  OnlineMaintenanceUnit,
  OnlineMigrationConnection,
  OnlineMigrationOutcome,
} from "./online-migration-connection";

const NAME = "corpus-projection-revision-space";
const TABLE = "corpus_index_projection_revisions";
const SWEEP_JOB = "corpusIndex.sweepSupersededRevisions.minutely";
const RETRY_AFTER_MS = 60_000;
// Reserve space for WAL and unrelated writes during a rebuild.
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
const indexStateSchema = v.object({
  oid: count,
  bytes: count,
  signature: v.string(),
});
const receiptSchema = v.object({
  version: v.literal(2),
  initialOids: v.tuple([count, count]),
  attemptIndexes: v.tuple([indexStateSchema, indexStateSchema]),
  completed: v.boolean(),
});
const oldReceiptSchema = v.object({
  version: v.literal(1),
  originalIndexes: v.tuple([
    v.object({ oid: count }),
    v.object({ oid: count }),
  ]),
  completed: v.boolean(),
});
type Receipt = v.InferOutput<typeof receiptSchema>;

// PostgreSQL retains index statistics targets, comments and ownership during
// concurrent reindex. See index_concurrently_create_copy, index_concurrently_swap
// and index_create in https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/catalog/index.c
const readIndex = async (
  connection: OnlineMigrationConnection,
  target: RequiredMigrationIndex,
) => {
  const row = (
    await connection.query(
      `SELECT i.indexrelid::bigint::float8 AS oid,
            pg_relation_size(i.indexrelid)::float8 AS bytes,
            jsonb_build_array(pg_get_indexdef(i.indexrelid), i.indisunique,
              pg_get_expr(i.indpred, i.indrelid), i.indkey::text, i.indclass::text,
              i.indcollation::text, idx.reltablespace::text, c.oid::text,
              i.indisreplident, i.indisclustered,
              (SELECT jsonb_agg(
                jsonb_build_array(d.classid, d.objid, d.objsubid, d.refobjsubid,
                  d.deptype, fk.conindid = i.indexrelid)
                ORDER BY d.classid, d.objid, d.objsubid, d.refobjsubid, d.deptype)
               FROM pg_catalog.pg_depend AS d
               LEFT JOIN pg_catalog.pg_constraint AS fk
                 ON d.classid = 'pg_catalog.pg_constraint'::regclass
                AND fk.oid = d.objid AND fk.contype = 'f'
               WHERE d.refclassid = 'pg_catalog.pg_class'::regclass
                 AND d.refobjid = i.indexrelid))::text AS signature
     FROM pg_catalog.pg_index AS i
     JOIN pg_catalog.pg_constraint AS c ON c.conindid = i.indexrelid
     JOIN pg_catalog.pg_class AS idx ON idx.oid = i.indexrelid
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
  const receipt = v.parse(
    v.variant("version", [receiptSchema, oldReceiptSchema]),
    value,
  );
  return receipt.version === 2
    ? receipt
    : {
        initialOids: [
          receipt.originalIndexes[0].oid,
          receipt.originalIndexes[1].oid,
        ] as const,
        completed: receipt.completed,
      };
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

const defer = (step: string, reason: string): OnlineMigrationOutcome => ({
  type: "deferred",
  step,
  reason,
  retryAfterMs: RETRY_AFTER_MS,
});

export const CORPUS_PROJECTION_REVISION_SPACE_MAINTENANCE: OnlineMaintenanceUnit =
  {
    name: NAME,
    introducedBy: {
      type: "code",
      owner: "src/db/corpus-projection-revision-space-maintenance.ts",
    },
    // Its two indexes rebuild in minutes while the sweep is paused.
    rebuildBudget: "bounded",
    readCompletion: async (connection) =>
      (await readReceipt(connection))?.completed
        ? { type: "complete" }
        : { type: "incomplete", reason: "Storage maintenance is unfinished" },
    repair: async (
      connection,
      {
        reindex,
        hasIndexArtifacts,
        markStep,
        markCompleted,
        readFreeStorage,
        writerWindow,
      },
    ) => {
      markStep("writer-window");
      if (!(await isSweepPaused(connection))) {
        return defer("writer-window", "sweep-not-paused");
      }
      markStep("baseline");
      const baseline = await writerWindow(async () => {
        const previous = await readReceipt(connection);
        const first = await readIndex(connection, PRIMARY);
        const second = await readIndex(connection, TRANSACTION);
        const receipt: Receipt = {
          version: 2,
          completed: false,
          initialOids:
            previous === undefined
              ? [first.oid, second.oid]
              : [previous.initialOids[0], previous.initialOids[1]],
          attemptIndexes: [first, second],
        };
        await saveReceipt(connection, receipt);
        return receipt;
      });
      if (baseline.type === "deferred") {
        if (baseline.committed) {
          markCompleted("baseline");
        }
        return defer("baseline", baseline.reason);
      }
      markCompleted("baseline");
      const receipt = baseline.value;
      for (const [position, target] of INDEXES.entries()) {
        markStep("writer-window");
        if (!(await isSweepPaused(connection))) {
          return defer("writer-window", "sweep-not-paused");
        }
        markStep(target.name);
        if (await hasIndexArtifacts(target)) {
          const cleaned = await reindex(target, false);
          if (cleaned.type === "deferred") {
            return cleaned;
          }
          markCompleted(`${target.name}:leftovers-dropped`);
        }
        const original =
          receipt.attemptIndexes.at(position) ??
          panic("Missing current index receipt");
        if (original.oid === receipt.initialOids.at(position)) {
          markStep("free-storage");
          const requiredBytes =
            Math.max(...receipt.attemptIndexes.map(({ bytes }) => bytes)) +
            STORAGE_RESERVE_BYTES;
          const storage = await readFreeStorage();
          if (
            storage.type === "unavailable" ||
            storage.freeBytes < requiredBytes
          ) {
            process.stdout.write(
              `${JSON.stringify({ event: "online.maintenance_storage_deferred", index: target.name, storage, requiredBytes })}\n`,
            );
            return defer(
              "free-storage",
              storage.type === "unavailable"
                ? storage.reason
                : "insufficient-storage",
            );
          }
          markStep(target.name);
          const outcome = await reindex(target, true);
          if (outcome.type === "deferred") {
            return outcome;
          }
          markCompleted(target.name);
        }
      }
      markStep("verify");
      const verified = await writerWindow(async () => {
        for (const [position, target] of INDEXES.entries()) {
          const original =
            receipt.attemptIndexes.at(position) ??
            panic("Missing current index receipt");
          const finished = await readIndex(connection, target);
          if (
            finished.oid === receipt.initialOids.at(position) ||
            finished.signature !== original.signature ||
            (await hasIndexArtifacts(target))
          ) {
            panic(`Concurrent rebuild of ${target.name} did not verify`);
          }
          process.stdout.write(
            `${JSON.stringify({ event: "online.maintenance_index", name: target.name, beforeBytes: original.bytes, afterBytes: finished.bytes })}\n`,
          );
        }
        await saveReceipt(connection, { ...receipt, completed: true });
      });
      if (verified.type === "deferred") {
        if (verified.committed) {
          markCompleted("verify");
        }
        return defer("verify", verified.reason);
      }
      return { type: "complete" };
    },
  };
