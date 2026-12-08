import { Result } from "better-result";

import {
  deferPublisherGate,
  readPublisherCooldown,
} from "@stll/case-law-adapters/publisher-policy";
import { parsePublisherRetryAfter } from "@stll/case-law-adapters/retry";
import type { DocumentFetchStage } from "@stll/legal-atlas/document-fetch-diagnostics";
import { Temporal } from "@stll/time";

import { isHeldPublisherPartDeferral } from "@/api/handlers/case-law/ingestion/pipeline/held-publisher-part";
import { errorTag } from "@/api/lib/errors/utils";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";

export const CONSECUTIVE_PUBLISHER_FAILURE_LIMIT = 3;
const TRANSIENT_RETRY_MS = 60_000;
const LATEST_SUPPORTED_RETRY_AT = 8_640_000_000_000_000;
const COOLDOWN_WRITE_TIMEOUT_MS = 5000;
const currentTime = () => Temporal.Now.instant().epochMilliseconds;

type ResponseEvidence = {
  status: number;
  retryAfter: string | null;
  fetchStage: DocumentFetchStage;
};

type PublisherStop = ResponseEvidence & {
  type: "publisher-refusal" | "publisher-transient";
  retryAt: number;
};

type Stop =
  | { type: "cancelled" }
  | { type: "deadline" }
  | { type: "held"; reason: "load" }
  | PublisherStop
  | (ResponseEvidence & {
      type: "publisher-cooldown-failed";
      retryAt: number;
      reason: string;
    })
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
  const stopPublisher = async (
    response: ResponseEvidence,
    type: PublisherStop["type"],
  ) => {
    const observedAt = now();
    const requestedDelay = parsePublisherRetryAfter(
      response.retryAfter,
      observedAt,
    );
    const delay = Math.max(requestedDelay ?? TRANSIENT_RETRY_MS, 0);
    const retryAt = Math.min(observedAt + delay, LATEST_SUPPORTED_RETRY_AT);
    stop = { ...response, type, retryAt };
    // Keep this independent of the run's deadline or SIGTERM. A response
    // already received must publish its cooldown before the attempt unwinds.
    const persisted = await Result.tryPromise(
      async () =>
        await deferPublisherGate(
          "cellar-eu",
          Math.max(0, retryAt - now()),
          AbortSignal.timeout(COOLDOWN_WRITE_TIMEOUT_MS),
        ),
    );
    stop = persisted.isOk()
      ? {
          ...response,
          type,
          retryAt: Math.max(retryAt, persisted.value ?? retryAt),
        }
      : {
          ...response,
          type: "publisher-cooldown-failed",
          retryAt,
          reason: errorTag(persisted.error),
        };
    return Result.err(stop);
  };
  return {
    stopped,
    assertOpen: () => {
      const reason = stopped();
      if (reason !== undefined) {
        throw new DOMException(
          `EU maintenance stopped (${reason.type})`,
          "AbortError",
        );
      }
    },
    requests: () => requests,
    hold: () => {
      stop = { type: "held", reason: "load" };
    },
    lastServerError: () =>
      lastResponse !== undefined && lastResponse.status >= 500
        ? lastResponse
        : undefined,
    resetResponse: () => {
      lastResponse = undefined;
    },
    controls: {
      retry: "durable" as const,
      check: async () => await Promise.resolve(check()),
      checkBeforeSend: check,
      chargeRequest: async () => {
        if (requests >= maxRequests) {
          stop = { type: "request-budget" };
          return await Promise.resolve(Result.err(stop));
        }
        requests++;
        lastResponse = undefined;
        return await Promise.resolve(Result.ok());
      },
      observeResponse: async ({
        refused,
        ...response
      }: ResponseEvidence & { refused: boolean }) => {
        lastResponse = response;
        const { status, fetchStage, retryAfter } = response;
        if (refused || retryAfter !== null) {
          return await stopPublisher(
            response,
            refused ? "publisher-refusal" : "publisher-transient",
          );
        }
        if (status >= 500) {
          const failures = (serverFailuresByStage.get(fetchStage) ?? 0) + 1;
          serverFailuresByStage.set(fetchStage, failures);
          // A proof cannot complete after one of its listing pages fails.
          if (
            fetchStage === "listing" ||
            failures >= CONSECUTIVE_PUBLISHER_FAILURE_LIMIT
          ) {
            return await stopPublisher(response, "publisher-transient");
          }
        } else if (status < 300 || status >= 400) {
          serverFailuresByStage.delete(fetchStage);
        }
        return Result.ok();
      },
      raiseFailure: (failure: unknown): never => {
        throw failure;
      },
    },
  };
};

export const fetchTipAttempt = async <T>(
  lease: Pick<CaseLawSourceIngestionLease, "beforeRemoteEffect">,
  budget: ReturnType<typeof createMaintenanceBudget>,
  fetch: () => Promise<T>,
) => {
  budget.resetResponse();
  // Only the transport exception belongs to the publisher. The lease's
  // before/after checks propagate separately, even if a response was seen.
  const result = await lease.beforeRemoteEffect(
    async () => await Result.tryPromise(fetch),
  );
  budget.assertOpen();
  const response = budget.lastServerError();
  if (response !== undefined) {
    return { type: "publisher-server-error", ...response } as const;
  }
  if (result.isErr()) {
    if (isHeldPublisherPartDeferral(result.error)) {
      return { type: "publisher-part-held" } as const;
    }
    throw result.error;
  }
  return { type: "fetched", value: result.value } as const;
};
