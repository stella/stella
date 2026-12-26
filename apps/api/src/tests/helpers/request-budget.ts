import { createRequestBudget } from "@/api/lib/load/request-budget";
import { REQUEST_WORK_LIMIT_MS } from "@/api/lib/load/request-time-limits";

/** The whole time a request may work, for a caller that is no request. */
export const testRequestBudget = () =>
  createRequestBudget({
    workMs: REQUEST_WORK_LIMIT_MS,
    signal: new AbortController().signal,
  });

/** A request's time that passes only as the test says. */
export const manualRequestBudget = (workMs = REQUEST_WORK_LIMIT_MS) => {
  let elapsed = 0;
  const expiry = new AbortController();
  const caller = new AbortController();
  const budget = createRequestBudget({
    workMs,
    signal: caller.signal,
    clock: { now: () => elapsed, expiry: () => expiry.signal },
  });
  return {
    budget,
    caller,
    advance: (ms: number) => {
      elapsed += ms;
      if (elapsed >= workMs) {
        expiry.abort();
      }
    },
  };
};
