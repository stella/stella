/**
 * Picks only the defined (non-undefined) values for the given
 * keys from an object. Used in PATCH-style update handlers to
 * build a typed partial update object without the
 * `Record<string, unknown>` escape hatch.
 *
 * This also prevents leaking unrelated body fields into Drizzle's `.set()` clause.
 */
export const pickDefined = <
  T extends Record<string, unknown>,
  K extends keyof T,
>(
  obj: T,
  keys: readonly K[],
): Partial<Pick<T, K>> => {
  const result: Partial<Pick<T, K>> = {};
  for (const key of keys) {
    if (obj[key] !== undefined) {
      Object.defineProperty(result, key, {
        value: obj[key],
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return result;
};

// Compare the normalized patch before adding bookkeeping fields such as updatedAt.
export const diffScalarPatch = <
  T extends Record<string, string | number | boolean | null>,
>(
  previous: T,
  patch: { [K in keyof T]?: T[K] | undefined },
) => {
  const changes = new Map<string, { old: unknown; new: unknown }>();
  for (const [key, next] of Object.entries(patch)) {
    if (next !== undefined && previous[key] !== next) {
      changes.set(key, { old: previous[key], new: next });
    }
  }
  return changes.size === 0 ? null : Object.fromEntries(changes);
};
