import { backoffDelay } from "@stll/concurrency/backoff-delay";

import { detached } from "@/lib/detached";

import type { CheckpointConnection } from "./checkpoint-protocol";

const SAVE_RETRY_BASE_MS = 2000;
export const SAVE_RETRY_MAX_MS = 60_000;
const SPREAD_MIN_FACTOR = 0.75;
const SPREAD_MAX_FACTOR = 1.25;
/** The longest wait a server is granted before the text is offered again. */
export const ASKED_WAIT_MAX_MS = 5 * 60_000;
const ASKED_WAIT_SPREAD_MS = 5000;

type WaitingSave = Pick<CheckpointConnection, "askedWaitMs" | "failures">;

/**
 * How long a save the server has not confirmed waits before it is sent again.
 * It is spread, so documents that failed together do not come back together;
 * also after a wait the server asked for, which it names to all of them.
 */
export const saveRetryDelayMs = (
  { askedWaitMs, failures }: WaitingSave,
  random: number,
): number => {
  // The spread applies after the cap, so the longest pauses keep theirs.
  const backoff =
    backoffDelay(Math.max(0, failures - 1), {
      baseMs: SAVE_RETRY_BASE_MS,
      maxMs: SAVE_RETRY_MAX_MS / SPREAD_MAX_FACTOR,
    }) *
    (SPREAD_MIN_FACTOR + random * (SPREAD_MAX_FACTOR - SPREAD_MIN_FACTOR));
  return askedWaitMs === null
    ? backoff
    : Math.max(
        backoff,
        Math.min(askedWaitMs, ASKED_WAIT_MAX_MS) +
          random * ASKED_WAIT_SPREAD_MS,
      );
};

type SaveRetryOptions = {
  /** The save that failed while its text waits for the next one. */
  waitingSave: () => WaitingSave | null;
  random: () => number;
  save: () => Promise<void>;
};

/**
 * Sends a save no server confirmed again after a pause, for as long as one is
 * needed. A save that starts takes the place of the one waiting.
 */
export const createSaveRetry = ({
  waitingSave,
  random,
  save,
}: SaveRetryOptions) => {
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const schedule = () => {
    cancel();
    const waiting = waitingSave();
    if (waiting === null) {
      return;
    }
    timer = setTimeout(
      () => {
        timer = null;
        if (waitingSave() !== null) {
          detached(run(), "docx-browser-editor.retry-checkpoint-save");
        }
      },
      saveRetryDelayMs(waiting, random()),
    );
  };
  const run = async () => {
    cancel();
    await save();
    schedule();
  };
  return { cancel, run, schedule };
};
