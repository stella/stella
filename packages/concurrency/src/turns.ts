/** Runs `task` once every task given before it has settled, and answers as it
 *  does. A task that fails does not hold up the next one. */
export type RunInTurn = <Value>(task: () => Promise<Value>) => Promise<Value>;

/** One line of tasks, run one at a time in the order they were given. */
export const createTurns = (): RunInTurn => {
  const waiting: (() => void)[] = [];
  let line: "free" | "taken" = "free";

  return async (task) => {
    if (line === "taken") {
      const turn = Promise.withResolvers<undefined>();
      waiting.push(() => {
        turn.resolve(undefined);
      });
      await turn.promise;
    }
    line = "taken";
    try {
      return await task();
    } finally {
      // The line stays taken while it is handed on, so none cuts in.
      const handOn = waiting.shift();
      if (handOn === undefined) {
        line = "free";
      } else {
        handOn();
      }
    }
  };
};
