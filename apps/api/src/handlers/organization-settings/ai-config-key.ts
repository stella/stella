type StoredKey = { apiKey: string; apiKeyId?: string };

type KeyToStoreOptions = {
  /** Null removes the stored key; absent or blank keeps it. */
  entered: string | null | undefined;
  /** Empty where nothing is stored. */
  stored: { apiKey?: string | undefined; apiKeyId?: string | undefined };
};

/**
 * The key a save stores: an entered one under a new id, even when it is the
 * same secret, or the stored one under the id it has.
 */
export const keyToStore = ({
  entered,
  stored,
}: KeyToStoreOptions): StoredKey | null => {
  if (entered === null) {
    return null;
  }
  const apiKey = entered?.trim();
  if (apiKey) {
    return { apiKey, apiKeyId: Bun.randomUUIDv7() };
  }
  if (stored.apiKey === undefined) {
    return null;
  }
  return {
    apiKey: stored.apiKey,
    ...(stored.apiKeyId === undefined ? {} : { apiKeyId: stored.apiKeyId }),
  };
};
