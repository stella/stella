import { backoffDelay } from "@stll/concurrency/backoff-delay";

import { detached } from "@/lib/detached";

const SAVE_RETRY_BASE_MS = 2000;
export const SAVE_RETRY_MAX_MS = 60_000;

/**
 * How long a save the server has not confirmed waits before it is sent again.
 * It is spread, so documents that failed together do not come back together.
 */
export const saveRetryDelayMs = (failures: number, random: number): number =>
  backoffDelay(Math.max(0, failures - 1), {
    baseMs: SAVE_RETRY_BASE_MS,
    maxMs: SAVE_RETRY_MAX_MS,
    jitter: {
      type: "multiplicative",
      random,
      minFactor: 0.75,
      maxFactor: 1.25,
    },
  });

type SaveRetryOptions = {
  /** The failed saves in a row while the text waits for one; null otherwise. */
  failuresToRetry: () => number | null;
  random: () => number;
  save: () => Promise<void>;
};

/**
 * Sends a save no server confirmed again after a pause, for as long as one is
 * needed. A save that starts takes the place of the one waiting.
 */
export const createSaveRetry = ({
  failuresToRetry,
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
    const failures = failuresToRetry();
    if (failures === null) {
      return;
    }
    timer = setTimeout(
      () => {
        timer = null;
        if (failuresToRetry() !== null) {
          detached(run(), "docx-browser-editor.retry-checkpoint-save");
        }
      },
      saveRetryDelayMs(failures, random()),
    );
  };
  const run = async () => {
    cancel();
    await save();
    schedule();
  };
  return { cancel, run, schedule };
};
