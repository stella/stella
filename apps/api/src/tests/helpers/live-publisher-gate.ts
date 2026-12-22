import {
  type RegisteredPublisherGate,
  registerPublisherRequestGate,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";

import {
  createPublisherRequestSlot,
  openPublisherConnection,
} from "@/api/lib/rate-limit/publisher-request-gate";

const LIVE_PUBLISHER_GATE = {
  createPublisherRequestSlot,
  publisherGateReserves: () => true,
  openPublisherConnection,
};

/**
 * Pace the live requests of a canary through the shared gate's slots. The gate
 * itself reserves nothing in a local test run, where requests are stubs; here
 * they are real, so every one waits for the publisher's declared interval.
 */
export const registerLivePublisherGate = (): RegisteredPublisherGate =>
  registerPublisherRequestGate(LIVE_PUBLISHER_GATE);
