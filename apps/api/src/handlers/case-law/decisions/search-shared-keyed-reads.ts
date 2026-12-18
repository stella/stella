import { panic } from "better-result";

/**
 * A value a keyed read may answer. Never `undefined`, so a map lookup can
 * tell an answered key from a missing one.
 */
type KeyedValue = NonNullable<unknown> | null;

/**
 * One key's answer as a waiting caller sees it: the value, or the fact that
 * the read which owned the key failed. A shared entry never rejects, so no
 * caller's failure becomes another caller's unhandled rejection.
 */
type SettledKey<Value extends KeyedValue> =
  { ok: true; value: Value } | { ok: false };

type ReadKeysRequest<Value extends KeyedValue> = {
  /**
   * What every value under it depends on besides its key. Callers with
   * different scopes share nothing.
   */
  scope: string;
  keys: readonly string[];
  /**
   * Reads the given keys and answers every one of them: a map that misses a
   * requested key breaks the contract.
   */
  read: (keys: readonly string[]) => Promise<ReadonlyMap<string, Value>>;
};

type ReadKeysAnswer<Value extends KeyedValue> = {
  /** A value for every requested key. */
  values: ReadonlyMap<string, Value>;
  /** Keys answered by a read another caller started, not by this caller's own. */
  shared: number;
};

export type ReadSharedKeys<Value extends KeyedValue> = (
  request: ReadKeysRequest<Value>,
) => Promise<ReadKeysAnswer<Value>>;

const valueOf = <Value extends KeyedValue>(
  values: ReadonlyMap<string, Value>,
  key: string,
): Value => {
  // Not `??`: null is an answer.
  const value = values.get(key);
  if (value === undefined) {
    return panic(`Shared keyed read did not answer key ${key}`);
  }
  return value;
};

type OwnRead<Value extends KeyedValue> =
  | { ok: true; values: ReadonlyMap<string, Value> }
  | { ok: false; error: unknown };

/**
 * Reads keyed values once per scope for everyone holding this reader. A key
 * already read, or being read, by an earlier caller is answered from that
 * read; the keys nobody has asked for yet are read in one call by this
 * caller, and registered before that call is awaited, so a concurrent caller
 * waits on it instead of reading them again.
 *
 * A failed read is never shared: its keys leave the record, and a caller
 * that was waiting on them reads them itself, so it fails only where its
 * own read would have. That read starts only once the failed one settled,
 * so it runs on whatever time the caller's budget has left; alone it would
 * have run beside the failed one. A caller's own read failing fails that
 * caller, as it did before anything was shared.
 */
export const createSharedKeyedReads = <
  Value extends KeyedValue,
>(): ReadSharedKeys<Value> => {
  // oxlint-disable-next-line no-retained-promise/no-retained-promise -- created per search call: its phrasings share reads under its deadline
  const scopes = new Map<string, Map<string, Promise<SettledKey<Value>>>>();

  /** Registers one read's keys, recording each entry in `registered` too. */
  const register = (
    entries: Map<string, Promise<SettledKey<Value>>>,
    keys: readonly string[],
    own: Promise<OwnRead<Value>>,
    registered: Map<string, Promise<SettledKey<Value>>>,
  ): void => {
    for (const key of keys) {
      const entry = own.then((outcome): SettledKey<Value> =>
        outcome.ok
          ? { ok: true, value: valueOf(outcome.values, key) }
          : { ok: false },
      );
      entries.set(key, entry);
      registered.set(key, entry);
    }
  };

  return async ({ scope, keys, read }) => {
    const entries =
      // oxlint-disable-next-line no-retained-promise/no-retained-promise -- created per search call: its phrasings share reads under its deadline
      scopes.get(scope) ?? new Map<string, Promise<SettledKey<Value>>>();
    scopes.set(scope, entries);
    const unique = [...new Set(keys)];
    const waits = unique.flatMap((key) => {
      const entry = entries.get(key);
      return entry === undefined ? [] : [{ key, entry }];
    });
    const missing = unique.filter((key) => !entries.has(key));
    const values = new Map<string, Value>();
    if (missing.length > 0) {
      const ownRead = read(missing);
      // oxlint-disable-next-line no-retained-promise/no-retained-promise -- created per search call: its phrasings share reads under its deadline
      const registered = new Map<string, Promise<SettledKey<Value>>>();
      register(
        entries,
        missing,
        ownRead
          .then((ownValues): OwnRead<Value> => ({
            ok: true,
            values: ownValues,
          }))
          .catch((error: unknown): OwnRead<Value> => {
            // Only this read's entries leave: a later caller may have
            // registered its own read of a key already.
            for (const [key, entry] of registered) {
              if (entries.get(key) === entry) {
                entries.delete(key);
              }
            }
            return { ok: false, error };
          }),
        registered,
      );
      // Rejects with this caller's own failure, as its read alone would.
      const ownValues = await ownRead;
      for (const key of missing) {
        values.set(key, valueOf(ownValues, key));
      }
    }
    const failed: string[] = [];
    const settled = await Promise.all(
      waits.map(async ({ key, entry }) => ({ key, outcome: await entry })),
    );
    for (const { key, outcome } of settled) {
      if (outcome.ok) {
        values.set(key, outcome.value);
      } else {
        failed.push(key);
      }
    }
    if (failed.length > 0) {
      const reread = await read(failed);
      for (const key of failed) {
        values.set(key, valueOf(reread, key));
      }
    }
    return { values, shared: waits.length - failed.length };
  };
};
