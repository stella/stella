import type { Query, QueryClient } from "@tanstack/react-query";

type UsesQuery = (query: Query) => boolean;

const uses = new WeakMap<QueryClient, Set<UsesQuery>>();

/**
 * Tells of reads that work under way depends on while no view observes them,
 * such as a chat whose first message is sent before its page is drawn.
 */
export const declareQueriesInUse = (
  client: QueryClient,
  usesQuery: UsesQuery,
): void => {
  const declared = uses.get(client) ?? new Set<UsesQuery>();
  declared.add(usesQuery);
  uses.set(client, declared);
};

export const isQueryInUse = (client: QueryClient, query: Query): boolean => {
  const declared = uses.get(client);
  return (
    declared !== undefined &&
    [...declared].some((usesQuery) => usesQuery(query))
  );
};
