import { panic } from "better-result";

import type {
  PublisherConnection,
  PublisherRequestGateDependencies,
  PublisherRequestGateImplementation,
  PublisherRequestSlot,
} from "../publisher-request-gate-hook";

/**
 * The gate in force is known only at run time, so the types cannot refuse a
 * store or clock this gate would never read.
 */
const refuseDependencies = (
  dependencies: PublisherRequestGateDependencies | undefined,
): void => {
  if (dependencies !== undefined) {
    panic(
      "The unpaced publisher gate ignores the dependencies it was given. Call registerSharedPublisherGate() (apps/api/src/lib/rate-limit/publisher-request-gate.ts) at the top of this test file to exercise pacing",
    );
  }
};

const unpacedSlot = (
  _config?: unknown,
  dependencies?: PublisherRequestGateDependencies,
): PublisherRequestSlot => {
  refuseDependencies(dependencies);
  return Object.assign(async () => await Promise.resolve(), {
    tryReserve: async () => await Promise.resolve(true),
    readCooldown: async () => await Promise.resolve(null),
    defer: async () => await Promise.resolve(null),
    observe: async () => await Promise.resolve(null),
  });
};

const unpacedConnection = async (
  _gateId?: unknown,
  _signal?: AbortSignal,
  dependencies?: PublisherRequestGateDependencies,
): Promise<PublisherConnection> => {
  refuseDependencies(dependencies);
  return await Promise.resolve({
    reserve: async () => await Promise.resolve(),
    pause: async () => await Promise.resolve(),
    release: async () => await Promise.resolve(),
  });
};

/**
 * The gate a test registers when its requests are stubs and pacing is not its
 * subject. It admits everything at once, so no process that can reach a
 * publisher may register it.
 */
export const UNPACED_PUBLISHER_GATE = {
  createPublisherRequestSlot: unpacedSlot,
  publisherGateReserves: () => false,
  openPublisherConnection: unpacedConnection,
} as const satisfies PublisherRequestGateImplementation;
