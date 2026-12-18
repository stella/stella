import {
  matchQuery,
  type Query,
  type QueryClient,
} from "@tanstack/react-query";

import { entitiesKeys } from "@/lib/workspaces/queries/entities.logic";

import {
  type CellEdit,
  cellOverrideKey,
  type CellTarget,
  useCellMetadataOverridesStore,
} from "./cell-metadata-overrides-store";

const isList = (value: unknown): value is readonly unknown[] =>
  Array.isArray(value);

const hasRow = (page: unknown, entityId: string) =>
  typeof page === "object" &&
  page !== null &&
  "entities" in page &&
  isList(page.entities) &&
  page.entities.some(
    (row) =>
      typeof row === "object" &&
      row !== null &&
      "entityId" in row &&
      row.entityId === entityId,
  );

// Sample and filesystem reads return one page. Window and grouped reads
// cache several. A visible-only request omitting this property is not an
// authoritative read, even if it includes the same row.
const readsCell = ({ queryKey, state }: Query, target: CellTarget) => {
  const params = queryKey.at(-1);
  if (
    !params ||
    typeof params !== "object" ||
    !("fieldMode" in params) ||
    !(
      params.fieldMode === "full" ||
      ("fieldIds" in params &&
        isList(params.fieldIds) &&
        params.fieldIds.includes(target.propertyId))
    )
  ) {
    return false;
  }
  const { data } = state;
  return typeof data === "object" &&
    data !== null &&
    "pages" in data &&
    isList(data.pages)
    ? data.pages.some((page) => hasRow(page, target.entityId))
    : hasRow(data, target.entityId);
};

// Invalidation can finish while a read is paused, or reject because an
// unrelated query failed. Keep the edit outside the server cache until
// the read itself succeeds, even when structural sharing keeps its data.
export const retainUntilCellRead = (
  client: QueryClient,
  target: CellTarget,
  sent: CellEdit,
) => {
  const cache = client.getQueryCache();
  const queryKey = entitiesKeys.all(target.workspaceId);
  const stale = new Set(
    cache.findAll({
      queryKey,
      predicate: (query) => readsCell(query, target),
    }),
  );
  if (stale.size === 0) {
    return;
  }
  const key = cellOverrideKey(target);
  const store = useCellMetadataOverridesStore;
  const held = store.getState().retain(key, sent);
  if (!held) {
    return;
  }
  const stopReading = cache.subscribe((event) => {
    const { query } = event;
    if (
      event.type === "updated" &&
      event.action.type === "success" &&
      !event.action.manual
    ) {
      if (!matchQuery({ queryKey }, query)) {
        return;
      }
      if (readsCell(query, target)) {
        store.getState().reconcile(key, held);
        return;
      }
    } else if (event.type !== "removed") {
      return;
    }
    // A replacement page may no longer include the row. When every old
    // snapshot is gone there is nothing left to mask.
    if (stale.delete(query) && stale.size === 0) {
      store.getState().reconcile(key, held);
    }
  });
  const stopWatching = store.subscribe((state) => {
    if (state.overrides[key]?.refreshing !== held) {
      stopReading();
      stopWatching();
    }
  });
};
