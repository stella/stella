import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * A timer that changes without its owner's devices hearing of it leaves a
 * clock that is wrong on their Lock Screen and in their other tabs. Every
 * module that writes the timers, or calls what does, is named here with how
 * its change reaches them; a new writer fails until it is named too.
 */
const SOURCE_ROOT = path.join(import.meta.dir, "..", "..");

const ANNOUNCES = "announces";

const TIMER_WRITERS: Record<string, typeof ANNOUNCES | { reason: string }> = {
  "handlers/time-timers/quick.ts": {
    reason: "quickOwnedTimer announces after commit.",
  },
  "handlers/time-timers/start.ts": {
    reason: "Its handler is startOwnedTimer, which announces.",
  },
  "handlers/time-timers/update.ts": ANNOUNCES,
  "handlers/time-timers/discard.ts": ANNOUNCES,
  "handlers/time-timers/confirm.ts": ANNOUNCES,
  "handlers/time-timers/admin/stop.ts": ANNOUNCES,
  // Pause and resume run `timerStateTransition`, which announces.
  "lib/billing/time-timers.ts": ANNOUNCES,
  "handlers/me/timer-activity-devices/act.ts": {
    reason:
      "The keyboard and Lock Screen use quickOwnedTimer and timerStateTransition, which announce.",
  },
  "handlers/time-timers/pause.ts": {
    reason: "Its handler is `timerStateTransition`, which announces.",
  },
  "handlers/time-timers/resume.ts": {
    reason: "Its handler is `timerStateTransition`, which announces.",
  },
  "handlers/time-timers/finalize.ts": {
    reason:
      "Runs inside confirm and admin stop, which announce once their transaction commits.",
  },
  "tests/helpers/timer-workflow.ts": {
    reason:
      "Seeds the PostgreSQL workflow before the handler runs. No device is registered.",
  },
  "lib/billing/departing-timers.ts": {
    reason: "Runs inside the departure in lib/time-entry-offboarding.ts.",
  },
  "lib/time-entry-offboarding.ts": {
    reason:
      "Ends a removed member's timers inside the removal; the member's app is signed out of the organization, which ends its activity.",
  },
};

const WRITE_PATTERN =
  /\bquickOwnedTimer\b|\bstartOwnedTimer\b|\.(?:insert|update|delete)\(timeTimers\)|\b(?:finalizeTimer|consumeTimer|pauseRunningTimers|changeTimerState|timerStateTransition)\(/u;

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" ? [] : sourceFiles(full);
    }
    return /\.tsx?$/u.test(entry.name) && !/\.test\.tsx?$/u.test(entry.name)
      ? [full]
      : [];
  });

const writers = sourceFiles(SOURCE_ROOT)
  .filter((file) => WRITE_PATTERN.test(readFileSync(file, "utf-8")))
  .map((file) =>
    file
      .slice(SOURCE_ROOT.length + 1)
      .split(path.sep)
      .join("/"),
  )
  .toSorted();

describe("timer writes reach the owner's devices", () => {
  test("every module that changes timers is named with how it reaches them", () => {
    expect(writers).toEqual(Object.keys(TIMER_WRITERS).toSorted());
  });

  test.each(
    Object.entries(TIMER_WRITERS).filter(([, how]) => how === ANNOUNCES),
  )("%s announces the change after its write", (file) => {
    expect(readFileSync(path.join(SOURCE_ROOT, file), "utf-8")).toContain(
      "announceTimerChange(",
    );
  });
});
