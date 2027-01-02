import { QueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";

import { restoreRealTimers } from "@stll/property-testing/fake-timers";
import { Temporal } from "@stll/time";
import { stellaToast } from "@stll/ui/toast";

import {
  releaseInlinePdfTab,
  useInlinePdfTabs,
} from "@/components/inspector/inline-pdf-tabs";
import {
  holdInspectorRestoreSettle,
  inspectorScopeKey,
  isFileFacet,
  readPersistedInspectorPaneOpen,
  startNewPageLoadForTest,
} from "@/components/inspector/inspector-broadcast";
import { inspectorStateEntry } from "@/components/inspector/inspector-storage-keys";
import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import {
  isWindowLocalTab,
  reconcileSharedInspectorTabs,
} from "@/components/inspector/inspector-tabs-slice";
import {
  buildSkillResourceTabId,
  closeInspectorTabsForEntities,
  getInspectorTabsBroadcastChannelName,
  initializeInspectorTabBroadcast,
  useInspectorTabsStore,
} from "@/components/inspector/inspector-tabs-store";
import {
  hasMarkdownDraft,
  keepMarkdownDraft,
} from "@/components/inspector/markdown-drafts";
import { resolvedRouteIdsStore } from "@/components/inspector/resolved-route-ids";
import { dropDraftsOfMissingTabs } from "@/components/inspector/tab-drafts";
import { registerInspectorView } from "@/components/inspector/view-registry";
import {
  decisionChatKey,
  statuteChatKey,
} from "@/features/chat/legal-document-chat-key";
import {
  ensureLegalDocumentChatThread,
  lookupLegalDocumentChatThread,
  useLegalDocumentChatThreads,
} from "@/features/chat/legal-document-chat-threads";
import { browserStorage } from "@/lib/account/browser-storage";
import { installUserScopedStorage } from "@/lib/account/install-user-scoped-storage";
import {
  releaseUserStorage,
  userStorageKey,
} from "@/lib/account/user-scoped-storage";
import { getAnalytics } from "@/lib/analytics/provider";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { writePersistedState } from "@/lib/persisted-state/registry";

const localArea = () =>
  browserStorage("local") ?? panic("Test requires local browser storage");

let cleanupInspectorBroadcast: (() => void) | null = null;
let restoreTemporalNow: (() => void) | undefined;
let previousWindowDescriptor: PropertyDescriptor | undefined;

class FakeBroadcastChannel {
  static readonly channels = new Map<string, Set<FakeBroadcastChannel>>();
  static postError: Error | null = null;

  readonly name: string;

  private readonly listeners = new Set<
    (event: MessageEvent<unknown>) => void
  >();

  constructor(name: string) {
    this.name = name;
    const peers = FakeBroadcastChannel.channels.get(name) ?? new Set();
    peers.add(this);
    FakeBroadcastChannel.channels.set(name, peers);
  }

  postMessage(message: unknown) {
    if (FakeBroadcastChannel.postError !== null) {
      throw FakeBroadcastChannel.postError;
    }
    this.dispatchToPeers(message);
  }

  emit(message: unknown) {
    this.dispatchToPeers(message);
  }

  addEventListener(
    _type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ) {
    this.listeners.add(listener);
  }

  removeEventListener(
    _type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ) {
    this.listeners.delete(listener);
  }

  private dispatchToPeers(message: unknown) {
    const peers = FakeBroadcastChannel.channels.get(this.name);
    if (!peers) {
      return;
    }

    for (const peer of peers) {
      if (peer === this) {
        continue;
      }
      const event = new MessageEvent("message", {
        data: structuredClone(message),
      });
      for (const listener of peer.listeners) {
        listener(event);
      }
    }
  }

  close() {
    const peers = FakeBroadcastChannel.channels.get(this.name);
    peers?.delete(this);
  }

  static reset() {
    FakeBroadcastChannel.channels.clear();
    FakeBroadcastChannel.postError = null;
  }
}

afterEach(() => {
  // Spies created in a test stay attached if it fails before restoring them.
  mock.restore();
  // Drafts outlive their tabs, and hold the page as unsaved work until dropped.
  dropDraftsOfMissingTabs(new Set());
  cleanupInspectorBroadcast?.();
  cleanupInspectorBroadcast = null;
  // The next test is a fresh page: this one's pending restore settle ends.
  startNewPageLoadForTest();
  restoreTemporalNow?.();
  restoreTemporalNow = undefined;
  FakeBroadcastChannel.reset();
  if (previousWindowDescriptor) {
    Object.defineProperty(globalThis, "window", previousWindowDescriptor);
    previousWindowDescriptor = undefined;
  } else {
    Reflect.deleteProperty(globalThis, "window");
  }
  useInspectorTabsStore.setState({
    tabs: [],
    groups: [],
    groupAssignments: {},
    collapsedGroupIds: [],
    activeId: null,
    activationSeq: 0,
    flashTabId: null,
    flashSeq: 0,
    minimized: false,
    reviveSuggestion: null,
  });
});

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length() {
    return this.values.size;
  }
  clear() {
    this.values.clear();
  }
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  key(index: number) {
    return [...this.values.keys()].at(index) ?? null;
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
}

const installFakeBroadcastChannel = () => {
  previousWindowDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "window",
  );
  const events = new EventTarget();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      BroadcastChannel: FakeBroadcastChannel,
      addEventListener: events.addEventListener.bind(events),
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      localStorage: new MemoryStorage(),
      sessionStorage: new MemoryStorage(),
    },
  });
};

const freezeTemporalNow = (updatedAt: number) => {
  const instant = Temporal.Instant.fromEpochMilliseconds(updatedAt);
  const instantSpy = spyOn(Temporal.Now, "instant").mockReturnValue(instant);
  restoreTemporalNow = () => instantSpy.mockRestore();
};

describe("optimistic task creation", () => {
  test("opens a pending task immediately and resolves it in place", () => {
    useInspectorTabsStore.setState({ minimized: true });

    const pendingTaskId = useInspectorTabsStore
      .getState()
      .openPendingTask({ workspaceId: "workspace-1", label: "New task" });

    expect(useInspectorTabsStore.getState()).toMatchObject({
      activeId: pendingTaskId,
      minimized: false,
      tabs: [
        {
          type: "task",
          id: pendingTaskId,
          creationStatus: "pending",
          isNew: true,
          workspaceId: "workspace-1",
        },
      ],
    });

    useInspectorTabsStore
      .getState()
      .resolvePendingTask({ pendingTaskId, taskId: "task-1" });

    expect(useInspectorTabsStore.getState()).toMatchObject({
      activeId: "task-1",
      tabs: [
        {
          type: "task",
          id: "task-1",
          creationStatus: "ready",
          isNew: true,
          workspaceId: "workspace-1",
        },
      ],
    });
  });

  test("does not reopen a pending task the user closed", () => {
    const pendingTaskId = useInspectorTabsStore
      .getState()
      .openPendingTask({ workspaceId: "workspace-1" });
    useInspectorTabsStore.getState().closeTab(pendingTaskId);

    useInspectorTabsStore
      .getState()
      .resolvePendingTask({ pendingTaskId, taskId: "task-1" });

    expect(useInspectorTabsStore.getState().tabs).toEqual([]);
    expect(useInspectorTabsStore.getState().activeId).toBeNull();
  });
});

describe("openTabs", () => {
  const fileTarget = (suffix: string) =>
    ({
      type: "pdf",
      id: `field-${suffix}`,
      entityId: `entity-${suffix}`,
      label: `Document ${suffix}`,
      fileName: `Document ${suffix}.pdf`,
      mimeType: "application/pdf",
      pdfFileId: `pdf-${suffix}`,
      propertyId: "property-1",
      workspaceId: "workspace-1",
    }) as const;

  test("opens every target in order and focuses the one named, not the last", () => {
    useInspectorTabsStore.setState({ minimized: true });

    useInspectorTabsStore.getState().openTabs({
      targets: [fileTarget("a"), fileTarget("b"), fileTarget("c")],
      activeId: "field-b",
    });

    expect(useInspectorTabsStore.getState()).toMatchObject({
      activeId: "field-b",
      activationSeq: 1,
      minimized: false,
    });
    expect(useInspectorTabsStore.getState().tabs.map((tab) => tab.id)).toEqual([
      "field-a",
      "field-b",
      "field-c",
    ]);
  });

  test("opens a mixed selection of files and tasks", () => {
    useInspectorTabsStore.getState().openTabs({
      targets: [
        fileTarget("a"),
        {
          type: "task",
          id: "task-1",
          creationStatus: "ready",
          label: "Serve notice",
          isNew: false,
          workspaceId: "workspace-1",
        },
      ],
      activeId: "task-1",
    });

    expect(useInspectorTabsStore.getState()).toMatchObject({
      activeId: "task-1",
      tabs: [
        { type: "pdf", id: "field-a" },
        { type: "task", id: "task-1", creationStatus: "ready" },
      ],
    });
  });

  test("reuses an already-open tab and still honours the requested focus", () => {
    useInspectorTabsStore.getState().openFile(fileTarget("a"));

    useInspectorTabsStore.getState().openTabs({
      targets: [fileTarget("a"), fileTarget("b")],
      activeId: "field-a",
    });

    expect(useInspectorTabsStore.getState()).toMatchObject({
      activeId: "field-a",
      activationSeq: 2,
    });
    expect(useInspectorTabsStore.getState().tabs.map((tab) => tab.id)).toEqual([
      "field-a",
      "field-b",
    ]);
  });

  test("rejects a focus target that is not being opened", () => {
    expect(() =>
      useInspectorTabsStore.getState().openTabs({
        targets: [fileTarget("a")],
        activeId: "field-b",
      }),
    ).toThrow("activeId outside its targets");
  });
});

describe("openChat", () => {
  test("creates a workspace-scoped tab when workspaceId is provided", () => {
    const threadId = toChatThreadId("thread-A");
    useInspectorTabsStore.getState().openChat({
      id: threadId,
      workspaceId: "ws-1",
      contextMatterIds: ["ws-1"],
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    const tab = useInspectorTabsStore
      .getState()
      .tabs.find((t) => t.id === threadId);
    expect(tab?.type).toBe("chat");
    if (tab?.type !== "chat") {
      throw new Error("expected chat tab");
    }
    expect(tab.workspaceId).toBe("ws-1");
    expect(tab.contextMatterIds).toEqual(["ws-1"]);
  });

  test("creates a global tab when workspaceId is omitted", () => {
    const threadId = toChatThreadId("thread-B");
    useInspectorTabsStore
      .getState()
      .openChat({ id: threadId, focus: INSPECTOR_FOCUS_INTENT.claim });

    const tab = useInspectorTabsStore
      .getState()
      .tabs.find((t) => t.id === threadId);
    expect(tab?.type).toBe("chat");
    if (tab?.type !== "chat") {
      throw new Error("expected chat tab");
    }
    expect(tab.workspaceId).toBeUndefined();
    expect(tab.contextMatterIds).toEqual([]);
  });

  test("re-opening an existing tab updates workspaceId only when supplied", () => {
    const threadId = toChatThreadId("thread-C");
    useInspectorTabsStore.getState().openChat({
      id: threadId,
      workspaceId: "ws-1",
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    useInspectorTabsStore.getState().openChat({
      id: threadId,
      contextMatterIds: ["ws-2"],
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    const tab = useInspectorTabsStore
      .getState()
      .tabs.find((t) => t.id === threadId);
    if (tab?.type !== "chat") {
      throw new Error("expected chat tab");
    }
    // workspaceId stays — re-opening without it must not silently
    // re-scope the thread; that's a separate move action.
    expect(tab.workspaceId).toBe("ws-1");
    expect(tab.contextMatterIds).toEqual(["ws-2"]);
  });

  test("preserves active skill context on chat tabs", () => {
    const threadId = toChatThreadId("thread-skill");
    useInspectorTabsStore.getState().openChat({
      id: threadId,
      activeSkill: { skillId: "skill-1", skillName: "Review Skill" },
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    useInspectorTabsStore.getState().openChat({
      id: threadId,
      label: "Renamed skill chat",
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    const tab = useInspectorTabsStore
      .getState()
      .tabs.find((t) => t.id === threadId);
    if (tab?.type !== "chat") {
      throw new Error("expected chat tab");
    }

    expect(tab.activeSkill).toEqual({
      skillId: "skill-1",
      skillName: "Review Skill",
    });
    expect(tab.label).toBe("Renamed skill chat");
  });
});

describe("flashTab", () => {
  test("holds the request until the rail entry has flashed", () => {
    const store = useInspectorTabsStore.getState();
    store.flashTab("thread-1");
    store.clearTabFlash("thread-2");
    expect(useInspectorTabsStore.getState().flashTabId).toBe("thread-1");

    store.clearTabFlash("thread-1");
    expect(useInspectorTabsStore.getState().flashTabId).toBeNull();
  });

  test("asking again for the same tab is a fresh request", () => {
    const store = useInspectorTabsStore.getState();
    store.flashTab("thread-1");
    store.clearTabFlash("thread-1");
    store.flashTab("thread-1");
    expect(useInspectorTabsStore.getState()).toMatchObject({
      flashSeq: 2,
      flashTabId: "thread-1",
    });
  });
});

describe("openExternal", () => {
  test("preserves the source connector icon on the external tab", () => {
    useInspectorTabsStore.getState().openExternal({
      connectorSlug: "salvia",
      iconHref: "https://salvia.example/favicon.ico",
      label: "Decision",
      url: "https://example.test/decision",
      workspaceId: "ws-origin",
    });

    useInspectorTabsStore.getState().openExternal({
      label: "Decision",
      url: "https://example.test/decision",
      workspaceId: "ws-origin",
    });

    const tab = useInspectorTabsStore
      .getState()
      .tabs.find(
        (item) => item.id === "external:https://example.test/decision",
      );
    if (tab?.type !== "external") {
      throw new Error("expected external tab");
    }

    expect(tab.connectorSlug).toBe("salvia");
    expect(tab.iconHref).toBe("https://salvia.example/favicon.ico");
  });
});

describe("openSkillResourceTab", () => {
  test("preserves edited content when reopening the same resource source", () => {
    const resource = {
      content: "Bundled content",
      label: "Guidance",
      mimeType: "text/markdown",
      origin: "bundled" as const,
      resourcePath: "knowledge/guidance.md",
      skillId: "agentSkill_1",
      skillName: "review",
    };

    useInspectorTabsStore.getState().openSkillResourceTab({
      ...resource,
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    useInspectorTabsStore
      .getState()
      .updateSkillResourceTabContent(
        buildSkillResourceTabId(resource),
        "Edited content",
      );
    useInspectorTabsStore.getState().openSkillResourceTab({
      ...resource,
      content: "Stale tool output",
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    const tab = useInspectorTabsStore
      .getState()
      .tabs.find((item) => item.id === buildSkillResourceTabId(resource));
    expect(tab).toMatchObject({
      type: "skill-resource",
      content: "Edited content",
    });
  });

  test("refreshes content when reopening a resource from a different source", () => {
    const resource = {
      content: "Bundled content",
      label: "Guidance",
      mimeType: "text/markdown",
      origin: "bundled" as const,
      resourcePath: "knowledge/guidance.md",
      skillId: "agentSkill_0",
      skillName: "review",
    };

    useInspectorTabsStore.getState().openSkillResourceTab({
      ...resource,
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    useInspectorTabsStore.getState().openSkillResourceTab({
      ...resource,
      content: "Installed content",
      origin: "upload",
      skillId: "agentSkill_1",
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    const tab = useInspectorTabsStore
      .getState()
      .tabs.find((item) => item.id === buildSkillResourceTabId(resource));
    expect(tab).toMatchObject({
      type: "skill-resource",
      content: "Installed content",
      origin: "upload",
      skillId: "agentSkill_1",
    });
  });

  test("refreshes content when an installed skill replaces a built-in resource", () => {
    const resource = {
      content: "Built-in content",
      label: "Guidance",
      mimeType: "text/markdown",
      origin: "built-in" as const,
      resourcePath: "knowledge/guidance.md",
      skillId: null,
      skillName: "review",
    };

    useInspectorTabsStore.getState().openSkillResourceTab({
      ...resource,
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    useInspectorTabsStore.getState().openSkillResourceTab({
      ...resource,
      content: "Installed content",
      origin: "upload",
      skillId: "agentSkill_1",
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    const tab = useInspectorTabsStore
      .getState()
      .tabs.find((item) => item.id === buildSkillResourceTabId(resource));
    expect(tab).toMatchObject({
      type: "skill-resource",
      content: "Installed content",
      origin: "upload",
      skillId: "agentSkill_1",
    });
  });

  test("refreshes content when explicitly requested for the same source", () => {
    const resource = {
      content: "Original content",
      label: "Guidance",
      mimeType: "text/markdown",
      origin: "authored" as const,
      resourcePath: "knowledge/guidance.md",
      skillId: "agentSkill_1",
      skillName: "review",
    };

    useInspectorTabsStore.getState().openSkillResourceTab({
      ...resource,
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    useInspectorTabsStore
      .getState()
      .updateSkillResourceTabContent(
        buildSkillResourceTabId(resource),
        "Edited buffer",
      );
    useInspectorTabsStore.getState().openSkillResourceTab({
      ...resource,
      content: "Tool output",
      refreshContent: true,
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    const tab = useInspectorTabsStore
      .getState()
      .tabs.find((item) => item.id === buildSkillResourceTabId(resource));
    expect(tab).toMatchObject({
      type: "skill-resource",
      content: "Tool output",
    });
  });
});

describe("replaceFileFieldId", () => {
  test("re-opening an existing pdf tab refreshes the file label", () => {
    useInspectorTabsStore.getState().openFile({
      id: "field-1",
      entityId: "entity-1",
      label: "Document 4",
      fileName: "Document 4.pdf",
      mimeType: "application/pdf",
      pdfFileId: "pdf-1",
      propertyId: "property-1",
      workspaceId: "workspace-1",
    });

    useInspectorTabsStore.getState().openFile({
      id: "field-1",
      entityId: "entity-1",
      label: "0041_Pleadings_draft.pdf",
      fileName: "0041_Pleadings_draft.pdf",
      mimeType: "application/pdf",
      pdfFileId: "pdf-1",
      propertyId: "property-1",
      workspaceId: "workspace-1",
    });

    const tab = useInspectorTabsStore
      .getState()
      .tabs.find((item) => item.id === "field-1");
    if (tab?.type !== "pdf") {
      throw new Error("expected pdf tab");
    }

    expect(tab.label).toBe("0041_Pleadings_draft.pdf");
  });

  test("openFile with a different fieldId for the same entity keeps a single tab", () => {
    useInspectorTabsStore.getState().openFile({
      id: "field-v1",
      entityId: "entity-1",
      label: "Contract.docx",
      fileName: "Contract.docx",
      mimeType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      pdfFileId: null,
      propertyId: "property-1",
      workspaceId: "workspace-1",
    });

    useInspectorTabsStore.getState().openFile({
      id: "field-v2",
      entityId: "entity-1",
      label: "Contract.docx",
      fileName: "Contract.docx",
      mimeType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      pdfFileId: null,
      propertyId: "property-1",
      workspaceId: "workspace-1",
    });

    const pdfTabs = useInspectorTabsStore
      .getState()
      .tabs.filter((t) => t.type === "pdf");
    expect(pdfTabs).toHaveLength(1);
    expect(pdfTabs[0]?.id).toBe("field-v2");
    expect(useInspectorTabsStore.getState().activeId).toBe("field-v2");
  });

  test("resets the attachments facet when the reused tab stops showing an email", () => {
    useInspectorTabsStore.getState().openFile({
      id: "field-email",
      entityId: "entity-1",
      label: "Message",
      fileName: "message.eml",
      mimeType: "message/rfc822",
      pdfFileId: null,
      propertyId: "property-1",
      workspaceId: "workspace-1",
    });
    useInspectorTabsStore.getState().setFileFacet("field-email", "attachments");

    useInspectorTabsStore.getState().openFile({
      id: "field-pdf",
      entityId: "entity-1",
      label: "Contract",
      fileName: "contract.pdf",
      mimeType: "application/pdf",
      pdfFileId: null,
      propertyId: "property-1",
      workspaceId: "workspace-1",
    });

    const tab = useInspectorTabsStore
      .getState()
      .tabs.find((item) => item.id === "field-pdf");
    expect(tab).toMatchObject({ facet: "preview", type: "pdf" });
  });

  test("reopening an open file applies a requested facet and keeps the reader's otherwise", () => {
    const contract = {
      id: "field-contract",
      entityId: "entity-1",
      label: "Contract",
      fileName: "contract.pdf",
      mimeType: "application/pdf",
      pdfFileId: null,
      propertyId: "property-1",
      workspaceId: "workspace-1",
    };
    const contractTab = () =>
      useInspectorTabsStore
        .getState()
        .tabs.find((item) => item.id === contract.id);
    useInspectorTabsStore.getState().openFile(contract);
    useInspectorTabsStore.getState().setFileFacet(contract.id, "metadata");

    useInspectorTabsStore
      .getState()
      .openFile({ ...contract, facet: "versions" });
    expect(contractTab()).toMatchObject({ facet: "versions", type: "pdf" });

    useInspectorTabsStore.getState().openFile(contract);
    expect(contractTab()).toMatchObject({ facet: "versions", type: "pdf" });

    useInspectorTabsStore
      .getState()
      .openFileForEntity({ ...contract, facet: "preview" });
    expect(contractTab()).toMatchObject({ facet: "preview", type: "pdf" });
  });

  test("openFileForEntity drops a stale tab whose id collides with the new field", () => {
    useInspectorTabsStore.getState().openFile({
      id: "field-shared",
      entityId: "entity-A",
      label: "A.docx",
      fileName: "A.docx",
      mimeType: "application/pdf",
      pdfFileId: null,
      propertyId: "property-A",
      workspaceId: "workspace-1",
    });

    useInspectorTabsStore.getState().openFileForEntity({
      id: "field-shared",
      entityId: "entity-B",
      label: "B.docx",
      fileName: "B.docx",
      mimeType: "application/pdf",
      pdfFileId: null,
      propertyId: "property-B",
      workspaceId: "workspace-1",
    });

    const pdfTabs = useInspectorTabsStore
      .getState()
      .tabs.filter((t) => t.type === "pdf");
    expect(pdfTabs).toHaveLength(1);
    expect(pdfTabs[0]?.entityId).toBe("entity-B");
  });

  test("bumps the pdf tab render id across version replacement", () => {
    useInspectorTabsStore.getState().openFile({
      id: "field-old",
      entityId: "entity-1",
      label: "Contract.docx",
      fileName: "Contract.docx",
      mimeType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      pdfFileId: null,
      propertyId: "property-1",
      workspaceId: "workspace-1",
    });

    const before = useInspectorTabsStore
      .getState()
      .tabs.find((tab) => tab.id === "field-old");
    if (before?.type !== "pdf") {
      throw new Error("expected pdf tab");
    }
    const beforeRenderId = before.renderId;
    useInspectorTabsStore.getState().setFilePropertiesOpen("field-old", true);

    useInspectorTabsStore
      .getState()
      .replaceFileFieldId("field-old", "field-new");

    const after = useInspectorTabsStore
      .getState()
      .tabs.find((tab) => tab.id === "field-new");
    if (after?.type !== "pdf") {
      throw new Error("expected pdf tab");
    }

    expect(after.renderId).not.toBe(beforeRenderId);
    expect(after.filePropertiesOpen).toBe(true);
    expect(useInspectorTabsStore.getState().activeId).toBe("field-new");
  });

  test("refreshes file tab metadata across version replacement", () => {
    useInspectorTabsStore.getState().openFile({
      id: "field-old",
      entityId: "entity-1",
      label: "Contract.docx",
      fileName: "Contract.docx",
      mimeType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      pdfFileId: null,
      propertyId: "property-1",
      workspaceId: "workspace-1",
    });

    useInspectorTabsStore.getState().replaceFileFieldId("field-old", {
      id: "field-new",
      fileName: "Contract revised.docx",
      label: "Contract revised.docx",
      mimeType: "application/pdf",
      pdfFileId: "pdf-1",
      propertyId: "property-2",
    });

    const tab = useInspectorTabsStore
      .getState()
      .tabs.find((item) => item.id === "field-new");
    if (tab?.type !== "pdf") {
      throw new Error("expected pdf tab");
    }

    expect(tab.label).toBe("Contract revised.docx");
    expect(tab.fileName).toBe("Contract revised.docx");
    expect(tab.mimeType).toBe("application/pdf");
    expect(tab.pdfFileId).toBe("pdf-1");
    expect(tab.propertyId).toBe("property-2");
  });

  test("resets attachments when a version replacement stops being an email", () => {
    useInspectorTabsStore.getState().openFile({
      id: "field-old",
      entityId: "entity-1",
      label: "Message",
      fileName: "message.eml",
      mimeType: "message/rfc822",
      pdfFileId: null,
      propertyId: "property-1",
      workspaceId: "workspace-1",
    });
    useInspectorTabsStore.getState().setFileFacet("field-old", "attachments");

    useInspectorTabsStore.getState().replaceFileFieldId("field-old", {
      id: "field-new",
      fileName: "contract.pdf",
      mimeType: "application/pdf",
    });

    expect(
      useInspectorTabsStore
        .getState()
        .tabs.find(({ id }) => id === "field-new"),
    ).toMatchObject({ facet: "preview", type: "pdf" });
  });
});

const openFullscreenFileTab = () => {
  useInspectorTabsStore.getState().openFile({
    id: "field-1",
    entityId: "entity-1",
    label: "Contract.docx",
    fileName: "Contract.docx",
    mimeType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    metadataLane: "expanded",
    pdfFileId: null,
    propertyId: "property-1",
    workspaceId: "workspace-1",
  });
};

describe("revive suggestion", () => {
  test("user close of a fullscreen file tab leaves a suggestion; revive restores the exact tab", () => {
    openFullscreenFileTab();
    const before = useInspectorTabsStore
      .getState()
      .tabs.find((tab) => tab.id === "field-1");
    if (before?.type !== "pdf") {
      throw new Error("expected pdf tab");
    }

    useInspectorTabsStore
      .getState()
      .closeTab("field-1", { suggestRevive: true });
    expect(useInspectorTabsStore.getState().tabs).toHaveLength(0);
    expect(useInspectorTabsStore.getState().reviveSuggestion?.id).toBe(
      "field-1",
    );

    useInspectorTabsStore.getState().reviveSuggestedTab();
    const after = useInspectorTabsStore
      .getState()
      .tabs.find((tab) => tab.id === "field-1");
    // Same renderId = same tab identity; the viewer subtree and any
    // per-tab state reconnect instead of remounting fresh.
    expect(after).toEqual(before);
    expect(useInspectorTabsStore.getState().activeId).toBe("field-1");
    expect(useInspectorTabsStore.getState().reviveSuggestion).toBeNull();
  });

  test("programmatic close (route unmount) leaves no suggestion", () => {
    openFullscreenFileTab();
    useInspectorTabsStore.getState().closeTab("field-1");
    expect(useInspectorTabsStore.getState().reviveSuggestion).toBeNull();
  });

  test("a tab moved to the main view minimizes the pane; a plain close does not", () => {
    openFullscreenFileTab();
    useInspectorTabsStore.getState().setMinimized(false);
    useInspectorTabsStore.getState().closeTab("field-1");
    expect(useInspectorTabsStore.getState().minimized).toBe(false);

    openFullscreenFileTab();
    useInspectorTabsStore.getState().closeTab("field-1", { movedToMain: true });
    expect(useInspectorTabsStore.getState().tabs).toHaveLength(0);
    expect(useInspectorTabsStore.getState().minimized).toBe(true);
  });

  test("closing a side-peek file tab leaves no suggestion", () => {
    useInspectorTabsStore.getState().openFile({
      id: "field-1",
      entityId: "entity-1",
      label: "Contract.docx",
      fileName: "Contract.docx",
      mimeType: "application/pdf",
      pdfFileId: null,
      propertyId: "property-1",
      workspaceId: "workspace-1",
    });
    useInspectorTabsStore
      .getState()
      .closeTab("field-1", { suggestRevive: true });
    expect(useInspectorTabsStore.getState().reviveSuggestion).toBeNull();
  });

  test("document route unmount clears the suggestion via lane demotion", () => {
    openFullscreenFileTab();
    useInspectorTabsStore
      .getState()
      .closeTab("field-1", { suggestRevive: true });
    expect(useInspectorTabsStore.getState().reviveSuggestion).not.toBeNull();

    useInspectorTabsStore.getState().setFileMetadataLane("field-1", "closed");
    expect(useInspectorTabsStore.getState().reviveSuggestion).toBeNull();
  });

  test("reopening another version of the same entity supersedes the suggestion", () => {
    openFullscreenFileTab();
    useInspectorTabsStore
      .getState()
      .closeTab("field-1", { suggestRevive: true });

    useInspectorTabsStore.getState().openFileForEntity({
      id: "field-2",
      entityId: "entity-1",
      label: "Contract.docx",
      fileName: "Contract.docx",
      mimeType: "application/pdf",
      pdfFileId: null,
      propertyId: "property-1",
      workspaceId: "workspace-1",
    });
    expect(useInspectorTabsStore.getState().reviveSuggestion).toBeNull();
  });

  test("closeAll keeps a suggestion for the swept-away bound tab", () => {
    openFullscreenFileTab();
    useInspectorTabsStore.getState().openChat({
      id: toChatThreadId("thread-1"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    useInspectorTabsStore.getState().closeAll();
    expect(useInspectorTabsStore.getState().tabs).toHaveLength(0);
    expect(useInspectorTabsStore.getState().reviveSuggestion?.id).toBe(
      "field-1",
    );
  });

  test("updating a view payload preserves the user's active tab", () => {
    useInspectorTabsStore.getState().openView({
      type: "test-live-view",
      id: "test-live-view:1",
      label: "Draft",
      payload: { source: "First" },
    });
    useInspectorTabsStore.getState().openChat({
      id: toChatThreadId("thread-1"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    const activationSeq = useInspectorTabsStore.getState().activationSeq;

    useInspectorTabsStore.getState().updateView({
      id: "test-live-view:1",
      label: "Updated draft",
      payload: { source: "Second" },
    });

    const state = useInspectorTabsStore.getState();
    expect(state.activeId).toBe("thread-1");
    expect(state.activationSeq).toBe(activationSeq);
    expect(state.tabs.find((tab) => tab.id === "test-live-view:1")).toEqual({
      type: "view",
      viewType: "test-live-view",
      id: "test-live-view:1",
      label: "Updated draft",
      payload: { source: "Second" },
    });
  });

  test("route-owned view tab: user close suggests, owner unmount close clears", () => {
    registerInspectorView<{ templateId: string }>({
      type: "test-bound-view",
      audience: "member",
      railIcon: () => null,
      render: () => null,
      validate: (value): value is { templateId: string } =>
        typeof value === "object" &&
        value !== null &&
        "templateId" in value &&
        typeof value.templateId === "string",
    });
    useInspectorTabsStore.getState().openView({
      type: "test-bound-view",
      id: "test-bound-view:tpl-1",
      label: "NDA template",
      payload: { templateId: "tpl-1" },
      ownerRouteId: "/knowledge/templates",
    });

    useInspectorTabsStore
      .getState()
      .closeTab("test-bound-view:tpl-1", { suggestRevive: true });
    const suggestion = useInspectorTabsStore.getState().reviveSuggestion;
    expect(suggestion?.id).toBe("test-bound-view:tpl-1");
    if (suggestion?.type !== "view") {
      throw new Error("expected view suggestion");
    }
    expect(suggestion.payload).toEqual({ templateId: "tpl-1" });

    // The owner page unmounts (user leaves the studio) and runs its
    // cleanup close for a tab that is already gone — the suggestion
    // must not outlive the main view it points at.
    useInspectorTabsStore.getState().closeTab("test-bound-view:tpl-1");
    expect(useInspectorTabsStore.getState().reviveSuggestion).toBeNull();
  });

  test("route leave removes group assignments for closed tabs", () => {
    registerInspectorView<{ templateId: string }>({
      type: "test-grouped-bound-view",
      audience: "member",
      railIcon: () => null,
      render: () => null,
      validate: (value): value is { templateId: string } =>
        typeof value === "object" &&
        value !== null &&
        "templateId" in value &&
        typeof value.templateId === "string",
    });
    const store = useInspectorTabsStore.getState();
    store.openView({
      type: "test-grouped-bound-view",
      id: "test-grouped-bound-view:tpl-1",
      label: "NDA template",
      payload: { templateId: "tpl-1" },
      ownerRouteId: "/knowledge/templates",
    });
    const groupId = store.createGroup({ name: "Templates", color: "blue" });
    store.setTabGroup("test-grouped-bound-view:tpl-1", groupId);

    store.closeTabsOutsideRoutes(new Set(["__root__"]));

    expect(useInspectorTabsStore.getState().groupAssignments).toEqual({});
  });

  test("a route-owned tab lives exactly as long as its owner route is matched", () => {
    const store = useInspectorTabsStore.getState();
    store.openChat({
      id: toChatThreadId("thread-1"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    store.openView({
      type: "test-owned-view",
      id: "test-owned-view:1",
      label: "Owned",
      payload: {},
      ownerRouteId: "/knowledge/tools",
    });
    const tabIds = () =>
      useInspectorTabsStore.getState().tabs.map(({ id }) => id);

    store.closeTabsOutsideRoutes(
      new Set(["__root__", "/_protected", "/knowledge/tools"]),
    );
    expect(tabIds()).toEqual(["thread-1", "test-owned-view:1"]);

    store.closeTabsOutsideRoutes(new Set(["__root__", "/_protected"]));
    expect(tabIds()).toEqual(["thread-1"]);
    expect(useInspectorTabsStore.getState().activeId).toBe("thread-1");
  });

  test("a page chat stays local during sync and leaves ordinary chats open on departure", () => {
    const store = useInspectorTabsStore.getState();
    const id = toChatThreadId("builder");
    const focus = INSPECTOR_FOCUS_INTENT.claim;
    const ownerRouteId = "/knowledge/tools_/skills/new";
    store.openChat({ id: toChatThreadId("ordinary"), focus });
    const shared = useInspectorTabsStore.getState().tabs;
    store.openChat({ id, focus, ownerRouteId });
    store.markChatStarted(id);
    const current = useInspectorTabsStore.getState();
    expect(current.tabs.filter(isWindowLocalTab).map((tab) => tab.id)).toEqual([
      id,
    ]);
    const merged = reconcileSharedInspectorTabs(current, shared);
    expect(merged.tabs).toEqual(current.tabs);
    expect(merged.activeId).toBe(id);
    store.closeTabsOutsideRoutes(new Set([ownerRouteId]));
    expect(useInspectorTabsStore.getState().tabs).toEqual(current.tabs);
    store.closeTabsOutsideRoutes(new Set(["__root__"]));
    expect(useInspectorTabsStore.getState().tabs).toEqual(shared);
    expect(useInspectorTabsStore.getState().activeId).toBe("ordinary");
  });

  test("a second window can open the same saved chat after the page opens it", () => {
    const store = useInspectorTabsStore.getState();
    const id = toChatThreadId("same-chat");
    const activeSkill = { skillName: "skill-builder" };
    const focus = INSPECTOR_FOCUS_INTENT.claim;
    store.openChat({
      id,
      focus,
      started: true,
      activeSkill,
      ownerRouteId: "/knowledge/tools_/skills/new",
    });
    const page = useInspectorTabsStore.getState();
    store.closeAll();
    store.openChat({ id, focus, started: true });
    const shared = useInspectorTabsStore.getState().tabs;
    useInspectorTabsStore.setState(reconcileSharedInspectorTabs(page, shared));
    const synced = useInspectorTabsStore.getState();
    const expected = shared.map((tab) => ({ ...tab, activeSkill }));
    expect(synced.tabs).toEqual(expected);
    expect(reconcileSharedInspectorTabs(synced, shared).tabs).toEqual(expected);
    expect(synced.activeId).toBe(id);
    store.closeTabsOutsideRoutes(new Set(["__root__"]));
    expect(useInspectorTabsStore.getState().tabs).toEqual(expected);
    expect(
      useInspectorTabsStore.getState().tabs.filter(isWindowLocalTab),
    ).toEqual([]);
  });

  test("a router resolution that leaves the owner route closes its tab", () => {
    const store = useInspectorTabsStore.getState();
    store.openView({
      type: "test-owned-view",
      id: "test-owned-view:router",
      label: "Owned",
      payload: {},
      ownerRouteId: "/knowledge/tools",
    });

    resolvedRouteIdsStore.setState({
      routeIds: new Set(["__root__", "/knowledge/tools"]),
    });
    expect(useInspectorTabsStore.getState().tabs.map(({ id }) => id)).toEqual([
      "test-owned-view:router",
    ]);

    resolvedRouteIdsStore.setState({ routeIds: new Set(["__root__"]) });
    expect(useInspectorTabsStore.getState().tabs).toEqual([]);
  });

  test("rejects assignment to a missing custom group", () => {
    const store = useInspectorTabsStore.getState();
    store.openChat({
      id: toChatThreadId("thread-1"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    expect(() => store.setTabGroup("thread-1", "custom:missing")).toThrow(
      "Cannot assign an Inspector tab to a missing group",
    );
    expect(useInspectorTabsStore.getState().groupAssignments).toEqual({});
  });
});

describe("closeTabsForEntities", () => {
  test("clears the inspector when its only file is deleted", () => {
    useInspectorTabsStore.getState().openFile({
      id: "field-1",
      entityId: "entity-1",
      label: "Contract.pdf",
      fileName: "Contract.pdf",
      mimeType: "application/pdf",
      pdfFileId: null,
      workspaceId: "workspace-1",
    });

    closeInspectorTabsForEntities(["entity-1"]);

    expect(useInspectorTabsStore.getState().tabs).toEqual([]);
    expect(useInspectorTabsStore.getState().activeId).toBeNull();
  });

  test("activates the nearest surviving tab after deleting the active file", () => {
    useInspectorTabsStore.getState().openFile({
      id: "field-before",
      entityId: "entity-before",
      label: "Before.pdf",
      fileName: "Before.pdf",
      mimeType: "application/pdf",
      pdfFileId: null,
      workspaceId: "workspace-1",
    });
    useInspectorTabsStore.getState().openFile({
      id: "field-1",
      entityId: "entity-1",
      label: "Contract.pdf",
      fileName: "Contract.pdf",
      mimeType: "application/pdf",
      pdfFileId: null,
      workspaceId: "workspace-1",
    });
    useInspectorTabsStore.getState().openChat({
      id: toChatThreadId("thread-after"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    useInspectorTabsStore.getState().openChat({
      id: toChatThreadId("thread-last"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    useInspectorTabsStore.getState().setActive("field-1");

    closeInspectorTabsForEntities(["entity-before", "entity-1"]);

    expect(useInspectorTabsStore.getState().tabs.map((tab) => tab.id)).toEqual([
      "thread-after",
      "thread-last",
    ]);
    expect(useInspectorTabsStore.getState().activeId).toBe("thread-after");
  });

  test("reopening a task follows the latest entry point without duplicating its tab", () => {
    const task = { taskId: "entity-2", workspaceId: "workspace-1" };
    const { openTask } = useInspectorTabsStore.getState();
    for (const openedFrom of [undefined, "list", undefined, "list"] as const) {
      openTask(openedFrom === undefined ? task : { ...task, openedFrom });
      const { tabs } = useInspectorTabsStore.getState();
      expect(tabs).toHaveLength(1);
      const tab = tabs.at(0);
      expect(tab?.type).toBe("task");
      expect(tab?.type === "task" && tab.openedFrom).toBe(openedFrom ?? "task");
    }
  });

  test("closes every deleted entity tab and clears a stale revive suggestion", () => {
    openFullscreenFileTab();
    useInspectorTabsStore
      .getState()
      .closeTab("field-1", { suggestRevive: true });
    useInspectorTabsStore.getState().openTask({
      taskId: "entity-2",
      workspaceId: "workspace-1",
    });
    useInspectorTabsStore.getState().openFile({
      id: "field-3",
      entityId: "entity-3",
      label: "Keep.pdf",
      fileName: "Keep.pdf",
      mimeType: "application/pdf",
      pdfFileId: null,
      workspaceId: "workspace-1",
    });

    closeInspectorTabsForEntities(["entity-1", "entity-2"]);

    expect(useInspectorTabsStore.getState().tabs.map((tab) => tab.id)).toEqual([
      "field-3",
    ]);
    expect(useInspectorTabsStore.getState().activeId).toBe("field-3");
    expect(useInspectorTabsStore.getState().reviveSuggestion).toBeNull();
  });

  test("preserves the active tab when another entity is deleted", () => {
    useInspectorTabsStore.getState().openFile({
      id: "field-1",
      entityId: "entity-1",
      label: "Delete.pdf",
      fileName: "Delete.pdf",
      mimeType: "application/pdf",
      pdfFileId: null,
      workspaceId: "workspace-1",
    });
    useInspectorTabsStore.getState().openChat({
      id: toChatThreadId("thread-keep"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    closeInspectorTabsForEntities(["entity-1"]);

    expect(useInspectorTabsStore.getState().activeId).toBe("thread-keep");
  });

  test("preserves the tabs reference when no open tab was deleted", () => {
    useInspectorTabsStore.getState().openChat({
      id: toChatThreadId("thread-keep"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    const tabsBefore = useInspectorTabsStore.getState().tabs;

    closeInspectorTabsForEntities(["entity-missing"]);

    expect(useInspectorTabsStore.getState().tabs).toBe(tabsBefore);
  });
});

describe("Inspector tab broadcast", () => {
  test("preserves the email attachments facet in the broadcast domain", () => {
    expect(isFileFacet("attachments")).toBe(true);
    expect(isFileFacet("unknown")).toBe(false);
  });

  test("opening a shared chat from a page leaves it available in both windows", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    const peer = new FakeBroadcastChannel(
      getInspectorTabsBroadcastChannelName(scope),
    );
    const snapshots: unknown[] = [];
    peer.addEventListener("message", ({ data }) => {
      if (
        typeof data === "object" &&
        data !== null &&
        Reflect.get(data, "type") === "inspector-tabs:sync"
      ) {
        snapshots.push(Reflect.get(data, "tabs"));
      }
    });
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    const store = useInspectorTabsStore.getState();
    const id = toChatThreadId("shared");
    const focus = INSPECTOR_FOCUS_INTENT.claim;
    const ownerRouteId = "/knowledge/tools_/skills/new";
    store.openChat({ id, focus });
    const shared = useInspectorTabsStore.getState().tabs;
    store.openChat({ id, focus, ownerRouteId });
    store.openChat({ id: toChatThreadId("local"), focus, ownerRouteId });
    store.closeTabsOutsideRoutes(new Set(["__root__"]));
    expect(useInspectorTabsStore.getState().tabs).toEqual(shared);
    expect(snapshots.length).toBeGreaterThan(0);
    for (const snapshot of snapshots) {
      expect(snapshot).toEqual(shared);
    }
  });

  test("publishes tab set metadata without sharing local active state", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    const peer = new FakeBroadcastChannel(
      getInspectorTabsBroadcastChannelName(scope),
    );
    const received: unknown[] = [];
    peer.addEventListener("message", (event) => {
      received.push(event.data);
    });

    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);

    useInspectorTabsStore.getState().openFile({
      id: "field-1",
      entityId: "entity-1",
      label: "Contract.docx",
      fileName: "Contract.docx",
      mimeType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      pdfFileId: null,
      propertyId: "property-1",
      workspaceId: "workspace-1",
    });
    useInspectorTabsStore.getState().setFileFacet("field-1", "versions", {
      pulse: true,
    });

    const syncMessage = received.findLast(
      (message) =>
        typeof message === "object" &&
        message !== null &&
        Reflect.get(message, "type") === "inspector-tabs:sync",
    );
    expect(syncMessage).toBeDefined();
    expect(Reflect.get(syncMessage ?? {}, "tabs")).toEqual(
      useInspectorTabsStore.getState().tabs,
    );
    expect(Reflect.get(syncMessage ?? {}, "activeId")).toBeUndefined();
    expect(Reflect.get(syncMessage ?? {}, "minimized")).toBeUndefined();
  });

  test("hydrates tab set from another browser tab and chooses a local active tab", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    const peer = new FakeBroadcastChannel(
      getInspectorTabsBroadcastChannelName(scope),
    );

    peer.addEventListener("message", (event) => {
      const message = event.data;
      if (
        typeof message !== "object" ||
        message === null ||
        Reflect.get(message, "type") !== "inspector-tabs:request"
      ) {
        return;
      }

      peer.emit({
        type: "inspector-tabs:sync",
        senderId: "peer-tab",
        recipientId: Reflect.get(message, "senderId"),
        updatedAt: 1,
        tabs: [
          {
            type: "chat",
            id: toChatThreadId("thread-1"),
            label: "Shared chat",
            workspaceId: "workspace-1",
            contextMatterIds: ["workspace-1"],
          },
        ],
      });
    });

    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);

    expect(useInspectorTabsStore.getState().tabs).toEqual([
      {
        type: "chat",
        id: toChatThreadId("thread-1"),
        label: "Shared chat",
        workspaceId: "workspace-1",
        contextMatterIds: ["workspace-1"],
      },
    ]);
    expect(useInspectorTabsStore.getState().activeId).toBe("thread-1");
  });

  test("preserves and persists local groups when a sync message omits group state", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    const peer = new FakeBroadcastChannel(
      getInspectorTabsBroadcastChannelName(scope),
    );
    const store = useInspectorTabsStore.getState();
    const threadId = toChatThreadId("thread-1");
    store.openChat({
      id: threadId,
      label: "Local chat",
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    const groupId = store.createGroup({ name: "Review", color: "blue" });
    store.setTabGroup(threadId, groupId);
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);

    peer.emit({
      type: "inspector-tabs:sync",
      senderId: "older-peer",
      updatedAt: 1,
      tabs: [
        {
          type: "chat",
          id: threadId,
          label: "Shared chat",
          contextMatterIds: [],
        },
      ],
    });

    expect(useInspectorTabsStore.getState()).toMatchObject({
      groups: [{ id: groupId, type: "custom", name: "Review", color: "blue" }],
      groupAssignments: { [threadId]: groupId },
    });

    cleanupInspectorBroadcast();
    cleanupInspectorBroadcast = null;
    useInspectorTabsStore.setState({
      tabs: [],
      groups: [],
      groupAssignments: {},
      activeId: null,
    });
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);

    expect(useInspectorTabsStore.getState()).toMatchObject({
      groups: [{ id: groupId, type: "custom", name: "Review", color: "blue" }],
      groupAssignments: { [threadId]: groupId },
    });

    peer.emit({
      type: "inspector-tabs:sync",
      senderId: "older-peer",
      updatedAt: 2,
      tabs: [
        {
          type: "chat",
          id: threadId,
          label: "Shared chat",
          contextMatterIds: [],
        },
      ],
      groups: [],
      groupAssignments: {},
    });

    expect(useInspectorTabsStore.getState()).toMatchObject({
      groups: [],
      groupAssignments: {},
    });
  });

  test("reserved pane visibility matches restoration before tabs arrive", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    expect(readPersistedInspectorPaneOpen(scope)).toBe(false);
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    openFullscreenFileTab();
    useInspectorTabsStore.setState({ minimized: false });
    cleanupInspectorBroadcast();
    cleanupInspectorBroadcast = null;
    useInspectorTabsStore.setState({ tabs: [], activeId: null });
    expect(readPersistedInspectorPaneOpen(scope)).toBe(true);
    expect(
      readPersistedInspectorPaneOpen({ ...scope, userId: "other-user" }),
    ).toBe(false);
    expect(
      readPersistedInspectorPaneOpen({ ...scope, organizationId: "other-org" }),
    ).toBe(false);
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    expect(useInspectorTabsStore.getState().tabs.length).toBeGreaterThan(0);
    expect(useInspectorTabsStore.getState().minimized).toBe(false);
    useInspectorTabsStore.setState({ minimized: true });
    expect(readPersistedInspectorPaneOpen(scope)).toBe(false);
  });

  test("a reload restores a full-view file tab in side peek", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    openFullscreenFileTab();

    cleanupInspectorBroadcast();
    cleanupInspectorBroadcast = null;
    useInspectorTabsStore.setState({ tabs: [], activeId: null });
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);

    const restored = useInspectorTabsStore.getState().tabs.at(0);
    expect(restored).toMatchObject({ id: "field-1", type: "pdf" });
    expect(restored).not.toHaveProperty("metadataLane");
  });

  test("a shell handoff keeps a restored inspector open before its settle delay", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    openFullscreenFileTab();
    useInspectorTabsStore.setState({ minimized: false });

    // A fresh document restores the persisted tab.
    cleanupInspectorBroadcast();
    useInspectorTabsStore.setState({ tabs: [], activeId: null });
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    expect(useInspectorTabsStore.getState().minimized).toBe(false);

    // The route switches shells in the same document before restore settles.
    cleanupInspectorBroadcast();
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    expect(useInspectorTabsStore.getState().minimized).toBe(false);
    expect(useInspectorTabsStore.getState().tabs.at(0)).toMatchObject({
      id: "field-1",
    });
  });

  test("opening a file whose PDF has unsaved edits keeps its tab, not an older version's", () => {
    const file = {
      entityId: "entity-1",
      label: "Lease.pdf",
      fileName: "Lease.pdf",
      pdfFileId: null,
      propertyId: "file",
      workspaceId: "workspace-1",
    };
    const edited = {
      ...file,
      type: "pdf",
      id: "edited",
      renderId: "editor",
    } as const;
    useInspectorTabsStore.setState({
      tabs: [{ ...file, type: "pdf", id: "older", renderId: "reader" }, edited],
    });
    useInlinePdfTabs.setState({
      edited: {
        dirty: true,
        source: {
          workspaceId: file.workspaceId,
          entityId: file.entityId,
          fieldId: edited.id,
          fileName: file.fileName,
          propertyId: file.propertyId,
          versionId: "second",
        },
        editorRef: { current: null },
        receipt: null,
      },
    });
    try {
      useInspectorTabsStore.getState().openFileForEntity({
        ...file,
        id: edited.id,
        metadataLane: "expanded",
      });
      const { tabs } = useInspectorTabsStore.getState();
      expect(tabs).toMatchObject([{ id: "edited", renderId: "editor" }]);
      expect(tabs.at(0)).not.toMatchObject({ metadataLane: "expanded" });
    } finally {
      releaseInlinePdfTab(edited.id);
    }
  });

  test("a shell handoff keeps a tab with unsaved text that another window dropped", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    openFullscreenFileTab();
    keepMarkdownDraft("field-1", "Typed");
    cleanupInspectorBroadcast();
    writePersistedState(inspectorStateEntry, scope, {
      activeId: null,
      collapsedGroupIds: [],
      groupAssignments: {},
      groups: [],
      tabs: [],
    }).unwrap();

    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    expect(useInspectorTabsStore.getState().tabs.map((tab) => tab.id)).toEqual([
      "field-1",
    ]);
    expect(hasMarkdownDraft("field-1")).toBe(true);

    // Another organization has its own tabs.
    cleanupInspectorBroadcast();
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast({
      ...scope,
      organizationId: "org-2",
    });
    expect(useInspectorTabsStore.getState().tabs).toEqual([]);
  });

  test("a restore that never settled reopens minimized on the next start", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    const recovered = spyOn(getAnalytics(), "captureInspectorRestoreRecovered");
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    openFullscreenFileTab();
    useInspectorTabsStore.setState({ minimized: false });

    // A load that restores the tab, then never settles (no timer runs).
    cleanupInspectorBroadcast();
    useInspectorTabsStore.setState({ tabs: [], activeId: null });
    startNewPageLoadForTest();
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    expect(useInspectorTabsStore.getState().minimized).toBe(false);
    expect(recovered).not.toHaveBeenCalled();

    // The next start still finds the flag: tabs come back, the pane stays shut.
    cleanupInspectorBroadcast();
    useInspectorTabsStore.setState({
      tabs: [],
      activeId: null,
      minimized: false,
    });
    startNewPageLoadForTest();
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    expect(useInspectorTabsStore.getState().minimized).toBe(true);
    expect(useInspectorTabsStore.getState().tabs.at(0)).toMatchObject({
      id: "field-1",
    });
    expect(recovered).toHaveBeenCalledTimes(1);
    expect(recovered).toHaveBeenCalledWith({ tabCount: 1 });
    recovered.mockRestore();
  });

  test("a restore that settles leaves the next start unchanged", async () => {
    jest.useFakeTimers();
    try {
      installFakeBroadcastChannel();
      const scope = { organizationId: "org-1", userId: "user-1" };
      const recovered = spyOn(
        getAnalytics(),
        "captureInspectorRestoreRecovered",
      );
      cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
      openFullscreenFileTab();
      useInspectorTabsStore.setState({ minimized: false });

      cleanupInspectorBroadcast();
      useInspectorTabsStore.setState({ tabs: [], activeId: null });
      startNewPageLoadForTest();
      cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
      // The page stays responsive past the settle delay.
      jest.advanceTimersByTime(2200);

      cleanupInspectorBroadcast();
      useInspectorTabsStore.setState({
        tabs: [],
        activeId: null,
        minimized: false,
      });
      startNewPageLoadForTest();
      cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
      expect(useInspectorTabsStore.getState().minimized).toBe(false);
      expect(useInspectorTabsStore.getState().tabs).toHaveLength(1);
      expect(recovered).not.toHaveBeenCalled();
      recovered.mockRestore();
    } finally {
      restoreRealTimers();
    }
  });

  test("another start in the same page while its restore settles keeps the pane open", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    const recovered = spyOn(getAnalytics(), "captureInspectorRestoreRecovered");
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    openFullscreenFileTab();
    useInspectorTabsStore.setState({ minimized: false });

    // A load restores the tab and has not settled yet.
    cleanupInspectorBroadcast();
    useInspectorTabsStore.setState({ tabs: [], activeId: null });
    startNewPageLoadForTest();
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    expect(useInspectorTabsStore.getState().minimized).toBe(false);

    // A shell in the same page attaches the store again (a client navigation),
    // inside the settle delay: its own pending restore is not a stalled load.
    cleanupInspectorBroadcast();
    useInspectorTabsStore.setState({ tabs: [], activeId: null });
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    expect(useInspectorTabsStore.getState().minimized).toBe(false);
    expect(useInspectorTabsStore.getState().tabs.at(0)).toMatchObject({
      id: "field-1",
    });
    expect(recovered).not.toHaveBeenCalled();
    recovered.mockRestore();
  });

  test("leaving the page before the settle delay is not a stalled restore", () => {
    installFakeBroadcastChannel();
    const pagehide = new EventTarget();
    const addListener = spyOn(
      globalThis,
      "addEventListener",
    ).mockImplementation(
      (...args: Parameters<typeof globalThis.addEventListener>) => {
        pagehide.addEventListener(...args);
      },
    );
    const scope = { organizationId: "org-1", userId: "user-1" };
    const recovered = spyOn(getAnalytics(), "captureInspectorRestoreRecovered");
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    openFullscreenFileTab();
    useInspectorTabsStore.setState({ minimized: false });

    cleanupInspectorBroadcast();
    useInspectorTabsStore.setState({ tabs: [], activeId: null });
    startNewPageLoadForTest();
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    // A quick reload: the page leaves well inside the settle delay.
    pagehide.dispatchEvent(new Event("pagehide"));

    cleanupInspectorBroadcast();
    useInspectorTabsStore.setState({
      tabs: [],
      activeId: null,
      minimized: false,
    });
    startNewPageLoadForTest();
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    expect(useInspectorTabsStore.getState().minimized).toBe(false);
    expect(recovered).not.toHaveBeenCalled();
    recovered.mockRestore();
    addListener.mockRestore();
  });

  test("a viewer still loading past the settle delay keeps the flag", async () => {
    jest.useFakeTimers();
    try {
      installFakeBroadcastChannel();
      const scope = { organizationId: "org-1", userId: "user-1" };
      const recovered = spyOn(
        getAnalytics(),
        "captureInspectorRestoreRecovered",
      );
      cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
      openFullscreenFileTab();
      useInspectorTabsStore.setState({ minimized: false });

      cleanupInspectorBroadcast();
      useInspectorTabsStore.setState({ tabs: [], activeId: null });
      startNewPageLoadForTest();
      cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
      // The restored viewer mounts and its document is still downloading.
      const release = holdInspectorRestoreSettle();
      jest.advanceTimersByTime(2200);

      // It stalled after the delay: the next start must still recover.
      cleanupInspectorBroadcast();
      useInspectorTabsStore.setState({
        tabs: [],
        activeId: null,
        minimized: false,
      });
      startNewPageLoadForTest();
      cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
      expect(useInspectorTabsStore.getState().minimized).toBe(true);
      expect(recovered).toHaveBeenCalledTimes(1);
      release();
      recovered.mockRestore();
    } finally {
      restoreRealTimers();
    }
  });

  test("a viewer hold an earlier page load never released does not hold the next one", async () => {
    jest.useFakeTimers();
    try {
      installFakeBroadcastChannel();
      const pagehide = new EventTarget();
      const addListener = spyOn(
        globalThis,
        "addEventListener",
      ).mockImplementation(
        (...args: Parameters<typeof globalThis.addEventListener>) => {
          pagehide.addEventListener(...args);
        },
      );
      const scope = { organizationId: "org-1", userId: "user-1" };
      const recovered = spyOn(
        getAnalytics(),
        "captureInspectorRestoreRecovered",
      );
      cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
      openFullscreenFileTab();
      useInspectorTabsStore.setState({ minimized: false });

      // The restored viewer is still downloading when the page reloads.
      cleanupInspectorBroadcast();
      useInspectorTabsStore.setState({ tabs: [], activeId: null });
      startNewPageLoadForTest();
      cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
      const releaseEarlierPage = holdInspectorRestoreSettle();
      pagehide.dispatchEvent(new Event("pagehide"));

      // The next load restores and stays responsive past the settle delay.
      cleanupInspectorBroadcast();
      useInspectorTabsStore.setState({ tabs: [], activeId: null });
      startNewPageLoadForTest();
      cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
      jest.advanceTimersByTime(2200);

      // Its restore settled, so the start after it reopens the pane, and the
      // late release from the first page changes nothing.
      releaseEarlierPage();
      cleanupInspectorBroadcast();
      useInspectorTabsStore.setState({
        tabs: [],
        activeId: null,
        minimized: false,
      });
      startNewPageLoadForTest();
      cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
      expect(useInspectorTabsStore.getState().minimized).toBe(false);
      expect(recovered).not.toHaveBeenCalled();
      recovered.mockRestore();
      addListener.mockRestore();
    } finally {
      restoreRealTimers();
    }
  });

  test("keeps each window's own file tab lane across syncs", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    const peer = new FakeBroadcastChannel(
      getInspectorTabsBroadcastChannelName(scope),
    );
    openFullscreenFileTab();
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    const fileTab = (id: string) => ({
      type: "pdf",
      id,
      entityId: `entity-${id}`,
      label: "Contract.docx",
      fileName: "Contract.docx",
      pdfFileId: null,
      workspaceId: "workspace-1",
    });

    peer.emit({
      type: "inspector-tabs:sync",
      senderId: "peer-tab",
      updatedAt: 1,
      tabs: [
        { ...fileTab("field-1"), metadataLane: "closed" },
        { ...fileTab("field-2"), metadataLane: "expanded" },
      ],
    });

    const { tabs } = useInspectorTabsStore.getState();
    expect(tabs.find(({ id }) => id === "field-1")).toMatchObject({
      metadataLane: "expanded",
    });
    expect(tabs.find(({ id }) => id === "field-2")).not.toHaveProperty(
      "metadataLane",
    );
  });

  test("normalizes task tabs from browser tabs created before creation status existed", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    const peer = new FakeBroadcastChannel(
      getInspectorTabsBroadcastChannelName(scope),
    );
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);

    peer.emit({
      type: "inspector-tabs:sync",
      senderId: "peer-tab",
      updatedAt: 1,
      tabs: [
        {
          type: "task",
          id: "task-1",
          label: "Existing task",
          isNew: false,
          workspaceId: "workspace-1",
        },
      ],
    });

    expect(useInspectorTabsStore.getState().tabs).toEqual([
      {
        type: "task",
        id: "task-1",
        creationStatus: "ready",
        label: "Existing task",
        isNew: false,
        workspaceId: "workspace-1",
      },
    ]);
  });

  test("keeps local active tab when the shared tab set still contains it", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    const peer = new FakeBroadcastChannel(
      getInspectorTabsBroadcastChannelName(scope),
    );

    const localThreadId = toChatThreadId("thread-local");
    useInspectorTabsStore
      .getState()
      .openChat({ id: localThreadId, focus: INSPECTOR_FOCUS_INTENT.claim });
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);

    peer.emit({
      type: "inspector-tabs:sync",
      senderId: "peer-tab",
      updatedAt: 1,
      tabs: [
        {
          type: "chat",
          id: toChatThreadId("thread-remote"),
          label: "Remote chat",
          contextMatterIds: [],
        },
        {
          type: "chat",
          id: localThreadId,
          label: "Local chat renamed elsewhere",
          contextMatterIds: [],
        },
      ],
    });

    expect(useInspectorTabsStore.getState().activeId).toBe(localThreadId);
    expect(useInspectorTabsStore.getState().tabs).toEqual([
      {
        type: "chat",
        id: toChatThreadId("thread-remote"),
        label: "Remote chat",
        contextMatterIds: [],
      },
      {
        type: "chat",
        id: localThreadId,
        label: "Local chat renamed elsewhere",
        contextMatterIds: [],
      },
    ]);
  });

  test("uses sender id as deterministic tie-breaker for same-ms updates", () => {
    freezeTemporalNow(100);
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    const peer = new FakeBroadcastChannel(
      getInspectorTabsBroadcastChannelName(scope),
    );
    const received: unknown[] = [];
    peer.addEventListener("message", (event) => {
      received.push(event.data);
    });

    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);

    const localThreadId = toChatThreadId("thread-local");
    useInspectorTabsStore.getState().openChat({
      id: localThreadId,
      label: "Local chat",
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    const syncMessage = received.findLast(
      (message) =>
        typeof message === "object" &&
        message !== null &&
        Reflect.get(message, "type") === "inspector-tabs:sync",
    );
    const localSenderId = Reflect.get(syncMessage ?? {}, "senderId");
    expect(typeof localSenderId).toBe("string");
    if (typeof localSenderId !== "string") {
      throw new TypeError("expected local sender id");
    }

    const lowerPeerThreadId = toChatThreadId("thread-lower-peer");
    peer.emit({
      type: "inspector-tabs:sync",
      senderId: "00000000-0000-0000-0000-000000000000",
      updatedAt: 100,
      tabs: [
        {
          type: "chat",
          id: lowerPeerThreadId,
          label: "Lower peer chat",
          contextMatterIds: [],
        },
      ],
    });
    expect(useInspectorTabsStore.getState().tabs).toEqual([
      {
        type: "chat",
        id: localThreadId,
        label: "Local chat",
        contextMatterIds: [],
      },
    ]);

    const higherPeerThreadId = toChatThreadId("thread-higher-peer");
    peer.emit({
      type: "inspector-tabs:sync",
      senderId: "zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz",
      updatedAt: 100,
      tabs: [
        {
          type: "chat",
          id: higherPeerThreadId,
          label: "Higher peer chat",
          contextMatterIds: [],
        },
      ],
    });
    expect(useInspectorTabsStore.getState().tabs).toEqual([
      {
        type: "chat",
        id: higherPeerThreadId,
        label: "Higher peer chat",
        contextMatterIds: [],
      },
    ]);
  });

  test("hydrates external tabs from another browser tab", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    const peer = new FakeBroadcastChannel(
      getInspectorTabsBroadcastChannelName(scope),
    );
    const chatThreadId = toChatThreadId("thread-external");

    peer.addEventListener("message", (event) => {
      const message = event.data;
      if (
        typeof message !== "object" ||
        message === null ||
        Reflect.get(message, "type") !== "inspector-tabs:request"
      ) {
        return;
      }

      peer.emit({
        type: "inspector-tabs:sync",
        senderId: "peer-tab",
        recipientId: Reflect.get(message, "senderId"),
        updatedAt: 1,
        tabs: [
          {
            type: "external",
            id: "external:https://example.test/decision",
            chatThreadId,
            label: "External decision",
            url: "https://example.test/decision",
            connectorSlug: "salvia",
            iconHref: "https://example.test/favicon.ico",
            provider: "example",
            snippet: "Holding excerpt",
            sourceToolName: "search_decisions",
            text: "Decision text",
            workspaceId: null,
          },
        ],
      });
    });

    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);

    expect(useInspectorTabsStore.getState().tabs).toEqual([
      {
        type: "external",
        id: "external:https://example.test/decision",
        chatThreadId,
        label: "External decision",
        url: "https://example.test/decision",
        connectorSlug: "salvia",
        iconHref: "https://example.test/favicon.ico",
        provider: "example",
        snippet: "Holding excerpt",
        sourceToolName: "search_decisions",
        text: "Decision text",
        workspaceId: null,
      },
    ]);
    expect(useInspectorTabsStore.getState().activeId).toBe(
      "external:https://example.test/decision",
    );
  });

  test("rejects external tabs with an invalid workspace scope", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    const peer = new FakeBroadcastChannel(
      getInspectorTabsBroadcastChannelName(scope),
    );
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);

    peer.emit({
      type: "inspector-tabs:sync",
      senderId: "peer-tab",
      updatedAt: 1,
      tabs: [
        {
          type: "external",
          id: "external:https://example.test/decision",
          chatThreadId: toChatThreadId("thread-external"),
          label: "External decision",
          url: "https://example.test/decision",
          workspaceId: 42,
        },
      ],
    });

    expect(useInspectorTabsStore.getState().tabs).toEqual([]);
  });

  const skillResourceTab = {
    type: "skill-resource",
    id: "skill-resource:review/SKILL.md",
    label: "SKILL.md",
    skillName: "review",
    skillId: "agentSkill_1",
    origin: "authored",
    target: "body",
    resourcePath: "SKILL.md",
    mimeType: "text/markdown",
    content: "# Review",
  };
  const chatTab = {
    type: "chat",
    id: toChatThreadId("thread-skill"),
    label: "Review",
    contextMatterIds: [],
    activeSkill: { skillId: "agentSkill_1", skillName: "review" },
  };

  const builtInSkillResourceTab = {
    ...skillResourceTab,
    id: "skill-resource:summarize/SKILL.md",
    skillName: "summarize",
    skillId: null,
    origin: "built-in",
  };
  const builtInChatTab = {
    ...chatTab,
    id: toChatThreadId("thread-built-in-skill"),
    activeSkill: { skillName: "summarize" },
  };

  test.each([
    { ...skillResourceTab, skillId: null },
    { ...skillResourceTab, origin: "built-in" },
    { ...skillResourceTab, origin: "unknown" },
  ])(
    "rejects a skill resource whose skill id does not fit its origin",
    (tab) => {
      installFakeBroadcastChannel();
      const scope = { organizationId: "org-1", userId: "user-1" };
      const peer = new FakeBroadcastChannel(
        getInspectorTabsBroadcastChannelName(scope),
      );
      cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);

      peer.emit({
        type: "inspector-tabs:sync",
        senderId: "peer-tab",
        updatedAt: 1,
        tabs: [tab],
      });

      expect(useInspectorTabsStore.getState().tabs).toEqual([]);
    },
  );

  test("accepts skill context from a skill row or a built-in skill", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    const peer = new FakeBroadcastChannel(
      getInspectorTabsBroadcastChannelName(scope),
    );
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);

    peer.emit({
      type: "inspector-tabs:sync",
      senderId: "peer-tab",
      updatedAt: 1,
      tabs: [
        skillResourceTab,
        chatTab,
        builtInSkillResourceTab,
        builtInChatTab,
      ],
    });

    expect(useInspectorTabsStore.getState().tabs).toMatchObject([
      skillResourceTab,
      chatTab,
      builtInSkillResourceTab,
      builtInChatTab,
    ]);
  });

  test("keeps local tab mutations when browser broadcast fails", () => {
    installFakeBroadcastChannel();
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast({
      organizationId: "org-1",
      userId: "user-1",
    });
    FakeBroadcastChannel.postError = new DOMException(
      "The object could not be cloned.",
      "DataCloneError",
    );

    expect(() =>
      useInspectorTabsStore.getState().openChat({
        id: toChatThreadId("thread-local"),
        focus: INSPECTOR_FOCUS_INTENT.claim,
      }),
    ).not.toThrow();
    expect(useInspectorTabsStore.getState().tabs).toHaveLength(1);
  });

  test("restores scoped references without transient or content-bearing data", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-1", userId: "user-1" };
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    useInspectorTabsStore.setState({
      tabs: [
        {
          type: "external",
          id: "external:https://example.test/source",
          chatThreadId: toChatThreadId("external-thread"),
          label: "Source",
          url: "https://example.test/source",
          snippet: "privileged excerpt",
          text: "full privileged body",
          workspaceId: "workspace-1",
        },
        {
          type: "task",
          id: "pending-task:1",
          creationStatus: "pending",
          label: "Pending",
          isNew: true,
          workspaceId: "workspace-1",
        },
        {
          type: "skill-resource",
          id: "skill-resource:test/body.md",
          label: "Skill body",
          skillName: "test",
          skillId: "agentSkill_1",
          origin: "authored",
          target: "body",
          resourcePath: "body.md",
          mimeType: "text/markdown",
          content: "secret instructions",
        },
        {
          type: "view",
          viewType: "case-law-decision",
          id: "case-law-decision:decision-1",
          label: "1 Test 1",
          payload: {
            caseNumber: "1 Test 1",
            country: "CZE",
            court: "Court",
            decisionId: "decision-1",
            route: { country: "cze", court: "court", slug: "decision" },
            extraContent: "must not persist",
          },
        },
        {
          type: "view",
          viewType: "case-law-decision-details",
          id: "case-law-decision-details:decision-1",
          label: "1 Test 1",
          ownerRouteId: "/law/$country/cases/$court/$slug",
          payload: {
            caseNumber: "1 Test 1",
            country: "CZE",
            court: "Court",
            decisionId: "decision-1",
            route: { country: "cze", court: "court", slug: "decision" },
          },
        },
        {
          type: "chat",
          id: toChatThreadId("group-only-chat"),
          label: "Moved chat",
          contextMatterIds: [],
        },
      ],
      groups: [
        { id: "custom:review", type: "custom", name: "Review", color: "blue" },
      ],
      groupAssignments: {
        "external:https://example.test/source": "custom:review",
        "pending-task:1": "custom:review",
        "group-only-chat": "matter:workspace-empty",
      },
      collapsedGroupIds: ["custom:review"],
      activeId: "external:https://example.test/source",
    });

    cleanupInspectorBroadcast();
    cleanupInspectorBroadcast = null;
    useInspectorTabsStore.setState({
      tabs: [],
      groups: [],
      groupAssignments: {},
      collapsedGroupIds: [],
      activeId: null,
    });
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);

    expect(useInspectorTabsStore.getState()).toMatchObject({
      tabs: [
        {
          type: "external",
          id: "external:https://example.test/source",
          label: "Source",
          url: "https://example.test/source",
          workspaceId: "workspace-1",
        },
        {
          type: "view",
          viewType: "case-law-decision",
          id: "case-law-decision:decision-1",
          label: "1 Test 1",
          payload: {
            caseNumber: "1 Test 1",
            country: "CZE",
            court: "Court",
            decisionId: "decision-1",
            route: { country: "cze", court: "court", slug: "decision" },
          },
        },
        {
          type: "chat",
          id: toChatThreadId("group-only-chat"),
          label: "Moved chat",
          contextMatterIds: [],
        },
      ],
      groups: [
        { id: "custom:review", type: "custom", name: "Review", color: "blue" },
      ],
      groupAssignments: {
        "external:https://example.test/source": "custom:review",
        "group-only-chat": "matter:workspace-empty",
      },
      collapsedGroupIds: ["custom:review"],
      activeId: "external:https://example.test/source",
    });
    const restored = useInspectorTabsStore.getState().tabs.at(0);
    expect(restored).not.toHaveProperty("snippet");
    expect(restored).not.toHaveProperty("text");
    expect(
      Reflect.get(useInspectorTabsStore.getState().tabs.at(1) ?? {}, "payload"),
    ).not.toHaveProperty("extraContent");
  });

  test("reports a persistence failure once until storage recovers", () => {
    installFakeBroadcastChannel();
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast({
      organizationId: "org-write-failure",
      userId: "user-1",
    });
    const toastSpy = spyOn(stellaToast, "add").mockReturnValue("toast-1");
    const captureSpy = spyOn(getAnalytics(), "captureError").mockImplementation(
      () => undefined,
    );
    const workingSetItem = localArea().setItem.bind(localArea());
    const failingSetItem = () => {
      throw new DOMException("Storage unavailable", "QuotaExceededError");
    };
    localArea().setItem = failingSetItem;

    useInspectorTabsStore.getState().openChat({
      id: toChatThreadId("thread-1"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    useInspectorTabsStore.getState().openChat({
      id: toChatThreadId("thread-2"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    expect(toastSpy).toHaveBeenCalledTimes(1);
    expect(captureSpy).toHaveBeenCalledTimes(1);

    localArea().setItem = workingSetItem;
    useInspectorTabsStore.getState().openChat({
      id: toChatThreadId("thread-3"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    localArea().setItem = failingSetItem;
    useInspectorTabsStore.getState().openChat({
      id: toChatThreadId("thread-4"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    expect(toastSpy).toHaveBeenCalledTimes(2);
    expect(captureSpy).toHaveBeenCalledTimes(2);
    toastSpy.mockRestore();
    captureSpy.mockRestore();
  });

  test("cleanup followed by a new empty scope cannot carry tabs into that scope", () => {
    installFakeBroadcastChannel();
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast({
      organizationId: "org-old",
      userId: "user-scope-switch",
    });
    useInspectorTabsStore.getState().openChat({
      id: toChatThreadId("old-scope-thread"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    cleanupInspectorBroadcast();
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast({
      organizationId: "org-new",
      userId: "user-scope-switch",
    });

    expect(useInspectorTabsStore.getState().tabs).toEqual([]);
    expect(
      localArea().getItem(
        userStorageKey("stella:inspector-state:v1:org-new:", {
          kind: "user",
          userId: "user-scope-switch",
        }),
      ),
    ).toBeNull();
  });

  test("names the member it is attached to only while their saved state is", () => {
    installFakeBroadcastChannel();
    const attached = () => useInspectorTabsStore.getState().attachedScopeKey;
    const first = { organizationId: "org-1", userId: "user-1" };
    const second = { organizationId: "org-2", userId: "user-1" };
    expect(attached()).toBeNull();

    const releaseFirst = initializeInspectorTabBroadcast(first);
    const releaseFirstAgain = initializeInspectorTabBroadcast(first);
    expect(attached()).toBe(inspectorScopeKey(first));
    releaseFirst();
    expect(attached()).toBe(inspectorScopeKey(first));
    releaseFirstAgain();
    expect(attached()).toBeNull();

    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(second);
    expect(attached()).toBe(inspectorScopeKey(second));
    cleanupInspectorBroadcast();
    cleanupInspectorBroadcast = null;
    expect(attached()).toBeNull();
  });

  test.each([true, false])(
    "a member with no saved tab keeps the tabs on screen and their pane, minimized %p",
    (minimized) => {
      installFakeBroadcastChannel();
      const scope = { organizationId: "org-first", userId: "user-first" };
      const threadId = toChatThreadId("on-screen");
      useInspectorTabsStore.getState().openChat({
        id: threadId,
        focus: INSPECTOR_FOCUS_INTENT.claim,
      });
      useInspectorTabsStore.getState().setMinimized(minimized);

      cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);

      expect(useInspectorTabsStore.getState()).toMatchObject({
        activeId: threadId,
        minimized,
        tabs: [{ id: threadId }],
      });
    },
  );

  test("storage-only scope switching clears old tabs and persists minimized state", () => {
    installFakeBroadcastChannel();
    Reflect.deleteProperty(window, "BroadcastChannel");
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast({
      organizationId: "org-storage-old",
      userId: "user-storage",
    });
    useInspectorTabsStore.getState().openChat({
      id: toChatThreadId("storage-old-thread"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    useInspectorTabsStore.getState().setMinimized(true);

    cleanupInspectorBroadcast();
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast({
      organizationId: "org-storage-new",
      userId: "user-storage",
    });

    expect(useInspectorTabsStore.getState().tabs).toEqual([]);
    expect(useInspectorTabsStore.getState().minimized).toBe(false);
    expect(
      localArea().getItem(
        userStorageKey("stella:inspector-minimized:v1:org-storage-old:", {
          kind: "user",
          userId: "user-storage",
        }),
      ),
    ).toBe(JSON.stringify({ version: 1, value: true }));
  });

  test("does not exchange tabs across organization scopes", () => {
    installFakeBroadcastChannel();
    const peer = new FakeBroadcastChannel(
      getInspectorTabsBroadcastChannelName({
        organizationId: "org-2",
        userId: "user-1",
      }),
    );
    const received: unknown[] = [];
    peer.addEventListener("message", (event) => {
      received.push(event.data);
    });

    cleanupInspectorBroadcast = initializeInspectorTabBroadcast({
      organizationId: "org-1",
      userId: "user-1",
    });
    useInspectorTabsStore.getState().openChat({
      id: toChatThreadId("thread-1"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    expect(received).toEqual([]);
  });
});

describe("a legal document's chat tab and the reader's composer", () => {
  beforeEach(() => {
    useLegalDocumentChatThreads.setState({ threadIdByDocumentKey: {} });
  });

  test("open the same thread every time the document is asked about", () => {
    const store = useInspectorTabsStore.getState();
    store.openChat({
      activeLegalKey: decisionChatKey("decision-1"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    const first = useInspectorTabsStore.getState().tabs.at(0);
    store.openChat({
      activeLegalKey: decisionChatKey("decision-1"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    const tabs = useInspectorTabsStore.getState().tabs;

    expect(tabs).toHaveLength(1);
    expect(tabs.at(0)?.id).toBe(first?.id ?? "");
  });

  test("keep separate threads for separate documents", () => {
    const store = useInspectorTabsStore.getState();
    store.openChat({
      activeLegalKey: decisionChatKey("decision-1"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    store.openChat({
      activeLegalKey: decisionChatKey("decision-2"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    const tabs = useInspectorTabsStore.getState().tabs;

    expect(tabs).toHaveLength(2);
    expect(tabs.at(0)?.id).not.toBe(tabs.at(1)?.id ?? "");
  });

  test("keep a consolidation apart from a decision of the same id", () => {
    const store = useInspectorTabsStore.getState();
    store.openChat({
      activeLegalKey: decisionChatKey("shared-1"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    store.openChat({
      activeLegalKey: statuteChatKey("shared-1"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    expect(useInspectorTabsStore.getState().tabs).toHaveLength(2);
  });

  test("open a consolidation's chat on the thread the statute reader binds", () => {
    const owned = ensureLegalDocumentChatThread({
      documentKey: statuteChatKey("document-1"),
    });
    useInspectorTabsStore.getState().openChat({
      activeLegalKey: statuteChatKey("document-1"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    expect(useInspectorTabsStore.getState().tabs.at(0)?.id).toBe(owned);
  });

  test("follow a thread the caller names, so the reader binds to it too", () => {
    const named = toChatThreadId("thread-named");
    useInspectorTabsStore.getState().openChat({
      activeLegalKey: decisionChatKey("decision-1"),
      id: named,
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    expect(
      lookupLegalDocumentChatThread(decisionChatKey("decision-1")),
    ).toEqual({ status: "thread", threadId: named });
  });

  test("follow the tab when a reserved /new command rotates its thread", () => {
    const store = useInspectorTabsStore.getState();
    store.openChat({
      activeLegalKey: decisionChatKey("decision-1"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    const opened = useInspectorTabsStore.getState().tabs.at(0);
    if (opened?.type !== "chat") {
      throw new Error("expected chat tab");
    }
    const rotated = toChatThreadId("thread-rotated");
    store.resetChatTabId(opened.id, rotated);

    expect(
      lookupLegalDocumentChatThread(decisionChatKey("decision-1")),
    ).toEqual({ status: "thread", threadId: rotated });
  });

  // The tab set is restored after the page has painted, so a reader on the
  // document has already minted an id nothing would otherwise take back.
  test("follow the restored tab rather than an id minted before it arrived", () => {
    installFakeBroadcastChannel();
    const scope = {
      organizationId: "org-restore",
      userId: "user-restore",
    };
    const restored = toChatThreadId("thread-restored");
    localArea().setItem(
      userStorageKey(`stella:inspector-state:v1:${scope.organizationId}:`, {
        kind: "user",
        userId: scope.userId,
      }),
      JSON.stringify({
        version: 1,
        value: {
          activeId: restored,
          collapsedGroupIds: [],
          groupAssignments: {},
          groups: [],
          tabs: [
            {
              activeLegalKey: statuteChatKey("document-1"),
              contextMatterIds: [],
              id: restored,
              label: "Statute chat",
              started: true,
              type: "chat",
            },
          ],
        },
      }),
    );
    const minted = ensureLegalDocumentChatThread({
      documentKey: statuteChatKey("document-1"),
    });

    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);

    expect(minted).not.toBe(restored);
    expect(lookupLegalDocumentChatThread(statuteChatKey("document-1"))).toEqual(
      { status: "thread", threadId: restored },
    );
  });

  // A tab set written before the owner was keyed by document carries the
  // decision on `activeDecisionId`. Without conversion the restored tab is an
  // unbound chat, and the decision's reader opens a second conversation beside
  // the one the tab is still showing.
  test("carry a decision binding written under the old field over to the key", () => {
    installFakeBroadcastChannel();
    const scope = {
      organizationId: "org-legacy",
      userId: "user-legacy",
    };
    const restored = toChatThreadId("thread-legacy");
    localArea().setItem(
      userStorageKey(`stella:inspector-state:v1:${scope.organizationId}:`, {
        kind: "user",
        userId: scope.userId,
      }),
      JSON.stringify({
        version: 1,
        value: {
          activeId: restored,
          collapsedGroupIds: [],
          groupAssignments: {},
          groups: [],
          tabs: [
            {
              activeDecisionId: "decision-1",
              contextMatterIds: [],
              id: restored,
              label: "Decision chat",
              started: true,
              type: "chat",
            },
          ],
        },
      }),
    );

    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);

    const tab = useInspectorTabsStore.getState().tabs.at(0);
    expect(tab?.type === "chat" ? tab.activeLegalKey : undefined).toBe(
      decisionChatKey("decision-1"),
    );
    expect(
      lookupLegalDocumentChatThread(decisionChatKey("decision-1")),
    ).toEqual({ status: "thread", threadId: restored });
  });

  // A document finds its conversation on the server when it opens, so a
  // document's chat that never got a message would only pile up as empty
  // tabs across reloads and windows.
  test("keep a document's chat across reloads only once its conversation started", () => {
    installFakeBroadcastChannel();
    const scope = { organizationId: "org-started", userId: "user-started" };
    cleanupInspectorBroadcast = initializeInspectorTabBroadcast(scope);
    const store = useInspectorTabsStore.getState();
    const used = toChatThreadId("thread-used");
    store.openChat({
      activeLegalKey: decisionChatKey("decision-empty"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    store.openChat({
      activeLegalKey: decisionChatKey("decision-used"),
      id: used,
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    store.markChatStarted(used);
    store.openChat({
      id: toChatThreadId("thread-plain"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    const persisted: unknown = JSON.parse(
      localArea().getItem(
        userStorageKey(`stella:inspector-state:v1:${scope.organizationId}:`, {
          kind: "user",
          userId: scope.userId,
        }),
      ) ?? "null",
    );
    // Exactly these two: the empty document chat is left out.
    expect(persisted).toEqual(
      expect.objectContaining({
        version: 1,
        value: expect.objectContaining({
          tabs: [
            expect.objectContaining({ id: used, started: true }),
            expect.objectContaining({ id: "thread-plain" }),
          ],
        }),
      }),
    );
  });

  test("leave the owner alone when a chat about nothing rotates", () => {
    const store = useInspectorTabsStore.getState();
    store.openChat({
      id: toChatThreadId("thread-plain"),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    store.resetChatTabId(
      toChatThreadId("thread-plain"),
      toChatThreadId("thread-plain-2"),
    );

    expect(
      useLegalDocumentChatThreads.getState().threadIdByDocumentKey,
    ).toEqual({});
  });
});

test("inspector subscriptions restore only their active account scope", () => {
  installFakeBroadcastChannel();
  const client = new QueryClient();
  const areas = () => ({ local: null, session: null });
  const unsubscribe = installUserScopedStorage(client, areas);
  client.setQueryData(["session"], { user: { id: "a" } });
  cleanupInspectorBroadcast = initializeInspectorTabBroadcast({
    organizationId: "org",
    userId: "a",
  });
  useInspectorTabsStore.getState().setMinimized(true);
  const keyA = userStorageKey("stella:inspector-minimized:v1:org:", {
    kind: "user",
    userId: "a",
  });
  expect(localArea().getItem(keyA)).toBe(
    JSON.stringify({ version: 1, value: true }),
  );
  client.setQueryData(["session"], { user: { id: "b" } });
  expect(useInspectorTabsStore.getState().minimized).toBe(false);
  expect(useInspectorTabsStore.getState().tabs).toEqual([]);
  localArea().removeItem(keyA);
  useInspectorTabsStore.getState().setMinimized(true);
  expect(localArea().getItem(keyA)).toBeNull();
  cleanupInspectorBroadcast();
  cleanupInspectorBroadcast = null;
  const keyB = userStorageKey("stella:inspector-minimized:v1:org:", {
    kind: "user",
    userId: "b",
  });
  localArea().setItem(keyB, JSON.stringify({ version: 1, value: true }));
  cleanupInspectorBroadcast = initializeInspectorTabBroadcast({
    organizationId: "org",
    userId: "b",
  });
  expect(useInspectorTabsStore.getState().minimized).toBe(true);
  useInspectorTabsStore.getState().setMinimized(false);
  expect(localArea().getItem(keyB)).toBe(
    JSON.stringify({ version: 1, value: false }),
  );
  expect(localArea().getItem(keyA)).toBeNull();
  cleanupInspectorBroadcast();
  cleanupInspectorBroadcast = null;
  unsubscribe();
  releaseUserStorage(areas());
  client.clear();
});
