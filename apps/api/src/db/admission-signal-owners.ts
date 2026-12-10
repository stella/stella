import { panic, Result } from "better-result";
import * as v from "valibot";

import type { Signal } from "@stll/db-load-gate/health";

import { POPULATION_BACKLOG_OWNER } from "../lib/case-law/population-maintenance-admission";
import type { OnlineMigrationConnection } from "./online-migration-connection";
import type { PendingOnlineUnitHeld } from "./online-migrations";

/** The scheduler job whose runs lower an admission signal. */
export type LoadGateSignalOwner = {
  /** Its `scheduler_jobs.id`. */
  schedulerJob: string;
  /**
   * How long the job may stay due with no lease before a running scheduler
   * reads as leaving it unclaimed; also how recent a run start of any job
   * must be for a scheduler to count as running.
   */
  staleAfterMs: number;
};

/**
 * Every admission indicator, with the worker that lowers it, or null when
 * nothing stella runs does: storage credits, other sessions' transactions,
 * autovacuum and the clock recover on their own. A new indicator has to
 * name its owner here, so a unit it holds is never left waiting on a worker
 * nobody checks.
 */
export const LOAD_GATE_SIGNAL_OWNERS = {
  ebs_balance: null,
  long_transaction: null,
  autovacuum_on_target: null,
  busy_window: null,
  population_backlog: POPULATION_BACKLOG_OWNER,
} as const satisfies Record<Signal["indicator"], LoadGateSignalOwner | null>;

/**
 * A pending repair held by a signal whose owner no running scheduler will
 * run: nothing lowers the signal until an operator acts, so waiting on it
 * only repeats the hold. `reason` names the signal, the owner and what to do.
 */
export type PendingOnlineUnitOwnerStopped = {
  type: "owner_stopped";
  reason: string;
  indicator: Signal["indicator"];
  value: number | null;
  threshold: number | null;
  schedulerJob: string;
};

/**
 * What the owners of the signals holding a unit are doing: running (or
 * scheduled to run), waiting on something that ends without an operator (a
 * timed pause, or no scheduler running at all, as while a deployment is
 * powered down), stopped, or unread (their rows could not be read; the unit
 * stays held, since holding is safe).
 */
export type SignalOwnerReading =
  | { type: "running" }
  | { type: "waiting"; reason: string }
  | { type: "unread"; reason: string }
  | PendingOnlineUnitOwnerStopped;

// One row whatever the owner's state: the owner's columns are null when it
// is not registered. `scheduler_idle_ms` is how long ago any job last started
// a run (null when none ever did), which tells a scheduler that leaves the
// owner unclaimed from a deployment with no scheduler running.
const OWNER_STATE_SQL = `SELECT job.enabled,
    job.paused_until > now() AS paused,
    job.paused_until::text AS paused_until,
    job.parked_reason,
    job.parked_release,
    coalesce(job.locked_until > now(), false) AS leased,
    (extract(epoch FROM now() - job.next_run_at) * 1000)::double precision AS overdue_ms,
    (SELECT (extract(epoch FROM now() - max(last_run_at)) * 1000)::double precision
       FROM public.scheduler_jobs) AS scheduler_idle_ms
  FROM (SELECT 1) AS one
  LEFT JOIN public.scheduler_jobs AS job ON job.id = $1`;

const OwnerRow = v.object({
  enabled: v.nullable(v.boolean()),
  paused: v.nullable(v.boolean()),
  paused_until: v.nullable(v.string()),
  parked_reason: v.nullable(v.string()),
  parked_release: v.nullable(v.string()),
  leased: v.boolean(),
  overdue_ms: v.nullable(v.number()),
  scheduler_idle_ms: v.nullable(v.number()),
});

type OwnerState =
  | { type: "running" }
  | { type: "waiting"; why: string }
  | { type: "stopped"; why: string };

const seconds = (milliseconds: number) =>
  `${String(Math.floor(milliseconds / 1000))} s`;

/**
 * Whether `owner` runs, as the scheduler's claim reads its row: a job is
 * claimed once due, enabled, unpaused, unleased and not parked on the
 * claiming release. A job in backoff is due later and so still scheduled;
 * one parked on another release is due again for this one.
 */
const ownerState = (
  rows: readonly unknown[],
  owner: LoadGateSignalOwner,
  release: string,
): OwnerState => {
  const parsed = v.safeParse(OwnerRow, rows.at(0));
  if (!parsed.success) {
    return panic(`Unreadable scheduler job state for ${owner.schedulerJob}`);
  }
  const row = parsed.output;
  const idleMs = row.scheduler_idle_ms;
  const schedulerRuns = idleMs !== null && idleMs < owner.staleAfterMs;
  const noScheduler = `no scheduler has started a run ${idleMs === null ? "yet" : `for ${seconds(idleMs)}`}, as while the API is not running`;
  if (row.enabled === null) {
    return schedulerRuns
      ? {
          type: "stopped",
          why: "is not registered by the release whose scheduler is running",
        }
      : { type: "waiting", why: `is not registered yet and ${noScheduler}` };
  }
  if (!row.enabled) {
    return { type: "stopped", why: "is disabled" };
  }
  if (row.paused === true) {
    return {
      type: "waiting",
      why: `is paused until ${row.paused_until ?? "a later time"}`,
    };
  }
  if (row.parked_reason !== null && row.parked_release === release) {
    return {
      type: "stopped",
      why: `is parked on this release (${row.parked_reason}) until another release claims it`,
    };
  }
  const overdueMs = row.overdue_ms;
  if (row.leased || overdueMs === null || overdueMs <= owner.staleAfterMs) {
    return { type: "running" };
  }
  return schedulerRuns
    ? {
        type: "stopped",
        why: `has been due for ${seconds(overdueMs)} and the running scheduler does not claim it`,
      }
    : { type: "waiting", why: `is due and ${noScheduler}` };
};

const describeSignal = ({ indicator, value, threshold }: Signal) =>
  value === null || threshold === null
    ? indicator
    : `${indicator} (${String(value)} over ${String(threshold)})`;

/**
 * How the owners of the signals holding `held` run, read from each owner's
 * scheduler row on a connection reserved only when an owned signal stopped
 * the unit. A stopped owner reads first, then a waiting one; a hold no owned
 * signal caused reads running, so the unit keeps waiting as before.
 * `release` is the build reading it (`APP_COMMIT_SHA`): a job parked on it
 * stays parked for every scheduler of this release.
 */
export const readHeldSignalOwners = async (
  held: PendingOnlineUnitHeld,
  reserve: () => Promise<Pick<OnlineMigrationConnection, "query" | "release">>,
  release: string,
): Promise<SignalOwnerReading> => {
  if (held.heldBy === undefined) {
    return { type: "running" };
  }
  const owned = held.heldBy.flatMap((signal) => {
    const owner = LOAD_GATE_SIGNAL_OWNERS[signal.indicator];
    return signal.kind === "stop" && owner !== null ? [{ signal, owner }] : [];
  });
  if (owned.length === 0) {
    return { type: "running" };
  }
  const read = await Result.tryPromise(async () => {
    const connection = await reserve();
    try {
      const reads: {
        signal: Signal;
        owner: LoadGateSignalOwner;
        rows: readonly unknown[];
      }[] = [];
      for (const { signal, owner } of owned) {
        reads.push({
          signal,
          owner,
          rows: await connection.query(OWNER_STATE_SQL, [owner.schedulerJob]),
        });
      }
      return reads;
    } finally {
      await connection.release();
    }
  });
  if (read.isErr()) {
    return {
      type: "unread",
      reason: `the scheduler rows of ${owned.map(({ owner }) => owner.schedulerJob).join(", ")} could not be read (${read.error.message}); holding`,
    };
  }
  let waiting: SignalOwnerReading | undefined;
  for (const { signal, owner, rows } of read.value) {
    const state = ownerState(rows, owner, release);
    const cause = `held by admission signal ${describeSignal(signal)}, which only scheduler job ${owner.schedulerJob} lowers, and that job ${state.type === "running" ? "runs" : state.why}`;
    if (state.type === "stopped") {
      return {
        type: "owner_stopped",
        reason: `${cause}; start an API release whose scheduler runs it, then run the drain again`,
        indicator: signal.indicator,
        value: signal.value,
        threshold: signal.threshold,
        schedulerJob: owner.schedulerJob,
      };
    }
    if (state.type === "waiting") {
      waiting ??= {
        type: "waiting",
        reason: `${cause}; holding until it runs`,
      };
    }
  }
  return waiting ?? { type: "running" };
};
