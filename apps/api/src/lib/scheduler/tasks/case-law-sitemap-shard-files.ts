import { panic, Result } from "better-result";
import { setTimeout as sleep } from "node:timers/promises";
import * as v from "valibot";

import {
  BackfillHeldError,
  BackfillLockWaitError,
  createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import {
  CorpusSchemaLaneUnavailableError,
  runUnderCorpusSchemaLane,
} from "@/api/db/corpus-schema-lane";
import type { Transaction } from "@/api/db/types";
import { envBase } from "@/api/env-base";
import { loadGateHealthConfig } from "@/api/env-online-index";
import type { SafeId } from "@/api/lib/branded-types";
import { SITEMAP_SHARD_BUILDS } from "@/api/lib/case-law/sitemap-shard-file";
import type { SitemapShardBuilds } from "@/api/lib/case-law/sitemap-shard-file";
import {
  planCaseLawSitemapShardFileRenders,
  renderCaseLawSitemapShardFile,
  SITEMAP_SHARD_FILE_DEFERRED_LIMIT,
  SITEMAP_SHARD_FILE_PLAN_LIMIT,
} from "@/api/lib/case-law/sitemap-shard-files";
import type {
  SitemapShardFileCandidate,
  SitemapShardFilePlan,
  SitemapShardFileRender,
} from "@/api/lib/case-law/sitemap-shard-files";
import { sitemapRefreshBudget } from "@/api/lib/case-law/sitemap-shard-refresh";
import { errorTag } from "@/api/lib/errors/error-tag";
import { isPgStatementTimeout, pgErrorFields } from "@/api/lib/pg-error";
import type { IngestionTransactionRunner } from "@/api/lib/replay-safe-ingestion";
import {
  logSchedulerBackfillStatus,
  SCHEDULER_BACKFILL_IDS,
} from "@/api/lib/scheduler/backfill-config";
import {
  type SchedulerDb,
  schedulerFailureCause,
  SchedulerItemsFailed,
  type SchedulerTask,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

export const RENDER_CASE_LAW_SITEMAP_SHARD_FILES_TASK =
  "caseLaw.renderSitemapShardFiles" as const;

/** Rendering stops this long into a run; the next minutely run continues. */
const SITEMAP_SHARD_FILE_RUN_BUDGET_MS = 45_000;
// Leave room for a governed indicator read and one bounded shard read.
const BATCH_START_RESERVE_MS = 10_000;
/**
 * How long one transaction keeps trying the corpus schema lane before the run
 * yields to the schema upgrade holding it, as the refresh does.
 */
const SITEMAP_SHARD_FILE_LANE_WAIT_MS = 5000;

type SitemapShardFileTaskOptions = {
  /** The builds whose stored files may answer; see `SITEMAP_SHARD_BUILDS`. */
  builds?: SitemapShardBuilds;
  createRuntime?: typeof createScriptBackfillRuntime;
  clock?: () => number;
  /** The idle timeout of the pool the run draws from; see `sitemapRefreshBudget`. */
  poolIdleTimeoutS?: number;
  /** Test seam: how a refused lane try waits before the next. */
  laneSleep?: (ms: number) => Promise<void>;
  /** Test seam: the signal that ends the run's time budget of `budgetMs`. */
  runBudgetSignal?: (budgetMs: number) => AbortSignal;
};

type RunStop = "drained" | "budget" | "held" | "lockWait" | "yielded";

/**
 * The checkpoint cursor: the shards whose render failed, which the next run
 * takes after every other shard. Most recent failures first.
 */
const deferredCursorSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.array(v.string()),
  v.maxLength(SITEMAP_SHARD_FILE_DEFERRED_LIMIT),
);

type TaskLogger = Parameters<SchedulerTask>[0]["logger"];

/**
 * The shards a previous run handed on. The cursor only orders shards, so one
 * this build cannot read is logged and read as none; the run's first step
 * writes it again.
 */
const decodeDeferredCursor = (
  cursor: string | null,
  logger: TaskLogger,
): string[] => {
  if (cursor === null) {
    return [];
  }
  const parsed = v.safeParse(deferredCursorSchema, cursor);
  if (!parsed.success) {
    logger.warn("scheduler.case_law_sitemap_file_cursor_unreadable", {
      "caseLawSitemap.cursorLength": cursor.length,
    });
    return [];
  }
  return parsed.output;
};

/**
 * The shards one run hands the next through its checkpoint cursor: the
 * shards whose render failed in this run, newest first, then those handed
 * to this run that it has not tried yet. Every step writes the cursor, so the
 * list survives a run that stops early.
 */
const createDeferredShards = () => {
  // Read from the checkpoint by the run's first plan; none until then.
  let handedOn = new Set<string>();
  let read = false;
  const attempted = new Set<string>();
  const failures: string[] = [];
  /** `failing`: a shard failing in the step that writes the cursor. */
  const next = (failing: readonly string[]): string[] =>
    [
      ...new Set([
        ...failing,
        ...failures.toReversed(),
        ...[...handedOn].filter((key) => !attempted.has(key)),
      ]),
    ].slice(0, SITEMAP_SHARD_FILE_DEFERRED_LIMIT);
  return {
    /** The shards handed to this run, read from `cursor` the first time. */
    handedOn: (cursor: string | null, logger: TaskLogger): string[] => {
      if (!read) {
        handedOn = new Set(decodeDeferredCursor(cursor, logger));
        read = true;
      }
      return [...handedOn];
    },
    /**
     * A plan that is not full names every shard left to render, so a
     * handed-on shard it leaves out, and this run has not tried, needs no
     * render now and leaves the list.
     */
    planned: (plan: SitemapShardFilePlan) => {
      if (plan.full || !read) {
        return;
      }
      const named = new Set(plan.candidates.map(({ key }) => key));
      for (const key of [...handedOn]) {
        if (!named.has(key) && !attempted.has(key)) {
          handedOn.delete(key);
        }
      }
    },
    attempt: (key: string) => {
      attempted.add(key);
    },
    /** A shard this run failed or stopped in: the next run takes it last. */
    putLast: (key: string) => {
      failures.push(key);
    },
    /** Whether a step has read the handed-on shards, so the run owns the cursor. */
    read: () => read,
    cursor: (failing: readonly string[] = []): string =>
      JSON.stringify(next(failing)),
    count: () => next([]).length,
  };
};

/**
 * Each transaction holds the corpus schema lane shared, as the refresh's do:
 * a render reads `case_law_decisions` for up to seconds, and a schema upgrade
 * drains it rather than queueing its DDL behind it.
 */
const underCorpusSchemaLane = (
  db: SchedulerDb,
  {
    signal,
    laneSleep,
  }: {
    signal: AbortSignal;
    laneSleep: ((ms: number) => Promise<void>) | undefined;
  },
) => {
  const transaction: IngestionTransactionRunner<Transaction> = async (work) =>
    await runUnderCorpusSchemaLane({
      database: db,
      work,
      laneWaitMs: SITEMAP_SHARD_FILE_LANE_WAIT_MS,
      signal,
      ...(laneSleep === undefined ? {} : { sleep: laneSleep }),
    });
  return {
    transaction,
    execute: async (statement: Parameters<SchedulerDb["execute"]>[0]) =>
      await db.execute(statement),
  };
};

/**
 * Whether `cause` is the run's own time budget ending: the budget signal's
 * reason, as an abort check throws it, or an abort that carries it as its
 * cause, as an aborted sleep does. A failure that merely comes after the
 * budget ran out is not.
 */
const isRunBudgetEnd = (
  cause: unknown,
  {
    signal,
    boundedSignal,
  }: { signal: AbortSignal; boundedSignal: AbortSignal },
): boolean => {
  if (signal.aborted || !boundedSignal.aborted) {
    return false;
  }
  const reason: unknown = boundedSignal.reason;
  return (
    cause === reason ||
    (cause instanceof Error &&
      cause.name === "AbortError" &&
      cause.cause === reason)
  );
};

/**
 * Why a failed transaction ends the run without failing it: the governor held
 * it or a statement ran past its budget (the runtime holds it), a lock wait
 * ran out (the transaction rolled back whole and the next run retries it),
 * the schema lane is held, or the run's own time budget ended it
 * (`isRunBudgetEnd`). `null` for anything else, whenever it fails.
 */
const quietStop = (
  cause: unknown,
  stops: { signal: AbortSignal; boundedSignal: AbortSignal },
): RunStop | null => {
  if (cause instanceof BackfillHeldError) {
    return "held";
  }
  if (cause instanceof BackfillLockWaitError) {
    return "lockWait";
  }
  if (CorpusSchemaLaneUnavailableError.is(cause)) {
    return "yielded";
  }
  if (isRunBudgetEnd(cause, stops)) {
    return "budget";
  }
  return null;
};

/**
 * Write the cursor when the run's last step could not: a failure that step
 * threw rolled it back. A run whose stop takes no further step leaves the
 * cursor its last committed step wrote. Errs with a failure that is not a
 * quiet stop (`quietStop`).
 */
const writeDeferredCursor = async ({
  runtime,
  deferred,
  committed,
  stops,
}: {
  runtime: ReturnType<typeof createScriptBackfillRuntime>;
  deferred: ReturnType<typeof createDeferredShards>;
  committed: string | null;
  stops: { signal: AbortSignal; boundedSignal: AbortSignal };
}): Promise<Result<void, unknown>> => {
  const cursor = deferred.cursor();
  if (!deferred.read() || cursor === committed) {
    return Result.ok();
  }
  const written = await Result.tryPromise({
    try: async () =>
      await runtime.step(
        async () => await Promise.resolve({ cursor, done: false, value: null }),
      ),
    catch: (cause: unknown) => cause,
  });
  return written.isErr() && quietStop(written.error, stops) === null
    ? Result.err(written.error)
    : Result.ok();
};

/**
 * How the render loop ended. `quiet`: a shard's transaction failed with a
 * quiet stop (`quietStop`); the run takes no further step, so the cursor is
 * the one its last committed step wrote.
 */
type RenderLoopEnd = { type: "ended" | "quiet"; stop: RunStop };

/**
 * Whether a render leaves its shard to the next run, taken after every other
 * shard: its read timed out, or the run's time ran out inside it.
 */
const putsShardLast = (render: SitemapShardFileRender): boolean =>
  render.outcome === "timedOut" || render.outcome === "stopped";

/**
 * One shard per transaction, which the governor paces. A render reads one
 * range as the refresh counts one: under the same statement budget, which
 * outlasts the shard read's own deadline so a cold range still renders.
 */
const renderBatchConfig = (poolIdleTimeoutS: number) => {
  const { lockTimeoutMs, statementTimeoutMs } =
    sitemapRefreshBudget(poolIdleTimeoutS);
  return {
    ...loadGateHealthConfig(),
    minSize: 1,
    maxSize: 1,
    batchStatementTimeoutMs: statementTimeoutMs,
    batchLockTimeoutMs: lockTimeoutMs,
  };
};

/** What a run counts besides the files it writes. */
const emptyRunTotals = () => ({
  plans: 0,
  superseded: 0,
  refused: 0,
  timedOut: 0,
  deleted: 0,
});

/** Files a run wrote, for every reason. */
const writtenFileCount = (
  written: ReadonlyMap<SitemapShardFileCandidate["reason"], number>,
): number => [...written.values()].reduce((total, count) => total + count, 0);

/** Log what a run did, and fail it when a shard's render failed. */
const reportRun = ({
  logger,
  totals,
  written,
  failed,
  deferredCount,
  stop,
}: {
  logger: TaskLogger;
  totals: ReturnType<typeof emptyRunTotals>;
  written: ReadonlyMap<SitemapShardFileCandidate["reason"], number>;
  failed: readonly { shard: string; cause: unknown }[];
  deferredCount: number;
  stop: RunStop;
}): Result<void, SchedulerTaskFailure> => {
  logger.info("scheduler.case_law_sitemap_files_rendered", {
    "caseLawSitemap.filePlans": totals.plans,
    "caseLawSitemap.filesMissing": written.get("missing") ?? 0,
    "caseLawSitemap.filesStale": written.get("stale") ?? 0,
    "caseLawSitemap.filesOutdated": written.get("outdated") ?? 0,
    "caseLawSitemap.filesAged": written.get("aged") ?? 0,
    "caseLawSitemap.filesSuperseded": totals.superseded,
    "caseLawSitemap.filesDeleted": totals.deleted,
    "caseLawSitemap.filesRefused": totals.refused,
    "caseLawSitemap.filesTimedOut": totals.timedOut,
    "caseLawSitemap.filesFailed": failed.length,
    "caseLawSitemap.filesDeferred": deferredCount,
    "caseLawSitemap.fileRenderStop": stop,
  });
  const writtenCount = writtenFileCount(written);
  const firstFailure = failed.at(0);
  if (firstFailure !== undefined) {
    const madeProgressBeforeTimeout =
      writtenCount > 0 && isPgStatementTimeout(firstFailure.cause);
    return Result.err(
      new SchedulerTaskFailure({
        message: `Case-law sitemap file render failed for ${String(failed.length)} shard(s), first ${firstFailure.shard}; the others rendered`,
        // A read that timed out after other shards rendered names the shards
        // without the timeout, so it does not count toward parking the job.
        cause: madeProgressBeforeTimeout
          ? new SchedulerItemsFailed({
              message: "Case-law sitemap shard files did not render",
              items: failed.map(({ shard }) => shard),
            })
          : schedulerFailureCause(firstFailure.cause),
      }),
    );
  }
  return Result.ok();
};

/**
 * A shard whose render failed, or whose read ran past the statement timeout:
 * it is not tried again this run; the others still render, and the run fails
 * once they have.
 */
const logRenderFailure = (
  logger: TaskLogger,
  shard: string,
  cause: unknown,
) => {
  logger.error("scheduler.case_law_sitemap_file_render_failed", {
    "caseLawSitemap.shard": shard,
    "error.type": errorTag(cause),
    ...pgErrorFields(cause),
  });
};

/**
 * Record the run's system audit row: what it wrote and deleted, however it
 * ended. The failure it answers, or `null`. The write takes neither the
 * governor nor the run's budget, so none of its failures is a quiet stop.
 */
const recordRunAudit = async ({
  db,
  runId,
  written,
  deleted,
}: {
  db: SchedulerDb;
  runId: SafeId<"schedulerJobRun">;
  written: ReadonlyMap<SitemapShardFileCandidate["reason"], number>;
  deleted: number;
}): Promise<unknown> => {
  const audited = await Result.tryPromise({
    try: async () =>
      await recordSystemAudit(db, "system:case-law-sitemap-files", {
        subject: runId,
        counts: {
          written: writtenFileCount(written),
          deleted,
        },
      }),
    catch: (cause: unknown) => cause,
  });
  return audited.isErr() ? audited.error : null;
};

/**
 * The run's own outcome wins over a failed audit write, which is logged; a
 * run that otherwise succeeded fails naming the audit write.
 */
const settleRunAudit = ({
  logger,
  ran,
  auditFailure,
}: {
  logger: TaskLogger;
  ran: Result<void, SchedulerTaskFailure>;
  auditFailure: unknown;
}): Result<void, SchedulerTaskFailure> => {
  if (auditFailure === null) {
    return ran;
  }
  logger.warn("scheduler.case_law_sitemap_files_audit_failed", {
    "error.type": errorTag(auditFailure),
    ...pgErrorFields(auditFailure),
  });
  return ran.isErr()
    ? ran
    : Result.err(
        new SchedulerTaskFailure({
          message:
            "Case-law sitemap file run audit write failed; the run's files are stored",
          cause: schedulerFailureCause(auditFailure),
        }),
      );
};

/**
 * Render the public case-law sitemap files for at most
 * `SITEMAP_SHARD_FILE_RUN_BUDGET_MS` (`lib/case-law/sitemap-shard-files.ts`):
 * shards with no file first, then files that may not be served, then files an
 * earlier build stored, which answer meanwhile, then files past their age. A
 * plan names the next shards, and each is rendered in a governed transaction
 * of its own that holds no shard row while it reads. A backlog, the first fill included, drains over consecutive
 * minutely runs; the run never asks for a continuation. A run the schema lane
 * refuses, the governor holds, or a lock wait stops ends early and the next
 * one resumes.
 *
 * A shard whose render fails, or whose read runs past the statement timeout,
 * is logged and skipped for the rest of the run, so the shards behind it
 * still render; the run then fails, after them. A slow shard therefore costs
 * a run one bounded read, not a governor hold. The run's checkpoint hands
 * such shards to the next run, which still tries each but after every other
 * shard, so a shard that fails every run never delays the others. A shard
 * leaves that list once a run tries it and it does not fail, or once a run
 * drains without finding it among the shards to render.
 *
 * A run that wrote or deleted files records one system audit row with how
 * many, however it ended.
 */
export const createCaseLawSitemapShardFilesTask =
  ({
    builds = SITEMAP_SHARD_BUILDS,
    createRuntime = createScriptBackfillRuntime,
    clock = () => performance.now(),
    poolIdleTimeoutS = envBase.DATABASE_POOL_IDLE_TIMEOUT_S,
    laneSleep,
    runBudgetSignal = (budgetMs) => AbortSignal.timeout(budgetMs),
  }: SitemapShardFileTaskOptions = {}): SchedulerTask =>
  async ({ db, dueAt, logger, runId, signal }) => {
    const startedAt = clock();
    const deadline = startedAt + SITEMAP_SHARD_FILE_RUN_BUDGET_MS;
    // A render records, and ages files from, the time the run claimed its
    // slot plus the time the run has taken since.
    const claimedAtMs = dueAt.claimedAtDate().getTime();
    const now = () => new Date(claimedAtMs + (clock() - startedAt));
    signal.throwIfAborted();
    const boundedSignal = AbortSignal.any([
      signal,
      runBudgetSignal(SITEMAP_SHARD_FILE_RUN_BUDGET_MS),
    ]);
    const runtime = createRuntime({
      // Fill work: a shard with no servable file is read live meanwhile, so
      // the renderer yields the slot to refreshes whose readers wait on them.
      slotPriority: { kind: "backfill" },
      db: underCorpusSchemaLane(db, { signal: boundedSignal, laneSleep }),
      name: SCHEDULER_BACKFILL_IDS.sitemapFiles,
      tableName: "case_law_sitemap_shard_files",
      initialSize: 1,
      config: renderBatchConfig(poolIdleTimeoutS),
      observeStatus: logSchedulerBackfillStatus,
      reporting: "changes",
    });
    // Shards not tried again this run: one whose read found more decisions
    // than one file may serve (its recount cuts it), or whose render failed.
    const skipped: string[] = [];
    const failed: { shard: string; cause: unknown }[] = [];
    const deferred = createDeferredShards();
    // The cursor the last committed step wrote.
    let committedCursor: string | null = null;
    const totals = emptyRunTotals();
    const failShard = (shard: string, cause: unknown) => {
      logRenderFailure(logger, shard, cause);
      skipped.push(shard);
      failed.push({ shard, cause });
      deferred.putLast(shard);
    };
    // Files written, by why their shard was rendered.
    const written = new Map<SitemapShardFileCandidate["reason"], number>();
    const stops = { signal, boundedSignal };
    const ended = (stop: RunStop): RenderLoopEnd => ({ type: "ended", stop });
    const renderUntilStop = async (): Promise<RenderLoopEnd> => {
      let queue: SitemapShardFileCandidate[] = [];
      let planFull = true;
      for (;;) {
        if (clock() + BATCH_START_RESERVE_MS >= deadline) {
          return ended("budget");
        }
        boundedSignal.throwIfAborted();
        const candidate = queue.shift();
        let sleepMs: number;
        if (candidate === undefined) {
          if (!planFull) {
            return ended("drained");
          }
          const planned = await runtime.step(async ({ tx, cursor }) => {
            boundedSignal.throwIfAborted();
            const value: SitemapShardFilePlan =
              await planCaseLawSitemapShardFileRenders(tx, {
                builds,
                deferred: deferred.handedOn(cursor, logger),
                limit: SITEMAP_SHARD_FILE_PLAN_LIMIT,
                now: now(),
                skipped,
              });
            deferred.planned(value);
            // Never done: a done pass would reset the cursor.
            return { cursor: deferred.cursor(), done: false, value };
          });
          committedCursor = planned.cursor;
          totals.plans += 1;
          totals.deleted += planned.value.deleted;
          queue = planned.value.candidates;
          planFull = planned.value.full;
          if (!planFull && queue.length === 0) {
            return ended("drained");
          }
          sleepMs = planned.sleepMs;
        } else {
          const rendered = await Result.tryPromise({
            try: async () =>
              await runtime.step(async ({ tx }) => {
                boundedSignal.throwIfAborted();
                deferred.attempt(candidate.key);
                const value: SitemapShardFileRender =
                  await renderCaseLawSitemapShardFile(tx, {
                    candidate,
                    now: now(),
                    remainingMs: () => deadline - clock(),
                  });
                return {
                  cursor: deferred.cursor(
                    putsShardLast(value) ? [candidate.key] : [],
                  ),
                  done: false,
                  value,
                };
              }),
            catch: (cause: unknown) => cause,
          });
          if (rendered.isErr()) {
            const quiet = quietStop(rendered.error, stops);
            if (quiet !== null) {
              return { type: "quiet", stop: quiet };
            }
            failShard(candidate.key, rendered.error);
            continue;
          }
          committedCursor = rendered.value.cursor;
          const render = rendered.value.value;
          switch (render.outcome) {
            case "written":
              written.set(
                candidate.reason,
                (written.get(candidate.reason) ?? 0) + 1,
              );
              break;
            case "superseded":
              totals.superseded += 1;
              break;
            case "refused":
              totals.refused += 1;
              skipped.push(candidate.key);
              break;
            case "timedOut":
              totals.timedOut += 1;
              failShard(candidate.key, render.cause);
              break;
            case "stopped":
              // The run's time ran out inside the shard's read or write: nothing was
              // stored, and the next run takes the shard after the others.
              deferred.putLast(candidate.key);
              return ended("budget");
            default:
              render satisfies never;
              return panic("Unknown sitemap file render outcome");
          }
          sleepMs = rendered.value.sleepMs;
        }
        if (clock() + sleepMs + BATCH_START_RESERVE_MS >= deadline) {
          return ended("budget");
        }
        await sleep(sleepMs, undefined, { signal: boundedSignal });
      }
    };
    const outcome = (
      await Result.tryPromise({
        try: async (): Promise<Result<RunStop, unknown>> => {
          try {
            const end = await renderUntilStop();
            if (end.type === "quiet") {
              return Result.ok(end.stop);
            }
            const cursorWritten = await writeDeferredCursor({
              runtime,
              deferred,
              committed: committedCursor,
              stops,
            });
            return cursorWritten.map(() => end.stop);
          } finally {
            await runtime.close();
          }
        },
        catch: (cause: unknown) => cause,
      })
    ).andThen((ran) => ran);
    const auditFailure = await recordRunAudit({
      db,
      runId,
      written,
      deleted: totals.deleted,
    });
    const stop = outcome.isOk()
      ? outcome.value
      : (quietStop(outcome.error, stops) ??
        schedulerFailureCause(outcome.error));
    const ran =
      stop instanceof Error
        ? Result.err(
            new SchedulerTaskFailure({
              message: "Case-law sitemap file render failed",
              cause: stop,
            }),
          )
        : reportRun({
            logger,
            totals,
            written,
            failed,
            deferredCount: deferred.count(),
            stop,
          });
    return settleRunAudit({ logger, ran, auditFailure });
  };

export const renderCaseLawSitemapShardFilesTask =
  createCaseLawSitemapShardFilesTask();
