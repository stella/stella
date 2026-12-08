import { Temporal } from "@stll/time";

import type { FileDeliveryGrantStore } from "@/api/lib/file-delivery/grant-store";

/**
 * File delivery grants for hermetic suites, which have no Valkey: the same
 * write-then-read-until-expiry contract, in process memory. The Valkey store
 * itself is covered by its `.valkey.test.ts` suite.
 */
export const createMemoryFileDeliveryGrantStore = (
  now: () => number = () => Temporal.Now.instant().epochMilliseconds,
): FileDeliveryGrantStore => {
  const grants = new Map<string, { sealed: string; expiresAt: number }>();
  return {
    write: async (slot, sealed, ttlMs) => {
      grants.set(slot, { sealed, expiresAt: now() + ttlMs });
      await Promise.resolve();
    },
    read: async (slot) => {
      await Promise.resolve();
      const grant = grants.get(slot);
      if (grant === undefined || grant.expiresAt <= now()) {
        grants.delete(slot);
        return null;
      }
      return grant.sealed;
    },
  };
};
