import { describe, expect, test } from "bun:test";
import { createStore } from "zustand";

import {
  INSPECTOR_FOCUS_INTENT,
  INSPECTOR_PANE_INTENT,
} from "@/components/inspector/inspector-store-types";
import type {
  InspectorTab,
  InspectorTabsStore,
  TaskTab,
} from "@/components/inspector/inspector-store-types";
import {
  closeTabsForDeletedEntities,
  closeTabsForMatters,
  createInspectorTabsSlice,
} from "@/components/inspector/inspector-tabs-slice";
import { toChatThreadId } from "@/lib/chat-thread-ref";

const makeTaskTab = (id: string): TaskTab => ({
  type: "task",
  id,
  creationStatus: "ready",
  label: id,
  isNew: false,
  workspaceId: "workspace-1",
});

const tabs = [
  makeTaskTab("task-1"),
  {
    type: "pdf",
    id: "field-1",
    entityId: "file-1",
    label: "File 1",
    fileName: "file-1.pdf",
    pdfFileId: "pdf-1",
    workspaceId: "workspace-1",
  },
  makeTaskTab("task-2"),
  {
    type: "pdf",
    id: "field-2",
    entityId: "file-2",
    label: "File 2",
    fileName: "file-2.pdf",
    pdfFileId: "pdf-2",
    workspaceId: "workspace-1",
  },
] satisfies InspectorTab[];

const entityIds = tabs.map((tab) =>
  tab.type === "pdf" ? tab.entityId : tab.id,
);

const deletionSubsets: string[][] = [[]];
for (const entityId of entityIds) {
  const existingSubsets = [...deletionSubsets];
  for (const subset of existingSubsets) {
    deletionSubsets.push([...subset, entityId]);
  }
}

const tabEntityId = (tab: InspectorTab): string | null => {
  if (tab.type === "pdf") {
    return tab.entityId;
  }
  if (tab.type === "task") {
    return tab.id;
  }
  return null;
};

describe("closing deleted inspector entities", () => {
  test("preserves tab-state invariants for every deletion subset", () => {
    for (const deleted of deletionSubsets) {
      const state = {
        tabs,
        activeId: "field-1",
        groupAssignments: {},
        reviveSuggestion: tabs.at(-1) ?? null,
      };

      const result = closeTabsForDeletedEntities(state, deleted);
      const remainingIds = new Set(result.tabs.map((tab) => tab.id));

      expect(
        result.tabs.every((tab) => {
          const entityId = tabEntityId(tab);
          return entityId === null || !deleted.includes(entityId);
        }),
      ).toBe(true);
      expect(
        result.activeId === null || remainingIds.has(result.activeId),
      ).toBe(true);
      expect(
        result.reviveSuggestion === null ||
          !deleted.includes(tabEntityId(result.reviveSuggestion) ?? ""),
      ).toBe(true);
      expect(state.tabs).toBe(tabs);
    }
  });

  test("closes every kind of tab of an ended matter and no other", () => {
    const ofMatter = (workspaceId: string): InspectorTab[] => [
      { ...makeTaskTab(`task-${workspaceId}`), workspaceId },
      {
        type: "matter",
        id: `matter:${workspaceId}`,
        label: workspaceId,
        workspaceId,
      },
      {
        type: "chat",
        id: toChatThreadId(`chat-${workspaceId}`),
        label: workspaceId,
        workspaceId,
        contextMatterIds: [],
      },
    ];
    const kept = ofMatter("workspace-2");
    const ended = [...tabs, ...ofMatter("workspace-1")];

    expect(
      closeTabsForMatters(
        {
          tabs: [...ended, ...kept],
          activeId: "field-1",
          groupAssignments: { "field-1": null },
          reviveSuggestion: tabs.at(0) ?? null,
        },
        ["workspace-1"],
      ),
    ).toEqual({
      tabs: kept,
      activeId: kept.at(0)?.id ?? null,
      groupAssignments: {},
      reviveSuggestion: null,
    });
  });
});

const createMinimizedStore = () => {
  const store = createStore<InspectorTabsStore>()((set, get) =>
    createInspectorTabsSlice(set, get),
  );
  store.setState({ minimized: true });
  return store;
};

const chatTabId = toChatThreadId("chat-1");

const detailsTabArgs = {
  type: "case-law-decision-details",
  id: "case-law-decision-details:decision-1",
  label: "Decision 1",
  payload: { decisionId: "decision-1" },
};

describe("opening a tab without taking the pane", () => {
  test("openView with pane keep adds and activates the tab, pane stays collapsed", () => {
    const store = createMinimizedStore();

    store.getState().openView({
      ...detailsTabArgs,
      pane: INSPECTOR_PANE_INTENT.keep,
    });

    const state = store.getState();
    expect(state.minimized).toBe(true);
    expect(state.activeId).toBe(detailsTabArgs.id);
    expect(state.tabs.map((tab) => tab.id)).toEqual([detailsTabArgs.id]);
  });

  test("openView expands the pane by default", () => {
    const store = createMinimizedStore();

    store.getState().openView(detailsTabArgs);

    expect(store.getState().minimized).toBe(false);
  });

  test("openChat with pane keep adds and activates the tab, pane stays collapsed", () => {
    const store = createMinimizedStore();

    store.getState().openChat({
      id: chatTabId,
      label: "Decision chat",
      pane: INSPECTOR_PANE_INTENT.keep,
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });

    const state = store.getState();
    expect(state.minimized).toBe(true);
    expect(state.activeId).toBe(chatTabId);
    expect(state.tabs.map((tab) => tab.id)).toEqual([chatTabId]);
  });

  test("openChat expands the pane by default", () => {
    const store = createMinimizedStore();

    store
      .getState()
      .openChat({ id: chatTabId, focus: INSPECTOR_FOCUS_INTENT.claim });

    expect(store.getState().minimized).toBe(false);
  });
});

const createStoreWithActiveTab = () => {
  const store = createStore<InspectorTabsStore>()((set, get) =>
    createInspectorTabsSlice(set, get),
  );
  store.getState().openChat({
    id: chatTabId,
    label: "The reader's chat",
    focus: INSPECTOR_FOCUS_INTENT.claim,
  });
  return store;
};

const skillBody = {
  content: "Instructions",
  label: "SKILL.md",
  mimeType: "text/markdown",
  origin: "authored" as const,
  resourcePath: "SKILL.md",
  skillId: "agentSkill_1",
  skillName: "review",
  target: "body" as const,
};
const otherChatId = toChatThreadId("chat-2");

describe("opening a tab with a focus intent", () => {
  test("ifIdle adds the tab behind the active one and leaves it in front", () => {
    const store = createStoreWithActiveTab();
    const seq = store.getState().activationSeq;

    store.getState().openSkillResourceTab({
      ...skillBody,
      focus: INSPECTOR_FOCUS_INTENT.ifIdle,
    });
    store.getState().openChat({
      id: otherChatId,
      focus: INSPECTOR_FOCUS_INTENT.ifIdle,
    });

    const state = store.getState();
    expect(state.activeId).toBe(chatTabId);
    expect(state.activationSeq).toBe(seq);
    expect(state.tabs.map((tab) => tab.id)).toEqual([
      chatTabId,
      expect.stringContaining("SKILL.md"),
      otherChatId,
    ]);
  });

  test("ifIdle brings the tab forward when no tab is active", () => {
    const store = createMinimizedStore();

    store.getState().openSkillResourceTab({
      ...skillBody,
      focus: INSPECTOR_FOCUS_INTENT.ifIdle,
    });

    const state = store.getState();
    expect(state.activeId).toEqual(expect.stringContaining("SKILL.md"));
    expect(state.minimized).toBe(false);
  });

  test("ifIdle treats an active id with no tab behind it as idle", () => {
    const store = createMinimizedStore();
    store.setState({ activeId: "closed-elsewhere" });

    store.getState().openChat({
      id: otherChatId,
      focus: INSPECTOR_FOCUS_INTENT.ifIdle,
    });

    expect(store.getState().activeId).toBe(otherChatId);
  });

  test("claim always brings the tab forward", () => {
    const store = createStoreWithActiveTab();

    store.getState().openSkillResourceTab({
      ...skillBody,
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    expect(store.getState().activeId).toEqual(
      expect.stringContaining("SKILL.md"),
    );

    store.getState().openChat({
      id: otherChatId,
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    expect(store.getState().activeId).toBe(otherChatId);
  });
});
