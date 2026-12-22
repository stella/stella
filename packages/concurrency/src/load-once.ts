import { createTtlFlightCache } from "./ttl-flight-cache";

/**
 * One resource per loader, with no expiry clock. Concurrent callers share
 * initialization. A failed or rejected result is retried on the next call.
 * Never share request-scoped reads or cancellation through this helper.
 */
export const loadOnce = <Value>(
  load: () => Promise<Value>,
  keep: (value: Value) => boolean = () => true,
) => {
  const resource = createTtlFlightCache<Value>({
    ttlMs: Number.POSITIVE_INFINITY,
    maxEntries: 1,
    now: () => 0,
    keep,
  });
  return async () => await resource.read("resource", load);
};
