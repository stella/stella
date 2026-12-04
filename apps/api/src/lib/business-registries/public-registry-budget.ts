import { Result } from "better-result";

import { PUBLISHER_GATES } from "@stll/case-law-ingestion-core/publisher-gates";
import {
  type RegistryFailure,
  registryUnavailable,
} from "@stll/registry-protocols/transport";
import { Temporal } from "@stll/time";

import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  abortableSleep,
  createPublisherRequestSlot,
  publisherGateReserves,
} from "@/api/lib/rate-limit/publisher-request-gate";

// A 429 without a usable Retry-After pauses the publisher for this long.
const DEFAULT_COOLDOWN_MS = 60_000;
// Bounds the wait for a paced slot; the request keeps its own timeout.
const RESERVATION_WAIT_MS = 10_000;

type PublicRegistrySource = "gleif" | "us-fdic";
type RegistrySlot = Pick<
  ReturnType<typeof createPublisherRequestSlot>,
  "tryReserve" | "readCooldown" | "defer"
>;

const BUDGET_FAILURE = failureSink({
  event: "businessregistries.public_registry.budget_unavailable",
  expected: [],
});

export const createPublicRegistrySlot = (source: PublicRegistrySource) =>
  createPublisherRequestSlot({
    ...PUBLISHER_GATES[source],
    key: source,
    publisherCode: source,
    cooldown: "shared",
  });

const SLOTS = {
  gleif: createPublicRegistrySlot("gleif"),
  "us-fdic": createPublicRegistrySlot("us-fdic"),
} as const satisfies Record<PublicRegistrySource, RegistrySlot>;

const remainingMs = (deadline: number) =>
  Math.max(0, deadline - Temporal.Now.instant().epochMilliseconds);

const exhausted = (retryAfterMs: number): RegistryFailure => ({
  type: "rate-limited",
  message: "Registry request budget is exhausted. Try again shortly.",
  retryAfterMs,
});

const budgetUnavailable = (cause: unknown): RegistryFailure => {
  observeFailure(cause, { sink: BUDGET_FAILURE });
  return registryUnavailable(
    "Registry request capacity is temporarily unavailable.",
  );
};

/**
 * Wait for a slot that can be used now; a publisher cooldown fails fast with
 * its remaining time. Resolves to that remaining time, or zero once reserved.
 */
const reserveRegistryRequest = async (
  source: PublicRegistrySource,
  slot: RegistrySlot,
  signal: AbortSignal,
): Promise<number> => {
  while (!(await slot.tryReserve(signal))) {
    const cooldown = await slot.readCooldown();
    if (cooldown !== null) {
      return Math.max(1, remainingMs(cooldown));
    }
    await abortableSleep(PUBLISHER_GATES[source].intervalMs, signal);
  }
  return 0;
};

/**
 * Paces requests through the shared publisher gate, so a coordination
 * failure is the gate's store-unavailable outcome. Local test runs skip the
 * default gate, as for the other registry slots.
 */
export const publicRegistryRequestControls = (
  source: PublicRegistrySource,
  slot: RegistrySlot | "unpaced" = publisherGateReserves()
    ? SLOTS[source]
    : "unpaced",
) => ({
  beforeRequest: async (): Promise<Result<void, RegistryFailure>> => {
    if (slot === "unpaced") {
      return Result.ok(undefined);
    }
    const signal = AbortSignal.timeout(RESERVATION_WAIT_MS);
    const reserved = await Result.tryPromise({
      try: async () => await reserveRegistryRequest(source, slot, signal),
      catch: (cause) => cause,
    });
    if (reserved.isErr()) {
      return Result.err(
        signal.aborted
          ? exhausted(PUBLISHER_GATES[source].intervalMs)
          : budgetUnavailable(reserved.error),
      );
    }
    return reserved.value > 0
      ? Result.err(exhausted(reserved.value))
      : Result.ok(undefined);
  },
  // A publisher's Retry-After can only extend an existing cooldown.
  onRateLimit: async (
    retryAfterMs: number | null,
  ): Promise<Result<number, RegistryFailure>> => {
    const delay = retryAfterMs ?? DEFAULT_COOLDOWN_MS;
    const cooldownMs =
      Number.isSafeInteger(delay) && delay >= 0 ? delay : DEFAULT_COOLDOWN_MS;
    if (slot === "unpaced") {
      return Result.ok(cooldownMs);
    }
    const deferred = await Result.tryPromise({
      try: async () => await slot.defer(cooldownMs),
      catch: (cause) => cause,
    });
    if (deferred.isErr()) {
      return Result.err(budgetUnavailable(deferred.error));
    }
    if (deferred.value === null) {
      return Result.ok(cooldownMs);
    }
    return Result.ok(remainingMs(deferred.value));
  },
});
