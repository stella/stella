import { hashKey } from "@tanstack/react-query";
import type { QueryClient, QueryKey } from "@tanstack/react-query";

/**
 * State a query client keeps per key for its whole life, for what must
 * outlast the view that wrote it.
 */
export const clientKeyedState = <T>(create: () => T) => {
  const clients = new WeakMap<QueryClient, Map<string, T>>();
  return (client: QueryClient, key: QueryKey): T => {
    let states = clients.get(client);
    if (states === undefined) {
      states = new Map();
      clients.set(client, states);
    }
    const hash = hashKey(key);
    const existing = states.get(hash);
    if (existing !== undefined) {
      return existing;
    }
    const created = create();
    states.set(hash, created);
    return created;
  };
};
