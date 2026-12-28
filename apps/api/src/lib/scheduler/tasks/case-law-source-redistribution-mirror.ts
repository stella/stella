import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";
import { setTimeout as sleep } from "node:timers/promises";
import * as v from "valibot";

import {
  BackfillHeldError,
  createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import type { Transaction } from "@/api/db/types";
import { loadGateHealthConfig } from "@/api/env-online-index";
import {
  decisionSourceRedistributionFor,
  redistributableCaseLawSourceFor,
} from "@/api/lib/case-law/redistribution-sql";
import { lockCaseLawDecisionWalkPage } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import {
  logSchedulerBackfillStatus,
  SCHEDULER_BACKFILL_IDS,
} from "@/api/lib/scheduler/backfill-config";
import {
  nextSourceOwingDeclarationWithdrawalTx,
  withdrawWithheldSourceDeclarationsStep,
} from "@/api/lib/scheduler/tasks/case-law-source-redistribution-declarations";
import { deriveCourtSentenceHostsStep } from "@/api/lib/scheduler/tasks/case-law-source-redistribution-sentences";
import {
  schedulerFailureCause,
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
const SOURCE_REDISTRIBUTION_MIRROR_BATCH = {
  initial: 250,
  min: 50,
  max: 1000,
} as const;

/**
 * A walk over one source's decisions in id order, toward the policy of one
 * epoch, and then over the identifiers its attachments declared on hosts, which
 * a policy that withholds redistribution withdraws, and over the decisions the
 * source's legal sentences are about, whose search documents are derived again.
 * `writers` are the
 * transactions that held a write lock on the decisions table when the walk
 * began, after the policy changed: a row one of them derived under the previous
 * policy may still commit behind the walk, so the walk reads nothing until all
 * of them have ended. A writer takes that lock before its row's trigger reads
 * the policy, so a write that read the old policy is either among them or
 * already committed.
 */
const walkSchema = v.object({
  sourceId: v.pipe(v.string(), v.uuid()),
  epoch: v.number(),
  after: v.nullable(v.pipe(v.string(), v.uuid())),
  writers: v.array(v.string()),
  // Checkpoints written before the declarations stage existed hold none;
  // required once no such checkpoint can remain.
  stage: v.optional(
    v.picklist(["decisions", "declarations", "sentences"]),
    "decisions",
  ),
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
  /** Attachments whose declarations on hosts were withdrawn. */
  withdrawnDeclarations: number;
  /** Host identifiers removed because no claim supported them any more. */
  withdrawnIdentifiers: number;
  /** Citations resolved to a host that lost an identifier, reopened inline. */
  reopenedCitations: number;
  /** Hosts past the write's budget, queued for the host reopen drain. */
  queuedHosts: number;
  /** Decisions whose search document was derived again for their sentences. */
  derivedSentenceHosts: number;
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

const startWalk = async (tx: Transaction): Promise<MirrorStep> => {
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
    // No policy change is owed: sweep for a declaration that outlived its walk.
    const owing = await nextSourceOwingDeclarationWithdrawalTx(tx);
    if (owing !== undefined) {
      return {
        walk: { ...owing, after: null, writers: [], stage: "declarations" },
        phase: "started",
        rewrittenDecisions: 0,
        withdrawnDeclarations: 0,
        withdrawnIdentifiers: 0,
        reopenedCitations: 0,
        queuedHosts: 0,
        derivedSentenceHosts: 0,
      };
    }
    return {
      walk: null,
      phase: "idle",
      rewrittenDecisions: 0,
      withdrawnDeclarations: 0,
      withdrawnIdentifiers: 0,
      reopenedCitations: 0,
      queuedHosts: 0,
      derivedSentenceHosts: 0,
    };
  }
  return {
    walk: { ...row, after: null, stage: "decisions" },
    phase: "started",
    rewrittenDecisions: 0,
    withdrawnDeclarations: 0,
    withdrawnIdentifiers: 0,
    reopenedCitations: 0,
    queuedHosts: 0,
    derivedSentenceHosts: 0,
  };
};

const walkBatch = async (
  tx: Transaction,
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
    return {
      walk,
      phase: "waiting",
      rewrittenDecisions: 0,
      withdrawnDeclarations: 0,
      withdrawnIdentifiers: 0,
      reopenedCitations: 0,
      queuedHosts: 0,
      derivedSentenceHosts: 0,
    };
  }
  if (walk.stage === "declarations") {
    return await withdrawDeclarations(tx, walk, size);
  }
  if (walk.stage === "sentences") {
    return await deriveSentenceHosts(tx, walk, size);
  }
  // A policy change during the walk needs no restart: the trigger derives
  // each rewritten row from the policy current at that moment, and the walk
  // settles only the epoch it began at, so a newer one is walked again.
  const policy = sql`(
    SELECT ${decisionSourceRedistributionFor(sql.raw("source.descriptor"))}
    FROM case_law_sources AS source
    WHERE source.id = ${walk.sourceId}::uuid
  )`;
  const page = v
    .parse(
      v.array(v.object({ id: v.string(), differs: v.boolean() })),
      executedRows(
        await tx.execute(sql`
        SELECT decision.id::text AS id,
               decision.source_redistribution IS DISTINCT FROM ${policy} AS differs
        FROM case_law_decisions AS decision
        WHERE decision.source_id = ${walk.sourceId}::uuid
          AND decision.id > ${walk.after ?? NIL_UUID}::uuid
        ORDER BY decision.id
        LIMIT ${size}
      `),
      ),
    )
    .map(({ id, differs }) => ({
      id: brandPersistedCaseLawDecisionId(id),
      differs,
    }));
  const locked = await lockCaseLawDecisionWalkPage({
    tx,
    page,
    writes: ({ differs }) => differs,
  });
  // Another writer holds the first row to rewrite: the next run looks again.
  if (locked.type === "held") {
    return {
      walk,
      phase: "waiting",
      rewrittenDecisions: 0,
      withdrawnDeclarations: 0,
      withdrawnIdentifiers: 0,
      reopenedCitations: 0,
      queuedHosts: 0,
      derivedSentenceHosts: 0,
    };
  }
  const walked = locked.rows;
  const last = walked.at(-1);
  const differing = walked.filter(({ differs }) => differs).map(({ id }) => id);
  const rewritten =
    differing.length === 0
      ? 0
      : executedRows(
          await tx.execute(sql`
            UPDATE case_law_decisions AS decision
            SET source_redistribution = policy.value
            FROM (SELECT ${policy} AS value) AS policy
            WHERE decision.id = ANY(string_to_array(${differing.join(",")}, ',')::uuid[])
              AND decision.source_redistribution IS DISTINCT FROM policy.value
            RETURNING decision.id
          `),
        ).length;
  const endsSource = page.length < size && walked.length === page.length;
  if (!endsSource && last !== undefined) {
    return {
      walk: { ...walk, after: last.id },
      phase: "walked",
      rewrittenDecisions: rewritten,
      withdrawnDeclarations: 0,
      withdrawnIdentifiers: 0,
      reopenedCitations: 0,
      queuedHosts: 0,
      derivedSentenceHosts: 0,
    };
  }
  return {
    walk: { ...walk, after: null, stage: "declarations" },
    phase: "walked",
    rewrittenDecisions: rewritten,
    withdrawnDeclarations: 0,
    withdrawnIdentifiers: 0,
    reopenedCitations: 0,
    queuedHosts: 0,
    derivedSentenceHosts: 0,
  };
};

/**
 * Withdraws one batch of what the source declared on hosts, when its policy
 * withholds redistribution, and moves on once none is left. An
 * attachment writer reads the policy under a share lock on the source row,
 * so one that read the previous policy committed before this walk began; a
 * declaration that still lands later is found by the next idle pass's sweep.
 */
const withdrawDeclarations = async (
  tx: Transaction,
  walk: Walk,
  size: number,
): Promise<MirrorStep> => {
  const step = await withdrawWithheldSourceDeclarationsStep(tx, {
    walkedSourceId: walk.sourceId,
    size,
  });
  switch (step.type) {
    case "settled":
      return {
        walk: { ...walk, after: null, stage: "sentences" },
        phase: "walked",
        rewrittenDecisions: 0,
        withdrawnDeclarations: 0,
        withdrawnIdentifiers: 0,
        reopenedCitations: 0,
        queuedHosts: 0,
        derivedSentenceHosts: 0,
      };
    // A busy graph is looked at again on the next run.
    case "busy":
      return {
        walk,
        phase: "waiting",
        rewrittenDecisions: 0,
        withdrawnDeclarations: 0,
        withdrawnIdentifiers: 0,
        reopenedCitations: 0,
        queuedHosts: 0,
        derivedSentenceHosts: 0,
      };
    case "withdrawn":
      return {
        walk,
        phase: "walked",
        rewrittenDecisions: 0,
        withdrawnDeclarations: step.attachments,
        withdrawnIdentifiers: step.identifiers,
        reopenedCitations: step.reopenedCitations,
        queuedHosts: step.queuedHosts,
        derivedSentenceHosts: 0,
      };
    default:
      step satisfies never;
      return panic("Unhandled declaration withdrawal step");
  }
};

/**
 * Derives one batch of the search documents that hold, or held, the source's
 * legal sentences, and settles the walk once none is left.
 */
const deriveSentenceHosts = async (
  tx: Transaction,
  walk: Walk,
  size: number,
): Promise<MirrorStep> => {
  const step = await deriveCourtSentenceHostsStep(tx, {
    walkedSourceId: walk.sourceId,
    after: walk.after ?? NIL_UUID,
    size,
  });
  switch (step.type) {
    case "settled":
      return await settleWalk(tx, walk);
    // A busy graph is looked at again on the next run.
    case "busy":
      return {
        walk,
        phase: "waiting",
        rewrittenDecisions: 0,
        withdrawnDeclarations: 0,
        withdrawnIdentifiers: 0,
        reopenedCitations: 0,
        queuedHosts: 0,
        derivedSentenceHosts: 0,
      };
    case "derived":
      return {
        walk: { ...walk, after: step.after },
        phase: "walked",
        rewrittenDecisions: 0,
        withdrawnDeclarations: 0,
        withdrawnIdentifiers: 0,
        reopenedCitations: 0,
        queuedHosts: 0,
        derivedSentenceHosts: step.hosts,
      };
    default:
      step satisfies never;
      return panic("Unhandled sentence host step");
  }
};

/**
 * Settles the epoch the walk began at; a newer one stays owed. A sweep walk
 * began at the epoch already mirrored, so its settle changes nothing. A
 * deleted source matches nothing here: its decisions went with it.
 */
const settleWalk = async (tx: Transaction, walk: Walk): Promise<MirrorStep> => {
  await tx.execute(sql`
    UPDATE case_law_sources
    SET redistribution_mirrored_epoch = ${walk.epoch}
    WHERE id = ${walk.sourceId}::uuid
  `);
  return {
    walk: null,
    phase: "mirrored",
    rewrittenDecisions: 0,
    withdrawnDeclarations: 0,
    withdrawnIdentifiers: 0,
    reopenedCitations: 0,
    queuedHosts: 0,
    derivedSentenceHosts: 0,
  };
};

/**
 * One governed step: continue the walk in progress, or start one for the
 * next source whose decisions do not yet mirror its policy's epoch.
 */
export const mirrorSourceRedistributionStep = async (
  tx: Transaction,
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
 * decisions' `source_redistribution` and, when the policy withholds
 * redistribution, withdraws the identifiers its attachments declared on
 * hosts; the search documents its legal sentences are part of are derived
 * again either way. Runs in bounded batches under the load governor. A walk waits for the
 * decision writers that were open when it began, so a decision written under
 * the old policy is visible to it.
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
      slotPriority: { kind: "backfill" },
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
                    withdrawnDeclarations: step.withdrawnDeclarations,
                    withdrawnIdentifiers: step.withdrawnIdentifiers,
                    reopenedCitations: step.reopenedCitations,
                    queuedHosts: step.queuedHosts,
                    derivedSentenceHosts: step.derivedSentenceHosts,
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
              "caseLawSourceRedistribution.withdrawn":
                result.value.withdrawnDeclarations,
              "caseLawSourceRedistribution.withdrawnIdentifiers":
                result.value.withdrawnIdentifiers,
              "caseLawSourceRedistribution.reopenedCitations":
                result.value.reopenedCitations,
              "caseLawSourceRedistribution.queuedHosts":
                result.value.queuedHosts,
              "caseLawSourceRedistribution.derivedSentenceHosts":
                result.value.derivedSentenceHosts,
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
          cause: schedulerFailureCause(outcome.error),
        }),
      );
    }
    return Result.ok();
  };

export const mirrorCaseLawSourceRedistributionTask =
  createCaseLawSourceRedistributionMirrorTask();
