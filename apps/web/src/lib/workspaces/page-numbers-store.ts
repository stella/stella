import * as v from "valibot";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { PersistStorage } from "zustand/middleware";

import { browserStateStorage } from "@/lib/account/browser-storage";
import {
  followStorageOwner,
  userScopedStateStorage,
} from "@/lib/account/user-scoped-storage";
import { readStoredJson, serializeStoredJson } from "@/lib/stored-json";
import { pruneMatterViews } from "@/lib/workspaces/table-store.logic";
import type {
  TableViewRecord,
  TableViewRef,
} from "@/lib/workspaces/table-store.logic";

/*
 * The tables whose answers always show the page they were read from; every
 * other table shows it only on the cell in use. A reader's own choice for one
 * view, kept apart from the table store so that no release ever has to read
 * column widths and this together. The table store drops a view's choice with
 * the view's other records.
 */

const STORE_VERSION = 1;

const StorageSchema = v.object({
  state: v.object({
    shown: v.record(v.string(), v.record(v.string(), v.literal(true))),
  }),
  version: v.literal(STORE_VERSION),
});

type PersistedPageNumbers = { shown: TableViewRecord<true> };

type PageNumbersStore = PersistedPageNumbers & {
  setShown: (ref: TableViewRef, shown: boolean) => void;
  /** Forget every view of `workspaceId` that `keep` rejects. */
  forget: (workspaceId: string, keep: (viewId: string) => boolean) => void;
};

const scopedStorage = userScopedStateStorage(browserStateStorage("local"));
const validatingStorage: PersistStorage<PersistedPageNumbers> = {
  getItem: (name) => readStoredJson(scopedStorage.getItem(name), StorageSchema),
  setItem: (name, value) => {
    scopedStorage.setItem(name, serializeStoredJson(value));
  },
  removeItem: (name) => {
    scopedStorage.removeItem(name);
  },
};

export const usePageNumbersStore = create<PageNumbersStore>()(
  persist(
    (set, get) => ({
      shown: {},
      setShown: ({ workspaceId, viewId }, shown) => {
        if (!shown) {
          get().forget(workspaceId, (id) => id !== viewId);
          return;
        }
        set((state) => ({
          shown: {
            ...state.shown,
            [workspaceId]: { ...state.shown[workspaceId], [viewId]: true },
          },
        }));
      },
      forget: (workspaceId, keep) => {
        const next = pruneMatterViews(get().shown, workspaceId, keep);
        if (next !== get().shown) {
          set({ shown: next });
        }
      },
    }),
    {
      name: "stella:page-numbers",
      version: STORE_VERSION,
      storage: validatingStorage,
      partialize: ({ shown }) => ({ shown }),
    },
  ),
);

followStorageOwner(usePageNumbersStore);

/** Whether `ref`'s table always shows the pages its answers were read from. */
export const usePageNumbersShown = ({
  workspaceId,
  viewId,
}: TableViewRef): boolean =>
  usePageNumbersStore((state) => state.shown[workspaceId]?.[viewId] === true);
