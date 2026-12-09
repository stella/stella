import { Result } from "better-result";
import { eq, inArray } from "drizzle-orm";

import {
  backfillHeartbeat,
  type BatchState,
  type Verdict,
} from "@stll/db-load-gate/health";
import { Temporal } from "@stll/time";

import { databaseBackfillStates, schedulerJobs } from "@/api/db/schema";
import { readDueDecisionIdentifierCheckpoint } from "@/api/handlers/case-law/ingestion/decision-identifier-backfill";
import { errorTag } from "@/api/lib/errors/error-tag";
import { pgErrorFields } from "@/api/lib/pg-error";
import {
  emitSchedulerBackfillHeartbeat,
  emitSchedulerBackfillProgress,
  SCHEDULER_BACKFILL_IDS,
  schedulerBackfillConfig,
  type SchedulerBackfillId,
  type SchedulerBackfillPass,
  type SchedulerBackfillProgress,
  schedulerBackfillProgressRecord,
} from "@/api/lib/scheduler/backfill-config";
import type { SchedulerJobParkReason } from "@/api/lib/scheduler/parking-consts";
import type {
  SchedulerDb,
  SchedulerTask,
  SchedulerTaskContext,
} from "@/api/lib/scheduler/types";

export const BACKFILL_HEARTBEAT_TASK = "backfill.emitHeartbeat" as const;

type SchedulerBackfillKey = keyof typeof SCHEDULER_BACKFILL_IDS;

/** What a backfill's own checkpoint reader found this minute. */
export type OwnCheckpointRead =
  | ({ kind: "found" } & OwnCheckpoint)
  | { kind: "missing" }
  | { kind: "unreadable" };

/** An own checkpoint's pass counters, with the pass and phase they count. */
type OwnCheckpoint = {
  pass: SchedulerBackfillPass;
  progress: SchedulerBackfillProgress;
};

type CheckpointSource =
  /** The backfill runtime's row in database_backfill_states, named by the job id. */
  | { kind: "shared" }
  /** A table of the backfill's own, read through its owner. */
  | {
      kind: "own";
      read: (db: SchedulerDb, now: Date) => Promise<OwnCheckpoint | null>;
    };

const SHARED = { kind: "shared" } as const;

const readDecisionIdentifierProgress = async (
  db: SchedulerDb,
  now: Date,
): Promise<OwnCheckpoint | null> => {
  const checkpoint = await readDueDecisionIdentifierCheckpoint(db, now);
  return checkpoint === null
    ? null
    : {
        pass: { version: checkpoint.version, phase: checkpoint.phase },
        progress: {
          BackfillDecisionsScanned: checkpoint.decisionsScanned,
          BackfillCitationsScanned: checkpoint.citationsScanned,
          BackfillRepaired: checkpoint.repairedCount,
        },
      };
};

/**
 * Where each scheduler backfill keeps the durable checkpoint its heartbeat
 * reads. A backfill id does not type-check until it declares one here.
 */
export const SCHEDULER_BACKFILL_CHECKPOINTS = {
  claimedErasures: SHARED,
  coverage: SHARED,
  populationCounts: SHARED,
  sourceRedistribution: SHARED,
  citationHostReopens: SHARED,
  calendarSeed: SHARED,
  sitemapTouches: SHARED,
  decisionIdentifiers: { kind: "own", read: readDecisionIdentifierProgress },
  provisionState: SHARED,
  parsedInputState: SHARED,
  expressionIds: SHARED,
  projectionRevisions: SHARED,
} as const satisfies Record<SchedulerBackfillKey, CheckpointSource>;

const isSchedulerBackfillKey = (key: string): key is SchedulerBackfillKey =>
  Object.hasOwn(SCHEDULER_BACKFILL_IDS, key);

const SCHEDULER_BACKFILLS = Object.keys(SCHEDULER_BACKFILL_IDS)
  .filter(isSchedulerBackfillKey)
  .map((key) => ({
    id: SCHEDULER_BACKFILL_IDS[key],
    source: SCHEDULER_BACKFILL_CHECKPOINTS[key],
  }));

type PersistedBackfill = {
  id: string;
  enabled: boolean;
  pausedUntil: Date | null;
  /** Set while the job is parked; its last failure is when it parked. */
  parkedReason: SchedulerJobParkReason | null;
  lastFailureAt: Date | null;
  batch: Pick<BatchState, "heldSince" | "holdCause"> | null;
};

type PublishBackfillHeartbeatsOptions = {
  rows: readonly PersistedBackfill[];
  /** This minute's reads of the backfills whose checkpoint is their own. */
  ownCheckpoints?: ReadonlyMap<SchedulerBackfillId, OwnCheckpointRead>;
  now: number;
  emit: typeof emitSchedulerBackfillHeartbeat;
  emitProgress?: typeof emitSchedulerBackfillProgress;
};

// An own checkpoint holds no load or health hold of its own: the job asks for
// admission on every page and ends its run when held.
const RUNNABLE_OWN_CHECKPOINT = { heldSince: null, holdCause: null } as const;

const MISSING_OWN_CHECKPOINT = { kind: "missing" } as const;

export const publishBackfillHeartbeats = ({
  rows,
  ownCheckpoints = new Map(),
  now,
  emit,
  emitProgress = emitSchedulerBackfillProgress,
}: PublishBackfillHeartbeatsOptions) => {
  for (const { id, source } of SCHEDULER_BACKFILLS) {
    const row = rows.find((candidate) => candidate.id === id);
    const paused =
      row !== undefined &&
      (!row.enabled ||
        (row.pausedUntil !== null && row.pausedUntil.getTime() > now));
    const parkedReason = row?.parkedReason ?? null;
    const own =
      source.kind === "own"
        ? (ownCheckpoints.get(id) ?? MISSING_OWN_CHECKPOINT)
        : null;
    // Without its scheduler row a backfill is unknown, whatever its checkpoint.
    const batch = (() => {
      if (row === undefined) {
        return null;
      }
      if (own === null) {
        return row.batch;
      }
      return own.kind === "found" ? RUNNABLE_OWN_CHECKPOINT : null;
    })();
    // An operator's pause comes first, as in the reason below; a parked job
    // is otherwise held since it parked, whatever its checkpoint says.
    const heldSince =
      parkedReason === null || paused
        ? (batch?.heldSince ?? (paused || batch === null ? now : null))
        : (row?.lastFailureAt?.getTime() ?? now);
    const kind = (() => {
      if (paused || parkedReason !== null) {
        return "stop";
      }
      if (batch !== null && batch.heldSince !== null) {
        return "stop";
      }
      if (batch === null) {
        return "unknown";
      }
      return "normal";
    })();
    const reason = (() => {
      if (paused) {
        return "Scheduler job disabled or paused by operator";
      }
      if (parkedReason !== null) {
        return `Scheduler job parked (${parkedReason}); the next release runs it again`;
      }
      if (batch !== null && batch.heldSince !== null) {
        return batch.holdCause === "load"
          ? "Durable backfill load hold"
          : "Durable backfill priority or health hold";
      }
      if (row === undefined) {
        return "Missing scheduler job";
      }
      if (own?.kind === "unreadable") {
        return "Unreadable durable backfill checkpoint";
      }
      if (batch === null) {
        return "Missing durable backfill checkpoint";
      }
      return "Durable backfill checkpoint is runnable";
    })();
    const verdict: Verdict = {
      kind,
      signals: [],
    };
    emit({
      ...backfillHeartbeat({
        name: id,
        state: { heldSince },
        previousHeldSince: heldSince,
        verdict,
        now,
        config: schedulerBackfillConfig(),
      }),
      reason,
    });
    if (own?.kind === "found") {
      emitProgress(
        schedulerBackfillProgressRecord({
          name: id,
          now,
          pass: own.pass,
          progress: own.progress,
        }),
      );
    }
  }
};

/**
 * Each own checkpoint is read on its own: one that fails to read reports that
 * backfill as unreadable and leaves the other heartbeats standing.
 */
export const readOwnCheckpoints = async ({
  db,
  logger,
  now,
  backfills = SCHEDULER_BACKFILLS,
}: Pick<SchedulerTaskContext, "db" | "logger"> & {
  now: Date;
  backfills?: readonly {
    id: SchedulerBackfillId;
    source: CheckpointSource;
  }[];
}): Promise<ReadonlyMap<SchedulerBackfillId, OwnCheckpointRead>> =>
  new Map(
    await Promise.all(
      backfills.flatMap(({ id, source }) =>
        source.kind === "own"
          ? [
              (async (): Promise<[SchedulerBackfillId, OwnCheckpointRead]> => {
                const read = await Result.tryPromise({
                  try: async () => await source.read(db, now),
                  catch: (cause: unknown) => cause,
                });
                if (read.isErr()) {
                  logger.warn("scheduler.backfill_checkpoint_unreadable", {
                    "backfill.id": id,
                    "error.type": errorTag(read.error),
                    ...pgErrorFields(read.error),
                  });
                  return [id, { kind: "unreadable" }];
                }
                return [
                  id,
                  read.value === null
                    ? MISSING_OWN_CHECKPOINT
                    : { kind: "found", ...read.value },
                ];
              })(),
            ]
          : [],
      ),
    ),
  );

/** System-only checkpoint and scheduler tables deny ordinary application access. */
export const emitBackfillHeartbeats: SchedulerTask = async ({ db, logger }) => {
  const now = Temporal.Now.instant().epochMilliseconds;
  const ownCheckpoints = await readOwnCheckpoints({
    db,
    logger,
    now: new Date(now),
  });
  const ids = SCHEDULER_BACKFILLS.map(({ id }) => id);
  const rows = await db
    .select({
      id: schedulerJobs.id,
      enabled: schedulerJobs.enabled,
      pausedUntil: schedulerJobs.pausedUntil,
      parkedReason: schedulerJobs.parkedReason,
      lastFailureAt: schedulerJobs.lastFailureAt,
      batch: databaseBackfillStates.batch,
    })
    .from(schedulerJobs)
    .leftJoin(
      databaseBackfillStates,
      eq(databaseBackfillStates.name, schedulerJobs.id),
    )
    .where(inArray(schedulerJobs.id, ids))
    .limit(ids.length);
  publishBackfillHeartbeats({
    rows,
    ownCheckpoints,
    now,
    emit: emitSchedulerBackfillHeartbeat,
  });
};
