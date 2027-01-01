type HoldStep = <T>(check: () => Promise<T>, signal: AbortSignal) => Promise<T>;

let hold: HoldStep | undefined;

/** Called by `held-step.ts`, which loads right after the app starts: a page
 *  that has no connection could not load it any more. */
export const installStepWait = (next: HoldStep): void => {
  hold = next;
};

/** The check of a step to another page, which may wait for its answer with the
 *  open page still there (`held-step.ts`). */
export const waitForAnswer: HoldStep = async (check, signal) =>
  await (hold ? hold(check, signal) : check());
