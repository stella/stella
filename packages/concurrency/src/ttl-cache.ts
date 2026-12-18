/**
 * A process-local cache of settled answers, one per key.
 *
 * For a read whose answer is the same for every caller for a while: a fresh
 * answer is served until it expires, and a caller that misses runs the load
 * itself, under its own deadline and cancellation. Nothing in flight is kept,
 * so no caller waits on another caller's load or inherits its failure. The
 * expiry counts from when the load started, so an answer is never older than
 * the window however long the load took.
 *
 * A load that fails is answered to its caller only; so is an answer `keep`
 * refuses, such as a degraded one, so the next caller asks again instead of
 * being handed the degradation for a whole window.
 *
 * Nothing here is required for correctness: a cold process, an eviction or a
 * dropped answer only means the load runs again.
 */

type TtlCacheOptions<Value> = {
  ttlMs: number;
  /** Most keys held; the least recently stored is evicted first. */
  maxEntries: number;
  /** Epoch milliseconds; injected so expiry is testable without waiting. */
  now: () => number;
  /** Whether a settled answer may be served to later callers. */
  keep?: (value: Value) => boolean;
};

type Entry<Value> = {
  expiresAt: number;
  value: Value;
};

export type TtlCache<Value> = {
  read: (key: string, load: () => Promise<Value>) => Promise<Value>;
};

export const createTtlCache = <Value>({
  ttlMs,
  maxEntries,
  now,
  keep = () => true,
}: TtlCacheOptions<Value>): TtlCache<Value> => {
  // Map order is insertion order: a store re-inserts, eviction takes the first.
  const entries = new Map<string, Entry<Value>>();

  const read = async (
    key: string,
    load: () => Promise<Value>,
  ): Promise<Value> => {
    const startedAt = now();
    const cached = entries.get(key);
    if (cached !== undefined && cached.expiresAt > startedAt) {
      return cached.value;
    }
    const answer = await load();
    const expiresAt = startedAt + ttlMs;
    const current = entries.get(key);
    // An answer replaces only one from a load that started earlier, and one
    // that outlived its own window is not worth a slot.
    if (
      keep(answer) &&
      expiresAt > now() &&
      (current === undefined || current.expiresAt < expiresAt)
    ) {
      entries.delete(key);
      entries.set(key, { expiresAt, value: answer });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done) {
          break;
        }
        entries.delete(oldest.value);
      }
    }
    return answer;
  };

  return { read };
};
