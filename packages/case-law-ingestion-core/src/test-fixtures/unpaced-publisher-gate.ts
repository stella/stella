import type {
  PublisherRequestGateImplementation,
  PublisherRequestSlot,
} from "../publisher-request-gate-hook";

const unpacedSlot = (): PublisherRequestSlot =>
  Object.assign(async () => await Promise.resolve(), {
    tryReserve: async () => await Promise.resolve(true),
    readCooldown: async () => await Promise.resolve(null),
    defer: async () => await Promise.resolve(null),
    observe: async () => await Promise.resolve(null),
  });

/**
 * The gate a test registers when its requests are stubs and pacing is not its
 * subject. It admits everything at once, so no process that can reach a
 * publisher may register it.
 */
export const UNPACED_PUBLISHER_GATE = {
  createPublisherRequestSlot: unpacedSlot,
  publisherGateReserves: () => false,
} as const satisfies PublisherRequestGateImplementation;
