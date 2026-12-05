import { Result } from "better-result";

import {
  ERU_CALL_TIMEOUT_MS,
  ERU_MAX_PAGE_BYTES,
  ERU_ORIGIN,
  eruDetailRequest,
  type EruError,
  eruFilterRequest,
  type EruLicence,
  type EruLicenceSearch,
  type EruLicenceSearchResult,
  eruListRequest,
  type EruRequest,
  EruRequestError,
  type EruResponse,
  type EruSearchPlan,
  planEruLicenceLookup,
  planEruSearch,
  readEruDetail,
  readEruFilterAnswer,
  readEruList,
  unrecognisedEruPage,
} from "@stll/business-registries/eru";
import {
  observeRegistryRequest,
  type RegistryRequestObservation,
} from "@stll/business-registries/shared/request-observer";

import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { reserveEruRequest } from "@/api/lib/business-registries/eru-request-budget";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  isOutboundTransportFailure,
  type SafeOutboundFetchError,
} from "@/api/lib/safe-outbound-fetch";

/** A licence register call fails with the register's error or a refused slot. */
export type EruCallError = EruError | HandlerError;

export type EruCallOptions = {
  observer: RegistryRequestObservation;
  /** The organization whose daily share each request is taken from. */
  organizationId: SafeId<"organization">;
  /** The register is a third-party service: only a permit holder reaches it. */
  permit: ThirdPartyOutboundPermit;
  /**
   * Called immediately before every request; an error prevents egress.
   * Every request takes a deployment-wide slot inside the organization's
   * daily share; see eru-request-budget.
   */
  admit?: () => Promise<Result<void, HandlerError>>;
  /** @default ERU_CALL_TIMEOUT_MS */
  callTimeoutMs?: number;
};

type EruCall = {
  options: EruCallOptions;
  /** Aborts when the call's one deadline passes. */
  deadline: AbortSignal;
  endsAt: number;
};

const timedOut = (cause?: unknown) =>
  new EruRequestError(ERU_ORIGIN, "ERÚ lookup timed out", { cause });

const requestFailure = (
  { url }: EruRequest,
  error: SafeOutboundFetchError,
  { deadline }: EruCall,
): EruError => {
  if (deadline.aborted) {
    return timedOut(error);
  }
  // A failure on the network is worth retrying; a refusal of the client's
  // own, such as a page over the size limit, stays so on a retry.
  return isOutboundTransportFailure(error)
    ? new EruRequestError(url, "ERÚ request failed", { cause: error })
    : unrecognisedEruPage(`page refused: ${error.message}`);
};

/**
 * The slot wait ends at the call's deadline: a slot granted later is spent
 * unused rather than sending past it.
 */
const untilDeadline = async (
  admission: Promise<Result<void, HandlerError>>,
  deadline: AbortSignal,
): Promise<Result<void, EruCallError>> => {
  const { promise: expired, resolve } =
    Promise.withResolvers<Result<void, EruCallError>>();
  const onDeadline = () => resolve(Result.err(timedOut()));
  deadline.addEventListener("abort", onDeadline, { once: true });
  try {
    return await Promise.race([admission, expired]);
  } finally {
    deadline.removeEventListener("abort", onDeadline);
  }
};

/**
 * Perform one register request: take a slot, then send it under the call's
 * permit and deadline, with redirects left to the caller (the filter request
 * is answered by one) and the page size capped.
 */
const send = async (
  outbound: EruRequest,
  call: EruCall,
): Promise<Result<EruResponse, EruCallError>> => {
  if (call.deadline.aborted) {
    return Result.err(timedOut());
  }
  const { admit, organizationId } = call.options;
  const admission = await untilDeadline(
    admit === undefined ? reserveEruRequest({ organizationId }) : admit(),
    call.deadline,
  );
  if (admission.isErr()) {
    return Result.err(admission.error);
  }
  // The wait for a slot counts against the call's deadline; the deadline
  // signal aborts at the same instant, so the remaining time decides.
  const remainingMs = call.endsAt - performance.now();
  if (remainingMs <= 0) {
    return Result.err(timedOut());
  }
  observeRegistryRequest(call.options.observer);
  const response = await safeOutboundFetchBytes({
    url: outbound.url,
    method: outbound.method,
    headers: outbound.headers,
    body: outbound.body,
    permit: call.options.permit,
    signal: call.deadline,
    maxBytes: ERU_MAX_PAGE_BYTES,
    // The call's deadline signal bounds the whole read; this bounds the wait
    // for the answer to start.
    timeout: { type: "headers", ms: remainingMs },
    redirect: "manual",
  });
  if (response.isErr()) {
    return Result.err(requestFailure(outbound, response.error, call));
  }
  const { status, headers, body } = response.value;
  return Result.ok({ status, headers, body: new Uint8Array(body) });
};

const startCall = (options: EruCallOptions): EruCall => {
  const timeoutMs = options.callTimeoutMs ?? ERU_CALL_TIMEOUT_MS;
  return {
    options,
    deadline: AbortSignal.timeout(timeoutMs),
    endsAt: performance.now() + timeoutMs,
  };
};

/**
 * Submit the filter, read the first list page, and read the detail page of
 * each match: at most `2 + ERU_MAX_DETAIL_READS` requests within one
 * deadline. It never pages through the list.
 */
const runSearch = async (
  plan: EruSearchPlan,
  options: EruCallOptions,
  limit?: number,
): Promise<Result<EruLicenceSearchResult, EruCallError>> => {
  const call = startCall(options);
  return await Result.gen(async function* () {
    const session = yield* readEruFilterAnswer(
      yield* Result.await(send(eruFilterRequest(plan), call)),
    );
    const { rows, withheldMatches } = yield* readEruList(
      plan,
      yield* Result.await(send(eruListRequest(session), call)),
    );
    const licences: EruLicence[] = [];
    // One detail at a time: the register is a small public service. Rows
    // past the caller's limit are left out unread, like any register page.
    for (const row of rows.slice(0, limit)) {
      const response = yield* Result.await(
        send(eruDetailRequest(row, session), call),
      );
      licences.push(yield* readEruDetail(plan, row, response));
    }
    return Result.ok({ licences, withheldMatches });
  });
};

/**
 * Read the licences matching a holder, licence number or facility filter.
 * Text filters match the start of a register value, so licence numbers and
 * IČOs are compared exactly. Facilities are narrowed to those matching the
 * facility filter, as the register's own list links narrow them.
 */
export const searchEruLicences = async (
  search: EruLicenceSearch,
  { limit, ...options }: EruCallOptions & { limit?: number | undefined },
): Promise<Result<EruLicenceSearchResult, EruCallError>> => {
  const plan = planEruSearch(search);
  return plan.isErr()
    ? Result.err(plan.error)
    : await runSearch(plan.value, options, limit);
};

/** A licence whose natural-person holder the register withholds. */
const withheldLicence = () =>
  new HandlerError({
    status: 404,
    code: "not_found",
    message:
      "The register withholds this licence's natural-person holder, so the licence is not returned.",
  });

/**
 * Look up one licence by its number; `null` when the register lists none. A
 * licence with a withheld holder is refused, never read.
 */
export const lookupEruLicence = async (
  licenceNumber: string,
  options: EruCallOptions,
): Promise<Result<EruLicence | null, EruCallError>> => {
  const plan = planEruLicenceLookup(licenceNumber);
  if (plan.isErr()) {
    return Result.err(plan.error);
  }
  const found = await runSearch(plan.value, options);
  if (found.isErr()) {
    return found;
  }
  const {
    licences: [licence],
    withheldMatches,
  } = found.value;
  if (licence === undefined && withheldMatches > 0) {
    return Result.err(withheldLicence());
  }
  return Result.ok(licence ?? null);
};
