import { Result } from "better-result";

import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";
import { readBodyWithIdleDeadline } from "@stll/fetch/body-reader";
import {
  type RegistryFailure,
  type RegistryTransport,
  registryUnavailable,
} from "@stll/registry-protocols/transport";

import { safeOutboundFetchStream } from "@/api/lib/auth/authorized-outbound-fetch";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { publicRegistryRequestControls } from "@/api/lib/business-registries/public-registry-budget";
import { providerRetryDelayMs } from "@/api/lib/errors/provider-retry-delay";
import { retryHintEvidence } from "@/api/lib/errors/provider-retry-evidence";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const REGISTRY_REQUEST_TIMEOUT_MS = 10_000;
// GLEIF can return 20 complete legal-entity records in one search page.
const REGISTRY_RESPONSE_MAX_BYTES = 512 * 1024;

const SOURCES = {
  gleif: {
    origin: "https://api.gleif.org",
    accept: "application/vnd.api+json",
  },
  "us-fdic": { origin: "https://api.fdic.gov", accept: "application/json" },
} as const;

const BODY_DISCARD_FAILURE = failureSink({
  event: "businessregistries.public_registry.body_discard_failed",
  expected: [],
});

const unavailable = (): RegistryFailure =>
  registryUnavailable("Could not read the public registry.");

export const authorizedRegistryTransport = (
  source: keyof typeof SOURCES,
  permit: ThirdPartyOutboundPermit,
  observer: RegistryRequestObservation,
  {
    fetchStream = safeOutboundFetchStream,
    budget = publicRegistryRequestControls(source),
  }: {
    fetchStream?: typeof safeOutboundFetchStream;
    budget?: ReturnType<typeof publicRegistryRequestControls>;
  } = {},
): RegistryTransport => {
  const { origin, accept } = SOURCES[source];
  return async (url) => {
    if (url.origin !== origin || url.username || url.password) {
      return Result.err(unavailable());
    }
    const reservation = await budget.beforeRequest();
    if (reservation.isErr()) {
      return Result.err(reservation.error);
    }
    if (observer !== "unobserved") {
      const observed = Result.try({
        try: observer.onRequest,
        catch: (cause: unknown) => cause,
      });
      if (observed.isErr()) {
        Result.try(() => observer.onError(observed.error)).unwrapOr(undefined);
      }
    }
    const signal = AbortSignal.timeout(REGISTRY_REQUEST_TIMEOUT_MS);
    const fetched = await fetchStream({
      url,
      permit,
      headers: { accept },
      maxBytes: REGISTRY_RESPONSE_MAX_BYTES,
      timeout: { type: "headers", ms: REGISTRY_REQUEST_TIMEOUT_MS },
      signal,
    });
    if (fetched.isErr()) {
      return Result.err(unavailable());
    }
    const { status, headers, body } = fetched.value;
    if (!fetched.value.ok) {
      const discarded = await Result.tryPromise(
        async () => await body.cancel(),
      );
      if (discarded.isErr()) {
        observeFailure(discarded.error, { sink: BODY_DISCARD_FAILURE });
      }
      if (status !== 429) {
        return Result.ok({ status, body: null });
      }
      const advice = providerRetryDelayMs(retryHintEvidence(headers));
      const cooldown = await budget.onRateLimit(advice ?? null);
      return cooldown.isErr()
        ? Result.err(cooldown.error)
        : Result.err({
            type: "rate-limited",
            message: "The public registry has reached its request limit.",
            retryAfterMs: cooldown.value,
          });
    }
    const parsed = await Result.tryPromise({
      try: async (): Promise<unknown> => {
        const bytes = await readBodyWithIdleDeadline(new Response(body), {
          maxBytes: REGISTRY_RESPONSE_MAX_BYTES,
          idleMs: REGISTRY_REQUEST_TIMEOUT_MS,
          signal,
        });
        return JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
      },
      catch: unavailable,
    });
    return parsed.map((value) => ({ status, body: value }));
  };
};
