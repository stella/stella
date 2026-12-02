import { panic } from "better-result";
import * as v from "valibot";

import { initialBatchState } from "@stll/db-load-gate/health";

import { loadGateHealthConfig } from "../env-online-index";
import type { RequiredMigrationIndex } from "../lib/db/migration-history";
import { vacuumTruncate } from "./online-ddl";
import type {
  OnlineMaintenanceUnit,
  OnlineMigrationConnection,
  OnlineMigrationOutcome,
} from "./online-migration-connection";

const NAME = "corpus-projection-revision-space";
const TABLE = "corpus_index_projection_revisions";
const SWEEP_JOB = "corpusIndex.sweepSupersededRevisions.minutely";
const RETRY_AFTER_MS = 60_000;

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
  targetHeapBytes: count,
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
       SELECT g.family, g.generation, r.rows, r.latest, r.last_block
       FROM public.corpus_index_generations AS g
       CROSS JOIN LATERAL (
         SELECT count(*) AS rows, max(revision)::text AS latest,
                max(split_part(trim(leading '(' FROM ctid::text), ',', 1)::bigint) AS last_block
         FROM public.corpus_index_projection_revisions
         WHERE family = g.family AND generation = g.generation
       ) AS r
     )
     SELECT COALESCE(jsonb_agg(jsonb_build_array(family, generation, rows, latest)
                               ORDER BY family, generation), '[]'::jsonb)::text AS contents,
            pg_relation_size('public.corpus_index_projection_revisions')::float8 AS "heapBytes",
            pg_total_relation_size('public.corpus_index_projection_revisions')::float8 AS "totalBytes",
            ((COALESCE(max(last_block), -1) + 1) * current_setting('block_size')::bigint)::float8 AS "targetHeapBytes"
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

const requireSweepPaused = async (connection: OnlineMigrationConnection) => {
  const rows = await connection.query(
    `SELECT 1 FROM public.scheduler_jobs
     WHERE id = $1 AND paused_until >= now() + interval '5 minutes'
       AND (locked_by IS NULL OR locked_until <= now())`,
    [SWEEP_JOB],
  );
  if (rows.length !== 1) {
    panic(
      "Pause the revision sweep and let its lease clear before maintenance",
    );
  }
};

const deferVacuum = (): OnlineMigrationOutcome => ({
  type: "deferred",
  step: `${NAME}:vacuum`,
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
    repair: async (connection, { reindex, hasIndexArtifacts, tables }) => {
      await requireSweepPaused(connection);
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
        await requireSweepPaused(connection);
        const original =
          receipt.originalIndexes.at(position) ??
          panic("Missing original index receipt");
        const current = await readIndex(connection, target);
        const rebuild = current.oid === original.oid;
        if (rebuild || (await hasIndexArtifacts(target))) {
          const outcome = await reindex(target, rebuild);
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
      await requireSweepPaused(connection);
      const beforeVacuum = await readSnapshot(connection);
      verifyContents(before.contents, beforeVacuum.contents);
      if (beforeVacuum.heapBytes > beforeVacuum.targetHeapBytes) {
        const outcome = await tables.run({
          target: { tableName: TABLE, name: `${NAME}:vacuum` },
          kind: "index_repair",
          maintenance: "heap_truncate",
          work: async (session) => await session.run(vacuumTruncate(TABLE)),
        });
        if (outcome.type === "deferred") {
          return deferVacuum();
        }
      }
      const after = await readSnapshot(connection);
      verifyContents(before.contents, after.contents);
      const complete = after.heapBytes <= beforeVacuum.targetHeapBytes;
      process.stdout.write(
        `${JSON.stringify({ event: "online.maintenance_heap", name: NAME, beforeBytes: before.heapBytes, afterBytes: after.heapBytes, targetBytes: beforeVacuum.targetHeapBytes, beforeTotalBytes: before.totalBytes, afterTotalBytes: after.totalBytes, complete })}\n`,
      );
      if (!complete) {
        return deferVacuum();
      }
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
