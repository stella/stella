import { waitForExternalState } from "@stll/property-testing/external-state";

import type { CoalesceSchedule } from "../src/harness/chunk-coalescer";

/**
 * The request deadlines of a harness under test. They pass when the test says
 * so, never by the clock, so a computer of any speed misses the same ones.
 */
export const createHeldDeadlines = () => {
  const inFlight = new Set<() => void>();
  const schedule: CoalesceSchedule = (pass) => {
    inFlight.add(pass);
    return () => {
      inFlight.delete(pass);
    };
  };
  return {
    schedule,
    /**
     * Lets the deadlines in flight pass once the fake's launch number `launch`
     * has read `request`, which it leaves unanswered. `timesRead` counts how
     * often the launches so far have read it.
     */
    miss: async (request: string, launch: number, timesRead: () => number) => {
      await waitForExternalState({
        description: `launch ${String(launch)} reads ${request}`,
        read: () => timesRead() === launch,
      });
      for (const pass of inFlight) {
        pass();
      }
    },
  };
};
