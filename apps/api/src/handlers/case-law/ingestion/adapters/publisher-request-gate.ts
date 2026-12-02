// parser-output-unchanged: the shared publisher gate moved to the API library so registry lookups can use the same pacing implementation.
export {
  abortableSleep,
  createPublisherRequestSlot,
  deployedPublisherGateClient,
  type PublisherGateClient,
  publisherGateKeys,
  publisherGateReserves,
  PublisherPacingStopped,
  type PublisherRequestGateDependencies,
  resetPublisherGateFixtures,
  withPublisherGateFixture,
} from "@/api/lib/rate-limit/publisher-request-gate";
