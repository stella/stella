import { panic } from "better-result";
import { current, type Draft } from "immer";

import { forgetDocxDocuments } from "@/components/docx/docx-document-cache";
import {
  CASE_DECISION_PLACEMENT,
  CASE_DECISION_VIEW,
  caseDecisionTabId,
  isCaseDecisionViewPayload,
} from "@/components/inspector/case-decision-view";
import {
  getInspectorTabGroupId,
  normalizeInspectorGroupAssignments,
} from "@/components/inspector/inspector-groups.logic";
import {
  INSPECTOR_FOCUS_INTENT,
  INSPECTOR_PANE_INTENT,
} from "@/components/inspector/inspector-store-types";
import type {
  ExternalTabId,
  FileTab,
  InspectorFocusIntent,
  InspectorTab,
  InspectorTabsSet,
  InspectorTabsStore,
  MatterTabId,
  OpenTabsArgs,
  SkillResourceTabId,
  TaskTab,
} from "@/components/inspector/inspector-store-types";
import { mainDecisionReaderStore } from "@/components/inspector/main-decision-reader";
import { getInspectorView } from "@/components/inspector/view-registry";
import type { LegalDocumentChatKey } from "@/features/chat/legal-document-chat-key";
import {
  adoptLegalDocumentChatThread,
  ensureLegalDocumentChatThread,
} from "@/features/chat/legal-document-chat-threads";
import { documentOpenTiming } from "@/lib/analytics/document-open-timing";
import { normalizeOptionalArray } from "@/lib/arrays";
import { createChatThreadId } from "@/lib/chat-thread-ref";
import type { ChatThreadId } from "@/lib/chat-thread-ref";
import { isEmailFile } from "@/lib/consts";
import { createUuid } from "@/lib/uuid";

export const buildSkillResourceTabId = ({
  skillName,
  resourcePath,
}: {
  skillName: string;
  resourcePath: string;
}): SkillResourceTabId => `skill-resource:${skillName}/${resourcePath}`;

export const isGenericInspectorTab = (
  tab: InspectorTab,
): tab is Extract<InspectorTab, { type: "view" }> => tab.type === "view";

// A view tab with an owner route belongs to that page: it closes when the
// route leaves the match set and is never persisted.
const isMainViewBoundTab = (tab: InspectorTab): boolean => {
  if (tab.type === "pdf") {
    return tab.metadataLane === "expanded";
  }
  return tab.type === "view" && tab.ownerRouteId !== undefined;
};

const dropSupersededFileSuggestion = (
  state: Pick<InspectorTabsStore, "reviveSuggestion">,
  tab: Pick<FileTab, "id" | "entityId">,
) => {
  const suggestion = state.reviveSuggestion;
  if (suggestion === null) {
    return;
  }
  if (
    suggestion.id === tab.id ||
    (suggestion.type === "pdf" && suggestion.entityId === tab.entityId)
  ) {
    state.reviveSuggestion = null;
  }
};

const FILE_TAB_RENDER_ID_POLICY = {
  always: "always",
  whenIdChanges: "when-id-changes",
} as const;

type UpsertFileTabOptions = {
  renderIdPolicy: (typeof FILE_TAB_RENDER_ID_POLICY)[keyof typeof FILE_TAB_RENDER_ID_POLICY];
};

const normalizeFileTabFacet = (tab: Draft<FileTab>): void => {
  if (
    tab.facet === "attachments" &&
    !isEmailFile({ fileName: tab.fileName, mimeType: tab.mimeType })
  ) {
    tab.facet = "preview";
  }
};

const activateInspectorTab = (
  state: Draft<InspectorTabsStore>,
  id: string,
): void => {
  const tab = state.tabs.find((candidate) => candidate.id === id);
  if (tab !== undefined) {
    const groupId = getInspectorTabGroupId(state, tab);
    if (groupId !== null) {
      state.collapsedGroupIds = state.collapsedGroupIds.filter(
        (candidate) => candidate !== groupId,
      );
    }
  }
  state.activeId = id;
};

/**
 * Brings an opened tab forward as its opener asked: always for `claim`, and
 * for `ifIdle` only when no open tab is active. Returns whether it did, so
 * the opener shows the pane only for a tab it brought forward.
 */
const focusOpenedTab = (
  state: Draft<InspectorTabsStore>,
  id: string,
  focus: InspectorFocusIntent,
): boolean => {
  const idle =
    state.activeId === null ||
    !state.tabs.some((tab) => tab.id === state.activeId);
  if (focus === INSPECTOR_FOCUS_INTENT.ifIdle && !idle) {
    return false;
  }
  activateInspectorTab(state, id);
  state.activationSeq += 1;
  return true;
};

const removeGroupAssignment = (
  state: Draft<InspectorTabsStore>,
  tabId: string,
): void => {
  state.groupAssignments = Object.fromEntries(
    Object.entries(state.groupAssignments).filter(([id]) => id !== tabId),
  );
};

/** Focus-neutral: the caller owns `activeId`. Returns the id the matching
 *  tab had before this upsert, or null when a tab was inserted, so callers
 *  that follow focus across an id replacement can do so. */
const upsertFileTab = (
  state: Draft<InspectorTabsStore>,
  tab: Omit<FileTab, "type">,
  { renderIdPolicy }: UpsertFileTabOptions,
): string | null => {
  const matchIndex = state.tabs.findIndex(
    (candidate) =>
      candidate.type === "pdf" &&
      (candidate.entityId === tab.entityId || candidate.id === tab.id),
  );
  if (matchIndex === -1) {
    state.tabs.push({ type: "pdf", renderId: createUuid(), ...tab });
    return null;
  }

  const existing = state.tabs[matchIndex];
  if (existing?.type !== "pdf") {
    return null;
  }

  const previousId = existing.id;
  existing.id = tab.id;
  if (
    previousId !== tab.id &&
    Object.hasOwn(state.groupAssignments, previousId)
  ) {
    state.groupAssignments[tab.id] = state.groupAssignments[previousId] ?? null;
    removeGroupAssignment(state, previousId);
  }
  existing.entityId = tab.entityId;
  existing.workspaceId = tab.workspaceId;
  existing.justificationFieldId = tab.justificationFieldId;
  existing.propertyId = tab.propertyId;
  existing.metadataLane = tab.metadataLane;
  // A caller that names a facet asks for it even when the file is already
  // open; one that names none keeps the facet the reader chose.
  if (tab.facet !== undefined) {
    existing.facet = tab.facet;
  }
  if (tab.label) {
    existing.label = tab.label;
  }
  existing.fileName = tab.fileName;
  if (tab.mimeType !== undefined) {
    existing.mimeType = tab.mimeType;
  }
  normalizeFileTabFacet(existing);
  if (previousId !== tab.id || tab.encrypted !== undefined) {
    existing.encrypted = tab.encrypted;
  }
  existing.pdfFileId = tab.pdfFileId;
  if (
    renderIdPolicy === FILE_TAB_RENDER_ID_POLICY.always ||
    previousId !== tab.id
  ) {
    existing.renderId = createUuid();
  }
  state.tabs = state.tabs.filter(
    (candidate, index) =>
      index === matchIndex ||
      !(
        candidate.type === "pdf" &&
        (candidate.entityId === tab.entityId || candidate.id === tab.id)
      ),
  );
  return previousId;
};

/** Mirror of `upsertFileTab` for task tabs: focus-neutral, and keeps an
 *  existing tab's `creationStatus`. */
const upsertTaskTab = (state: Draft<InspectorTabsStore>, tab: TaskTab) => {
  const existing = state.tabs.find((candidate) => candidate.id === tab.id);
  if (!existing) {
    // Copy so the store never aliases (and immer never freezes) the
    // caller's object.
    state.tabs.push({ ...tab });
    return;
  }
  if (existing.type !== "task") {
    return;
  }
  if (tab.label) {
    existing.label = tab.label;
  }
  existing.openedFrom = tab.openedFrom ?? "task";
  if (tab.isNew) {
    existing.isNew = true;
  }
  existing.workspaceId = tab.workspaceId;
};

type ChatTabThreadIdArgs = Pick<
  NonNullable<Parameters<InspectorTabsStore["openChat"]>[0]>,
  "activeLegalKey" | "id"
>;

/**
 * Which thread a chat tab opens on. A legal document has one conversation,
 * owned by `legal-document-chat-threads`: an unnamed chat about a decision or
 * a consolidation continues it, and a named one (a new chat started from the
 * document's own tab, or from a selected passage) becomes it, so the reader's
 * floating composer follows.
 *
 * Resolved before the store update rather than inside it, so the owner is
 * never written from within another store's producer.
 */
const resolveChatTabThreadId = ({
  activeLegalKey,
  id,
}: ChatTabThreadIdArgs): ChatThreadId => {
  if (activeLegalKey === undefined) {
    return id ?? createChatThreadId();
  }
  if (id === undefined) {
    return ensureLegalDocumentChatThread({ documentKey: activeLegalKey });
  }
  adoptLegalDocumentChatThread({ documentKey: activeLegalKey, threadId: id });
  return id;
};

// Bulk open: adds a tab for every target in a single store update, then
// focuses the one the caller names. Opening a selection one tab at a time
// would re-render per tab and leave focus on whichever came last.
// `openFile` and `openTask` are the single-target form of the same call.
const openTabs = (
  set: InspectorTabsSet,
  { targets, activeId }: OpenTabsArgs,
) => {
  if (!targets.some((target) => target.id === activeId)) {
    panic("openTabs was given an activeId outside its targets");
  }
  set((state) => {
    for (const target of targets) {
      switch (target.type) {
        case "pdf":
          upsertFileTab(state, target, {
            renderIdPolicy: FILE_TAB_RENDER_ID_POLICY.whenIdChanges,
          });
          dropSupersededFileSuggestion(state, target);
          break;
        case "task":
          upsertTaskTab(state, target);
          break;
        default:
          target satisfies never;
          panic("Unhandled inspector open target");
      }
    }
    activateInspectorTab(state, activeId);
    state.activationSeq += 1;
    state.minimized = false;
  });
};

type RequestInspectorLeavesOptions = {
  tabs: readonly InspectorTab[];
  proceed: () => void;
};

const requestInspectorLeaves = ({
  tabs,
  proceed,
}: RequestInspectorLeavesOptions) => {
  const [tab, ...remaining] = tabs;
  if (tab === undefined) {
    proceed();
    return;
  }
  const next = () => requestInspectorLeaves({ tabs: remaining, proceed });
  const registration =
    tab.type === "view" ? getInspectorView(tab.viewType) : undefined;
  if (tab.type === "view" && registration?.beforeLeave) {
    registration.beforeLeave({
      tabId: tab.id,
      payload: tab.payload,
      nextPayload: null,
      proceed: next,
    });
    return;
  }
  next();
};

export const createInspectorTabsSlice = (
  set: InspectorTabsSet,
  get: () => InspectorTabsStore,
): InspectorTabsStore => ({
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

  createGroup: ({ name, color }) => {
    const id = `custom:${createUuid()}`;
    set((state) => {
      state.groups.push({ id, type: "custom", name, color });
    });
    return id;
  },

  updateGroup: ({ id, name, color }) =>
    set((state) => {
      const group = state.groups.find(
        (candidate) => candidate.id === id && candidate.type === "custom",
      );
      if (group?.type === "custom") {
        group.name = name;
        group.color = color;
      }
    }),

  removeGroup: (id) =>
    set((state) => {
      if (
        !state.groups.some(
          (group) => group.id === id && group.type === "custom",
        )
      ) {
        return;
      }
      state.groups = state.groups.filter((group) => group.id !== id);
      state.collapsedGroupIds = state.collapsedGroupIds.filter(
        (groupId) => groupId !== id,
      );
      for (const [tabId, groupId] of Object.entries(state.groupAssignments)) {
        if (groupId === id) {
          state.groupAssignments[tabId] = null;
        }
      }
    }),

  setTabGroup: (tabId, groupId) =>
    set((state) => {
      if (!state.tabs.some((tab) => tab.id === tabId)) {
        return;
      }
      if (
        groupId !== null &&
        !(groupId.startsWith("matter:") && groupId.length > "matter:".length) &&
        !state.groups.some((group) => group.id === groupId)
      ) {
        panic("Cannot assign an Inspector tab to a missing group");
      }
      state.groupAssignments[tabId] = groupId;
      if (state.activeId === tabId && groupId !== null) {
        state.collapsedGroupIds = state.collapsedGroupIds.filter(
          (candidate) => candidate !== groupId,
        );
      }
    }),

  toggleGroupCollapsed: (id) =>
    set((state) => {
      const index = state.collapsedGroupIds.indexOf(id);
      if (index === -1) {
        state.collapsedGroupIds.push(id);
      } else {
        state.collapsedGroupIds.splice(index, 1);
      }
    }),

  expandGroup: (id) =>
    set((state) => {
      state.collapsedGroupIds = state.collapsedGroupIds.filter(
        (groupId) => groupId !== id,
      );
    }),

  openFile: (tab) => {
    // Only a new tab mounts a new editor; activating an existing one may
    // reuse a mounted viewer whose layout never reports again.
    if (!get().tabs.some((existing) => existing.id === tab.id)) {
      documentOpenTiming.requested(tab.id, "inspector");
    }
    openTabs(set, {
      targets: [{ type: "pdf", ...tab }],
      activeId: tab.id,
    });
  },

  openFileForEntity: (tab) =>
    set((state) => {
      const previousId = upsertFileTab(state, tab, {
        renderIdPolicy: FILE_TAB_RENDER_ID_POLICY.always,
      });
      // Focus follows only a fresh tab or the tab that was already focused;
      // an entity-driven refresh must not steal focus from another tab.
      if (previousId === null || state.activeId === previousId) {
        activateInspectorTab(state, tab.id);
      }
      state.activationSeq += 1;
      state.minimized = false;
      dropSupersededFileSuggestion(state, tab);
    }),

  openTask: ({
    taskId,
    workspaceId,
    label = "",
    isNew = false,
    openedFrom = "task",
  }) =>
    openTabs(set, {
      targets: [
        {
          type: "task",
          id: taskId,
          creationStatus: "ready",
          label,
          isNew,
          openedFrom,
          workspaceId,
        },
      ],
      activeId: taskId,
    }),

  openTabs: (args) => openTabs(set, args),

  openPendingTask: ({ workspaceId, label = "" }) => {
    const pendingTaskId = `pending-task:${createUuid()}`;
    set((state) => {
      state.tabs.push({
        type: "task",
        id: pendingTaskId,
        creationStatus: "pending",
        label,
        isNew: true,
        workspaceId,
      });
      activateInspectorTab(state, pendingTaskId);
      state.activationSeq += 1;
      state.minimized = false;
    });
    return pendingTaskId;
  },

  resolvePendingTask: ({ pendingTaskId, taskId }) =>
    set((state) => {
      const pendingTab = state.tabs.find(
        (tab) => tab.type === "task" && tab.id === pendingTaskId,
      );
      if (
        pendingTab?.type !== "task" ||
        pendingTab.creationStatus !== "pending"
      ) {
        return;
      }

      state.tabs = state.tabs.filter(
        (tab) => tab.id === pendingTaskId || tab.id !== taskId,
      );
      pendingTab.id = taskId;
      if (Object.hasOwn(state.groupAssignments, pendingTaskId)) {
        state.groupAssignments[taskId] =
          state.groupAssignments[pendingTaskId] ?? null;
        removeGroupAssignment(state, pendingTaskId);
      }
      pendingTab.creationStatus = "ready";
      if (state.activeId === pendingTaskId) {
        state.activeId = taskId;
      }
    }),

  openExternal: ({
    connectorSlug,
    iconHref,
    label,
    provider,
    snippet,
    sourceToolName,
    text,
    url,
    workspaceId,
  }) =>
    set((state) => {
      const id: ExternalTabId = `external:${url}`;
      const fallbackLabel = URL.canParse(url) ? new URL(url).hostname : url;
      const existing = state.tabs.find((tab) => tab.id === id);
      if (!existing) {
        state.tabs.push({
          type: "external",
          id,
          chatThreadId: createChatThreadId(),
          label: label ?? fallbackLabel,
          connectorSlug,
          iconHref,
          provider,
          snippet,
          sourceToolName,
          text,
          url,
          workspaceId,
        });
      } else if (existing.type === "external") {
        existing.label = label ?? existing.label;
        existing.connectorSlug = connectorSlug ?? existing.connectorSlug;
        existing.iconHref = iconHref ?? existing.iconHref;
        existing.provider = provider ?? existing.provider;
        existing.snippet = snippet ?? existing.snippet;
        existing.sourceToolName = sourceToolName ?? existing.sourceToolName;
        existing.text = text ?? existing.text;
        existing.workspaceId = workspaceId;
      }
      activateInspectorTab(state, id);
      state.activationSeq += 1;
      state.minimized = false;
    }),

  openMatter: ({ workspaceId, label, color }) =>
    set((state) => {
      const id: MatterTabId = `matter:${workspaceId}`;
      const existing = state.tabs.find((tab) => tab.id === id);
      if (!existing) {
        state.tabs.push({ type: "matter", id, label, workspaceId, color });
      } else if (existing.type === "matter") {
        existing.label = label;
        existing.workspaceId = workspaceId;
        existing.color = color;
      }
      activateInspectorTab(state, id);
      state.activationSeq += 1;
      state.minimized = false;
    }),

  openSkillResourceTab: ({
    skillName,
    resourcePath,
    label,
    mimeType,
    content,
    refreshContent = false,
    target = "resource",
    focus,
    ...source
  }) =>
    set((state) => {
      const id = buildSkillResourceTabId({ skillName, resourcePath });
      const index = state.tabs.findIndex((tab) => tab.id === id);
      const existing = state.tabs.at(index);
      const fields = {
        type: "skill-resource",
        id,
        label,
        skillName,
        target,
        resourcePath,
        mimeType,
      } as const;
      if (index === -1) {
        state.tabs.push({ ...fields, ...source, content });
      } else if (existing?.type === "skill-resource") {
        const sourceChanged =
          existing.skillId !== source.skillId ||
          existing.origin !== source.origin;
        state.tabs[index] = {
          ...fields,
          ...source,
          updatedAt:
            sourceChanged || refreshContent
              ? source.updatedAt
              : existing.updatedAt,
          editorGeneration: sourceChanged
            ? undefined
            : existing.editorGeneration,
          content: sourceChanged || refreshContent ? content : existing.content,
        };
      }
      if (focusOpenedTab(state, id, focus)) {
        state.minimized = false;
      }
    }),

  updateSkillResourceTabContent: (tabId, content, updatedAt, replacement) =>
    set((state) => {
      const tab = state.tabs.find((candidate) => candidate.id === tabId);
      if (tab?.type === "skill-resource") {
        if (replacement) {
          if (tab.skillId !== replacement.skillId) {
            return;
          }
          tab.editorGeneration = (tab.editorGeneration ?? 0) + 1;
        }
        tab.content = content;
        tab.updatedAt = updatedAt;
      }
    }),

  openChat: (args) => {
    const id = resolveChatTabThreadId(args);
    const { pane = INSPECTOR_PANE_INTENT.expand } = args;
    set((state) => {
      const existing = state.tabs.find((tab) => tab.id === id);
      if (!existing) {
        state.tabs.push({
          type: "chat",
          id,
          label: args.label ?? "New chat",
          workspaceId: args.workspaceId,
          contextMatterIds: normalizeOptionalArray(args.contextMatterIds),
          activeLegalKey: args.activeLegalKey,
          activeSkill: args.activeSkill,
          started: args.started,
        });
      } else if (existing.type === "chat") {
        if (args.started !== undefined) {
          existing.started = args.started;
        }
        if (args.label !== undefined) {
          existing.label = args.label;
        }
        if (args.workspaceId !== undefined) {
          existing.workspaceId = args.workspaceId;
        }
        if (args.contextMatterIds !== undefined) {
          existing.contextMatterIds = args.contextMatterIds;
        }
        if (args.activeLegalKey !== undefined) {
          existing.activeLegalKey = args.activeLegalKey;
        }
        if (args.activeSkill !== undefined) {
          existing.activeSkill = args.activeSkill;
        }
      }
      if (
        focusOpenedTab(state, id, args.focus) &&
        pane === INSPECTOR_PANE_INTENT.expand
      ) {
        state.minimized = false;
      }
    });
  },

  markChatStarted: (tabId) =>
    set((state) => {
      const tab = state.tabs.find((candidate) => candidate.id === tabId);
      if (tab?.type === "chat" && tab.started !== true) {
        tab.started = true;
      }
    }),

  setChatContext: (tabId, matterIds) =>
    set((state) => {
      const tab = state.tabs.find((candidate) => candidate.id === tabId);
      if (tab?.type === "chat") {
        tab.contextMatterIds = matterIds;
      }
    }),

  resetChatTabId: (oldId, newId) => {
    let rotatedLegalKey: LegalDocumentChatKey | undefined;
    set((state) => {
      const tab = state.tabs.find((candidate) => candidate.id === oldId);
      if (tab?.type === "chat") {
        rotatedLegalKey = tab.activeLegalKey;
        tab.id = newId;
        // Another conversation: whether it has begun is for it to say.
        tab.started = undefined;
        if (Object.hasOwn(state.groupAssignments, oldId)) {
          state.groupAssignments[newId] = state.groupAssignments[oldId] ?? null;
          removeGroupAssignment(state, oldId);
        }
      }
      if (state.activeId === oldId) {
        state.activeId = newId;
      }
    });
    // This is the one action that moves a chat tab's thread, so it is the one
    // place the document's owner can learn about it. Told after the tab store
    // has settled, never from inside its producer.
    if (rotatedLegalKey !== undefined) {
      adoptLegalDocumentChatThread({
        documentKey: rotatedLegalKey,
        threadId: newId,
      });
    }
  },

  openView: ({
    type,
    id: requestedId,
    label,
    payload,
    ownerRouteId,
    decisionPlacement = CASE_DECISION_PLACEMENT.mainIfOpen,
    pane = INSPECTOR_PANE_INTENT.expand,
  }) => {
    const decision =
      type === CASE_DECISION_VIEW && isCaseDecisionViewPayload(payload)
        ? payload
        : null;
    const reader = mainDecisionReaderStore.getState().reader;
    if (
      decisionPlacement === CASE_DECISION_PLACEMENT.mainIfOpen &&
      decision !== null &&
      reader?.decisionId === decision.decisionId
    ) {
      reader.openPassage(decision);
      return;
    }
    const id =
      decision === null ? requestedId : caseDecisionTabId(decision.decisionId);
    const proceed = () => {
      if (get().tabs.find((tab) => tab.id === id) !== existing) {
        return;
      }
      set((state) => {
        const existing = state.tabs.find((tab) => tab.id === id);
        if (!existing) {
          state.tabs.push({
            type: "view",
            viewType: type,
            id,
            label,
            payload,
            ownerRouteId,
          });
        } else if (isGenericInspectorTab(existing)) {
          existing.viewType = type;
          existing.label = label;
          existing.payload = payload;
          existing.ownerRouteId = ownerRouteId;
        }
        activateInspectorTab(state, id);
        state.activationSeq += 1;
        if (pane === INSPECTOR_PANE_INTENT.expand) {
          state.minimized = false;
        }
        if (state.reviveSuggestion?.id === id) {
          state.reviveSuggestion = null;
        }
      });
    };
    const existing = get().tabs.find((tab) => tab.id === id);
    const guard =
      existing?.type === "view"
        ? getInspectorView(existing.viewType)?.beforeLeave
        : undefined;
    if (existing?.type === "view" && guard) {
      guard({
        tabId: id,
        payload: existing.payload,
        nextPayload: payload,
        proceed,
      });
      return;
    }
    proceed();
  },

  updateView: ({ id, label, payload }) => {
    const proceed = () => {
      if (get().tabs.find((tab) => tab.id === id) !== existing) {
        return;
      }
      set((state) => {
        const existing = state.tabs.find((tab) => tab.id === id);
        if (!existing || !isGenericInspectorTab(existing)) {
          return;
        }
        existing.label = label;
        existing.payload = payload;
      });
    };
    const existing = get().tabs.find((tab) => tab.id === id);
    const guard =
      existing?.type === "view"
        ? getInspectorView(existing.viewType)?.beforeLeave
        : undefined;
    if (existing?.type === "view" && guard) {
      guard({
        tabId: id,
        payload: existing.payload,
        nextPayload: payload,
        proceed,
      });
      return;
    }
    proceed();
  },

  flashTab: (tabId) =>
    set((state) => {
      state.flashTabId = tabId;
      state.flashSeq += 1;
    }),

  clearTabFlash: (tabId) =>
    set((state) => {
      if (state.flashTabId === tabId) {
        state.flashTabId = null;
      }
    }),

  closeTabsOutsideRoutes: (routeIds) =>
    set((state) => {
      const removed = new Set<string>();
      state.tabs = state.tabs.filter((tab) => {
        if (
          !isGenericInspectorTab(tab) ||
          tab.ownerRouteId === undefined ||
          routeIds.has(tab.ownerRouteId)
        ) {
          return true;
        }
        removed.add(tab.id);
        return false;
      });
      if (removed.size === 0) {
        return;
      }
      if (state.activeId !== null && removed.has(state.activeId)) {
        state.activeId = state.tabs.at(0)?.id ?? null;
      }
      for (const tabId of removed) {
        removeGroupAssignment(state, tabId);
      }
    }),

  closeTab: (id, options) => {
    const existing = get().tabs.find((tab) => tab.id === id);
    const registration =
      existing?.type === "view"
        ? getInspectorView(existing.viewType)
        : undefined;
    const proceed = () => {
      if (get().tabs.find((tab) => tab.id === id) !== existing) {
        return;
      }
      registration?.onClose?.(id);
      set((state) => {
        const index = state.tabs.findIndex((tab) => tab.id === id);
        if (index === -1) {
          if (state.reviveSuggestion?.id === id) {
            state.reviveSuggestion = null;
          }
          return;
        }
        const closing = state.tabs[index];
        if (
          closing !== undefined &&
          options?.suggestRevive === true &&
          isMainViewBoundTab(closing)
        ) {
          state.reviveSuggestion = current(closing);
        } else if (state.reviveSuggestion?.id === id) {
          state.reviveSuggestion = null;
        }
        state.tabs.splice(index, 1);
        removeGroupAssignment(state, id);
        if (options?.movedToMain === true) {
          state.minimized = true;
        }
        if (state.activeId === id) {
          const next = state.tabs[Math.min(index, state.tabs.length - 1)];
          if (next === undefined) {
            state.activeId = null;
          } else {
            activateInspectorTab(state, next.id);
          }
        }
      });
    };
    if (existing?.type === "view" && registration?.beforeLeave) {
      registration.beforeLeave({
        tabId: id,
        payload: existing.payload,
        nextPayload: null,
        proceed,
      });
      return;
    }
    proceed();
  },

  closeOthers: (id) => {
    const closingTabs = get().tabs.filter((tab) => tab.id !== id);
    requestInspectorLeaves({
      tabs: closingTabs,
      proceed: () => {
        if (!get().tabs.some((tab) => tab.id === id)) {
          return;
        }
        const currentClosingTabs = get().tabs.filter((tab) => tab.id !== id);
        if (
          currentClosingTabs.length !== closingTabs.length ||
          currentClosingTabs.some((tab, index) => tab !== closingTabs[index])
        ) {
          get().closeOthers(id);
          return;
        }
        for (const tab of closingTabs) {
          if (tab.type === "view") {
            getInspectorView(tab.viewType)?.onClose?.(tab.id);
          }
        }
        set((state) => {
          const target = state.tabs.find((tab) => tab.id === id);
          if (!target) {
            return;
          }
          const closingBound = state.tabs.find(
            (tab) => tab.id !== id && isMainViewBoundTab(tab),
          );
          if (closingBound !== undefined) {
            state.reviveSuggestion = current(closingBound);
          }
          state.tabs = [target];
          state.groupAssignments = Object.hasOwn(state.groupAssignments, id)
            ? { [id]: state.groupAssignments[id] ?? null }
            : {};
          activateInspectorTab(state, id);
        });
      },
    });
  },

  reviveSuggestedTab: () =>
    set((state) => {
      const suggestion = state.reviveSuggestion;
      if (suggestion === null) {
        return;
      }
      state.reviveSuggestion = null;
      if (!state.tabs.some((tab) => tab.id === suggestion.id)) {
        state.tabs.push(suggestion);
      }
      activateInspectorTab(state, suggestion.id);
      state.activationSeq += 1;
      state.minimized = false;
    }),

  clearReviveSuggestion: () =>
    set((state) => {
      state.reviveSuggestion = null;
    }),

  setActive: (id) =>
    set((state) => {
      if (!state.tabs.some((candidate) => candidate.id === id)) {
        return;
      }
      activateInspectorTab(state, id);
      state.activationSeq += 1;
    }),

  closeAll: () => {
    const closingTabs = get().tabs.slice();
    requestInspectorLeaves({
      tabs: closingTabs,
      proceed: () => {
        const currentClosingTabs = get().tabs;
        if (
          currentClosingTabs.length !== closingTabs.length ||
          currentClosingTabs.some((tab, index) => tab !== closingTabs[index])
        ) {
          get().closeAll();
          return;
        }
        for (const tab of closingTabs) {
          if (tab.type === "view") {
            getInspectorView(tab.viewType)?.onClose?.(tab.id);
          }
        }
        set((state) => {
          const closingBound = state.tabs.find(isMainViewBoundTab);
          if (closingBound !== undefined) {
            state.reviveSuggestion = current(closingBound);
          }
          state.tabs = [];
          state.groupAssignments = {};
          state.activeId = null;
        });
      },
    });
  },

  clearTaskNewFlag: (taskId) =>
    set((state) => {
      const tab = state.tabs.find((candidate) => candidate.id === taskId);
      if (tab?.type === "task") {
        tab.isNew = false;
      }
    }),

  replaceFileFieldId: (oldFieldId, replacement) =>
    set((state) => {
      const tab = state.tabs.find(
        (candidate) => candidate.type === "pdf" && candidate.id === oldFieldId,
      );
      if (tab?.type !== "pdf") {
        return;
      }
      const next =
        typeof replacement === "string" ? { id: replacement } : replacement;
      state.tabs = state.tabs.filter(
        (candidate) => candidate.id === oldFieldId || candidate.id !== next.id,
      );
      const idChanged = tab.id !== next.id;
      tab.id = next.id;
      if (idChanged && Object.hasOwn(state.groupAssignments, oldFieldId)) {
        state.groupAssignments[next.id] =
          state.groupAssignments[oldFieldId] ?? null;
        removeGroupAssignment(state, oldFieldId);
      }
      if (idChanged) {
        tab.renderId = createUuid();
        // A new version supersedes the document behind both ids: the old field
        // will never be read again, and the new one must not be served the
        // bytes a previous tab left under that id.
        forgetDocxDocuments([
          { fileFieldId: oldFieldId, workspaceId: tab.workspaceId },
          { fileFieldId: next.id, workspaceId: tab.workspaceId },
        ]);
      }
      if (tab.justificationFieldId === oldFieldId) {
        tab.justificationFieldId = next.id;
      }
      if (next.label) {
        tab.label = next.label;
      }
      if (next.fileName) {
        tab.fileName = next.fileName;
      }
      if (next.mimeType !== undefined) {
        tab.mimeType = next.mimeType;
      }
      if (idChanged || next.encrypted !== undefined) {
        tab.encrypted = next.encrypted;
      }
      if (next.pdfFileId !== undefined) {
        tab.pdfFileId = next.pdfFileId;
      }
      if (next.propertyId !== undefined) {
        tab.propertyId = next.propertyId;
      }
      normalizeFileTabFacet(tab);
      if (state.activeId === oldFieldId) {
        state.activeId = next.id;
      }
    }),

  setFileMetadataLane: (tabId, metadataLane) =>
    set((state) => {
      const tab = state.tabs.find((candidate) => candidate.id === tabId);
      if (tab?.type === "pdf") {
        tab.metadataLane = metadataLane;
        return;
      }
      if (
        metadataLane !== "expanded" &&
        state.reviveSuggestion?.type === "pdf" &&
        state.reviveSuggestion.id === tabId
      ) {
        state.reviveSuggestion = null;
      }
    }),

  setFileFacet: (tabId, facet, options) =>
    set((state) => {
      const tab = state.tabs.find((candidate) => candidate.id === tabId);
      if (tab?.type !== "pdf") {
        return;
      }
      tab.facet = facet;
      if (options?.pulse) {
        tab.facetPulseSeq = (tab.facetPulseSeq ?? 0) + 1;
        state.minimized = false;
      }
    }),

  updateFileMetadata: (tabId, { label, fileName }) =>
    set((state) => {
      const tab = state.tabs.find((candidate) => candidate.id === tabId);
      if (tab?.type !== "pdf") {
        return;
      }
      tab.label = label;
      tab.fileName = fileName;
      normalizeFileTabFacet(tab);
    }),

  updateLabel: (tabId, label) =>
    set((state) => {
      const tab = state.tabs.find((candidate) => candidate.id === tabId);
      if (tab) {
        tab.label = label;
      }
    }),

  updateTaskStatus: (taskId, status) =>
    set((state) => {
      const tab = state.tabs.find(
        (candidate) => candidate.type === "task" && candidate.id === taskId,
      );
      if (tab?.type === "task") {
        tab.status = status;
      }
    }),

  setMinimized: (minimized) =>
    set((state) => {
      state.minimized = minimized;
    }),

  toggleMinimized: () =>
    set((state) => {
      state.minimized = !state.minimized;
    }),
});

export const closeTabsForDeletedEntities = (
  state: Pick<InspectorTabsStore, "activeId" | "reviveSuggestion" | "tabs"> &
    Pick<InspectorTabsStore, "groupAssignments">,
  entityIds: readonly string[],
) => {
  const deletedEntityIds = new Set(entityIds);
  const isDeletedEntityTab = (tab: InspectorTab) =>
    (tab.type === "pdf" && deletedEntityIds.has(tab.entityId)) ||
    (tab.type === "task" && deletedEntityIds.has(tab.id));
  const activeIndex = state.tabs.findIndex((tab) => tab.id === state.activeId);
  const activeTab = state.tabs[activeIndex];
  const activeId =
    activeTab !== undefined && isDeletedEntityTab(activeTab)
      ? (state.tabs
          .slice(activeIndex + 1)
          .find((tab) => !isDeletedEntityTab(tab))?.id ??
        state.tabs
          .slice(0, activeIndex)
          .findLast((tab) => !isDeletedEntityTab(tab))?.id ??
        null)
      : state.activeId;
  const tabs = state.tabs.filter((tab) => !isDeletedEntityTab(tab));
  const remainingIds = new Set(tabs.map((tab) => tab.id));
  const groupAssignments = Object.fromEntries(
    Object.entries(state.groupAssignments).filter(([tabId]) =>
      remainingIds.has(tabId),
    ),
  );
  const reviveSuggestion =
    state.reviveSuggestion !== null &&
    isDeletedEntityTab(state.reviveSuggestion)
      ? null
      : state.reviveSuggestion;

  return { activeId, groupAssignments, reviveSuggestion, tabs };
};

type SharedInspectorTabsState = Pick<
  InspectorTabsStore,
  | "activationSeq"
  | "activeId"
  | "groupAssignments"
  | "groups"
  | "reviveSuggestion"
  | "tabs"
>;

/** Merge cross-window tabs without overwriting state owned by this window. */
export const reconcileSharedInspectorTabs = (
  state: SharedInspectorTabsState,
  sharedTabs: InspectorTab[],
  groups: InspectorTabsStore["groups"] = state.groups,
  groupAssignments: InspectorTabsStore["groupAssignments"] = state.groupAssignments,
): SharedInspectorTabsState => {
  const localViewTabs = state.tabs.filter(isGenericInspectorTab);
  // A file tab's lane follows the route of the window it lives in, so the
  // sender's lane never applies here.
  const localMetadataLanes = new Map(
    state.tabs.flatMap((tab) =>
      tab.type === "pdf" ? [[tab.id, tab.metadataLane] as const] : [],
    ),
  );
  const tabs: InspectorTab[] = sharedTabs.map((tab) => {
    if (tab.type !== "pdf") {
      return tab;
    }
    const { metadataLane: _metadataLane, ...shared } = tab;
    const metadataLane = localMetadataLanes.get(tab.id);
    return metadataLane === undefined ? shared : { ...shared, metadataLane };
  });
  tabs.push(...localViewTabs);
  const localViewIds = new Set(localViewTabs.map((tab) => tab.id));
  const mergedGroupAssignments = {
    ...groupAssignments,
    ...Object.fromEntries(
      Object.entries(state.groupAssignments).filter(([tabId]) =>
        localViewIds.has(tabId),
      ),
    ),
  };
  const activeId =
    state.activeId !== null && tabs.some((tab) => tab.id === state.activeId)
      ? state.activeId
      : (tabs.at(0)?.id ?? null);
  return {
    tabs,
    groups,
    groupAssignments: normalizeInspectorGroupAssignments(
      tabs,
      groups,
      mergedGroupAssignments,
    ),
    activeId,
    reviveSuggestion:
      state.reviveSuggestion !== null &&
      tabs.some((tab) => tab.id === state.reviveSuggestion?.id)
        ? null
        : state.reviveSuggestion,
    activationSeq:
      activeId === state.activeId
        ? state.activationSeq
        : state.activationSeq + 1,
  };
};
