// parser-output-unchanged: the process entry point registers the publisher request gate; parsed output is unchanged.
// parser-output-unchanged: the shared publisher gate moved to the API library so registry lookups can use the same pacing implementation.
// parser-output-unchanged: fewer pacing exports are passed on; parsed output is unchanged.
// parser-output-unchanged: the exclusive connection is passed on; parsed output is unchanged.
export {
  abortableSleep,
  createPublisherRequestSlot,
  deployedPublisherGateClient,
  openPublisherConnection,
  type PublisherGateClient,
  publisherGateKeys,
  publisherGateReserves,
  type PublisherRequestGateDependencies,
  registerSharedPublisherGate,
  resetPublisherGateFixtures,
  withPublisherGateFixture,
} from "@/api/lib/rate-limit/publisher-request-gate";
