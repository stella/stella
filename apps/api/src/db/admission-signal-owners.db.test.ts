/**
 * A pending repair held by an admission signal waits on the scheduler job
 * that lowers it. The drain reads that job's row the way the scheduler's
 * claim does, and sets the repair aside, naming both, only when no running
 * scheduler will run the job; a job that is scheduled (in backoff, parked on
 * another release), mid-run, paused for a while, or waiting for a powered
 * down deployment's scheduler keeps the repair held.
 */

import type { PGlite } from "@electric-sql/pglite";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import type { Signal } from "@stll/db-load-gate/health";

import { DECLARED_SCHEDULER_JOBS } from "@/api/lib/scheduler/jobs";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import {
  LOAD_GATE_SIGNAL_OWNERS,
  readHeldSignalOwners,
} from "./admission-signal-owners";
import type { PendingOnlineUnitHeld } from "./online-migrations";

const OWNER = LOAD_GATE_SIGNAL_OWNERS.population_backlog;
const STALE_S = OWNER.staleAfterMs / 1000;
const RELEASE = "release-b";
/** Another declared job, standing in for the rest of a running scheduler. */
const OTHER_JOB = "fixture.other.minutely";

const BACKLOG = {
  indicator: "population_backlog",
  kind: "stop",
  value: 8193,
  threshold: 8192,
  observedAt: "2026-12-10T00:00:00.000Z",
  reason: "Population backlog exceeds maintenance high water",
} as const satisfies Signal;

const heldBy = (...signals: Signal[]): PendingOnlineUnitHeld => ({
  type: "held",
  reason: "decisions await their columns",
  heldBy: signals,
});

let client: PGlite;
// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  client = await createTestPglite();
}, 60_000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  // Only the fixture rows: every other job reads as never run.
  await client.query("DELETE FROM public.scheduler_jobs");
});

const reserves: string[] = [];
const reserve = async () => {
  reserves.push("reserve");
  return await Promise.resolve({
    query: async (query: string, params: readonly unknown[] = []) =>
      (await client.query(query, [...params])).rows,
    release: () => {
      reserves.push("release");
    },
  });
};

const read = async (held: PendingOnlineUnitHeld = heldBy(BACKLOG)) =>
  await readHeldSignalOwners(held, reserve, RELEASE);

const insertJob = async (
  id: string,
  {
    dueInSeconds,
    lastRunSecondsAgo,
  }: { dueInSeconds: number; lastRunSecondsAgo: number | null },
) => {
  await client.query(
    `INSERT INTO public.scheduler_jobs (id, task, schedule, next_run_at, last_run_at)
     VALUES ($1, 'fixture', '{"type":"interval","everyMs":60000}'::jsonb,
       now() + $2::integer * interval '1 second',
       now() - $3::integer * interval '1 second')`,
    [id, dueInSeconds, lastRunSecondsAgo],
  );
};

/** A scheduler that starts runs: another job started one 20 s ago. */
const schedulerRuns = async () => {
  await insertJob(OTHER_JOB, { dueInSeconds: 40, lastRunSecondsAgo: 20 });
};

const update = async (set: string) => {
  await client.query(`UPDATE public.scheduler_jobs SET ${set} WHERE id = $1`, [
    OWNER.schedulerJob,
  ]);
};

describe("the owner of a signal that held a pending repair", () => {
  test("a fold job due within its bound is running", async () => {
    await schedulerRuns();
    await insertJob(OWNER.schedulerJob, {
      dueInSeconds: -30,
      lastRunSecondsAgo: 90,
    });
    expect(await read()).toEqual({ type: "running" });
  });

  // Statement-timeout backoff moves next_run_at out by 2, 4, 8, 16 minutes:
  // the job last ran long ago but is scheduled.
  test("a fold job in backoff, its next run in the future and its last run stale, is running", async () => {
    await schedulerRuns();
    await insertJob(OWNER.schedulerJob, {
      dueInSeconds: 16 * 60,
      lastRunSecondsAgo: 30 * 60,
    });
    expect(await read()).toEqual({ type: "running" });
  });

  test("a fold job mid-run, its lease held, is running however long it has been due", async () => {
    await schedulerRuns();
    await insertJob(OWNER.schedulerJob, {
      dueInSeconds: -3600,
      lastRunSecondsAgo: 3600,
    });
    await update(
      "locked_by = 'fixture-runner', locked_at = now(), locked_until = now() + interval '30 minutes'",
    );
    expect(await read()).toEqual({ type: "running" });
  });

  // The claim reads a job parked by another release as due for this one.
  test("a fold job parked on another release is claimable, so running", async () => {
    await schedulerRuns();
    await insertJob(OWNER.schedulerJob, {
      dueInSeconds: -30,
      lastRunSecondsAgo: 600,
    });
    await update(
      "parked_reason = 'statement-timeout', parked_release = 'release-a'",
    );
    expect(await read()).toEqual({ type: "running" });
  });

  test("a fold job due and unclaimed past its bound while the scheduler runs is stopped, named with the signal", async () => {
    await schedulerRuns();
    await insertJob(OWNER.schedulerJob, {
      dueInSeconds: -(STALE_S + 60),
      lastRunSecondsAgo: STALE_S + 120,
    });
    expect(await read()).toEqual({
      type: "owner_stopped",
      reason: `held by admission signal population_backlog (8193 over 8192), which only scheduler job ${OWNER.schedulerJob} lowers, and that job has been due for ${String(STALE_S + 60)} s and the running scheduler does not claim it; start an API release whose scheduler runs it, then run the drain again`,
      indicator: "population_backlog",
      value: 8193,
      threshold: 8192,
      schedulerJob: OWNER.schedulerJob,
    });
  });

  test.each([
    [
      "parked on this release",
      "parked_reason = 'statement-timeout', parked_release = 'release-b'",
      "is parked on this release (statement-timeout)",
    ],
    ["disabled", "enabled = false", "is disabled"],
  ] as const)("a fold job %s is stopped", async (_state, set, why) => {
    await schedulerRuns();
    await insertJob(OWNER.schedulerJob, {
      dueInSeconds: -30,
      lastRunSecondsAgo: 30,
    });
    await update(set);
    const reading = await read();
    expect(reading.type).toBe("owner_stopped");
    expect(reading.type === "owner_stopped" && reading.reason).toContain(
      `that job ${why}`,
    );
  });

  test("a fold job the running scheduler never registered is stopped", async () => {
    await schedulerRuns();
    const reading = await read();
    expect(reading.type === "owner_stopped" && reading.reason).toContain(
      "is not registered by the release whose scheduler is running",
    );
  });

  // A pause ends on its own (pauses are bounded), so the unit keeps waiting.
  test("a fold job paused until a future time keeps the unit held, named", async () => {
    await schedulerRuns();
    await insertJob(OWNER.schedulerJob, {
      dueInSeconds: -(STALE_S + 60),
      lastRunSecondsAgo: STALE_S + 120,
    });
    await update(
      "paused_by = 'fixture-operator', paused_since = now(), paused_until = now() + interval '1 hour', pause_reason = 'Paused for a fixture'",
    );
    const reading = await read();
    expect(reading.type).toBe("waiting");
    expect(reading.type === "waiting" && reading.reason).toContain(
      "that job is paused until ",
    );
  });

  // A powered-down deployment (its API scaled to zero) starts no run of any
  // job: the drain waits for it to come back rather than failing.
  test("a due fold job with no scheduler running at all keeps the unit held", async () => {
    await insertJob(OWNER.schedulerJob, {
      dueInSeconds: -3600,
      lastRunSecondsAgo: 3600,
    });
    const reading = await read();
    expect(reading.type).toBe("waiting");
    expect(reading.type === "waiting" && reading.reason).toContain(
      "no scheduler has started a run for 3600 s",
    );
  });

  test("an unregistered fold job with no scheduler running keeps the unit held", async () => {
    expect((await read()).type).toBe("waiting");
  });

  // Only an owned signal that stopped the unit is checked, so a hold by any
  // other signal, or a backlog that could not be read, never opens a session.
  test("a hold no owned stop signal caused reads nothing", async () => {
    reserves.length = 0;
    const longTransaction = {
      indicator: "long_transaction",
      kind: "stop",
      value: 400_000,
      threshold: 300_000,
      observedAt: "2026-12-10T00:00:00.000Z",
      reason: "Oldest scoped transaction age",
    } as const satisfies Signal;
    for (const held of [
      heldBy(),
      heldBy(longTransaction),
      heldBy({ ...BACKLOG, kind: "unknown", value: null }),
    ]) {
      expect(await read(held)).toEqual({ type: "running" });
    }
    expect(reserves).toEqual([]);
  });

  // Holding is safe, so a failed read holds too, naming the job and why.
  test("an owner row that cannot be read keeps the unit held, named", async () => {
    const reading = await readHeldSignalOwners(
      heldBy(BACKLOG),
      async () =>
        await Promise.reject(
          new Error("canceling statement due to statement timeout"),
        ),
      RELEASE,
    );
    expect(reading.type).toBe("unread");
    expect(reading.type === "unread" && reading.reason).toContain(
      `the scheduler rows of ${OWNER.schedulerJob} could not be read`,
    );
  });

  test("the session it reserves is released", async () => {
    reserves.length = 0;
    await read();
    expect(reserves).toEqual(["reserve", "release"]);
  });
});

describe("admission signal owners", () => {
  // An owner that is no declared job would read as unregistered forever, and
  // a bound under a few of its intervals would read a scheduled job as due
  // and unclaimed.
  test("every owner is a declared interval job whose bound spans at least three of its runs", () => {
    for (const owner of Object.values(LOAD_GATE_SIGNAL_OWNERS)) {
      if (owner === null) {
        continue;
      }
      const job = DECLARED_SCHEDULER_JOBS.find(
        ({ id }) => id === owner.schedulerJob,
      );
      expect(job?.mode).toBe("recurring");
      expect(job?.schedule.type).toBe("interval");
      if (job?.schedule.type === "interval") {
        expect(owner.staleAfterMs).toBeGreaterThanOrEqual(
          3 * job.schedule.everyMs,
        );
      }
    }
  });
});
