import { panic } from "better-result";

import { chain } from "@stll/http-wire/routes";

import type { RequestContext } from "@/api/http/context";
import type { Middleware } from "@/api/http/route";
import { status } from "@/api/http/status";
import type { HttpStatusResponse } from "@/api/http/status";
import {
  asRouteBudget,
  DEFAULT_RATE_LIMIT_ERROR_RESPONSE,
} from "@/api/lib/rate-limit/rate-limit";
import {
  answersFromStoredBody,
  type PublicCorpusClass,
  publicCorpusClassOf,
} from "@/api/public-corpus-policy";

/** The class budgets refused the live read; Retry-After is already set. */
type LiveReadRefusal = HttpStatusResponse<429 | 503, string>;

/**
 * Run a live read once its class budgets admit it, or answer their refusal.
 * A route that may answer from a stored body hands its live read to this.
 */
export type AdmitLiveRead = <T>(
  read: () => Promise<T>,
) => Promise<T | LiveReadRefusal>;

/** Requests whose handler reached its live read, so they now owe its budgets. */
const liveReads = new WeakSet<Request>();

const liveReadAdmissions = new WeakMap<Request, AdmitLiveRead>();

/** What a stored-body route spends on arrival: a bucket of its own. */
export const STORED_BODY_BUDGET = "stored-body";

/** A route's class, or on arrival at a stored-body route that route's bucket. */
export type PublicCorpusBudgetClass =
  PublicCorpusClass | typeof STORED_BODY_BUDGET;

/**
 * The class whose budgets a request spends now. A route that answers from a
 * stored body (`answersFromStoredBody`) spends the stored-body bucket until
 * its handler needs the live read its own class is sized for.
 */
export const publicCorpusBudgetClassOf = ({
  request,
  routeEntry,
}: Pick<RequestContext, "request" | "routeEntry">):
  PublicCorpusBudgetClass | undefined =>
  answersFromStoredBody(routeEntry) && !liveReads.has(request)
    ? STORED_BODY_BUDGET
    : publicCorpusClassOf(routeEntry, new URL(request.url));

const admitThrough =
  (ctx: RequestContext, budgets: readonly Middleware[]): AdmitLiveRead =>
  async <T>(read: () => Promise<T>) => {
    liveReads.add(ctx.request);
    const admitted: { read?: { answer: T } } = {};
    const response = await chain(budgets, async () => {
      admitted.read = { answer: await read() };
      return new Response(null);
    })(ctx);
    if (admitted.read !== undefined) {
      return admitted.read.answer;
    }
    // The budget observed its own refusal and set its Retry-After on `ctx`.
    switch (response.status) {
      case 429:
      case 503:
        return status(response.status, DEFAULT_RATE_LIMIT_ERROR_RESPONSE);
      default:
        return panic("A live read budget answered without refusing");
    }
  };

/**
 * Gives each request that may answer from a stored body the budgets its live
 * read spends: the same limiter instances every other request of the class
 * passes on arrival, so both draw on one capacity.
 */
export const publicCorpusLiveReadAdmission = (
  budgets: readonly Middleware[],
): Middleware =>
  asRouteBudget(async (ctx, inner) => {
    if (answersFromStoredBody(ctx.routeEntry)) {
      liveReadAdmissions.set(ctx.request, admitThrough(ctx, budgets));
    }
    return await inner();
  });

/**
 * The live read admission of `request`. A route served without it would read
 * live unbudgeted, so its absence is a composition fault, never a free pass.
 */
export const liveReadAdmissionOf = (request: Request): AdmitLiveRead =>
  liveReadAdmissions.get(request) ??
  panic("A stored-body route was served without its live read budgets");
