import { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { DrizzleQueryError } from "drizzle-orm";

import { BackfillFailedError } from "@/api/db/backfill-runtime";
import type { SchedulerSchedule } from "@/api/db/schema";
import { isPgStatementTimeout } from "@/api/lib/pg-error";
import {
  SCHEDULER_STATEMENT_TIMEOUT_BACKOFF_CAP_MS,
  SCHEDULER_STATEMENT_TIMEOUTS_TO_PARK,
} from "@/api/lib/scheduler/parking-consts";

import { failureSchedule } from "./parking";

const FINISHED_AT = new Date("2026-12-08T10:00:30.000Z");
const MINUTELY = {
  type: "interval",
  everyMs: 60_000,
} as const satisfies SchedulerSchedule;

/** What the driver throws when the server's statement_timeout fires. */
const cancelled = (message: string) =>
  new DrizzleQueryError(
    "query failed",
    [],
    new SQL.PostgresError(message, {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "57014",
    }),
  );
const statementTimeout = () =>
  cancelled("canceling statement due to statement timeout");

/** The schedule after a run that failed with `error`, classified as the runner does. */
const after = (
  count: number,
  error: unknown,
  schedule: SchedulerSchedule = MINUTELY,
) =>
  failureSchedule({
    statementTimeout: isPgStatementTimeout(error),
    job: { schedule, consecutiveStatementTimeouts: count },
    finishedAt: FINISHED_AT,
    continuationAt: undefined,
    release: "release-a",
  });

const waitMs = (schedule: ReturnType<typeof after>) =>
  schedule.nextRunAt.getTime() - FINISHED_AT.getTime();

describe("failureSchedule", () => {
  test("each timeout in a row doubles the wait, and the fifth parks on this release", () => {
    const waits: number[] = [];
    for (let count = 0; count < SCHEDULER_STATEMENT_TIMEOUTS_TO_PARK; count++) {
      const schedule = after(count, statementTimeout());
      waits.push(waitMs(schedule));
      expect(schedule.consecutiveStatementTimeouts).toBe(count + 1);
      const parks = count + 1 === SCHEDULER_STATEMENT_TIMEOUTS_TO_PARK;
      expect(schedule.parkedReason).toBe(parks ? "statement-timeout" : null);
      expect(schedule.parkedRelease).toBe(parks ? "release-a" : null);
    }
    expect(waits).toEqual([2, 4, 8, 16, 32].map((minutes) => minutes * 60_000));
  });

  test("the wait stops growing at the cap, and the stored count at the park bound", () => {
    const tenMinutes = { type: "interval", everyMs: 10 * 60_000 } as const;
    expect(waitMs(after(3, statementTimeout(), tenMinutes))).toBe(
      SCHEDULER_STATEMENT_TIMEOUT_BACKOFF_CAP_MS,
    );
    const past = after(40, statementTimeout());
    expect(waitMs(past)).toBe(SCHEDULER_STATEMENT_TIMEOUT_BACKOFF_CAP_MS);
    expect(past.consecutiveStatementTimeouts).toBe(
      SCHEDULER_STATEMENT_TIMEOUTS_TO_PARK,
    );
  });

  test("a schedule slot later than the backoff wins", () => {
    const daily = {
      type: "daily",
      hour: 3,
      minute: 0,
      timeZone: "UTC",
    } as const satisfies SchedulerSchedule;
    const schedule = after(0, statementTimeout(), daily);
    expect(schedule.nextRunAt.toISOString()).toBe("2026-12-09T03:00:00.000Z");
    expect(schedule.consecutiveStatementTimeouts).toBe(1);
  });

  test("a backfill failure counts the statement timeout it was caused by", () => {
    const schedule = after(
      0,
      new BackfillFailedError({
        message: "Backfill test batch failed (statement timeout)",
        cause: statementTimeout(),
        holdUntil: null,
        heldSince: null,
      }),
    );
    expect(schedule.consecutiveStatementTimeouts).toBe(1);
    expect(waitMs(schedule)).toBe(2 * 60_000);
  });

  test("any other failure keeps the schedule and clears the count", () => {
    for (const error of [
      new Error("boom"),
      cancelled("canceling statement due to user request"),
      new Error("canceling statement due to statement timeout"),
    ]) {
      const schedule = after(4, error);
      expect(schedule).toEqual({
        nextRunAt: new Date("2026-12-08T10:01:30.000Z"),
        consecutiveStatementTimeouts: 0,
        parkedReason: null,
        parkedRelease: null,
      });
    }
  });
});
