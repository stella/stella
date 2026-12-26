import { Result } from "better-result";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import { REQUEST_OUT_OF_TIME_CODE } from "@stll/api-contract/refusal-constants";

import { ActionUnavailableError } from "@/api/lib/errors/action-unavailable-error";
import { HTTP_SERVER_ERROR_MIN } from "@/api/lib/errors/provider-call-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

/** A request spent its time before its work was done. */
export class RequestOutOfTimeError extends HandlerError<503> {
  constructor() {
    super({
      status: 503,
      code: REQUEST_OUT_OF_TIME_CODE,
      message: "The request ran out of time before it was done.",
      hint: "Try again in a moment.",
      retryable: true,
    });
    this.name = "RequestOutOfTimeError";
  }
}

/** Kept for a step that stores or queues, so its answer still arrives. */
export const STORE_RESERVE_MS = 5000;

type Step<T, E> = () => Promise<Result<T, E>>;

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
  /**
   * The whole milliseconds left, refused when fewer than `neededMs` are or
   * the caller has gone.
   */
  readonly remaining: (
    neededMs?: number,
  ) => Result<number, RequestOutOfTimeError>;
  /**
   * Runs a step that stores or queues the request's work. Refused before it
   * starts when the caller could be told to try again before it is done.
   */
  readonly store: <T, E>(
    step: Step<T, E>,
  ) => Promise<Result<T, E | RequestOutOfTimeError>>;
  /** Runs a read between two waits, while there is time for it. */
  readonly read: <T, E>(
    step: Step<T, E>,
  ) => Promise<Result<T, E | RequestOutOfTimeError>>;
  /**
   * Runs a step whatever the time: it gives back what the request claimed,
   * or records what the request has already done.
   */
  readonly finish: <T, E>(step: Step<T, E>) => Promise<Result<T, E>>;
  /**
   * What the request answers with after a failure: a step that broke because
   * its time ran out says so. A refusal of the input keeps its own words, as
   * do a model that answered too late and an action nothing could run.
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
  const ended = AbortSignal.any([signal, expiry]);
  const remaining: RequestBudget["remaining"] = (neededMs = 1) => {
    const left = ended.aborted ? 0 : Math.floor(endsAt - clock.now());
    return left >= neededMs
      ? Result.ok(left)
      : Result.err(new RequestOutOfTimeError());
  };
  const within = async <T, E>(
    neededMs: number,
    step: Step<T, E>,
  ): Promise<Result<T, E | RequestOutOfTimeError>> => {
    const left = remaining(neededMs);
    return Result.isError(left) ? Result.err(left.error) : await step();
  };
  return {
    signal: ended,
    remaining,
    store: async (step) => await within(STORE_RESERVE_MS, step),
    read: async (step) => await within(1, step),
    finish: async (step) => await step(),
    explain: (error) => {
      if (
        error.status < HTTP_SERVER_ERROR_MIN ||
        error.code === AI_FAILURE_CODES.deadline_exceeded ||
        error instanceof ActionUnavailableError
      ) {
        return error;
      }
      const left = remaining();
      return Result.isError(left) ? left.error : error;
    },
  };
};
