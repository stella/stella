// parser-output-unchanged: Publisher session pacing changes only the timing of requests.
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { createPublisherSessionGate } from "@stll/case-law-ingestion-core/publisher-page";
import type { PublisherRequestGateDependencies } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { DAY_IN_MS } from "@stll/time";

import {
  ADAPTER_PUBLISHER_GATES,
  PUBLISHER_GATES,
  publisherRequestIntervalMs,
} from "./publisher-policy";

/** A refusal without Retry-After pauses new sessions for a day. */
export const PL_TK_SESSION_REFUSAL_COOLDOWN_MS = DAY_IN_MS;
const PUBLISHER_KEY = ADAPTER_PUBLISHER_GATES[ADAPTER_KEYS.PL_TK];

/** Resolve the configured runtime gate at the point where it is used. */
export const createPlTkPublisherSessionCooldown = (
  dependencies?: PublisherRequestGateDependencies,
) =>
  createPublisherSessionGate({
    adapterKey: ADAPTER_KEYS.PL_TK,
    config: {
      key: PUBLISHER_KEY,
      publisherCode: PUBLISHER_KEY,
      intervalMs: publisherRequestIntervalMs(ADAPTER_KEYS.PL_TK),
      publisher: PUBLISHER_GATES[PUBLISHER_KEY].publisher,
    },
    fallbackMs: PL_TK_SESSION_REFUSAL_COOLDOWN_MS,
    dependencies,
  });

export const plTkSessionCooldown = createPlTkPublisherSessionCooldown();
