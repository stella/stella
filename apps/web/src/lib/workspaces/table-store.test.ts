import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, test } from "bun:test";

import type { UnavailableWorkspaceView } from "@stll/api-contract";

import { installUserScopedStorage } from "@/lib/account/install-user-scoped-storage";
import {
  releaseUserStorage,
  userStorageKey,
} from "@/lib/account/user-scoped-storage";
import type { WorkspaceView } from "@/lib/types";
import {
  selectAvailableWorkspaceView,
  selectAvailableWorkspaceViews,
} from "@/lib/workspaces/queries/views.logic";
import {
  readPersistedTableState,
  TABLE_STORE_VERSION,
} from "@/lib/workspaces/table-store.logic";

const V1_PAYLOAD = {
  state: {
    columnSizing: { "ws-1": { "view-1": { col_a: 200, col_b: 150 } } },
    contentMode: { "ws-1": { "view-1": "fit-content" as const } },
  },
  version: TABLE_STORE_VERSION,
};

describe("the persisted table state's read boundary", () => {
  test("reads a current payload back as written", () => {
    expect(readPersistedTableState(JSON.stringify(V1_PAYLOAD))).toEqual(
      V1_PAYLOAD,
    );
  });

  test("reads a missing key, broken JSON, a wrong shape and an old version as absent", () => {
    const v0 = {
      state: {
        columnSizing: { __map: [["view-1", { col_a: 200 }]] },
        contentMode: { "view-1": "tight" },
      },
      version: 0,
    };
    expect(readPersistedTableState(null)).toBeNull();
    expect(readPersistedTableState("{truncated")).toBeNull();
    expect(readPersistedTableState("{}")).toBeNull();
    expect(readPersistedTableState(JSON.stringify(v0))).toBeNull();
    expect(
      readPersistedTableState(
        JSON.stringify({ ...V1_PAYLOAD, version: TABLE_STORE_VERSION + 1 }),
      ),
    ).toBeNull();
  });
});

// The store's `persist` middleware writes on every change, so it needs a
// Storage before the module is evaluated.
const stored = new Map<string, string>();
const fakeLocalStorage: Storage = {
  clear: () => {
    stored.clear();
  },
  getItem: (key: string) => stored.get(key) ?? null,
  key: (index: number) => [...stored.keys()][index] ?? null,
  get length() {
    return stored.size;
  },
  removeItem: (key: string) => {
    stored.delete(key);
  },
  setItem: (key: string, value: string) => {
    stored.set(key, value);
  },
};
Object.defineProperty(globalThis, "localStorage", {
  value: fakeLocalStorage,
  configurable: true,
  writable: true,
});

const {
  EMPTY_TABLE_VIEW_RECORDS,
  TABLE_VIEW_RECORD_KEYS,
  installTableStoreReconcile,
  useTableStore,
} = await import("@/lib/workspaces/table-store");
const { usePortraitRevealStore } =
  await import("@/lib/workspaces/portrait-reveal-store");
const { usePageNumbersStore } =
  await import("@/lib/workspaces/page-numbers-store");

const v1 = { workspaceId: "ws-1", viewId: "v1" };
const v2 = { workspaceId: "ws-1", viewId: "v2" };
const otherMatter = { workspaceId: "ws-2", viewId: "v1" };
const findOf = ({ workspaceId, viewId }: typeof v1) =>
  useTableStore.getState().find[workspaceId]?.[viewId];

// Every test starts from an empty store over empty storage, in whatever order
// the runner shuffles them: the store is one module-wide instance, so a test
// that seeds another matter's records would otherwise leak them into the next.
beforeEach(() => {
  useTableStore.setState(EMPTY_TABLE_VIEW_RECORDS);
  usePortraitRevealStore.setState({ revealed: {} });
  usePageNumbersStore.setState({ shown: {} });
  stored.clear();
});

test("the persisted key is written at the current version", () => {
  useTableStore.getState().setColumnSizing(v1, { col_a: 120 });

  expect(
    readPersistedTableState(stored.get(userStorageKey("stella:table")) ?? null),
  ).toEqual({
    state: {
      columnSizing: { "ws-1": { v1: { col_a: 120 } } },
      contentMode: {},
    },
    version: TABLE_STORE_VERSION,
  });
});

const storedPageNumbers = () =>
  stored.get(userStorageKey("stella:page-numbers")) ?? null;

test("page numbers are kept per view, apart from the column widths", () => {
  const { setShown } = usePageNumbersStore.getState();
  setShown(v1, true);
  setShown(otherMatter, true);
  setShown(v2, true);
  setShown(v2, false);

  expect(JSON.parse(storedPageNumbers() ?? "null")).toEqual({
    state: { shown: { "ws-1": { v1: true }, "ws-2": { v1: true } } },
    version: 1,
  });
  expect(stored.get(userStorageKey("stella:table")) ?? "").not.toContain(
    "shown",
  );
});

test("a view that is gone takes its page numbers with it", () => {
  const { setShown } = usePageNumbersStore.getState();
  setShown(v1, true);
  setShown(v2, true);
  setShown(otherMatter, true);

  useTableStore.getState().reconcileViews("ws-1", ["v2"]);
  expect(usePageNumbersStore.getState().shown).toEqual({
    "ws-1": { v2: true },
    "ws-2": { v1: true },
  });
  useTableStore.getState().dropMatter("ws-2");
  expect(usePageNumbersStore.getState().shown).toEqual({
    "ws-1": { v2: true },
  });
});

test("a stored choice that cannot be read leaves page numbers off", async () => {
  stored.set(
    userStorageKey("stella:page-numbers"),
    JSON.stringify({ state: { shown: { "ws-1": { v1: "yes" } } }, version: 1 }),
  );
  await usePageNumbersStore.persist.rehydrate();
  expect(usePageNumbersStore.getState().shown).toEqual({});
});

test("runs from memory when the localStorage getter throws", () => {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get: () => {
      throw new Error("site data blocked");
    },
  });
  try {
    useTableStore.getState().setColumnSizing(v1, { col_a: 90 });
    useTableStore.getState().reconcileViews("ws-1", []);
  } finally {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: fakeLocalStorage,
      writable: true,
    });
  }

  expect(useTableStore.getState().columnSizing).toEqual({});
});

const throwingStorage: Storage = {
  clear: () => {
    throw new Error("site data blocked");
  },
  getItem: () => {
    throw new Error("site data blocked");
  },
  key: () => {
    throw new Error("site data blocked");
  },
  length: 0,
  removeItem: () => {
    throw new Error("site data blocked");
  },
  setItem: () => {
    throw new Error("site data blocked");
  },
};

test("runs from memory when the Storage resolves but its methods throw", async () => {
  useTableStore.setState(EMPTY_TABLE_VIEW_RECORDS);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: throwingStorage,
    writable: true,
  });
  try {
    await useTableStore.persist.rehydrate();
    useTableStore.persist.clearStorage();
    useTableStore.getState().setColumnSizing(v1, { col_a: 120 });
  } finally {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: fakeLocalStorage,
      writable: true,
    });
  }

  expect(useTableStore.getState().columnSizing).toEqual({
    "ws-1": { v1: { col_a: 120 } },
  });
});

describe("a view's find bar", () => {
  beforeEach(() => {
    useTableStore.setState({ find: {} });
  });

  test("opens unrestricted and empty", () => {
    useTableStore.getState().openFind(v1);

    expect(findOf(v1)).toEqual({
      scope: { type: "all" },
      status: "open",
      submitted: "",
      typed: "",
    });
  });

  test("keeps what was typed when the shortcut fires again", () => {
    const { openFind, setFindTyped, submitFind } = useTableStore.getState();
    openFind(v1);
    setFindTyped(v1, "lease");
    submitFind(v1);

    openFind(v1);

    expect(findOf(v1)?.submitted).toBe("lease");
  });

  test("holds what is typed back until it is submitted", () => {
    const { openFind, setFindTyped, submitFind } = useTableStore.getState();
    openFind(v1);
    setFindTyped(v1, "lea");

    expect(findOf(v1)).toMatchObject({ submitted: "", typed: "lea" });

    submitFind(v1);

    expect(findOf(v1)?.submitted).toBe("lea");
  });

  test("closing hides the bar and keeps the find, so the rows stay narrowed", () => {
    const { openFind, setFindTyped, submitFind, closeFind, setFindScope } =
      useTableStore.getState();
    openFind(v1);
    setFindTyped(v1, "lease");
    submitFind(v1);
    setFindScope(v1, { columnIds: ["p1"], type: "columns" });

    closeFind(v1);
    expect(findOf(v1)).toEqual({
      scope: { columnIds: ["p1"], type: "columns" },
      status: "closed",
      submitted: "lease",
      typed: "lease",
    });

    openFind(v1);
    expect(findOf(v1)?.status).toBe("open");
  });

  test("clearing is the only thing that ends a find", () => {
    const { openFind, setFindTyped, submitFind, closeFind, clearFind } =
      useTableStore.getState();
    openFind(v1);
    setFindTyped(v1, "lease");
    submitFind(v1);
    closeFind(v1);

    clearFind(v1);

    expect(useTableStore.getState().find).toEqual({});
  });

  test("edits nothing for a view with no find", () => {
    const { setFindTyped, submitFind, setFindScope } = useTableStore.getState();
    setFindTyped(v1, "lease");
    submitFind(v1);
    setFindScope(v1, { columnIds: ["p1"], type: "columns" });

    expect(useTableStore.getState().find).toEqual({});
  });

  test("the same view id in another matter is another find", () => {
    const { openFind, setFindTyped } = useTableStore.getState();
    openFind(v1);
    openFind(otherMatter);
    setFindTyped(otherMatter, "invoice");

    expect(findOf(v1)?.typed).toBe("");
    expect(findOf(otherMatter)?.typed).toBe("invoice");
  });
});

const seedEveryRecord = (refs: readonly (typeof v1)[]) => {
  const store = useTableStore.getState();
  for (const ref of refs) {
    store.setColumnSizing(ref, { col_a: 100 });
    store.setContentMode(ref, "fit-content");
    store.setRowSelection(ref, { row: true });
    store.setPreservableRowIds(ref, ["row"]);
    store.openFind(ref);
    // Seeded directly: the setter skips an empty selection for a view with none.
    useTableStore.setState((state) => ({
      selectedEntities: {
        ...state.selectedEntities,
        [ref.workspaceId]: {
          ...state.selectedEntities[ref.workspaceId],
          [ref.viewId]: [],
        },
      },
    }));
  }
  for (const key of TABLE_VIEW_RECORD_KEYS) {
    for (const ref of refs) {
      expect(useTableStore.getState()[key][ref.workspaceId]).toHaveProperty(
        ref.viewId,
      );
    }
  }
};

describe("reconciling the store against a matter's views", () => {
  beforeEach(() => {
    useTableStore.setState(EMPTY_TABLE_VIEW_RECORDS);
    stored.clear();
  });

  test("forgets the phone gate's choice with the views that go away", () => {
    const portrait = usePortraitRevealStore.getState();
    portrait.reveal(v1);
    portrait.reveal(v2);
    portrait.reveal(otherMatter);

    useTableStore.getState().reconcileViews("ws-1", ["v2"]);
    expect(usePortraitRevealStore.getState().revealed).toEqual({
      "ws-1": { v2: true },
      "ws-2": { v1: true },
    });

    useTableStore.getState().dropMatter("ws-1");
    expect(usePortraitRevealStore.getState().revealed).toEqual({
      "ws-2": { v1: true },
    });
  });

  test("a phone goes back to the list for one view alone", () => {
    const portrait = usePortraitRevealStore.getState();
    portrait.reveal(v1);
    portrait.reveal(v2);
    portrait.reveal(otherMatter);

    portrait.conceal(v1);
    expect(usePortraitRevealStore.getState().revealed).toEqual({
      "ws-1": { v2: true },
      "ws-2": { v1: true },
    });
  });

  test("drops every record of a view the matter no longer lists", () => {
    seedEveryRecord([v1, v2]);

    useTableStore.getState().reconcileViews("ws-1", ["v2"]);

    const state = useTableStore.getState();
    for (const key of TABLE_VIEW_RECORD_KEYS) {
      expect(Object.keys(state[key]["ws-1"] ?? {})).toEqual(["v2"]);
    }
  });

  test("writes nothing to storage when every stored view is still listed", () => {
    seedEveryRecord([v1, v2]);
    const before = useTableStore.getState();
    stored.clear();

    useTableStore.getState().reconcileViews("ws-1", ["v1", "v2", "v3"]);
    useTableStore.getState().reconcileViews("ws-9", []);

    expect(useTableStore.getState()).toBe(before);
    expect(stored.has(userStorageKey("stella:table"))).toBe(false);
  });

  test("dropping a matter removes its records and keeps the others", () => {
    seedEveryRecord([v1, otherMatter]);

    useTableStore.getState().dropMatter("ws-1");

    const state = useTableStore.getState();
    for (const key of TABLE_VIEW_RECORD_KEYS) {
      expect(Object.keys(state[key])).toEqual(["ws-2"]);
    }
  });

  test("a fetched views list reconciles the matter", async () => {
    seedEveryRecord([v1, v2, otherMatter]);
    const queryClient = new QueryClient();
    installTableStoreReconcile(queryClient);
    installTableStoreReconcile(queryClient);

    await queryClient.query({
      queryFn: () => [{ id: "v3" }],
      queryKey: ["not-views", "ws-1", "en"],
    });
    expect(Object.keys(useTableStore.getState().find["ws-1"] ?? {})).toEqual([
      "v1",
      "v2",
    ]);

    await queryClient.query({
      queryFn: () => [{ id: "v2" }],
      queryKey: ["views", "ws-1", "en"],
    });

    const state = useTableStore.getState();
    for (const key of TABLE_VIEW_RECORD_KEYS) {
      expect(Object.keys(state[key]["ws-1"] ?? {})).toEqual(["v2"]);
      expect(Object.keys(state[key]["ws-2"] ?? {})).toEqual(["v1"]);
    }
  });

  test("unavailable identities reconcile the raw cache while usable view selection excludes them", async () => {
    seedEveryRecord([v1, v2, otherMatter]);
    const unavailable = {
      id: "v1",
      eligibility: "unavailable",
    } satisfies UnavailableWorkspaceView;
    const ordinary = {
      id: "v2",
      version: 1,
      name: "View",
      position: 1,
      createdAt: "2026-10-02T00:00:00.000Z",
      layout: {
        type: "filesystem",
        version: 1,
        filters: [],
        sorts: [],
        hiddenProperties: [],
        calculations: [],
      },
    } satisfies WorkspaceView;
    const queryClient = new QueryClient();
    installTableStoreReconcile(queryClient);
    const queryKey = ["views", "ws-1", "en"];
    const selected = await queryClient.query({
      queryFn: () => [unavailable, ordinary],
      queryKey,
      select: selectAvailableWorkspaceViews,
    });
    expect(selected).toEqual([ordinary]);
    expect(
      selectAvailableWorkspaceView([unavailable, ordinary], unavailable.id),
    ).toBe(ordinary);
    expect(
      selectAvailableWorkspaceView([unavailable], unavailable.id),
    ).toBeUndefined();
    expect(selected.some((view) => view.id === unavailable.id)).toBe(false);
    expect(queryClient.getQueryCache().find({ queryKey })?.state.data).toEqual([
      unavailable,
      ordinary,
    ]);
    for (const key of TABLE_VIEW_RECORD_KEYS) {
      expect(Object.keys(useTableStore.getState()[key]["ws-1"] ?? {})).toEqual([
        "v1",
        "v2",
      ]);
      expect(Object.keys(useTableStore.getState()[key]["ws-2"] ?? {})).toEqual([
        "v1",
      ]);
    }
  });

  // An optimistic view edit writes back whatever that locale entry already
  // held, which can predate a view created in another locale.
  test("ignores a manual cache write, which is no proof a view was deleted", () => {
    seedEveryRecord([v1, v2]);
    const queryClient = new QueryClient();
    installTableStoreReconcile(queryClient);

    queryClient.setQueryData(["views", "ws-1", "en"], [{ id: "v2" }]);

    const state = useTableStore.getState();
    for (const key of TABLE_VIEW_RECORD_KEYS) {
      expect(Object.keys(state[key]["ws-1"] ?? {})).toEqual(["v1", "v2"]);
    }
  });

  test("leaves another matter's records alone and drops an emptied matter", () => {
    const store = useTableStore.getState();
    store.setColumnSizing(v1, { col_a: 100 });
    store.setColumnSizing(otherMatter, { col_a: 300 });

    store.reconcileViews("ws-1", []);

    expect(useTableStore.getState().columnSizing).toEqual({
      "ws-2": { v1: { col_a: 300 } },
    });
  });
});

test("table settings follow accounts without overwriting their saved state", () => {
  const queryClient = new QueryClient();
  const areas = () => ({ local: fakeLocalStorage, session: null });
  const unsubscribe = installUserScopedStorage(queryClient, areas);
  queryClient.setQueryData(["session"], { user: { id: "user-a" } });
  useTableStore.getState().setColumnSizing(v1, { col_a: 120 });
  const accountBKey = userStorageKey("stella:table", {
    kind: "user",
    userId: "user-b",
  });
  const accountB = JSON.stringify(V1_PAYLOAD);
  stored.set(accountBKey, accountB);
  queryClient.setQueryData(["session"], { user: { id: "user-b" } });
  expect(useTableStore.getState().columnSizing).toEqual(
    V1_PAYLOAD.state.columnSizing,
  );
  expect(stored.get(accountBKey)).toBe(accountB);
  releaseUserStorage(areas());
  expect(useTableStore.getState().columnSizing).toEqual({});
  expect(useTableStore.getState().selectedEntities).toEqual({});
  unsubscribe();
});
