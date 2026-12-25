import { createRequestBudget } from "@/api/lib/load/request-budget";
import { REQUEST_WORK_LIMIT_MS } from "@/api/lib/load/request-time-limits";

/** The whole time a request may work, for a caller that is no request. */
export const testRequestBudget = () =>
  createRequestBudget({
    workMs: REQUEST_WORK_LIMIT_MS,
    signal: new AbortController().signal,
  });
