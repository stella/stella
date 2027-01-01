type HoldStep = <T>(check: () => Promise<T>, signal: AbortSignal) => Promise<T>;

let hold: HoldStep | undefined;

/** Called by `held-step.ts`, which loads right after the app starts: a page
 *  that has no connection could not load it any more. */
export const installStepWait = (next: HoldStep): void => {
  hold = next;
};

/** The check of a step to another page, which may wait for its answer with the
 *  open page still there (`held-step.ts`). Without the step's signal it does
 *  not wait: a preload, or a step with no page to keep. */
export const waitForAnswer = async <T>(
  check: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> => await (hold && signal ? hold(check, signal) : check());
