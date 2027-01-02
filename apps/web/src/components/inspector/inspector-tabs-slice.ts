import { panic } from "better-result";

import { pushEach } from "@stll/collections";

import { forgetDocxDocuments } from "@/components/docx/docx-document-cache";
import { requestDocxEditorLeave } from "@/components/docx/docx-editor-host-store";
import {
  CASE_DECISION_PLACEMENT,
  CASE_DECISION_VIEW,
  caseDecisionTabId,
  isCaseDecisionViewPayload,
} from "@/components/inspector/case-decision-view";
import {
  hasUnsavedPdfEdits,
  useInlinePdfTabs,
} from "@/components/inspector/inline-pdf-tabs";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import {
  getInspectorTabGroupId,
  normalizeInspectorGroupAssignments,
} from "@/components/inspector/inspector-groups.logic";
import {
  BUILT_IN_SKILL_ORIGIN,
  INSPECTOR_FOCUS_INTENT,
  INSPECTOR_PANE_INTENT,
} from "@/components/inspector/inspector-store-types";
import type {
  ExternalTabId,
  FileTab,
  InspectorFocusIntent,
  InspectorTab,
  InspectorTabsSet,
  InspectorTabsState,
  InspectorTabsStore,
  MatterTabId,
  OpenTabsArgs,
  SkillResourceTabId,
  TaskTab,
} from "@/components/inspector/inspector-store-types";
import { mainDecisionReaderStore } from "@/components/inspector/main-decision-reader";
import { hasMarkdownDraft } from "@/components/inspector/markdown-drafts";
import {
  hasTabDraft,
  requestTabDraftLeave,
} from "@/components/inspector/tab-drafts";
import { getInspectorView } from "@/components/inspector/view-registry";
import { startChatThread } from "@/features/chat/chat-started-here";
import type { LegalDocumentChatKey } from "@/features/chat/legal-document-chat-key";
import {
  adoptLegalDocumentChatThread,
  ensureLegalDocumentChatThread,
} from "@/features/chat/legal-document-chat-threads";
import { AGENDA_TAB } from "@/features/inbox/agenda-origin";
import { documentOpenTiming } from "@/lib/analytics/document-open-timing";
import { normalizeOptionalArray } from "@/lib/arrays";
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

export const isWindowLocalTab = (tab: InspectorTab): boolean =>
  isGenericInspectorTab(tab) ||
  (tab.type === "chat" && tab.ownerRouteId !== undefined);

// A view tab with an owner route belongs to that page: it closes when the
// route leaves the match set and is never persisted.
const isMainViewBoundTab = (tab: InspectorTab): boolean => {
  if (tab.type === "pdf") {
    return tab.metadataLane === "expanded";
  }
  return tab.type === "view" && tab.ownerRouteId !== undefined;
};

const dropSupersededFileSuggestion = (
  reviveSuggestion: InspectorTabsState["reviveSuggestion"],
  tab: Pick<FileTab, "id" | "entityId">,
): InspectorTabsState["reviveSuggestion"] => {
  if (reviveSuggestion === null) {
    return null;
  }
  if (
    reviveSuggestion.id === tab.id ||
    (reviveSuggestion.type === "pdf" &&
      reviveSuggestion.entityId === tab.entityId)
  ) {
    return null;
  }
  return reviveSuggestion;
};

const FILE_TAB_RENDER_ID_POLICY = {
  always: "always",
  whenIdChanges: "when-id-changes",
} as const;

type UpsertFileTabOptions = {
  renderIdPolicy: (typeof FILE_TAB_RENDER_ID_POLICY)[keyof typeof FILE_TAB_RENDER_ID_POLICY];
};

const normalizeFileTabFacet = (tab: FileTab): FileTab => {
  if (
    tab.facet === "attachments" &&
    !isEmailFile({ fileName: tab.fileName, mimeType: tab.mimeType })
  ) {
    return { ...tab, facet: "preview" };
  }
  return tab;
};

const activateInspectorTab = (
  state: Pick<
    InspectorTabsState,
    "tabs" | "groupAssignments" | "collapsedGroupIds"
  >,
  id: string,
): Pick<InspectorTabsState, "activeId" | "collapsedGroupIds"> => {
  const tab = state.tabs.find((candidate) => candidate.id === id);
  let collapsedGroupIds = state.collapsedGroupIds;
  if (tab !== undefined) {
    const groupId = getInspectorTabGroupId(state, tab);
    if (groupId !== null && collapsedGroupIds.includes(groupId)) {
      collapsedGroupIds = collapsedGroupIds.filter(
        (candidate) => candidate !== groupId,
      );
    }
  }
  return { activeId: id, collapsedGroupIds };
};

/**
 * Brings an opened tab forward as its opener asked: always for `claim`, and
 * for `ifIdle` only when no open tab is active. Returns whether it did, so
 * the opener shows the pane only for a tab it brought forward.
 */
const focusOpenedTab = (
  state: Pick<
    InspectorTabsState,
    | "tabs"
    | "groupAssignments"
    | "collapsedGroupIds"
    | "activeId"
    | "activationSeq"
  >,
  id: string,
  focus: InspectorFocusIntent,
): {
  focused: boolean;
  activeId: string | null;
  collapsedGroupIds: string[];
  activationSeq: number;
} => {
  const idle =
    state.activeId === null ||
    !state.tabs.some((tab) => tab.id === state.activeId);
  if (focus === INSPECTOR_FOCUS_INTENT.ifIdle && !idle) {
    return {
      focused: false,
      activeId: state.activeId,
      collapsedGroupIds: state.collapsedGroupIds,
      activationSeq: state.activationSeq,
    };
  }
  return {
    focused: true,
    ...activateInspectorTab(state, id),
    activationSeq: state.activationSeq + 1,
  };
};

const removeGroupAssignment = (
  groupAssignments: InspectorTabsState["groupAssignments"],
  tabId: string,
): InspectorTabsState["groupAssignments"] => {
  if (!Object.hasOwn(groupAssignments, tabId)) {
    return groupAssignments;
  }
  return Object.fromEntries(
    Object.entries(groupAssignments).filter(([id]) => id !== tabId),
  );
};

const removeGroupAssignments = (
  groupAssignments: InspectorTabsState["groupAssignments"],
  tabIds: ReadonlySet<string>,
): InspectorTabsState["groupAssignments"] => {
  const entries = Object.entries(groupAssignments);
  const filtered = entries.filter(([id]) => !tabIds.has(id));
  return filtered.length === entries.length
    ? groupAssignments
    : Object.fromEntries(filtered);
};

const renameGroupAssignment = (
  groupAssignments: InspectorTabsState["groupAssignments"],
  fromId: string,
  toId: string,
): InspectorTabsState["groupAssignments"] => {
  if (fromId === toId || !Object.hasOwn(groupAssignments, fromId)) {
    return groupAssignments;
  }
  return {
    ...removeGroupAssignment(groupAssignments, fromId),
    [toId]: groupAssignments[fromId] ?? null,
  };
};

type UpsertFileTabResult = {
  tabs: InspectorTab[];
  groupAssignments: InspectorTabsState["groupAssignments"];
  previousId: string | null;
};

const isFileFieldPinned = (fieldId: string) =>
  hasMarkdownDraft(fieldId) ||
  useInlinePdfTabs.getState()[fieldId] !== undefined;

/** Focus-neutral: the caller owns `activeId`. Returns the id the matching
 *  tab had before this upsert, or null when a tab was inserted, so callers
 *  that follow focus across an id replacement can do so. */
const upsertFileTab = (
  state: Pick<InspectorTabsState, "tabs" | "groupAssignments">,
  tab: Omit<FileTab, "type">,
  { renderIdPolicy }: UpsertFileTabOptions,
): UpsertFileTabResult => {
  // Another version of the file takes over its tab, unless that tab holds
  // unsaved text: then the version opens beside it.
  const isReplaced = (candidate: InspectorTab) =>
    candidate.type === "pdf" &&
    (candidate.id === tab.id ||
      (candidate.entityId === tab.entityId &&
        !isFileFieldPinned(candidate.id)));
  // The file's own tab goes before another version of it: updating that one
  // instead would drop the viewer that holds the file's edits.
  const ownIndex = state.tabs.findIndex(
    (candidate) => candidate.type === "pdf" && candidate.id === tab.id,
  );
  const matchIndex =
    ownIndex === -1 ? state.tabs.findIndex(isReplaced) : ownIndex;
  if (matchIndex === -1) {
    return {
      tabs: [...state.tabs, { type: "pdf", renderId: createUuid(), ...tab }],
      groupAssignments: state.groupAssignments,
      previousId: null,
    };
  }

  const existing = state.tabs[matchIndex];
  if (existing?.type !== "pdf") {
    return {
      tabs: state.tabs,
      groupAssignments: state.groupAssignments,
      previousId: null,
    };
  }

  const previousId = existing.id;
  const groupAssignments = renameGroupAssignment(
    state.groupAssignments,
    previousId,
    tab.id,
  );
  // A caller that names a facet asks for it even when the file is already
  // open; one that names none keeps the facet the reader chose.
  const updated = normalizeFileTabFacet({
    ...existing,
    id: tab.id,
    entityId: tab.entityId,
    workspaceId: tab.workspaceId,
    justificationFieldId: tab.justificationFieldId,
    // A repeat press names the same answer and keeps the editor mounted.
    justificationRequestSeq: tab.justificationFieldId
      ? (existing.justificationRequestSeq ?? 0) + 1
      : existing.justificationRequestSeq,
    propertyId: tab.propertyId,
    // The expanded lane drops the viewer, and unsaved edits live only there.
    metadataLane: hasUnsavedPdfEdits(previousId)
      ? existing.metadataLane
      : tab.metadataLane,
    facet: tab.facet ?? existing.facet,
    label: tab.label || existing.label,
    fileName: tab.fileName,
    mimeType: tab.mimeType ?? existing.mimeType,
    encrypted:
      previousId !== tab.id || tab.encrypted !== undefined
        ? tab.encrypted
        : existing.encrypted,
    pdfFileId: tab.pdfFileId,
    renderId:
      (renderIdPolicy === FILE_TAB_RENDER_ID_POLICY.always &&
        !useInlinePdfTabs.getState()[previousId]) ||
      previousId !== tab.id
        ? createUuid()
        : existing.renderId,
  });
  const tabs: InspectorTab[] = [];
  for (let index = 0; index < state.tabs.length; index += 1) {
    const candidate = state.tabs[index];
    if (candidate === undefined) {
      continue;
    }
    if (index === matchIndex) {
      tabs.push(updated);
    } else if (!isReplaced(candidate)) {
      tabs.push(candidate);
    }
  }
  return { tabs, groupAssignments, previousId };
};

/** Mirror of `upsertFileTab` for task tabs: focus-neutral, and keeps an
 *  existing tab's `creationStatus`. */
const upsertTaskTab = (tabs: InspectorTab[], tab: TaskTab): InspectorTab[] => {
  const index = tabs.findIndex((candidate) => candidate.id === tab.id);
  if (index === -1) {
    // Copy so the store never aliases the caller's object.
    return [...tabs, { ...tab }];
  }
  const existing = tabs[index];
  if (existing?.type !== "task") {
    return tabs;
  }
  const updated: TaskTab = {
    ...existing,
    label: tab.label || existing.label,
    openedFrom: tab.openedFrom ?? "task",
    // Opened again from elsewhere, the tab is no longer the Agenda's to reuse.
    agenda:
      tab.agenda ??
      (existing.agenda && { list: existing.agenda.list, tab: AGENDA_TAB.KEPT }),
    isNew: tab.isNew ? true : existing.isNew,
    workspaceId: tab.workspaceId,
  };
  return tabs.map((candidate, candidateIndex) =>
    candidateIndex === index ? updated : candidate,
  );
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
    return id ?? startChatThread();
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
    let tabs = state.tabs;
    let groupAssignments = state.groupAssignments;
    let reviveSuggestion = state.reviveSuggestion;
    for (const target of targets) {
      switch (target.type) {
        case "pdf": {
          const result = upsertFileTab({ tabs, groupAssignments }, target, {
            renderIdPolicy: FILE_TAB_RENDER_ID_POLICY.whenIdChanges,
          });
          tabs = result.tabs;
          groupAssignments = result.groupAssignments;
          reviveSuggestion = dropSupersededFileSuggestion(
            reviveSuggestion,
            target,
          );
          break;
        }
        case "task":
          tabs = upsertTaskTab(tabs, target);
          break;
        default:
          target satisfies never;
          panic("Unhandled inspector open target");
      }
    }
    const activated = activateInspectorTab(
      {
        tabs,
        groupAssignments,
        collapsedGroupIds: state.collapsedGroupIds,
      },
      activeId,
    );
    return {
      tabs,
      groupAssignments,
      reviveSuggestion,
      ...activated,
      activationSeq: state.activationSeq + 1,
      minimized: false,
    };
  });
};

// Only an explicit field replacement continues a pending close. Opening
// another file of the same entity must never inherit it.
const fileReplacements = new WeakMap<FileTab, FileTab>();

/**
 * Whether the tab a leave asked about is still the one to close. A renamed
 * file is a new object under the same id; a view answers for its payload.
 */
const isSameTab = (
  asked: InspectorTab | undefined,
  current: InspectorTab | undefined,
): boolean =>
  asked === current ||
  (asked !== undefined &&
    asked.type !== "view" &&
    asked.type === current?.type &&
    asked.id === current.id);

type RequestInspectorLeavesOptions = {
  tabs: readonly InspectorTab[];
  proceed: () => void;
};

/** Goes on once nothing the tab shows would be lost with it. */
const requestTabLeave = (tab: InspectorTab, proceed: () => void) => {
  requestTabDraftLeave({
    tabId: tab.id,
    proceed:
      tab.type === "pdf"
        ? () =>
            requestDocxEditorLeave({
              document: {
                workspaceId: tab.workspaceId,
                entityId: tab.entityId,
                fileFieldId: tab.id,
              },
              proceed,
            })
        : proceed,
  });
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
  requestTabLeave(tab, next);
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
  attachedScopeKey: null,

  createGroup: ({ name, color }) => {
    const id = `custom:${createUuid()}`;
    set((state) => ({
      groups: [...state.groups, { id, type: "custom", name, color }],
    }));
    return id;
  },

  updateGroup: ({ id, name, color }) =>
    set((state) => {
      const index = state.groups.findIndex(
        (candidate) => candidate.id === id && candidate.type === "custom",
      );
      if (index === -1) {
        return state;
      }
      const group = state.groups[index];
      if (group?.type !== "custom") {
        return state;
      }
      return {
        groups: state.groups.map((candidate, candidateIndex) =>
          candidateIndex === index ? { ...group, name, color } : candidate,
        ),
      };
    }),

  removeGroup: (id) =>
    set((state) => {
      if (
        !state.groups.some(
          (group) => group.id === id && group.type === "custom",
        )
      ) {
        return state;
      }
      const groupAssignments = Object.fromEntries(
        Object.entries(state.groupAssignments).map(([tabId, groupId]) => [
          tabId,
          groupId === id ? null : groupId,
        ]),
      );
      return {
        groups: state.groups.filter((group) => group.id !== id),
        collapsedGroupIds: state.collapsedGroupIds.filter(
          (groupId) => groupId !== id,
        ),
        groupAssignments,
      };
    }),

  setTabGroup: (tabId, groupId) =>
    set((state) => {
      if (!state.tabs.some((tab) => tab.id === tabId)) {
        return state;
      }
      if (
        groupId !== null &&
        !(groupId.startsWith("matter:") && groupId.length > "matter:".length) &&
        !state.groups.some((group) => group.id === groupId)
      ) {
        panic("Cannot assign an Inspector tab to a missing group");
      }
      const groupAssignments = {
        ...state.groupAssignments,
        [tabId]: groupId,
      };
      const collapsedGroupIds =
        state.activeId === tabId &&
        groupId !== null &&
        state.collapsedGroupIds.includes(groupId)
          ? state.collapsedGroupIds.filter((candidate) => candidate !== groupId)
          : state.collapsedGroupIds;
      return { groupAssignments, collapsedGroupIds };
    }),

  toggleGroupCollapsed: (id) =>
    set((state) => {
      const exists = state.collapsedGroupIds.includes(id);
      return {
        collapsedGroupIds: exists
          ? state.collapsedGroupIds.filter((groupId) => groupId !== id)
          : [...state.collapsedGroupIds, id],
      };
    }),

  expandGroup: (id) =>
    set((state) => {
      if (!state.collapsedGroupIds.includes(id)) {
        return state;
      }
      return {
        collapsedGroupIds: state.collapsedGroupIds.filter(
          (groupId) => groupId !== id,
        ),
      };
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
      const { tabs, groupAssignments, previousId } = upsertFileTab(state, tab, {
        renderIdPolicy: FILE_TAB_RENDER_ID_POLICY.always,
      });
      // Focus follows a fresh tab, or a focused tab of the same file; an
      // entity-driven refresh must not steal focus from another file.
      const isFileFocused = state.tabs.some(
        (open) =>
          open.id === state.activeId &&
          open.type === "pdf" &&
          open.entityId === tab.entityId,
      );
      const activated =
        previousId === null || state.activeId === previousId || isFileFocused
          ? activateInspectorTab(
              {
                tabs,
                groupAssignments,
                collapsedGroupIds: state.collapsedGroupIds,
              },
              tab.id,
            )
          : {
              activeId: state.activeId,
              collapsedGroupIds: state.collapsedGroupIds,
            };
      return {
        tabs,
        groupAssignments,
        ...activated,
        activationSeq: state.activationSeq + 1,
        minimized: false,
        reviveSuggestion: dropSupersededFileSuggestion(
          state.reviveSuggestion,
          tab,
        ),
      };
    }),

  openTask: ({
    taskId,
    workspaceId,
    label = "",
    isNew = false,
    openedFrom = "task",
    agenda,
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
          agenda,
          workspaceId,
        },
      ],
      activeId: taskId,
    }),

  openTabs: (args) => openTabs(set, args),

  openPendingTask: ({ workspaceId, label = "" }) => {
    const pendingTaskId = `pending-task:${createUuid()}`;
    set((state) => {
      const tabs: InspectorTab[] = [
        ...state.tabs,
        {
          type: "task",
          id: pendingTaskId,
          creationStatus: "pending",
          label,
          isNew: true,
          workspaceId,
        },
      ];
      return {
        tabs,
        ...activateInspectorTab(
          {
            tabs,
            groupAssignments: state.groupAssignments,
            collapsedGroupIds: state.collapsedGroupIds,
          },
          pendingTaskId,
        ),
        activationSeq: state.activationSeq + 1,
        minimized: false,
      };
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
        return state;
      }

      const tabs: InspectorTab[] = [];
      for (const tab of state.tabs) {
        if (tab.id === pendingTaskId) {
          tabs.push({
            ...pendingTab,
            id: taskId,
            creationStatus: "ready",
          });
        } else if (tab.id !== taskId) {
          tabs.push(tab);
        }
      }
      return {
        tabs,
        groupAssignments: renameGroupAssignment(
          state.groupAssignments,
          pendingTaskId,
          taskId,
        ),
        activeId: state.activeId === pendingTaskId ? taskId : state.activeId,
      };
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
      const index = state.tabs.findIndex((tab) => tab.id === id);
      const existing = index === -1 ? undefined : state.tabs[index];
      let tabs = state.tabs;
      if (!existing) {
        tabs = [
          ...state.tabs,
          {
            type: "external",
            id,
            chatThreadId: startChatThread(),
            label: label ?? fallbackLabel,
            connectorSlug,
            iconHref,
            provider,
            snippet,
            sourceToolName,
            text,
            url,
            workspaceId,
          },
        ];
      } else if (existing.type === "external") {
        const updated = {
          ...existing,
          label: label ?? existing.label,
          connectorSlug: connectorSlug ?? existing.connectorSlug,
          iconHref: iconHref ?? existing.iconHref,
          provider: provider ?? existing.provider,
          snippet: snippet ?? existing.snippet,
          sourceToolName: sourceToolName ?? existing.sourceToolName,
          text: text ?? existing.text,
          workspaceId,
        };
        tabs = state.tabs.map((candidate, candidateIndex) =>
          candidateIndex === index ? updated : candidate,
        );
      }
      return {
        tabs,
        ...activateInspectorTab(
          {
            tabs,
            groupAssignments: state.groupAssignments,
            collapsedGroupIds: state.collapsedGroupIds,
          },
          id,
        ),
        activationSeq: state.activationSeq + 1,
        minimized: false,
      };
    }),

  openMatter: ({ workspaceId, label, color }) =>
    set((state) => {
      const id: MatterTabId = `matter:${workspaceId}`;
      const index = state.tabs.findIndex((tab) => tab.id === id);
      const existing = index === -1 ? undefined : state.tabs[index];
      let tabs = state.tabs;
      if (!existing) {
        tabs = [
          ...state.tabs,
          { type: "matter", id, label, workspaceId, color },
        ];
      } else if (existing.type === "matter") {
        const updated = {
          ...existing,
          label,
          workspaceId,
          color,
        };
        tabs = state.tabs.map((candidate, candidateIndex) =>
          candidateIndex === index ? updated : candidate,
        );
      }
      return {
        tabs,
        ...activateInspectorTab(
          {
            tabs,
            groupAssignments: state.groupAssignments,
            collapsedGroupIds: state.collapsedGroupIds,
          },
          id,
        ),
        activationSeq: state.activationSeq + 1,
        minimized: false,
      };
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
      const existing = index === -1 ? undefined : state.tabs.at(index);
      const fields = {
        type: "skill-resource",
        id,
        label,
        skillName,
        target,
        resourcePath,
        mimeType,
      } as const;
      let tabs = state.tabs;
      if (index === -1) {
        tabs = [...state.tabs, { ...fields, ...source, content }];
      } else if (existing?.type === "skill-resource") {
        const sourceChanged =
          existing.skillId !== source.skillId ||
          existing.origin !== source.origin ||
          (existing.origin !== BUILT_IN_SKILL_ORIGIN &&
            source.origin !== BUILT_IN_SKILL_ORIGIN &&
            existing.state !== source.state);
        const updated = {
          ...fields,
          ...source,
          copyVersion:
            sourceChanged || refreshContent
              ? source.copyVersion
              : existing.copyVersion,
          editorGeneration: sourceChanged
            ? undefined
            : existing.editorGeneration,
          content: sourceChanged || refreshContent ? content : existing.content,
        };
        tabs = state.tabs.map((candidate, candidateIndex) =>
          candidateIndex === index ? updated : candidate,
        );
      }
      const { focused, activeId, collapsedGroupIds, activationSeq } =
        focusOpenedTab(
          {
            tabs,
            groupAssignments: state.groupAssignments,
            collapsedGroupIds: state.collapsedGroupIds,
            activeId: state.activeId,
            activationSeq: state.activationSeq,
          },
          id,
          focus,
        );
      return {
        tabs,
        activeId,
        collapsedGroupIds,
        activationSeq,
        minimized: focused ? false : state.minimized,
      };
    }),

  updateSkillResourceTabContent: (tabId, content, copyVersion, replacement) =>
    set((state) => {
      const index = state.tabs.findIndex((candidate) => candidate.id === tabId);
      const tab = index === -1 ? undefined : state.tabs[index];
      if (tab?.type !== "skill-resource") {
        return state;
      }
      if (replacement && tab.skillId !== replacement.skillId) {
        return state;
      }
      const updated = {
        ...tab,
        editorGeneration: replacement
          ? (tab.editorGeneration ?? 0) + 1
          : tab.editorGeneration,
        content,
        copyVersion,
      };
      return {
        tabs: state.tabs.map((candidate, candidateIndex) =>
          candidateIndex === index ? updated : candidate,
        ),
      };
    }),

  openChat: (args) => {
    const id = resolveChatTabThreadId(args);
    const { pane = INSPECTOR_PANE_INTENT.expand } = args;
    set((state) => {
      const index = state.tabs.findIndex((tab) => tab.id === id);
      const existing = index === -1 ? undefined : state.tabs[index];
      let tabs = state.tabs;
      if (!existing) {
        tabs = [
          ...state.tabs,
          {
            type: "chat",
            id,
            label: args.label ?? "New chat",
            workspaceId: args.workspaceId,
            contextMatterIds: normalizeOptionalArray(args.contextMatterIds),
            activeLegalKey: args.activeLegalKey,
            activeSkill: args.activeSkill,
            started: args.started,
            ownerRouteId: args.ownerRouteId,
          },
        ];
      } else if (existing.type === "chat") {
        const updated = {
          ...existing,
          started: args.started ?? existing.started,
          label: args.label ?? existing.label,
          workspaceId: args.workspaceId ?? existing.workspaceId,
          contextMatterIds: args.contextMatterIds ?? existing.contextMatterIds,
          activeLegalKey: args.activeLegalKey ?? existing.activeLegalKey,
          activeSkill: args.activeSkill ?? existing.activeSkill,
        };
        tabs = state.tabs.map((candidate, candidateIndex) =>
          candidateIndex === index ? updated : candidate,
        );
      }
      const { focused, activeId, collapsedGroupIds, activationSeq } =
        focusOpenedTab(
          {
            tabs,
            groupAssignments: state.groupAssignments,
            collapsedGroupIds: state.collapsedGroupIds,
            activeId: state.activeId,
            activationSeq: state.activationSeq,
          },
          id,
          args.focus,
        );
      return {
        tabs,
        activeId,
        collapsedGroupIds,
        activationSeq,
        minimized:
          focused && pane === INSPECTOR_PANE_INTENT.expand
            ? false
            : state.minimized,
      };
    });
    if (args.focus === INSPECTOR_FOCUS_INTENT.claim && !get().minimized) {
      useInspectorCommandStore.getState().requestComposerFocus(id);
    }
  },

  markChatStarted: (tabId) =>
    set((state) => {
      const index = state.tabs.findIndex((candidate) => candidate.id === tabId);
      const tab = index === -1 ? undefined : state.tabs[index];
      if (tab?.type !== "chat" || tab.started === true) {
        return state;
      }
      return {
        tabs: state.tabs.map((candidate, candidateIndex) =>
          candidateIndex === index ? { ...tab, started: true } : candidate,
        ),
      };
    }),

  setChatContext: (tabId, matterIds) =>
    set((state) => {
      const index = state.tabs.findIndex((candidate) => candidate.id === tabId);
      const tab = index === -1 ? undefined : state.tabs[index];
      if (tab?.type !== "chat") {
        return state;
      }
      return {
        tabs: state.tabs.map((candidate, candidateIndex) =>
          candidateIndex === index
            ? { ...tab, contextMatterIds: matterIds }
            : candidate,
        ),
      };
    }),

  resetChatTabId: (oldId, newId) => {
    let rotatedLegalKey: LegalDocumentChatKey | undefined;
    set((state) => {
      const index = state.tabs.findIndex((candidate) => candidate.id === oldId);
      const tab = index === -1 ? undefined : state.tabs[index];
      let tabs = state.tabs;
      let groupAssignments = state.groupAssignments;
      if (tab?.type === "chat") {
        rotatedLegalKey = tab.activeLegalKey;
        const updated = {
          ...tab,
          id: newId,
          // Another conversation: whether it has begun is for it to say.
          started: undefined,
        };
        tabs = state.tabs.map((candidate, candidateIndex) =>
          candidateIndex === index ? updated : candidate,
        );
        groupAssignments = renameGroupAssignment(
          state.groupAssignments,
          oldId,
          newId,
        );
      }
      const activeId = state.activeId === oldId ? newId : state.activeId;
      if (
        tabs === state.tabs &&
        groupAssignments === state.groupAssignments &&
        activeId === state.activeId
      ) {
        return state;
      }
      return { tabs, groupAssignments, activeId };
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
        const index = state.tabs.findIndex((tab) => tab.id === id);
        const existingTab = index === -1 ? undefined : state.tabs[index];
        let tabs = state.tabs;
        if (!existingTab) {
          tabs = [
            ...state.tabs,
            {
              type: "view",
              viewType: type,
              id,
              label,
              payload,
              ownerRouteId,
            },
          ];
        } else if (isGenericInspectorTab(existingTab)) {
          const updated = {
            ...existingTab,
            viewType: type,
            label,
            payload,
            ownerRouteId,
          };
          tabs = state.tabs.map((candidate, candidateIndex) =>
            candidateIndex === index ? updated : candidate,
          );
        }
        return {
          tabs,
          ...activateInspectorTab(
            {
              tabs,
              groupAssignments: state.groupAssignments,
              collapsedGroupIds: state.collapsedGroupIds,
            },
            id,
          ),
          activationSeq: state.activationSeq + 1,
          minimized:
            pane === INSPECTOR_PANE_INTENT.expand ? false : state.minimized,
          reviveSuggestion:
            state.reviveSuggestion?.id === id ? null : state.reviveSuggestion,
        };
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
        const index = state.tabs.findIndex((tab) => tab.id === id);
        const existingTab = index === -1 ? undefined : state.tabs[index];
        if (!existingTab || !isGenericInspectorTab(existingTab)) {
          return state;
        }
        if (existingTab.label === label && existingTab.payload === payload) {
          return state;
        }
        return {
          tabs: state.tabs.map((candidate, candidateIndex) =>
            candidateIndex === index
              ? { ...existingTab, label, payload }
              : candidate,
          ),
        };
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
    set((state) => ({
      flashTabId: tabId,
      flashSeq: state.flashSeq + 1,
    })),

  clearTabFlash: (tabId) =>
    set((state) => (state.flashTabId === tabId ? { flashTabId: null } : state)),

  closeTabsOutsideRoutes: (routeIds) =>
    set((state) => {
      const removed = new Set<string>();
      const tabs = state.tabs.filter((tab) => {
        if (
          (tab.type !== "view" && tab.type !== "chat") ||
          tab.ownerRouteId === undefined ||
          routeIds.has(tab.ownerRouteId)
        ) {
          return true;
        }
        removed.add(tab.id);
        return false;
      });
      if (removed.size === 0) {
        return state;
      }
      return {
        tabs,
        activeId:
          state.activeId !== null && removed.has(state.activeId)
            ? (tabs.at(0)?.id ?? null)
            : state.activeId,
        groupAssignments: removeGroupAssignments(
          state.groupAssignments,
          removed,
        ),
      };
    }),

  closeTab: (id, options) => {
    const existing = get().tabs.find((tab) => tab.id === id);
    const registration =
      existing?.type === "view"
        ? getInspectorView(existing.viewType)
        : undefined;
    const proceed = () => {
      if (existing?.type === "pdf") {
        const replacement = fileReplacements.get(existing);
        if (replacement && get().tabs.includes(replacement)) {
          // A new editor may already have work of its own.
          get().closeTab(replacement.id, options);
          return;
        }
      }
      if (
        !isSameTab(
          existing,
          get().tabs.find((tab) => tab.id === id),
        )
      ) {
        return;
      }
      registration?.onClose?.(id);
      set((state) => {
        const index = state.tabs.findIndex((tab) => tab.id === id);
        if (index === -1) {
          return state.reviveSuggestion?.id === id
            ? { reviveSuggestion: null }
            : state;
        }
        const closing = state.tabs[index];
        let reviveSuggestion = state.reviveSuggestion;
        if (
          closing !== undefined &&
          options?.suggestRevive === true &&
          isMainViewBoundTab(closing)
        ) {
          reviveSuggestion = closing;
        } else if (state.reviveSuggestion?.id === id) {
          reviveSuggestion = null;
        }
        const tabs = state.tabs.filter(
          (_candidate, candidateIndex) => candidateIndex !== index,
        );
        const groupAssignments = removeGroupAssignment(
          state.groupAssignments,
          id,
        );
        const minimized =
          options?.movedToMain === true ? true : state.minimized;
        if (state.activeId !== id) {
          return {
            tabs,
            groupAssignments,
            reviveSuggestion,
            minimized,
          };
        }
        const next = tabs[Math.min(index, tabs.length - 1)];
        const activated =
          next === undefined
            ? { activeId: null, collapsedGroupIds: state.collapsedGroupIds }
            : activateInspectorTab(
                {
                  tabs,
                  groupAssignments,
                  collapsedGroupIds: state.collapsedGroupIds,
                },
                next.id,
              );
        return {
          tabs,
          groupAssignments,
          reviveSuggestion,
          minimized,
          ...activated,
        };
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
    if (existing === undefined) {
      proceed();
      return;
    }
    requestTabLeave(existing, proceed);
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
          currentClosingTabs.some(
            (tab, index) => !isSameTab(closingTabs[index], tab),
          )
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
            return state;
          }
          const closingBound = state.tabs.find(
            (tab) => tab.id !== id && isMainViewBoundTab(tab),
          );
          const tabs = [target];
          const groupAssignments: InspectorTabsState["groupAssignments"] =
            Object.hasOwn(state.groupAssignments, id)
              ? { [id]: state.groupAssignments[id] ?? null }
              : {};
          return {
            tabs,
            groupAssignments,
            reviveSuggestion: closingBound ?? state.reviveSuggestion,
            ...activateInspectorTab(
              {
                tabs,
                groupAssignments,
                collapsedGroupIds: state.collapsedGroupIds,
              },
              id,
            ),
          };
        });
      },
    });
  },

  reviveSuggestedTab: () =>
    set((state) => {
      const suggestion = state.reviveSuggestion;
      if (suggestion === null) {
        return state;
      }
      const tabs = state.tabs.some((tab) => tab.id === suggestion.id)
        ? state.tabs
        : [...state.tabs, suggestion];
      return {
        reviveSuggestion: null,
        tabs,
        ...activateInspectorTab(
          {
            tabs,
            groupAssignments: state.groupAssignments,
            collapsedGroupIds: state.collapsedGroupIds,
          },
          suggestion.id,
        ),
        activationSeq: state.activationSeq + 1,
        minimized: false,
      };
    }),

  clearReviveSuggestion: () =>
    set((state) =>
      state.reviveSuggestion === null ? state : { reviveSuggestion: null },
    ),

  setActive: (id) =>
    set((state) => {
      if (!state.tabs.some((candidate) => candidate.id === id)) {
        return state;
      }
      return {
        ...activateInspectorTab(state, id),
        activationSeq: state.activationSeq + 1,
      };
    }),

  closeAll: () => {
    const closingTabs = get().tabs.slice();
    requestInspectorLeaves({
      tabs: closingTabs,
      proceed: () => {
        const currentClosingTabs = get().tabs;
        if (
          currentClosingTabs.length !== closingTabs.length ||
          currentClosingTabs.some(
            (tab, index) => !isSameTab(closingTabs[index], tab),
          )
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
          return {
            reviveSuggestion: closingBound ?? state.reviveSuggestion,
            tabs: [],
            groupAssignments: {},
            activeId: null,
          };
        });
      },
    });
  },

  clearTaskNewFlag: (taskId) =>
    set((state) => {
      const index = state.tabs.findIndex(
        (candidate) => candidate.id === taskId,
      );
      const tab = index === -1 ? undefined : state.tabs[index];
      if (tab?.type !== "task" || !tab.isNew) {
        return state;
      }
      return {
        tabs: state.tabs.map((candidate, candidateIndex) =>
          candidateIndex === index ? { ...tab, isNew: false } : candidate,
        ),
      };
    }),

  replaceFileFieldId: (oldFieldId, replacement) =>
    set((state) => {
      const tab = state.tabs.find(
        (candidate) => candidate.type === "pdf" && candidate.id === oldFieldId,
      );
      if (tab?.type !== "pdf") {
        return state;
      }
      const next =
        typeof replacement === "string" ? { id: replacement } : replacement;
      const idChanged = tab.id !== next.id;
      if (idChanged && isFileFieldPinned(oldFieldId)) {
        return state;
      }
      if (idChanged) {
        // A new version supersedes the document behind both ids: the old field
        // will never be read again, and the new one must not be served the
        // bytes a previous tab left under that id.
        forgetDocxDocuments([
          { fileFieldId: oldFieldId, workspaceId: tab.workspaceId },
          { fileFieldId: next.id, workspaceId: tab.workspaceId },
        ]);
      }
      const updated = normalizeFileTabFacet({
        ...tab,
        id: next.id,
        renderId: idChanged ? createUuid() : tab.renderId,
        justificationFieldId:
          tab.justificationFieldId === oldFieldId
            ? next.id
            : tab.justificationFieldId,
        label: next.label || tab.label,
        fileName: next.fileName || tab.fileName,
        mimeType: next.mimeType ?? tab.mimeType,
        encrypted:
          idChanged || next.encrypted !== undefined
            ? next.encrypted
            : tab.encrypted,
        pdfFileId:
          next.pdfFileId !== undefined ? next.pdfFileId : tab.pdfFileId,
        propertyId: next.propertyId ?? tab.propertyId,
      });
      if (idChanged && updated.propertyId === tab.propertyId) {
        fileReplacements.set(tab, updated);
      }
      const tabs: InspectorTab[] = [];
      for (const candidate of state.tabs) {
        if (candidate === tab) {
          tabs.push(updated);
        } else if (candidate.id !== next.id) {
          tabs.push(candidate);
        }
      }
      return {
        tabs,
        groupAssignments: idChanged
          ? renameGroupAssignment(state.groupAssignments, oldFieldId, next.id)
          : state.groupAssignments,
        activeId: state.activeId === oldFieldId ? next.id : state.activeId,
      };
    }),

  setFilePropertiesOpen: (tabId, open) =>
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.type === "pdf" && tab.id === tabId
          ? { ...tab, filePropertiesOpen: open }
          : tab,
      ),
    })),

  setFileMetadataLane: (tabId, metadataLane) =>
    set((state) => {
      const index = state.tabs.findIndex((candidate) => candidate.id === tabId);
      const tab = index === -1 ? undefined : state.tabs[index];
      if (tab?.type === "pdf") {
        if (tab.metadataLane === metadataLane) {
          return state;
        }
        return {
          tabs: state.tabs.map((candidate, candidateIndex) =>
            candidateIndex === index ? { ...tab, metadataLane } : candidate,
          ),
        };
      }
      if (
        metadataLane !== "expanded" &&
        state.reviveSuggestion?.type === "pdf" &&
        state.reviveSuggestion.id === tabId
      ) {
        return { reviveSuggestion: null };
      }
      return state;
    }),

  setFileFacet: (tabId, facet, options) =>
    set((state) => {
      const index = state.tabs.findIndex((candidate) => candidate.id === tabId);
      const tab = index === -1 ? undefined : state.tabs[index];
      if (tab?.type !== "pdf") {
        return state;
      }
      if (!options?.pulse && tab.facet === facet) {
        return state;
      }
      const updated: FileTab = options?.pulse
        ? {
            ...tab,
            facet,
            facetPulseSeq: (tab.facetPulseSeq ?? 0) + 1,
          }
        : { ...tab, facet };
      return {
        tabs: state.tabs.map((candidate, candidateIndex) =>
          candidateIndex === index ? updated : candidate,
        ),
        minimized: options?.pulse ? false : state.minimized,
      };
    }),

  updateFileMetadata: (tabId, { label, fileName }) =>
    set((state) => {
      const index = state.tabs.findIndex((candidate) => candidate.id === tabId);
      const tab = index === -1 ? undefined : state.tabs[index];
      if (tab?.type !== "pdf") {
        return state;
      }
      const updated = normalizeFileTabFacet({
        ...tab,
        label,
        fileName,
      });
      if (
        updated.label === tab.label &&
        updated.fileName === tab.fileName &&
        updated.facet === tab.facet
      ) {
        return state;
      }
      return {
        tabs: state.tabs.map((candidate, candidateIndex) =>
          candidateIndex === index ? updated : candidate,
        ),
      };
    }),

  updateLabel: (tabId, label) =>
    set((state) => {
      const index = state.tabs.findIndex((candidate) => candidate.id === tabId);
      const tab = index === -1 ? undefined : state.tabs[index];
      if (!tab || tab.label === label) {
        return state;
      }
      return {
        tabs: state.tabs.map((candidate, candidateIndex) =>
          candidateIndex === index ? { ...tab, label } : candidate,
        ),
      };
    }),

  updateTaskStatus: (taskId, status) =>
    set((state) => {
      const index = state.tabs.findIndex(
        (candidate) => candidate.type === "task" && candidate.id === taskId,
      );
      const tab = index === -1 ? undefined : state.tabs[index];
      if (tab?.type !== "task" || tab.status === status) {
        return state;
      }
      return {
        tabs: state.tabs.map((candidate, candidateIndex) =>
          candidateIndex === index ? { ...tab, status } : candidate,
        ),
      };
    }),

  setMinimized: (minimized) => {
    const change = () =>
      set((state) => (state.minimized === minimized ? state : { minimized }));
    if (!minimized) {
      change();
      return;
    }
    const editingTabs = get().tabs.filter(
      (tab) => useInlinePdfTabs.getState()[tab.id]?.editorRef.current?.dirty,
    );
    requestInspectorLeaves({ tabs: editingTabs, proceed: change });
  },

  toggleMinimized: () => get().setMinimized(!get().minimized),
});

type ClosableTabsState = Pick<
  InspectorTabsStore,
  "activeId" | "groupAssignments" | "reviveSuggestion" | "tabs"
>;

/** The matter a tab shows something of; `null` for a tab outside matters. */
const inspectorTabMatterId = (tab: InspectorTab): string | null => {
  switch (tab.type) {
    case "pdf":
    case "task":
    case "matter":
    case "chat":
      return tab.workspaceId ?? null;
    case "external":
    case "skill-resource":
    case "view":
      return null;
    default: {
      tab satisfies never;
      return panic("Unhandled inspector tab");
    }
  }
};

/** The matters the tabs show something of, a closed tab on offer included. */
export const inspectorTabMatterIds = ({
  reviveSuggestion,
  tabs,
}: Pick<InspectorTabsState, "reviveSuggestion" | "tabs">): string[] => {
  const kept = reviveSuggestion === null ? tabs : [...tabs, reviveSuggestion];
  return [
    ...new Set(
      kept.map(inspectorTabMatterId).filter((matterId) => matterId !== null),
    ),
  ];
};

export const closeTabsForDeletedEntities = (
  state: ClosableTabsState,
  entityIds: readonly string[],
) => {
  const deleted = new Set(entityIds);
  return closeTabsWhere(
    state,
    (tab) =>
      (tab.type === "pdf" &&
        deleted.has(tab.entityId) &&
        !isFileFieldPinned(tab.id)) ||
      (tab.type === "task" && deleted.has(tab.id) && !hasTabDraft(tab.id)),
  );
};

/**
 * Closes a tab with unsaved text too: the text is the whole document, and the
 * member can no longer open its matter.
 */
export const closeTabsForMatters = (
  state: ClosableTabsState,
  workspaceIds: readonly string[],
) => {
  const ended = new Set<string | null>(workspaceIds);
  return closeTabsWhere(state, (tab) => ended.has(inspectorTabMatterId(tab)));
};

const closeTabsWhere = (
  state: ClosableTabsState,
  isClosing: (tab: InspectorTab) => boolean,
) => {
  const activeIndex = state.tabs.findIndex((tab) => tab.id === state.activeId);
  const activeTab = state.tabs[activeIndex];
  const activeId =
    activeTab !== undefined && isClosing(activeTab)
      ? (state.tabs.slice(activeIndex + 1).find((tab) => !isClosing(tab))?.id ??
        state.tabs.slice(0, activeIndex).findLast((tab) => !isClosing(tab))
          ?.id ??
        null)
      : state.activeId;
  const tabs = state.tabs.filter((tab) => !isClosing(tab));
  const remainingIds = new Set(tabs.map((tab) => tab.id));
  const groupAssignments = Object.fromEntries(
    Object.entries(state.groupAssignments).filter(([tabId]) =>
      remainingIds.has(tabId),
    ),
  );
  const reviveSuggestion =
    state.reviveSuggestion !== null && isClosing(state.reviveSuggestion)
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

/** The tabs with unsaved input that another tab list would leave out. */
export const unsavedTabsMissingFrom = (
  tabs: readonly InspectorTab[],
  nextTabs: readonly InspectorTab[],
): InspectorTab[] =>
  tabs.filter(
    (tab) =>
      (hasTabDraft(tab.id) || useInlinePdfTabs.getState()[tab.id]?.dirty) &&
      !nextTabs.some((next) => next.id === tab.id),
  );

/** Merge cross-window tabs without overwriting state owned by this window. */
export const reconcileSharedInspectorTabs = (
  state: SharedInspectorTabsState,
  sharedTabs: InspectorTab[],
  groups: InspectorTabsStore["groups"] = state.groups,
  groupAssignments: InspectorTabsStore["groupAssignments"] = state.groupAssignments,
): SharedInspectorTabsState => {
  // Once another window opens the same conversation independently, it
  // belongs to the shared tabs even after this window leaves its page.
  const sharedChatIds = new Set(
    sharedTabs.flatMap((tab) => (tab.type === "chat" ? [tab.id] : [])),
  );
  const unsaved = new Set(unsavedTabsMissingFrom(state.tabs, sharedTabs));
  // One pass, as a window-local tab can hold unsaved input too.
  const localTabs = state.tabs.filter(
    (tab) =>
      unsaved.has(tab) ||
      (tab.type === "pdf" &&
        useInlinePdfTabs.getState()[tab.id] !== undefined) ||
      (isWindowLocalTab(tab) &&
        (tab.type !== "chat" || !sharedChatIds.has(tab.id))),
  );
  // A file tab's lane follows the route of the window it lives in, so the
  // sender's lane never applies here.
  const localMetadataLanes = new Map(
    state.tabs.flatMap((tab) =>
      tab.type === "pdf" ? [[tab.id, tab.metadataLane] as const] : [],
    ),
  );
  // Moving a thread into the pane can omit its skill. As in openChat, an
  // omitted skill does not clear the one already known for this thread.
  const knownSkills = new Map(
    state.tabs.flatMap((tab) =>
      tab.type === "chat" && tab.activeSkill !== undefined
        ? [[tab.id, tab.activeSkill] as const]
        : [],
    ),
  );
  const localTabIds = new Set(localTabs.map((tab) => tab.id));
  for (const tab of localTabs) {
    const receipt = useInlinePdfTabs.getState()[tab.id]?.receipt;
    if (receipt) {
      localTabIds.add(receipt.fieldId);
    }
  }
  const tabs: InspectorTab[] = sharedTabs
    .filter((tab) => !localTabIds.has(tab.id))
    .map((tab) => {
      if (tab.type === "chat" && tab.activeSkill === undefined) {
        const activeSkill = knownSkills.get(tab.id);
        return activeSkill === undefined ? tab : { ...tab, activeSkill };
      }
      if (tab.type !== "pdf") {
        return tab;
      }
      const { metadataLane: _metadataLane, ...shared } = tab;
      const metadataLane = localMetadataLanes.get(tab.id);
      return metadataLane === undefined ? shared : { ...shared, metadataLane };
    });
  pushEach(tabs, localTabs);
  const mergedGroupAssignments = {
    ...groupAssignments,
    ...Object.fromEntries(
      Object.entries(state.groupAssignments).filter(([tabId]) =>
        localTabIds.has(tabId),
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
