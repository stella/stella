import type { QueryClient } from "@tanstack/react-query";
import type {
  ColumnSizingState,
  RowSelectionState,
  Updater,
} from "@tanstack/react-table";
import { panic } from "better-result";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { PersistStorage } from "zustand/middleware";

import type { TableContentMode } from "@stll/api-contract/public-law-table";

import type {
  TableFindSelection,
  TableFindState,
} from "@/components/workspaces/table/table-find.logic";
import { browserStateStorage } from "@/lib/account/browser-storage";
import {
  followStorageOwner,
  userScopedStateStorage,
} from "@/lib/account/user-scoped-storage";
import { keysOf } from "@/lib/arrays";
import type { WorkspaceEntity } from "@/lib/types";
import { usePageNumbersStore } from "@/lib/workspaces/page-numbers-store";
import { usePortraitRevealStore } from "@/lib/workspaces/portrait-reveal-store";
import { viewsQueryWorkspaceId } from "@/lib/workspaces/queries/views.logic";
import { registerStoredColumnSizing } from "@/lib/workspaces/stored-column-sizing.logic";
import {
  pruneMatterViews,
  readPersistedTableState,
  TABLE_STORE_VERSION,
} from "@/lib/workspaces/table-store.logic";
import type {
  PersistedTableState,
  TableViewRecord,
  TableViewRef,
} from "@/lib/workspaces/table-store.logic";

export type { TableContentMode } from "@stll/api-contract/public-law-table";
export type { TableViewRef } from "@/lib/workspaces/table-store.logic";

const getViewRecord = <T>(
  record: TableViewRecord<T>,
  { workspaceId, viewId }: TableViewRef,
): T | undefined => record[workspaceId]?.[viewId];

const withViewRecord = <T>(
  record: TableViewRecord<T>,
  { workspaceId, viewId }: TableViewRef,
  value: T,
): TableViewRecord<T> => ({
  ...record,
  [workspaceId]: {
    ...record[workspaceId],
    [viewId]: value,
  },
});

const selectedEntitiesEqual = (
  prev: readonly WorkspaceEntity[] | undefined,
  next: readonly WorkspaceEntity[],
): boolean => {
  if (!prev) {
    return next.length === 0;
  }

  if (prev.length !== next.length) {
    return false;
  }

  return prev.every((entity, index) => {
    const nextEntity = next[index];
    return entity === nextEntity && entity.entityId === nextEntity.entityId;
  });
};

const scopedTableStorage = userScopedStateStorage(browserStateStorage("local"));
const validatingStorage: PersistStorage<PersistedTableState> = {
  getItem: (name) => readPersistedTableState(scopedTableStorage.getItem(name)),
  setItem: (name, value) => {
    scopedTableStorage.setItem(name, JSON.stringify(value));
  },
  removeItem: (name) => {
    scopedTableStorage.removeItem(name);
  },
};

type TableViewRecords = PersistedTableState & {
  rowSelection: TableViewRecord<RowSelectionState>;
  /**
   * Selected entities resolved from `rowSelection`, synced by the
   * table layout so chrome outside the table (view toolbar) can
   * offer bulk actions without rebuilding the entities query.
   */
  selectedEntities: TableViewRecord<WorkspaceEntity[]>;
  /**
   * Union of every group section's loaded row ids for a grouped table view,
   * synced by the grouped layout so a section's "select all" can preserve
   * selections in other sections (they share one row selection) without
   * resurrecting ids that dropped out of every section. Read imperatively
   * (`useTableStore.getState()`) from the click handler rather than
   * subscribed, so publishing a growing union never re-renders the table.
   */
  preservableRowIds: TableViewRecord<string[]>;
  /**
   * The find per view. Never persisted: a find is a question about the rows in
   * front of you, not a saved view setting, so it does not survive a reload
   * the way column widths do.
   */
  find: TableViewRecord<TableFindState>;
};

type TableStore = TableViewRecords & {
  setContentMode: (ref: TableViewRef, mode: TableContentMode) => void;
  setColumnSizing: (
    ref: TableViewRef,
    updater: Updater<ColumnSizingState>,
  ) => void;
  setRowSelection: (
    ref: TableViewRef,
    updater: Updater<RowSelectionState>,
  ) => void;
  setSelectedEntities: (ref: TableViewRef, entities: WorkspaceEntity[]) => void;
  setPreservableRowIds: (ref: TableViewRef, rowIds: string[]) => void;
  openFind: (ref: TableViewRef) => void;
  /** Hide the bar and keep the term: the rows stay narrowed. */
  closeFind: (ref: TableViewRef) => void;
  /** End the find. The only way back to every row. */
  clearFind: (ref: TableViewRef) => void;
  setFindTyped: (ref: TableViewRef, typed: string) => void;
  /** Submit what is typed: the readers requery it, and the marks follow. */
  submitFind: (ref: TableViewRef) => void;
  setFindScope: (ref: TableViewRef, scope: TableFindSelection) => void;
  /** Drop every record of a view `workspaceId` no longer lists. */
  reconcileViews: (workspaceId: string, liveViewIds: readonly string[]) => void;
  /** Drop every record of `workspaceId`: a deleted matter never lists views again. */
  dropMatter: (workspaceId: string) => void;
};

/**
 * Every store field holding per-view state, whichever type declared it.
 * Derived from the store so a record added anywhere in `TableStore` is
 * reconciled or does not compile.
 */
type TableViewRecordKey = {
  [K in keyof TableStore]: TableStore[K] extends TableViewRecord<unknown>
    ? K
    : never;
}[keyof TableStore];

/** Every per-view record, empty. Total: a new record must be listed here. */
export const EMPTY_TABLE_VIEW_RECORDS = {
  columnSizing: {},
  contentMode: {},
  rowSelection: {},
  selectedEntities: {},
  preservableRowIds: {},
  find: {},
} satisfies Record<TableViewRecordKey, TableViewRecord<never>>;

export const TABLE_VIEW_RECORD_KEYS = keysOf(EMPTY_TABLE_VIEW_RECORDS);

/**
 * Every record with `workspaceId`'s views filtered by `keep`, or `null` when
 * no record changes. Callers skip `set` on `null`: `persist` rewrites storage
 * on every `set`, and a write that only echoes this tab's memory would clobber
 * widths another tab saved since this one hydrated.
 */
const pruneRecords = (
  state: TableViewRecords,
  workspaceId: string,
  keep: (viewId: string) => boolean,
): TableViewRecords | null => {
  const prune = <T>(record: TableViewRecord<T>) =>
    pruneMatterViews(record, workspaceId, keep);
  const next = {
    columnSizing: prune(state.columnSizing),
    contentMode: prune(state.contentMode),
    rowSelection: prune(state.rowSelection),
    selectedEntities: prune(state.selectedEntities),
    preservableRowIds: prune(state.preservableRowIds),
    find: prune(state.find),
  } satisfies Record<TableViewRecordKey, unknown>;
  const changed = TABLE_VIEW_RECORD_KEYS.some(
    (key) => next[key] !== state[key],
  );
  return changed ? next : null;
};

export const useTableStore = create<TableStore>()(
  persist(
    (set, get) => ({
      ...EMPTY_TABLE_VIEW_RECORDS,

      setContentMode: (ref, mode) => {
        set((state) => {
          if (getViewRecord(state.contentMode, ref) === mode) {
            return state;
          }
          return {
            contentMode: withViewRecord(state.contentMode, ref, mode),
          };
        });
      },

      setColumnSizing: (ref, updater) => {
        set((state) => {
          const prev = getViewRecord(state.columnSizing, ref) ?? {};
          const next = typeof updater === "function" ? updater(prev) : updater;
          return {
            columnSizing: withViewRecord(state.columnSizing, ref, next),
          };
        });
      },

      setRowSelection: (ref, updater) => {
        set((state) => {
          const prev = getViewRecord(state.rowSelection, ref) ?? {};
          const next = typeof updater === "function" ? updater(prev) : updater;
          return {
            rowSelection: withViewRecord(state.rowSelection, ref, next),
          };
        });
      },

      setSelectedEntities: (ref, entities) => {
        set((state) => {
          const prev = getViewRecord(state.selectedEntities, ref);
          if (selectedEntitiesEqual(prev, entities)) {
            return state;
          }
          return {
            selectedEntities: withViewRecord(
              state.selectedEntities,
              ref,
              entities,
            ),
          };
        });
      },

      setPreservableRowIds: (ref, rowIds) => {
        set((state) => ({
          preservableRowIds: withViewRecord(
            state.preservableRowIds,
            ref,
            rowIds,
          ),
        }));
      },

      openFind: (ref) => {
        set((state) => {
          const current = getViewRecord(state.find, ref);
          if (current) {
            if (current.status === "open") {
              return state;
            }
            // Reopening keeps what was typed and submitted: the shortcut and
            // the chip both show the running find, they do not start over.
            return {
              find: withViewRecord(state.find, ref, {
                ...current,
                status: "open",
              }),
            };
          }
          return {
            find: withViewRecord(state.find, ref, {
              scope: { type: "all" },
              status: "open",
              submitted: "",
              typed: "",
            }),
          };
        });
      },

      closeFind: (ref) => {
        set((state) => {
          const current = getViewRecord(state.find, ref);
          if (!current || current.status === "closed") {
            return state;
          }
          return {
            find: withViewRecord(state.find, ref, {
              ...current,
              status: "closed",
            }),
          };
        });
      },

      clearFind: (ref) => {
        set((state) => {
          const nextFind = pruneMatterViews(
            state.find,
            ref.workspaceId,
            (viewId) => viewId !== ref.viewId,
          );
          if (nextFind === state.find) {
            return state;
          }
          return { find: nextFind };
        });
      },

      setFindTyped: (ref, typed) => {
        set((state) => {
          const current = getViewRecord(state.find, ref);
          if (!current || current.typed === typed) {
            return state;
          }
          return {
            find: withViewRecord(state.find, ref, {
              ...current,
              typed,
            }),
          };
        });
      },

      submitFind: (ref) => {
        set((state) => {
          const current = getViewRecord(state.find, ref);
          if (!current || current.submitted === current.typed) {
            return state;
          }
          return {
            find: withViewRecord(state.find, ref, {
              ...current,
              submitted: current.typed,
            }),
          };
        });
      },

      setFindScope: (ref, scope) => {
        set((state) => {
          const current = getViewRecord(state.find, ref);
          if (!current) {
            return state;
          }
          return {
            find: withViewRecord(state.find, ref, {
              ...current,
              scope,
            }),
          };
        });
      },

      // The phone gate's choice lives in its own store, which a loading view
      // can read, and so does the choice to show page numbers; both go with
      // the view's other records.
      reconcileViews: (workspaceId, liveViewIds) => {
        const live = new Set(liveViewIds);
        const keep = (viewId: string) => live.has(viewId);
        usePortraitRevealStore.getState().forget(workspaceId, keep);
        usePageNumbersStore.getState().forget(workspaceId, keep);
        const next = pruneRecords(get(), workspaceId, keep);
        if (next) {
          set(next);
        }
      },

      dropMatter: (workspaceId) => {
        usePortraitRevealStore.getState().forget(workspaceId, () => false);
        usePageNumbersStore.getState().forget(workspaceId, () => false);
        const next = pruneRecords(get(), workspaceId, () => false);
        if (next) {
          set(next);
        }
      },
    }),
    {
      name: "stella:table",
      version: TABLE_STORE_VERSION,
      storage: validatingStorage,
      partialize: (state) => ({
        columnSizing: state.columnSizing,
        contentMode: state.contentMode,
      }),
    },
  ),
);

followStorageOwner(useTableStore);

// A loading table reads the widths a reader dragged through this, so its
// columns stand where the mounted table puts them.
registerStoredColumnSizing((ref) =>
  getViewRecord(useTableStore.getState().columnSizing, ref),
);

const reconcileInstalledClients = new WeakSet<QueryClient>();

const hasViewId = (view: unknown): view is { id: string } =>
  typeof view === "object" &&
  view !== null &&
  "id" in view &&
  typeof view.id === "string";

const isViewList = (data: unknown): data is readonly { id: string }[] =>
  Array.isArray(data) && data.every(hasViewId);

/**
 * Reconcile per-view records whenever a matter's views list is fetched. Every
 * path that removes a view ends in a fetch of that list (`useDeleteView`
 * invalidates rather than writing the cache optimistically), so this is the
 * one owner of per-view cleanup. The list is complete
 * (`handlers/views/list.ts`), including unavailable view identities. This reads
 * the raw cache before query selection, so absence means deleted. Installed beside the
 * `QueryClient`, like the PDF and chat runtime cleanups, rather than inside
 * the query function, to keep this persisted store out of the query module
 * every route and chat provider imports.
 *
 * Manual cache writes are ignored. `setQueryData` carries whatever the caller
 * already held, which is not evidence a view was deleted: an optimistic view
 * edit (`useUpdateView.onMutate`) cancels the in-flight refetch and writes
 * back a locale entry that can predate a view created in another locale, and
 * pruning on that would drop a live view's widths for good.
 */
export const installTableStoreReconcile = (queryClient: QueryClient) => {
  if (reconcileInstalledClients.has(queryClient)) {
    return;
  }
  reconcileInstalledClients.add(queryClient);

  queryClient.getQueryCache().subscribe((event) => {
    if (
      event.type !== "updated" ||
      event.action.type !== "success" ||
      event.action.manual === true
    ) {
      return;
    }
    const workspaceId = viewsQueryWorkspaceId(event.query.queryKey);
    if (workspaceId === null) {
      return;
    }
    const views: unknown = event.action.data;
    if (!isViewList(views)) {
      panic("The views query resolved to something other than views");
    }
    useTableStore.getState().reconcileViews(
      workspaceId,
      views.map((view) => view.id),
    );
  });
};
