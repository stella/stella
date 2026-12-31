import { Result } from "better-result";

import type { HarnessAdapter, HarnessTurn } from "../src/harness/adapter";

/**
 * The turns a test starts through the adapters it tracks. A process still
 * settling writes its log into the test's folder and may report an error
 * late: `end` them before that folder goes and before the errors are checked,
 * so that a report belongs to the test that caused it.
 */
export const createStartedTurns = () => {
  const turns: HarnessTurn[] = [];
  return {
    track: (adapter: HarnessAdapter): HarnessAdapter => ({
      ...adapter,
      startTurn: async (input) => {
        const started = await adapter.startTurn(input);
        if (Result.isOk(started)) {
          turns.push(started.value);
        }
        return started;
      },
    }),
    end: async () => {
      await Promise.all(turns.splice(0).map(async (turn) => turn.dispose()));
    },
  };
};
