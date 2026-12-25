import { Result } from "better-result";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";

import { HTTP_SERVER_ERROR_MIN } from "@/api/lib/errors/provider-call-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

/** A request spent its time before its work was done. */
export class RequestOutOfTimeError extends HandlerError<503> {
  constructor() {
    super({
      status: 503,
      code: "service_unavailable",
      message: "The request ran out of time before it was done.",
      hint: "Try again in a moment.",
      retryable: true,
    });
    this.name = "RequestOutOfTimeError";
  }
}

type RequestClock = {
  now: () => number;
  /** A signal that aborts once this many milliseconds have passed. */
  expiry: (ms: number) => AbortSignal;
};

const SYSTEM_CLOCK: RequestClock = {
  now: () => performance.now(),
  expiry: (ms) => AbortSignal.timeout(ms),
};

type RequestBudgetOptions = {
  /** All the time the request has for its work, from here on. */
  workMs: number;
  /** The request's own signal; the budget ends with it too. */
  signal: AbortSignal;
  clock?: RequestClock;
};

export type RequestBudget = {
  /** Aborts when the time is up or the caller has gone. */
  readonly signal: AbortSignal;
  /** The whole milliseconds left, refused when fewer than `neededMs` are. */
  readonly remaining: (
    neededMs?: number,
  ) => Result<number, RequestOutOfTimeError>;
  /**
   * What the request answers with after a failure: a step that broke because
   * its time ran out says so. A refusal of the input keeps its own words, as
   * does a model that answered too late.
   */
  readonly explain: (error: HandlerError) => HandlerError;
};

/**
 * One request's time, shared by everything it waits for. A handler that
 * declares `requestTimeoutMs` creates it first and takes each wait from it,
 * so a slow first step shortens the next one instead of adding to it.
 */
export const createRequestBudget = ({
  workMs,
  signal,
  clock = SYSTEM_CLOCK,
}: RequestBudgetOptions): RequestBudget => {
  const endsAt = clock.now() + workMs;
  const expiry = clock.expiry(workMs);
  const remaining: RequestBudget["remaining"] = (neededMs = 1) => {
    const left = expiry.aborted ? 0 : Math.floor(endsAt - clock.now());
    return left >= neededMs
      ? Result.ok(left)
      : Result.err(new RequestOutOfTimeError());
  };
  return {
    signal: AbortSignal.any([signal, expiry]),
    remaining,
    explain: (error) => {
      if (
        error.status < HTTP_SERVER_ERROR_MIN ||
        error.code === AI_FAILURE_CODES.deadline_exceeded
      ) {
        return error;
      }
      const left = remaining();
      return Result.isError(left) ? left.error : error;
    },
  };
};
