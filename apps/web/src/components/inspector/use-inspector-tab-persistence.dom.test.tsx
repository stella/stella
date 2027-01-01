import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { browserStorage } from "@/lib/account/browser-storage";

GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });

const { act, cleanup, render, renderHook } =
  await import("@testing-library/react");
const { readPersistedInspectorPaneOpen, startNewPageLoadForTest } =
  await import("@/components/inspector/inspector-broadcast");
const {
  inspectorMinimizedEntry,
  inspectorRestorePendingEntry,
  inspectorStateEntry,
} = await import("@/components/inspector/inspector-storage-keys");
const { releaseInlinePdfTab, useInlinePdfTabs } =
  await import("@/components/inspector/inline-pdf-tabs");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { useInspectorTabPersistence } =
  await import("@/components/inspector/use-inspector-tab-persistence");
const { assignUserStorage, releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");
const { readPersistedState, writePersistedState } =
  await import("@/lib/persisted-state/registry");
const { ProtectedPendingSkeleton } =
  await import("@/routes/-protected-pending-skeleton");

const scope = { organizationId: "organization-1", userId: "user-1" };
const SAVED_CHAT_ID = "00000000-0000-4000-8000-000000000001";

const area = (name: "local" | "session") =>
  browserStorage(name) ?? panic(`Test requires ${name} browser storage`);

afterEach(() => {
  cleanup();
  releaseUserStorage();
  area("local").clear();
  area("session").clear();
  startNewPageLoadForTest();
  useInspectorTabsStore.setState({
    tabs: [],
    groups: [],
    groupAssignments: {},
    collapsedGroupIds: [],
    activeId: null,
    minimized: false,
    reviveSuggestion: null,
  });
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

/** What a member left behind: one started chat, with the pane open. */
const persistOpenChat = () => {
  writePersistedState(inspectorStateEntry, scope, {
    activeId: SAVED_CHAT_ID,
    collapsedGroupIds: [],
    groupAssignments: {},
    groups: [],
    tabs: [
      {
        contextMatterIds: [],
        id: SAVED_CHAT_ID,
        label: "Chat",
        started: true,
        type: "chat",
      },
    ],
  }).unwrap();
  writePersistedState(inspectorMinimizedEntry, scope, false).unwrap();
};

/** Whether the member loading frame reserves the pane for this scope. */
const loadingFrameReservesPane = () => {
  // The loading frame names its navigation in the active locale.
  const { container, unmount } = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <ProtectedPendingSkeleton inspectorScope={scope} />
    </IntlProvider>,
  );
  const dock =
    container.querySelector('[data-slot="inspector-pending-dock"]') ??
    panic("The loading frame renders the inspector dock");
  const reserved = dock.getAttribute("style") !== null;
  unmount();
  return reserved;
};

describe("reserving the inspector pane while tabs restore", () => {
  test("reserves the saved pane until the owner's tabs are in the store", () => {
    persistOpenChat();
    const { result } = renderHook(() => useInspectorTabPersistence(scope));

    // The session has not named the owner yet: the store is still empty.
    expect(useInspectorTabsStore.getState().tabs).toEqual([]);
    expect(result.current).toBe(true);
    expect(loadingFrameReservesPane()).toBe(true);

    act(() => {
      assignUserStorage(scope.userId);
    });

    // The tabs restored, so the store's own state now holds the pane open.
    expect(result.current).toBe(false);
    const { minimized, tabs } = useInspectorTabsStore.getState();
    expect(tabs.map((tab) => tab.id)).toEqual([SAVED_CHAT_ID]);
    expect(minimized).toBe(false);
  });

  test("reserves the saved pane from the first render of a known owner", () => {
    persistOpenChat();
    assignUserStorage(scope.userId);
    // What each render sees, the ones no frame is painted from included.
    const standsOpen: boolean[] = [];
    renderHook(() => {
      const isReserved = useInspectorTabPersistence(scope);
      const holdsTabs = useInspectorTabsStore(({ tabs }) => tabs.length > 0);
      standsOpen.push(isReserved || holdsTabs);
    });
    expect(useInspectorTabsStore.getState().tabs).toHaveLength(1);
    expect(new Set(standsOpen)).toEqual(new Set([true]));
  });

  test("both frames agree on a restore an earlier page load never settled", () => {
    persistOpenChat();
    // This page load restores the tab and marks the restore as unsettled.
    act(() => {
      assignUserStorage(scope.userId);
    });
    const restoring = renderHook(() => useInspectorTabPersistence(scope));
    expect(useInspectorTabsStore.getState().tabs).toHaveLength(1);
    expect(readPersistedState(inspectorRestorePendingEntry, scope)).not.toBe(
      "",
    );
    restoring.unmount();

    // The same page load's own marker is not a stalled restore.
    expect(readPersistedInspectorPaneOpen(scope)).toBe(true);
    expect(loadingFrameReservesPane()).toBe(true);

    // After a reload the marker belongs to the stalled load: the store
    // restores minimized, and neither frame reserves the pane.
    startNewPageLoadForTest();
    expect(readPersistedInspectorPaneOpen(scope)).toBe(false);
    expect(loadingFrameReservesPane()).toBe(false);
  });

  test("a minimized inspector reserves nothing in either frame", () => {
    persistOpenChat();
    expect(readPersistedInspectorPaneOpen(scope)).toBe(true);
    writePersistedState(inspectorMinimizedEntry, scope, true).unwrap();
    const { result } = renderHook(() => useInspectorTabPersistence(scope));
    expect(result.current).toBe(false);
    expect(loadingFrameReservesPane()).toBe(false);
  });
});

test("a reload on another member page restores the signal view but leaves the Tools tab behind", async () => {
  await import("./workspace-inspector-views");
  const { getInspectorView } = await import("./view-registry");
  assignUserStorage(scope.userId);
  const first = renderHook(() => useInspectorTabPersistence(scope));
  const signalId = "signal-1";
  const id = "inbox-signal:signal-1";
  act(() => {
    const { openView } = useInspectorTabsStore.getState();
    openView({
      type: "inbox-signal",
      id,
      label: "Signal",
      payload: { signalId },
    });
    openView({
      type: "tool-detail",
      id: "tool-detail:skill:review",
      label: "Review",
      ownerRouteId: "/knowledge/tools",
      payload: {
        kind: "skill",
        slug: "review",
        organizationId: scope.organizationId,
        iconHint: { icon: null, iconUrl: null },
      },
    });
  });
  expect(useInspectorTabsStore.getState().tabs).toHaveLength(2);
  first.unmount();
  startNewPageLoadForTest();
  useInspectorTabsStore.setState({ tabs: [], activeId: null });
  renderHook(() => useInspectorTabPersistence(scope));
  const { tabs } = useInspectorTabsStore.getState();
  expect(tabs.map((tab) => tab.id)).toEqual([id]);
  const signal =
    tabs.find((tab) => tab.type === "view") ??
    panic("Expected a restored signal");
  const registration = getInspectorView(signal.viewType);
  expect(registration?.validate(signal.payload)).toBe(true);
  expect(registration?.render).toBeFunction();
});

test("reloading an edited PDF opens the saved field while the mounted tab retains its history", () => {
  const openingField = "00000000-0000-4000-8000-000000000002";
  const savedField = "00000000-0000-4000-8000-000000000003";
  const source = {
    workspaceId: "matter",
    entityId: "entity",
    fieldId: openingField,
    fileName: "fee.pdf",
    propertyId: "property",
    versionId: "first",
  };
  assignUserStorage(scope.userId);
  renderHook(() => useInspectorTabPersistence(scope));
  act(() =>
    useInspectorTabsStore.getState().openFile({
      ...source,
      id: openingField,
      label: "Fee",
      pdfFileId: null,
      mimeType: "application/pdf",
    }),
  );
  try {
    act(() =>
      useInlinePdfTabs.setState({
        [openingField]: {
          source,
          dirty: false,
          editorRef: { current: null },
          receipt: { fieldId: savedField, versionId: "second" },
        },
      }),
    );
    expect(useInspectorTabsStore.getState().activeId).toBe(openingField);
    const saved = readPersistedState(inspectorStateEntry, scope);
    expect(saved).toMatchObject({
      activeId: savedField,
      tabs: [{ id: savedField }],
    });
  } finally {
    releaseInlinePdfTab(openingField);
  }
});
