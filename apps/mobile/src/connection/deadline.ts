import { Result } from "better-result";

import { readBeforeAbort } from "./http";

/** Calls `fire` after `ms`; the returned function cancels it. */
export type Timer = (ms: number, fire: () => void) => () => void;

export const platformTimer: Timer = (ms, fire) => {
  const timer = setTimeout(fire, ms);
  return () => {
    clearTimeout(timer);
  };
};

type WithDeadlineOptions<T> = {
  readonly timeoutMs: number;
  readonly timer: Timer;
  /** Gets the signal that aborts at the deadline, for what can be cancelled. */
  readonly work: (signal: AbortSignal) => Promise<T>;
};

/** What `work` comes to, or an error at the deadline even if it never ends. */
export const withDeadline = async <T>({
  timeoutMs,
  timer,
  work,
}: WithDeadlineOptions<T>) => {
  const controller = new AbortController();
  const cancel = timer(timeoutMs, () => {
    controller.abort();
  });
  const outcome = await Result.tryPromise(
    async () =>
      await readBeforeAbort(work(controller.signal), controller.signal),
  );
  cancel();
  return outcome;
};
