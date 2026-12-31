import type { QueryClient } from "@tanstack/react-query";

import { Temporal } from "@stll/time";

// Keep inspector activations in memory for the lifetime of the signed-in client.
const recent = new WeakMap<
  QueryClient,
  Map<string, { workspaceId: string; time: number }>
>();
const MAX_OPENED = 50;

export const rememberDocument = (
  client: QueryClient,
  workspaceId: string,
  entityId: string,
) => {
  const entries =
    recent.get(client) ??
    new Map<string, { workspaceId: string; time: number }>();
  entries.delete(entityId);
  entries.set(entityId, {
    workspaceId,
    time: Temporal.Now.instant().epochMilliseconds,
  });
  if (entries.size > MAX_OPENED) {
    const oldest = entries.keys().next();
    if (!oldest.done) {
      entries.delete(oldest.value);
    }
  }
  recent.set(client, entries);
};

export const openedDocuments = (client: QueryClient, workspaceId: string) => {
  const times = new Map<string, number>();
  const entries = recent.get(client);
  if (!entries) {
    return times;
  }
  for (const [id, entry] of entries) {
    if (entry.workspaceId === workspaceId) {
      times.set(id, entry.time);
    }
  }
  return times;
};

export const byActivity = <T extends { entityId: string }>(
  items: readonly T[],
  opened: ReadonlyMap<string, number>,
  modified: (item: T) => string,
) => {
  const unique = new Map(items.map((item) => [item.entityId, item]));
  return [...unique.values()]
    .map((item) => ({
      item,
      time: Math.max(
        opened.get(item.entityId) ?? 0,
        Temporal.Instant.from(modified(item)).epochMilliseconds,
      ),
    }))
    .toSorted((a, b) => b.time - a.time)
    .map(({ item }) => item);
};
