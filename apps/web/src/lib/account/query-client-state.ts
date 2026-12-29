import { hashKey } from "@tanstack/react-query";
import type { QueryClient, QueryKey } from "@tanstack/react-query";

/** What the state kept on a client hangs on; without it, none can be reached. */
const holders = new WeakMap<QueryClient, AbortController>();

const holderOf = (client: QueryClient) => {
  const current = holders.get(client);
  if (current !== undefined) {
    return current;
  }
  const holder = new AbortController();
  holders.set(client, holder);
  return holder;
};

/**
 * State a query client keeps per key, for what must outlast the view that
 * wrote it. It stays until the visitor changes; see
 * `releaseClientKeyedState`.
 */
export const clientKeyedState = <T>(create: (visitor: AbortSignal) => T) => {
  const kept = new WeakMap<object, Map<string, T>>();
  return (client: QueryClient, key: QueryKey): T => {
    const holder = holderOf(client);
    let states = kept.get(holder);
    if (states === undefined) {
      states = new Map();
      kept.set(holder, states);
    }
    const hash = hashKey(key);
    const existing = states.get(hash);
    if (existing !== undefined) {
      return existing;
    }
    const created = create(holder.signal);
    states.set(hash, created);
    return created;
  };
};

/**
 * Lets go of everything `clientKeyedState` keeps on a client. The session
 * cache guard calls it with the cached reads of a member or organization left
 * behind. A write still running then settles into state nothing reads.
 */
export const releaseClientKeyedState = (client: QueryClient) => {
  const visitor = holders.get(client);
  holders.delete(client);
  visitor?.abort();
};
