import { Result } from "better-result";

import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";
import {
  type RegistryFailure,
  type RegistryTransport,
  registryUnavailable,
} from "@stll/registry-protocols/transport";

import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { publicRegistryRequestControls } from "@/api/lib/business-registries/public-registry-budget";
import { providerRetryDelayMs } from "@/api/lib/errors/provider-retry-delay";
import { retryHintEvidence } from "@/api/lib/errors/provider-retry-evidence";

const REGISTRY_REQUEST_TIMEOUT_MS = 10_000;
const REGISTRY_METADATA_TRANSFER = {
  type: "bounded-metadata",
  totalTimeoutMs: REGISTRY_REQUEST_TIMEOUT_MS,
} as const;

const SOURCES = {
  gleif: {
    origin: "https://api.gleif.org",
    accept: "application/vnd.api+json",
  },
  "us-fdic": { origin: "https://api.fdic.gov", accept: "application/json" },
} as const;

const unavailable = (): RegistryFailure =>
  registryUnavailable("Could not read the public registry.");

export const authorizedRegistryTransport = (
  source: keyof typeof SOURCES,
  permit: ThirdPartyOutboundPermit,
  observer: RegistryRequestObservation,
): RegistryTransport => {
  const { origin, accept } = SOURCES[source];
  const budget = publicRegistryRequestControls(source);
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
    const fetched = await safeOutboundFetchBytes({
      url,
      permit,
      headers: { accept },
      transfer: REGISTRY_METADATA_TRANSFER,
    });
    if (fetched.isErr()) {
      return Result.err(unavailable());
    }
    const { status, headers, body } = fetched.value;
    if (status === 429) {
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
    if (!fetched.value.ok) {
      return Result.ok({ status, body: null });
    }
    const parsed = Result.try({
      try: (): unknown =>
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)),
      catch: unavailable,
    });
    return parsed.map((value) => ({ status, body: value }));
  };
};
