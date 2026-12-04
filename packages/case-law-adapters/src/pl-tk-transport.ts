// parser-output-unchanged: Publisher session pacing changes only the timing of requests.
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { runPublisherGateOperation } from "@stll/case-law-ingestion-core/internal/publisher-transport";
import type { PublisherRequestGateDependencies } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { DAY_IN_MS, Temporal } from "@stll/time";

import {
  ADAPTER_PUBLISHER_GATES,
  createPublisherGateSlot,
  publisherRequestIntervalMs,
} from "./publisher-policy";
import { parsePublisherRetryAfter } from "./retry";

/** A refusal pauses new sessions until the gate permits another attempt. */
export const PL_TK_SESSION_REFUSAL_COOLDOWN_MS = DAY_IN_MS;
const PL_TK_PUBLISHER_GATE = ADAPTER_PUBLISHER_GATES[ADAPTER_KEYS.PL_TK];

type PlTkSessionCooldownOperations = {
  read: () => Promise<number | null>;
  defer: (durationMs: number) => Promise<number>;
};

const sessionRefusalDelay = (retryAfter: string | undefined): number => {
  const now = Temporal.Now.instant().epochMilliseconds;
  const requested = parsePublisherRetryAfter(retryAfter ?? null, now);
  if (
    requested === null ||
    !Number.isSafeInteger(requested) ||
    !Number.isFinite(new Date(now + requested).getTime())
  ) {
    return PL_TK_SESSION_REFUSAL_COOLDOWN_MS;
  }
  return Math.max(publisherRequestIntervalMs(ADAPTER_KEYS.PL_TK), requested);
};

/** Gate I/O is internal infrastructure, distinct from the publisher connection. */
export const createPlTkSessionCooldown = (
  operations: PlTkSessionCooldownOperations,
) => ({
  read: async (cursor: string) =>
    await runPublisherGateOperation(operations.read, {
      message: "Publisher session cooldown could not be read",
      adapterKey: ADAPTER_KEYS.PL_TK,
      cursor,
    }),
  park: async (cursor: string, retryAfter?: string) =>
    await runPublisherGateOperation(
      async () => await operations.defer(sessionRefusalDelay(retryAfter)),
      {
        message: "Publisher session cooldown could not be persisted",
        adapterKey: ADAPTER_KEYS.PL_TK,
        cursor,
      },
    ),
});

/** Use the production gate command path with an injectable Redis client. */
export const createPlTkPublisherSessionCooldown = (
  dependencies?: PublisherRequestGateDependencies,
) => {
  const gate = createPublisherGateSlot(PL_TK_PUBLISHER_GATE, dependencies);
  return createPlTkSessionCooldown({
    read: gate.readCooldown,
    // Publish the bounded cooldown even if the page was cancelled.
    defer: async (durationMs) => await gate.defer(durationMs),
  });
};

export const plTkSessionCooldown = createPlTkPublisherSessionCooldown();
