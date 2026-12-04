// parser-output-unchanged: Test fixtures for the transport's refusal and cooldown errors.
import { panic } from "better-result";

import type { AdapterKey } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  publisherRateLimitRefusal,
  publisherTransportRefusalOf,
  readOutcomeOfStatus,
  runPublisherGateOperation,
} from "@stll/case-law-ingestion-core/internal/publisher-transport";

export const testPublisherRefusal = (status: number, adapterKey: AdapterKey) =>
  publisherTransportRefusalOf(new Response(null, { status }), {
    adapterKey,
    refusalMode: "stop-refusal",
  }) ?? panic("Expected a recognized publisher refusal");

export const testPublisherReadOutcome = (
  status: number,
  scope: Parameters<typeof readOutcomeOfStatus>[1],
  retryAfter?: string,
) =>
  readOutcomeOfStatus(
    new Response(null, {
      status,
      ...(retryAfter === undefined
        ? {}
        : { headers: { "Retry-After": retryAfter } }),
    }),
    scope,
  );

export {
  publisherRateLimitRefusal as testPublisherRateLimitRefusal,
  runPublisherGateOperation as testPublisherGateOperation,
};
