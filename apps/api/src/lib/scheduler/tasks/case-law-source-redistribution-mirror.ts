import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";
import { setTimeout as sleep } from "node:timers/promises";
import * as v from "valibot";

import {
  BackfillHeldError,
  createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import { loadGateHealthConfig } from "@/api/env-online-index";
import {
  decisionSourceRedistributionFor,
  redistributableCaseLawSourceFor,
} from "@/api/lib/case-law/redistribution-sql";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  logSchedulerBackfillStatus,
  SCHEDULER_BACKFILL_IDS,
} from "@/api/lib/scheduler/backfill-config";
import {
  type SchedulerTask,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

export const MIRROR_CASE_LAW_SOURCE_REDISTRIBUTION_TASK =
  "caseLaw.mirrorSourceRedistribution" as const;

const RUN_BUDGET_MS = 45_000;
// Leave room for a governed indicator read and one bounded write transaction.
const BATCH_START_RESERVE_MS = 15_000;
/** Decisions per batch: each rewrite adds an entry to every index of the table. */
export const SOURCE_REDISTRIBUTION_MIRROR_BATCH = {
  initial: 250,
  min: 50,
  max: 1000,
} as const;

/**
 * A walk over one source's decisions in id order, toward the policy of one
 * epoch. `writers` are the transactions that held a write lock on the
 * decisions table when the walk began, after the policy changed: a row one
 * of them derived under the previous policy may still commit behind the
 * walk, so the walk reads nothing until all of them have ended. A writer
 * takes that lock before its row's trigger reads the policy, so a write
 * that read the old policy is either among them or already committed.
 */
const walkSchema = v.object({
  sourceId: v.pipe(v.string(), v.uuid()),
  epoch: v.number(),
  after: v.nullable(v.pipe(v.string(), v.uuid())),
  writers: v.array(v.string()),
});
type Walk = v.InferOutput<typeof walkSchema>;

/** Sorts before every uuid, so a walk's first page starts at the source's first id. */
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

const readWalk = (cursor: string | null): Walk | null =>
  cursor === null ? null : v.parse(walkSchema, JSON.parse(cursor));

type MirrorStep = {
  /** The walk to continue next, or null when no source owes one. */
  walk: Walk | null;
  phase: "idle" | "started" | "waiting" | "walked" | "mirrored";
  rewrittenDecisions: number;
};

type MirrorTransaction = {
  execute: (query: ReturnType<typeof sql>) => Promise<unknown>;
};

/** Transactions holding or awaiting a write lock on the decisions table. */
const decisionWritersSql = (narrowing: ReturnType<typeof sql>) => sql`
  SELECT DISTINCT locks.virtualtransaction
  FROM pg_catalog.pg_locks AS locks
  WHERE locks.locktype = 'relation'
    AND locks.database = (
      SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()
    )
    AND locks.relation = 'public.case_law_decisions'::regclass
    AND locks.mode = 'RowExclusiveLock'
    AND ${narrowing}
`;

/**
 * The first epoch spans the time since the source's decisions began
 * mirroring it: rows that existed then hold the column's `allowed` default,
 * and every later row holds what the trigger derived. A source still at that
 * epoch with a policy that allows redistribution therefore holds no other
 * value, and is settled without reading its decisions.
 */
const FIRST_REDISTRIBUTION_EPOCH = 1;

const startWalk = async (tx: MirrorTransaction): Promise<MirrorStep> => {
  await tx.execute(sql`
    UPDATE case_law_sources AS source
    SET redistribution_mirrored_epoch = ${FIRST_REDISTRIBUTION_EPOCH}
    WHERE source.redistribution_epoch = ${FIRST_REDISTRIBUTION_EPOCH}
      AND source.redistribution_mirrored_epoch < ${FIRST_REDISTRIBUTION_EPOCH}
      AND ${redistributableCaseLawSourceFor(sql.raw("source.descriptor"))}
  `);
  const row = v.parse(
    v.optional(
      v.object({
        sourceId: v.string(),
        epoch: v.number(),
        writers: v.array(v.string()),
      }),
    ),
    executedRows(
      await tx.execute(sql`
        SELECT
          source.id::text AS "sourceId",
          source.redistribution_epoch::double precision AS epoch,
          array(${decisionWritersSql(sql`locks.pid <> pg_backend_pid()`)}) AS writers
        FROM case_law_sources AS source
        WHERE source.redistribution_mirrored_epoch < source.redistribution_epoch
        ORDER BY source.id
        LIMIT 1
      `),
    ).at(0),
  );
  if (row === undefined) {
    return { walk: null, phase: "idle", rewrittenDecisions: 0 };
  }
  return {
    walk: { ...row, after: null },
    phase: "started",
    rewrittenDecisions: 0,
  };
};

const walkBatch = async (
  tx: MirrorTransaction,
  walk: Walk,
  size: number,
): Promise<MirrorStep> => {
  const settled = v.parse(
    v.object({ settled: v.boolean() }),
    executedRows(
      await tx.execute(sql`
        SELECT NOT EXISTS (
          ${decisionWritersSql(sql`locks.virtualtransaction = ANY(string_to_array(${walk.writers.join(",")}, ','))`)}
        ) AS settled
      `),
    ).at(0),
  ).settled;
  if (!settled) {
    return { walk, phase: "waiting", rewrittenDecisions: 0 };
  }
  // A policy change during the walk needs no restart: the trigger derives
  // each rewritten row from the policy current at that moment, and the walk
  // settles only the epoch it began at, so a newer one is walked again.
  const page = v.parse(
    v.object({
      walked: v.number(),
      last: v.nullable(v.string()),
      rewritten: v.number(),
    }),
    executedRows(
      await tx.execute(sql`
        WITH page AS (
          SELECT id
          FROM case_law_decisions
          WHERE source_id = ${walk.sourceId}::uuid
            AND id > ${walk.after ?? NIL_UUID}::uuid
          ORDER BY id
          LIMIT ${size}
        ),
        policy AS (
          SELECT ${decisionSourceRedistributionFor(sql.raw("source.descriptor"))} AS value
          FROM case_law_sources AS source
          WHERE source.id = ${walk.sourceId}::uuid
        ),
        rewritten AS (
          UPDATE case_law_decisions AS decision
          SET source_redistribution = policy.value
          FROM page, policy
          WHERE decision.id = page.id
            AND decision.source_redistribution IS DISTINCT FROM policy.value
          RETURNING 1
        )
        SELECT
          (SELECT count(*) FROM page)::integer AS walked,
          (SELECT id::text FROM page ORDER BY id DESC LIMIT 1) AS last,
          (SELECT count(*) FROM rewritten)::integer AS rewritten
      `),
    ).at(0),
  );
  if (page.walked === size && page.last !== null) {
    return {
      walk: { ...walk, after: page.last },
      phase: "walked",
      rewrittenDecisions: page.rewritten,
    };
  }
  // Settles the epoch the walk began at; a newer one stays owed. A deleted
  // source matches nothing here: its decisions went with it.
  await tx.execute(sql`
    UPDATE case_law_sources
    SET redistribution_mirrored_epoch = ${walk.epoch}
    WHERE id = ${walk.sourceId}::uuid
  `);
  return { walk: null, phase: "mirrored", rewrittenDecisions: page.rewritten };
};

/**
 * One governed step: continue the walk in progress, or start one for the
 * next source whose decisions do not yet mirror its policy's epoch.
 */
export const mirrorSourceRedistributionStep = async (
  tx: MirrorTransaction,
  cursor: string | null,
  size: number,
): Promise<MirrorStep> => {
  const walk = readWalk(cursor);
  return walk === null ? await startWalk(tx) : await walkBatch(tx, walk, size);
};

type SourceRedistributionMirrorOptions = {
  createRuntime?: typeof createScriptBackfillRuntime;
  clock?: () => number;
};

/**
 * Follows every change of a source's redistribution policy into its
 * decisions' `source_redistribution`, in bounded batches under the load
 * governor. A walk waits for the decision writers that were open when it
 * began, so a decision written under the old policy is visible to it.
 */
export const createCaseLawSourceRedistributionMirrorTask =
  ({
    createRuntime = createScriptBackfillRuntime,
    clock = () => performance.now(),
  }: SourceRedistributionMirrorOptions = {}): SchedulerTask =>
  async ({
    db,
    logger,
    runId,
    signal,
    scheduleContinuation,
    dueAt,
  }): Promise<Result<void, SchedulerTaskFailure>> => {
    const deadline = clock() + RUN_BUDGET_MS;
    signal.throwIfAborted();
    const boundedSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(RUN_BUDGET_MS),
    ]);
    const healthConfig = loadGateHealthConfig();
    const maxBatchesPerRun = RUN_BUDGET_MS / healthConfig.minSleepMs;
    const runtime = createRuntime({
      db,
      name: SCHEDULER_BACKFILL_IDS.sourceRedistribution,
      tableName: "case_law_decisions",
      initialSize: SOURCE_REDISTRIBUTION_MIRROR_BATCH.initial,
      config: {
        ...healthConfig,
        minSize: SOURCE_REDISTRIBUTION_MIRROR_BATCH.min,
        maxSize: SOURCE_REDISTRIBUTION_MIRROR_BATCH.max,
        batchStatementTimeoutMs: 10_000,
        batchLockTimeoutMs: 1000,
      },
      observeStatus: logSchedulerBackfillStatus,
      reporting: "changes",
      statementTimeoutPolicy: "fail",
    });
    const outcome = await Result.tryPromise({
      try: async () => {
        try {
          for (let batch = 0; batch < maxBatchesPerRun; batch += 1) {
            if (clock() + BATCH_START_RESERVE_MS >= deadline) {
              scheduleContinuation(dueAt.claimedAtDate());
              return;
            }
            boundedSignal.throwIfAborted();
            const result = await runtime.step(async ({ tx, size, cursor }) => {
              boundedSignal.throwIfAborted();
              const step = await mirrorSourceRedistributionStep(
                tx,
                cursor,
                size,
              );
              await recordSystemAudit(
                tx,
                "system:case-law-source-redistribution-mirror",
                {
                  subject: runId,
                  counts: {
                    rewrittenDecisions: step.rewrittenDecisions,
                    mirroredSources: step.phase === "mirrored" ? 1 : 0,
                  },
                },
              );
              return {
                cursor: step.walk === null ? null : JSON.stringify(step.walk),
                done: step.phase === "idle",
                value: step,
              };
            });
            logger.info("scheduler.case_law_source_redistribution_mirrored", {
              "caseLawSourceRedistribution.phase": result.value.phase,
              "caseLawSourceRedistribution.rewritten":
                result.value.rewrittenDecisions,
            });
            switch (result.value.phase) {
              case "idle":
                return;
              // The older transactions end on their own time; the next run
              // looks again rather than holding this one open.
              case "waiting":
                return;
              case "started":
              case "walked":
              case "mirrored":
                break;
              default:
                result.value.phase satisfies never;
                panic("Unhandled source redistribution mirror phase");
            }
            if (clock() + result.sleepMs + BATCH_START_RESERVE_MS >= deadline) {
              scheduleContinuation(dueAt.claimedAtDate());
              return;
            }
            await sleep(result.sleepMs, undefined, { signal: boundedSignal });
          }
          scheduleContinuation(dueAt.claimedAtDate());
        } finally {
          await runtime.close();
        }
      },
      catch: (cause: unknown) => cause,
    });
    if (outcome.isErr()) {
      if (outcome.error instanceof BackfillHeldError) {
        logger.info("scheduler.case_law_source_redistribution_mirror_held");
        return Result.ok();
      }
      return Result.err(
        new SchedulerTaskFailure({
          message: "Case-law source redistribution mirror failed",
          cause: outcome.error,
        }),
      );
    }
    return Result.ok();
  };

export const mirrorCaseLawSourceRedistributionTask =
  createCaseLawSourceRedistributionMirrorTask();
