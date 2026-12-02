import { Result } from "better-result";

import { readPublisherCooldown } from "@stll/case-law-adapters/publisher-policy";
import { parsePublisherRetryAfter } from "@stll/case-law-adapters/retry";
import type { DocumentFetchStage } from "@stll/legal-atlas/document-fetch-diagnostics";
import { Temporal } from "@stll/time";

export const CONSECUTIVE_PUBLISHER_FAILURE_LIMIT = 3;
const TRANSIENT_RETRY_MS = 60_000;
const LATEST_SUPPORTED_RETRY_AT = 8_640_000_000_000_000;
const currentTime = () => Temporal.Now.instant().epochMilliseconds;

type ResponseEvidence = {
  status: number;
  retryAfter: string | null;
  fetchStage: DocumentFetchStage;
};

export type PublisherStop = ResponseEvidence & {
  type: "publisher-refusal" | "publisher-transient";
  retryAt: number;
};

type Stop =
  | { type: "cancelled" }
  | { type: "deadline" }
  | { type: "held"; reason: "load" }
  | PublisherStop
  | { type: "request-budget" };

export const publisherStartHold = async (
  overrideCooldown: boolean,
  now = currentTime,
) => {
  if (overrideCooldown) {
    return null;
  }
  const retryAt = await readPublisherCooldown("cellar-eu");
  return retryAt !== null && retryAt > now()
    ? ({ type: "cooldown-held", retryAt } as const)
    : null;
};

export const createMaintenanceBudget = (
  signal: AbortSignal,
  maxRequests: number,
  now = currentTime,
) => {
  let stop: Stop | undefined;
  let requests = 0;
  let lastResponse: ResponseEvidence | undefined;
  const serverFailuresByStage = new Map<DocumentFetchStage, number>();
  const stopped = (): Stop | undefined => {
    if (stop !== undefined) {
      return stop;
    }
    if (signal.aborted) {
      return signal.reason instanceof DOMException &&
        signal.reason.name === "TimeoutError"
        ? { type: "deadline" }
        : { type: "cancelled" };
    }
    return undefined;
  };
  const check = () => {
    const reason = stopped();
    return reason === undefined ? Result.ok() : Result.err(reason);
  };
  const transient = (response: ResponseEvidence) => {
    const observedAt = now();
    const requestedDelay = parsePublisherRetryAfter(
      response.retryAfter,
      observedAt,
    );
    const delay = Math.max(requestedDelay ?? TRANSIENT_RETRY_MS, 0);
    stop = {
      ...response,
      type: "publisher-transient",
      retryAt: Math.min(observedAt + delay, LATEST_SUPPORTED_RETRY_AT),
    };
  };
  return {
    stopped,
    assertOpen: () => {
      const reason = stopped();
      if (reason !== undefined) {
        throw reason;
      }
    },
    requests: () => requests,
    hold: () => {
      stop = { type: "held", reason: "load" };
    },
    // A listing proof cannot continue after a failed page even before the
    // breaker fills. The last actual response is the evidence for that stop.
    stopFailedListing: () => {
      if (
        stop === undefined &&
        lastResponse?.fetchStage === "listing" &&
        lastResponse.status >= 500
      ) {
        transient(lastResponse);
      }
    },
    lastServerError: () =>
      lastResponse !== undefined && lastResponse.status >= 500
        ? lastResponse
        : undefined,
    controls: {
      retry: "durable" as const,
      check: async () => check(),
      checkBeforeSend: check,
      chargeRequest: async () => {
        if (requests >= maxRequests) {
          stop = { type: "request-budget" };
          return Result.err(stop);
        }
        requests++;
        lastResponse = undefined;
        return Result.ok();
      },
      observeResponse: (response: ResponseEvidence) => {
        lastResponse = response;
        const { status, fetchStage, retryAfter } = response;
        if (status >= 500) {
          const failures = (serverFailuresByStage.get(fetchStage) ?? 0) + 1;
          serverFailuresByStage.set(fetchStage, failures);
          if (
            retryAfter !== null ||
            failures >= CONSECUTIVE_PUBLISHER_FAILURE_LIMIT
          ) {
            transient(response);
          }
        } else if (status < 300 || status >= 400) {
          serverFailuresByStage.delete(fetchStage);
        }
      },
      onRefusal: (retryAt: number) => {
        if (lastResponse !== undefined) {
          stop = { ...lastResponse, type: "publisher-refusal", retryAt };
        }
      },
      raiseFailure: (failure: unknown): never => {
        throw failure;
      },
    },
  };
};
