// parser-output-unchanged: The same publisher operation is owned by ingestion core.
// parser-output-unchanged: fewer pacing exports are passed on; parsed output is unchanged.
export {
  ADAPTER_PUBLISHER_GATES,
  createPublisherGateSlot,
  createPublisherSlot,
  deferPublisherGate,
  NALUS_DAILY_REQUEST_LIMIT,
  PUBLISHER_GATES,
  type PublisherGateId,
  publisherHosts,
  publisherRequestIntervalMs,
  publisherRequestsPerDay,
  publisherRunControls,
  readPublisherCooldown,
  reservePublisherGateSlot,
  reservePublisherSlot,
  withPublisherRequestRateLimit,
} from "@stll/case-law-ingestion-core/publisher-policy";
