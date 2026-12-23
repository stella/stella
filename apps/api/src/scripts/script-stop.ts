import { sleep } from "@stll/concurrency/sleep";

/**
 * How a script that waits between its pages is stopped: SIGTERM aborts
 * `signal`, and a wait taken with `sleep` ends at once. The process no longer
 * dies by the signal itself, so the script's own cleanup runs, and whatever it
 * does between two waits has to ask `signal`. Open it once the script holds
 * what it cannot be asked to stop waiting for.
 */
export const openScriptStop = (
  target: {
    once: (signal: "SIGTERM", listener: () => void) => unknown;
  } = process,
) => {
  const stop = new AbortController();
  target.once("SIGTERM", () => {
    stop.abort(new DOMException("The task was stopped", "AbortError"));
  });
  return {
    signal: stop.signal,
    sleep: async (milliseconds: number): Promise<void> =>
      await sleep(milliseconds, { signal: stop.signal }),
  };
};
