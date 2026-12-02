import { PUBLISHER_GATES } from "@stll/case-law-ingestion-core/publisher-gates";

import {
  createPublisherRequestSlot,
  publisherGateReserves,
} from "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";

const vatSlot = createPublisherRequestSlot({
  ...PUBLISHER_GATES["wl2-mf-pl"],
  publisherCode: "wl2-mf-pl",
  key: "wl2-mf-pl",
});

const krsSlot = createPublisherRequestSlot({
  ...PUBLISHER_GATES["krs-pl"],
  publisherCode: "krs-pl",
  key: "krs-pl",
});

export const reservePlVatRequest = async (
  signal?: AbortSignal,
): Promise<boolean> =>
  !publisherGateReserves() || (await vatSlot.tryReserve(signal));

export const reserveKrsEnrichmentRequest = async (
  signal?: AbortSignal,
): Promise<boolean> =>
  !publisherGateReserves() || (await krsSlot.tryReserve(signal));
