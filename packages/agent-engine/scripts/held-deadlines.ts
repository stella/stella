import { panic } from "better-result";

import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";
import { waitForExternalState } from "@stll/property-testing/external-state";

/** Room for a fake to start as a real process on a busy computer. */
const READ_TIMEOUT_MS = 10_000;

/**
 * The request deadlines of a harness under test. They pass when the test says
 * so, never by the clock, so a slow computer misses the same request.
 */
export const createHeldDeadlines = () => {
  const inFlight = new Map<() => void, number>();
  let sent = 0;
  const schedule: ScheduleTimeout = (pass, delayMs) => {
    sent += 1;
    inFlight.set(pass, delayMs);
    return () => {
      inFlight.delete(pass);
    };
  };
  return {
    schedule,
    /**
     * Lets the deadline of `request` pass once the fake's launches have read
     * it `timesRead` times in all; how long the adapter gave it, in
     * milliseconds. `requestsRead` names every request they have read.
     */
    miss: async (
      request: string,
      timesRead: number,
      requestsRead: () => readonly string[],
    ) => {
      const read = await waitForExternalState({
        description: `the fake reads ${request} (${String(timesRead)} in all)`,
        read: () => {
          const names = requestsRead();
          return (
            names.filter((name) => name === request).length === timesRead &&
            names
          );
        },
        timeoutMs: READ_TIMEOUT_MS,
      });
      // An adapter that got its answer goes on with its next request, whose
      // deadline would be the one to pass.
      const isLast = read.at(-1) === request && read.length === sent;
      const [deadline, ...others] = inFlight;
      if (deadline === undefined || others.length > 0 || !isLast) {
        return panic(
          `The fake must leave ${request} unanswered, and nothing else: it read ${read.join(", ")} of ${String(sent)} requests sent, ${String(inFlight.size)} of them in flight`,
        );
      }
      const [pass, delayMs] = deadline;
      pass();
      return delayMs;
    },
  };
};
