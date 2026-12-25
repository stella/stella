type StoredKey = { apiKey: string; apiKeyId?: string };

type KeepsKeyForAnotherAddressOptions = {
  entered: string | null | undefined;
  stored:
    { apiKey?: string | undefined; address: StoredKeyAddress } | undefined;
  /** The normalized address the save stores. */
  address: string;
};

/** The stored address as it normalizes today; one that no longer does names
 *  no address a key may be kept for. */
type StoredKeyAddress = { ok: true; baseURL: string } | { ok: false };

/**
 * Whether a save would send the stored key to an address other than the one it
 * was entered for. It has to come with the key of its new address instead.
 */
export const keepsKeyForAnotherAddress = ({
  entered,
  stored,
  address,
}: KeepsKeyForAnotherAddressOptions): boolean =>
  entered !== null &&
  !entered?.trim() &&
  stored?.apiKey !== undefined &&
  !(stored.address.ok && stored.address.baseURL === address);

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
