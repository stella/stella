import { sleep } from "@stll/concurrency/sleep";

type StopSignal = "SIGINT" | "SIGTERM";

type StopTarget = {
  on: (signal: StopSignal, listener: () => void) => unknown;
  removeListener: (signal: StopSignal, listener: () => void) => unknown;
};

/**
 * How a script that waits between its pages is stopped: a stop signal
 * (SIGTERM, unless the script names others) aborts `signal`, and a wait taken
 * with `sleep` ends at once. From here on the process no longer dies by such
 * a signal, however often it comes: the script's own cleanup runs, every wait
 * takes `signal`, and whatever writes asks it first. Declared with `using`, it
 * gives the signals back to the process on every way out.
 */
export const openScriptStop = (
  target: StopTarget = process,
  stopSignals: readonly StopSignal[] = ["SIGTERM"],
) => {
  const stop = new AbortController();
  const onStop = () => {
    stop.abort(new DOMException("The task was stopped", "AbortError"));
  };
  for (const stopSignal of stopSignals) {
    target.on(stopSignal, onStop);
  }
  return {
    signal: stop.signal,
    sleep: async (milliseconds: number): Promise<void> =>
      await sleep(milliseconds, { signal: stop.signal }),
    [Symbol.dispose]: () => {
      for (const stopSignal of stopSignals) {
        target.removeListener(stopSignal, onStop);
      }
    },
  };
};
