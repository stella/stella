import type { AIProvider, DecisionModelProvider } from "@stll/ai-catalog";

import type { DataRegion } from "@/api/lib/ai-config";

type StoredKey = { apiKey: string; apiKeyId?: string };

/** What a key was entered for. It is used for nothing else. */
type KeyScope = {
  provider: AIProvider | DecisionModelProvider;
  /** The normalized address of a server the organization names, else null. */
  address: string | null;
  /** Null where the provider's keys know no region. */
  region: DataRegion | null;
};

type KeyToStoreOptions = {
  /** Null removes the stored key; absent or blank keeps it. */
  entered: string | null | undefined;
  /** What the save stores the key for. */
  scope: KeyScope;
  stored:
    | {
        apiKey?: string | undefined;
        apiKeyId?: string | undefined;
        /** A null address where the stored one is no longer accepted. */
        scope: KeyScope;
      }
    | undefined;
};

type KeyToStoreResult =
  | { type: "key"; key: StoredKey | null }
  /** The stored key belongs to another address or region: the save has to
   *  come with the key of the new one. */
  | { type: "entry-required" };

/**
 * The key a save stores: an entered one under a new id, even when it is the
 * same secret, or the stored one under the id it has. Another provider's key
 * counts as none.
 */
export const keyToStore = ({
  entered,
  scope,
  stored,
}: KeyToStoreOptions): KeyToStoreResult => {
  if (entered === null) {
    return { type: "key", key: null };
  }
  const apiKey = entered?.trim();
  if (apiKey) {
    return { type: "key", key: { apiKey, apiKeyId: Bun.randomUUIDv7() } };
  }
  if (
    stored === undefined ||
    stored.apiKey === undefined ||
    stored.scope.provider !== scope.provider
  ) {
    return { type: "key", key: null };
  }
  if (
    stored.scope.address !== scope.address ||
    stored.scope.region !== scope.region
  ) {
    return { type: "entry-required" };
  }
  return {
    type: "key",
    key: {
      apiKey: stored.apiKey,
      ...(stored.apiKeyId === undefined ? {} : { apiKeyId: stored.apiKeyId }),
    },
  };
};
