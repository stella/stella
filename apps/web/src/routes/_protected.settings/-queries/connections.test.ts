import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, test } from "bun:test";

import { connectedAppsKeys, staleInactiveConnections } from "./connections";

test("disconnect marks other firms stale without reading the active firm's access into their lists", async () => {
  const client = new QueryClient();
  const reads: string[] = [];
  const options = (firm: string) => ({
    queryKey: connectedAppsKeys.list(firm, "member"),
    staleTime: Infinity,
    queryFn: async () => {
      reads.push(firm);
      return firm;
    },
  });
  const active = options("active");
  const other = options("other");
  const stop = new QueryObserver(client, {
    ...active,
    initialData: "active",
  }).subscribe(() => {});
  try {
    await client.fetchQuery(other);
    expect(reads).toEqual(["other"]);
    await client.invalidateQueries(staleInactiveConnections);
    expect(client.getQueryState(other.queryKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(active.queryKey)?.isInvalidated).toBe(false);
    expect(reads).toEqual(["other"]);
  } finally {
    stop();
    client.clear();
  }
});
