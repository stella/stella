import { Temporal } from "@stll/time";

/** The time in milliseconds, which runs on while the computer sleeps. */
export type Clock = () => number;

export const wallClock: Clock = () => Temporal.Now.instant().epochMilliseconds;

/** The longest a timer goes without looking at the clock. */
const CHECK_MS = 15_000;

/**
 * How much later than asked a check may run and still count as awake: a busy
 * machine is seconds late, a sleeping one minutes.
 */
const SLEEP_GAP_MS = 60_000;

type AwakeTimerOptions = {
  clock: Clock;
  durationMs: number;
  onElapsed: () => void;
};

/**
 * Call `onElapsed` once the computer has been awake for `durationMs` without
 * a break; returns what cancels it. A computer that slept starts the wait
 * over: what a harness waits on could not reach it meanwhile, and a plain
 * timer may be due the moment the computer wakes.
 */
export const startAwakeTimer = ({
  clock,
  durationMs,
  onElapsed,
}: AwakeTimerOptions): (() => void) => {
  let left = durationMs;
  const wait = (): ReturnType<typeof setTimeout> => {
    const asked = Math.min(left, CHECK_MS);
    const since = clock();
    return setTimeout(() => {
      const passed = clock() - since;
      if (passed > asked + SLEEP_GAP_MS) {
        left = durationMs;
      } else {
        // The timer waited at least this long, whatever a clock set back says.
        left -= Math.max(passed, asked);
      }
      if (left <= 0) {
        onElapsed();
        return;
      }
      timer = wait();
    }, asked);
  };
  let timer = wait();
  return () => {
    clearTimeout(timer);
  };
};
