import { waitForWithBudget } from "@stll/test-kit";

import { beginBrowserTurn } from "../src/sidecar/browser/turn-deadline";

/** Start once under the guard, sharing its remaining time with both children. */
export const waitForBrowserTurn = async <T>({
  file,
  timeoutMs,
  description,
  start,
  probe,
}: {
  file: string;
  timeoutMs: number;
  description: string;
  start: () => void;
  probe: () => T | undefined;
}): Promise<T> => {
  let turn: ReturnType<typeof beginBrowserTurn> | undefined;
  // Check again on settlement in case a child reported after the last probe.
  return await waitForWithBudget(
    ({ remainingMs }) => {
      if (turn === undefined) {
        turn = beginBrowserTurn(file, Math.floor(remainingMs()));
        start();
      }
      turn.check();
      return probe();
    },
    { description, timeoutMs },
  ).finally(() => turn?.check());
};
