import { createContext, use, useState, useSyncExternalStore } from "react";
import type { PropsWithChildren } from "react";

import { panic } from "better-result";

import type { MemoryListItem } from "@/lib/memory-api";

type Draft = Pick<MemoryListItem, "content" | "kind">;
type Listener = () => void;
const membership = Symbol("memory draft membership");

const createDraftStore = () => {
  const values = new Map<string, Draft>();
  const listeners = new Map<string | typeof membership, Set<Listener>>();
  let keys: ReadonlySet<string> = new Set();

  const subscribe = (key: string | typeof membership, listener: Listener) => {
    const group = listeners.get(key) ?? new Set<Listener>();
    listeners.set(key, group);
    group.add(listener);
    return () => {
      group.delete(listener);
      if (group.size === 0) {
        listeners.delete(key);
      }
    };
  };
  const notify = (key: string | typeof membership) => {
    const group = listeners.get(key);
    if (group) {
      for (const listener of [...group]) {
        listener();
      }
    }
  };
  const write = (key: string, value: Draft | undefined) => {
    const size = values.size;
    if (value === undefined) {
      values.delete(key);
    } else {
      values.set(key, value);
    }
    // Bulk selection only changes when an editor opens or closes.
    if (values.size !== size) {
      keys = new Set(values.keys());
      notify(membership);
    }
    notify(key);
  };
  return {
    subscribe,
    subscribeKeys: (listener: Listener) => subscribe(membership, listener),
    getKeys: () => keys,
    get: (key: string) => values.get(key),
    write,
  };
};

const DraftContext = createContext<ReturnType<typeof createDraftStore> | null>(
  null,
);

// Local to one signed-in person's open settings page. A different matter or
// search can unmount an editor without ending the edit.
export const MemoryDrafts = ({ children }: PropsWithChildren) => {
  const [store] = useState(createDraftStore);
  return <DraftContext value={store}>{children}</DraftContext>;
};

const useDraftStore = () =>
  use(DraftContext) ?? panic("Memory drafts need a MemoryDrafts provider");

export const useMemoryDraftKeys = () => {
  const store = useDraftStore();
  return useSyncExternalStore(
    store.subscribeKeys,
    store.getKeys,
    store.getKeys,
  );
};

export const useMemoryDraft = (key: string) => {
  const store = useDraftStore();
  const read = () => store.get(key);
  const draft = useSyncExternalStore(
    (listener) => store.subscribe(key, listener),
    read,
    read,
  );
  const write = (value: Draft) => store.write(key, value);
  const clear = () => {
    // A late save must not erase a newer edit.
    if (draft && store.get(key) === draft) {
      store.write(key, undefined);
    }
  };
  return { draft, write, clear };
};
