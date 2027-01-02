import type { RegisteredRouter, RouteIds } from "@tanstack/react-router";
import type { StoreApi } from "zustand";

import type { SkillState, TaskStatus } from "@stll/api-contract";
import type { CountedDocumentPlace } from "@stll/api-contract/document-place";

import type { ComposerSource } from "@/components/chat-editor-source";
import type { PastedTextAttrs } from "@/components/chat-pasted-text-extension";
import type { CaseDecisionPlacement } from "@/components/inspector/case-decision-view";
import type { FileTab } from "@/components/inspector/file-tab";
import type { StructuredCloneable } from "@/components/inspector/view-registry";
import type { ChatThreadId } from "@/features/chat/chat-thread-ref-types";
import type { LegalDocumentChatKey } from "@/features/chat/legal-document-chat-key";
import type { AgendaOrigin } from "@/features/inbox/agenda-origin";
import type { skillDetailOptions } from "@/lib/knowledge/queries";

export type ExternalTabId = `external:${string}`;

/**
 * What the file's chat does with a handed-over draft: leave it in the
 * composer for the reader to edit and send, or send it at once (a request
 * whose wording the reader does not write, such as "Explain").
 */
export const FILE_CHAT_DRAFT_DELIVERY = {
  draft: "draft",
  send: "send",
} as const;
type FileChatDraftDelivery =
  (typeof FILE_CHAT_DRAFT_DELIVERY)[keyof typeof FILE_CHAT_DRAFT_DELIVERY];

/**
 * What another surface hands the file's chat: a prose draft that replaces
 * the composer's unsent text (a review finding to discuss, "Explain"), or a
 * passage the reader selected, which joins what they already typed as a
 * pasted-text chip.
 */
export type FileChatHandoff =
  | {
      type: "prose";
      delivery: FileChatDraftDelivery;
      /** What the composer takes: prose or its own inline Markdown. */
      markdown: ComposerSource;
    }
  | { type: "passage"; quote: PastedTextAttrs };

/** The route a page-owned tab belongs to; the tab closes when it leaves. */
export type InspectorOwnerRouteId = RouteIds<RegisteredRouter["routeTree"]>;

export { FILE_FACETS } from "@stll/api-contract/inspector-file-facet";
export type { FileFacet } from "@stll/api-contract/inspector-file-facet";
export type { FileTab } from "@/components/inspector/file-tab";

export type TaskTab = {
  type: "task";
  id: string;
  creationStatus: "pending" | "ready";
  label: string;
  isNew: boolean;
  openedFrom?: "list" | "task";
  /** Set while the task is open as an item of the Agenda. */
  agenda?: AgendaOrigin | undefined;
  status?: TaskStatus | null;
  workspaceId: string;
};

export type ChatTab = {
  ownerRouteId?: InspectorOwnerRouteId | undefined;
  type: "chat";
  id: ChatThreadId;
  label: string;
  workspaceId?: string | undefined;
  contextMatterIds: string[];
  /** The legal document this chat is about, when it was opened from one. */
  activeLegalKey?: LegalDocumentChatKey | undefined;
  /**
   * The conversation has a message on the server. A document's chat that
   * never got one is not kept across reloads: the document reopens its
   * conversation from the server, so an empty tab would only pile up.
   */
  started?: true | undefined;
  activeSkill?:
    | {
        /** Absent for a built-in skill, which has no row: `skillName` names it. */
        skillId?: string | undefined;
        /** The skill's identifier (its slug), never shown as its title. */
        skillName: string;
        /** The title a person reads (`useSkillLabel`); absent on older tabs. */
        skillDisplayName?: string | undefined;
        /** `draft` runs the skill with its unpublished changes. */
        state?: SkillState | undefined;
      }
    | undefined;
};

export type MatterTabId = `matter:${string}`;

type MatterTab = {
  type: "matter";
  id: MatterTabId;
  label: string;
  workspaceId: string;
  color?: string | null | undefined;
};

type ExternalTab = {
  type: "external";
  id: ExternalTabId;
  chatThreadId: ChatThreadId;
  label: string;
  url: string;
  connectorSlug?: string | undefined;
  iconHref?: string | undefined;
  provider?: string | undefined;
  snippet?: string | undefined;
  sourceToolName?: string | undefined;
  text?: string | undefined;
  workspaceId: string | null;
};

export type SkillResourceTabId = `skill-resource:${string}`;

export type SkillResourceOrigin = Awaited<
  ReturnType<NonNullable<ReturnType<typeof skillDetailOptions>["queryFn"]>>
>["origin"];

// Keyed by the API's origin union so a new persisted origin fails to compile
// here instead of being rejected at runtime by the tab validators.
const SKILL_RESOURCE_ORIGINS = {
  authored: true,
  bundled: true,
  default: true,
  upload: true,
  url: true,
} as const satisfies Record<SkillResourceOrigin, true>;

const isSkillResourceOrigin = (value: unknown): value is SkillResourceOrigin =>
  typeof value === "string" && Object.hasOwn(SKILL_RESOURCE_ORIGINS, value);

export const BUILT_IN_SKILL_ORIGIN = "built-in";

/**
 * Where a skill resource comes from: a skill row (edited, proposed against and
 * access-checked by its id) or a built-in skill shipped with Stella, which has
 * no row and is read-only.
 */
export type SkillResourceSource =
  | { origin: typeof BUILT_IN_SKILL_ORIGIN; skillId: null }
  | { origin: SkillResourceOrigin; skillId: string };

export const parseSkillResourceSource = (
  skillId: unknown,
  origin: unknown,
): SkillResourceSource | undefined => {
  if (origin === BUILT_IN_SKILL_ORIGIN) {
    return skillId === null ? { origin, skillId } : undefined;
  }
  if (isSkillResourceOrigin(origin) && typeof skillId === "string") {
    return { origin, skillId };
  }
  return undefined;
};

type SkillResourceTabFields = {
  /** Names the copy of the skill `content` was read from. */
  copyVersion?: string | undefined;
  type: "skill-resource";
  id: SkillResourceTabId;
  label: string;
  /** The skill's identifier (its slug), never shown as its title. */
  skillName: string;
  target: "body" | "resource";
  resourcePath: string;
  /** Only a wholesale replacement should remount the Markdown editor. */
  editorGeneration?: number | undefined;
  mimeType: string;
  content: string;
};

/**
 * A built-in skill's title follows the reader's language (`useSkillLabel`),
 * so only an installed skill's tab stores one.
 */
type SkillResourceTabSource =
  | { origin: typeof BUILT_IN_SKILL_ORIGIN; skillId: null }
  | {
      origin: SkillResourceOrigin;
      skillId: string;
      /** The title a person reads, when it was known. */
      skillDisplayName?: string | undefined;
      /** `draft` when the tab shows an editor the unpublished changes. */
      state?: SkillState | undefined;
    };

export type SkillResourceTab = SkillResourceTabFields & SkillResourceTabSource;

export type InstalledSkillResourceTab = SkillResourceTabFields &
  Exclude<SkillResourceTabSource, { origin: typeof BUILT_IN_SKILL_ORIGIN }>;

export type GenericTab = {
  type: "view";
  viewType: string;
  id: string;
  label: string;
  payload: unknown;
  ownerRouteId?: InspectorOwnerRouteId | undefined;
};

export type InspectorTab =
  | FileTab
  | TaskTab
  | ChatTab
  | MatterTab
  | ExternalTab
  | SkillResourceTab
  | GenericTab;

export type InspectorTabGroup =
  | { id: string; type: "matter"; workspaceId: string }
  | { id: string; type: "custom"; name: string; color: string };

/** A tab shape `openTabs` can materialize: the kinds a workspace entity maps to. */
export type InspectorOpenTarget = FileTab | TaskTab;

type DocumentTextSelection = {
  text: string;
  seq: number;
};

export type AnonymizationMatchSnapshot = {
  totalMatches: number;
  countByCanonical: Map<string, number>;
  labelByCanonical: Map<string, string>;
};

type AnonymizationSelectionSource = "doc" | "sidebar";

type AnonymizationSelection = {
  canonical: string | null;
  label: string | null;
  source: AnonymizationSelectionSource | null;
  fieldId: string | null;
  seq: number;
};

export type InspectorTabsState = {
  tabs: InspectorTab[];
  groups: InspectorTabGroup[];
  groupAssignments: Record<string, string | null>;
  collapsedGroupIds: string[];
  activeId: string | null;
  activationSeq: number;
  flashTabId: string | null;
  flashSeq: number;
  minimized: boolean;
  reviveSuggestion: InspectorTab | null;
  /**
   * Whose saved tabs this store restored and keeps saving, as
   * `inspectorScopeKey` names them. Null while it is attached to no member:
   * a visitor's inspector, or a member's before their saved state is in.
   */
  attachedScopeKey: string | null;
};

type InspectorCommandState = {
  desktopOpenAttention: {
    fieldId: string;
    sequence: number;
  } | null;
  pendingRenameTabId: string | null;
  /** The tab that takes the focus once it can, a chat in its composer and an
   *  Agenda item in its pane: the person just opened or selected that tab, and
   *  has not moved on since. */
  pendingComposerFocus: { tabId: string; sequence: number } | null;
  /** The comment an item opens at: its conversation scrolls to it, marks it
   *  and retires the request. */
  pendingCommentFocus: {
    tabId: string;
    commentId: string;
    sequence: number;
  } | null;
  pendingBlockScroll: {
    tabId: string;
    blockId: string;
    text?: string | undefined;
    /**
     * Identifies THIS request. Monotonic across the store, so asking twice
     * for the same block produces two distinguishable requests: the consumer
     * keys "already handled" on `seq`, which is what makes a repeated
     * "Show in document" on the block the reader is already parked on scroll
     * (and flash) again instead of reading as the request it already served.
     */
    seq: number;
  } | null;
  /** The comment a notification opens in a DOCX tab, until its editor has
   *  shown it or found it gone. */
  pendingDocxComment: { tabId: string; commentKey: string; seq: number } | null;
  /** The change a version list shows in the open document, until its editor has
   *  shown it or found it gone. */
  pendingDocxPlace: {
    tabId: string;
    place: CountedDocumentPlace;
    seq: number;
  } | null;
  /** Last issued {@link pendingBlockScroll}, place or comment
   *  sequence. Never reset by a clear, so a cleared-and-re-requested scroll is
   *  never mistaken for the old one. */
  blockScrollSeq: number;
  pendingPdfPageScroll: {
    tabId: string;
    pageNumber: number;
  } | null;
  /**
   * The passage a chat citation highlights in a PDF tab. Unlike a scroll it
   * is not consumed: the viewer keeps the passage highlighted until another
   * citation replaces it or the tab closes. `seq` tells a repeated click on
   * the same citation from the request it already served, so it scrolls the
   * passage back into view.
   */
  pdfPassage: { tabId: string; text: string; seq: number } | null;
  pendingDocxEditTabId: string | null;
  /** A composer draft handed to the chat over one document (a review
   *  finding to discuss, a selected passage); the overlay for that file
   *  consumes it. */
  pendingFileChatDraft: {
    fileFieldId: string;
    handoff: FileChatHandoff;
    sequence: number;
  } | null;
};

/** `no-text` is an answer, not a failure: the document has no text to detect
 *  terms in, and running again reads the same document. */
export type AnonymizationPipelineStatus =
  "idle" | "running" | "ready" | "no-text" | "error";

/**
 * Asks one open editor's live DOCX detection whether its result covers the
 * current document version; a stale one starts detection and answers false.
 */
type AnonymizationDetectionConfirm = () => boolean;

/** A live editor can gain text at any edit, so its detection never settles on
 *  the document having none. */
export type AnonymizationDetectionStatus = Exclude<
  AnonymizationPipelineStatus,
  "no-text"
>;

type AnonymizationDetectionRegistration = {
  confirm: AnonymizationDetectionConfirm;
  readStatus: () => AnonymizationDetectionStatus;
  retry: () => void;
};

type InspectorAnonymizationState = {
  selectionActions: ReadonlyMap<string, (selection: string) => void>;
  anonymizationActiveMountCount: number;
  documentTextSelectionByFieldId: Record<string, DocumentTextSelection>;
  anonymizationMatchesByFieldId: Record<string, AnonymizationMatchSnapshot>;
  anonymizationPipelineStatusByFieldId: Record<
    string,
    AnonymizationPipelineStatus
  >;
  anonymizationRetryByFieldId: Record<string, number>;
  /**
   * Live DOCX detections per field, one per open editor (docked and full
   * view can both be open). A field without editors has no entry.
   */
  anonymizationDetectionsByFieldId: Record<
    string,
    readonly AnonymizationDetectionRegistration[]
  >;
  anonymizationSelection: AnonymizationSelection;
};

type CloseTabOptions = {
  suggestRevive?: boolean;
  /**
   * The tab's content moved to the main view. The pane is minimized with it:
   * what would remain in front is not what the reader asked to look at, and
   * the rail keeps every other tab one click away.
   */
  movedToMain?: boolean;
};

type FileFieldReplacement = {
  id: string;
  fileName?: string | undefined;
  label?: string | undefined;
  encrypted?: boolean | undefined;
  mimeType?: string | undefined;
  pdfFileId?: string | null | undefined;
  propertyId?: string | undefined;
};

/** `activeId` must name one of `targets`; the caller picks the focused tab
 *  because "first in the selection" differs between the table and the tree. */
export type OpenTabsArgs = {
  targets: readonly InspectorOpenTarget[];
  activeId: string;
};

/**
 * What an opener does with the pane. A page that seeds tabs beside its own
 * content passes `keep`, so mounting it never takes the pane from a reader
 * who collapsed it.
 */
export const INSPECTOR_PANE_INTENT = {
  expand: "expand",
  keep: "keep",
} as const;

type InspectorPaneIntent =
  (typeof INSPECTOR_PANE_INTENT)[keyof typeof INSPECTOR_PANE_INTENT];

/**
 * Whether an opener takes the inspector's focus. Every opener says which:
 * - `claim`: the tab is what the user asked for (a click, or a navigation
 *   whose point is this tab), so it becomes the active tab, and a chat's
 *   composer takes the caret.
 * - `reveal`: a page puts the tab it works with in front while mounting, on a
 *   reload too. The tab becomes the active one, but nobody asked for it just
 *   now, so the caret stays where it is.
 * - `ifIdle`: a page opens it on its own while mounting. The tab joins the
 *   rail but becomes active only when no tab is, so it never takes the
 *   place of what the user had open; a narrow inspector has no rail to go
 *   back to it.
 */
export const INSPECTOR_FOCUS_INTENT = {
  claim: "claim",
  reveal: "reveal",
  ifIdle: "if-idle",
} as const;

export type InspectorFocusIntent =
  (typeof INSPECTOR_FOCUS_INTENT)[keyof typeof INSPECTOR_FOCUS_INTENT];

type InspectorTabsActions = {
  createGroup: (args: { name: string; color: string }) => string;
  updateGroup: (args: { id: string; name: string; color: string }) => void;
  removeGroup: (id: string) => void;
  setTabGroup: (tabId: string, groupId: string | null) => void;
  toggleGroupCollapsed: (id: string) => void;
  expandGroup: (id: string) => void;
  openFile: (tab: Omit<FileTab, "type">) => void;
  openFileForEntity: (tab: Omit<FileTab, "type">) => void;
  openTask: (args: {
    taskId: string;
    workspaceId: string;
    label?: string;
    isNew?: boolean;
    openedFrom?: TaskTab["openedFrom"];
    agenda?: AgendaOrigin | undefined;
  }) => void;
  openPendingTask: (args: { workspaceId: string; label?: string }) => string;
  openTabs: (args: OpenTabsArgs) => void;
  resolvePendingTask: (args: { pendingTaskId: string; taskId: string }) => void;
  openExternal: (args: {
    url: string;
    workspaceId: string | null;
    connectorSlug?: string | undefined;
    iconHref?: string | undefined;
    label?: string | undefined;
    provider?: string | undefined;
    snippet?: string | undefined;
    sourceToolName?: string | undefined;
    text?: string | undefined;
  }) => void;
  openMatter: (args: {
    workspaceId: string;
    label: string;
    color?: string | null | undefined;
  }) => void;
  openSkillResourceTab: (
    tab: Omit<SkillResourceTabFields, "type" | "id" | "target"> &
      SkillResourceTabSource & {
        refreshContent?: boolean | undefined;
        target?: SkillResourceTab["target"];
        focus: InspectorFocusIntent;
      },
  ) => void;
  updateSkillResourceTabContent: (
    tabId: SkillResourceTabId,
    content: string,
    copyVersion?: string,
    replacement?: { skillId: string },
  ) => void;
  openChat: (args: {
    ownerRouteId?: InspectorOwnerRouteId;
    id?: ChatThreadId;
    label?: string;
    workspaceId?: string | undefined;
    contextMatterIds?: string[];
    activeLegalKey?: LegalDocumentChatKey;
    activeSkill?: ChatTab["activeSkill"];
    /** The thread is known to have messages on the server. */
    started?: true;
    pane?: InspectorPaneIntent;
    focus: InspectorFocusIntent;
  }) => void;
  setChatContext: (tabId: string, matterIds: string[]) => void;
  /** Records that a chat tab's conversation has a message on the server. */
  markChatStarted: (tabId: string) => void;
  resetChatTabId: (oldId: ChatThreadId, newId: ChatThreadId) => void;
  openView: <P>(args: {
    type: string;
    id: string;
    label: string;
    payload: StructuredCloneable<P>;
    ownerRouteId?: InspectorOwnerRouteId;
    /** Explicit docking may move the current main decision into the inspector. */
    decisionPlacement?: CaseDecisionPlacement;
    pane?: InspectorPaneIntent;
  }) => void;
  updateView: <P>(args: {
    id: string;
    label: string;
    payload: StructuredCloneable<P>;
  }) => void;
  /** Close every route-owned tab whose owner route is not among `routeIds`. */
  closeTabsOutsideRoutes: (routeIds: ReadonlySet<string>) => void;
  closeTab: (id: string, options?: CloseTabOptions) => void;
  closeOthers: (id: string) => void;
  reviveSuggestedTab: () => void;
  clearReviveSuggestion: () => void;
  setActive: (id: string) => void;
  closeAll: () => void;
  clearTaskNewFlag: (taskId: string) => void;
  replaceFileFieldId: (
    oldFieldId: string,
    replacement: string | FileFieldReplacement,
  ) => void;
  setFilePropertiesOpen: (tabId: string, open: boolean) => void;
  setFileMetadataLane: (
    tabId: string,
    metadataLane: FileTab["metadataLane"],
  ) => void;
  setFileFacet: (
    tabId: string,
    facet: NonNullable<FileTab["facet"]>,
    options?: { pulse?: boolean },
  ) => void;
  updateLabel: (tabId: string, label: string) => void;
  updateFileMetadata: (
    tabId: string,
    metadata: Pick<FileTab, "label" | "fileName">,
  ) => void;
  updateTaskStatus: (taskId: string, status: TaskStatus | null) => void;
  /** Asks the tab's rail entry to flash once. The request waits for the
   *  entry to render, so a tab opened in the same update still flashes. */
  flashTab: (tabId: string) => void;
  /** The rail entry flashed; a later remount must not flash it again. */
  clearTabFlash: (tabId: string) => void;
  setMinimized: (minimized: boolean) => void;
  toggleMinimized: () => void;
};

type InspectorCommandActions = {
  requestDesktopOpenAttention: (fieldId: string) => void;
  clearDesktopOpenAttention: (sequence: number) => void;
  requestRename: (id: string) => void;
  clearRenameRequest: () => void;
  requestComposerFocus: (tabId: string) => void;
  clearComposerFocus: (sequence: number) => void;
  /** Drops a composer request whose tab is no longer the one on screen, so
   *  it cannot move the caret when that tab next comes to the front. */
  retainComposerFocusFor: (visibleTabId: string | null) => void;
  requestCommentFocus: (request: { tabId: string; commentId: string }) => void;
  clearCommentFocus: (sequence: number) => void;
  requestDocxEdit: (tabId: string) => void;
  clearDocxEditRequest: () => void;
  requestFileChatDraft: (request: {
    fileFieldId: string;
    handoff: FileChatHandoff;
  }) => void;
  clearFileChatDraft: (sequence: number) => void;
  requestBlockScroll: (request: {
    tabId: string;
    blockId: string;
    text?: string | undefined;
  }) => void;
  /** Retires one handled block-scroll request. A `seq` that no longer matches
   *  the pending request is a no-op, so a slow consumer finishing an old
   *  scroll cannot swallow a newer one. */
  clearPendingBlockScroll: (seq: number) => void;
  /** Asks a DOCX tab to show a comment, as `documentCommentKey` names it. */
  requestDocxComment: (request: { tabId: string; commentKey: string }) => void;
  clearPendingDocxComment: (seq: number) => void;
  /** Asks a DOCX tab to show a paragraph named by what it says. */
  requestDocxPlace: (request: {
    tabId: string;
    place: CountedDocumentPlace;
  }) => void;
  clearPendingDocxPlace: (seq: number) => void;
  requestPdfPageScroll: (request: {
    tabId: string;
    pageNumber: number;
  }) => void;
  clearPendingPdfPageScroll: () => void;
  requestPdfPassage: (request: { tabId: string; text: string }) => void;
  clearCommandsForMissingTabs: (tabIds: ReadonlySet<string>) => void;
};

type InspectorAnonymizationActions = {
  registerSelectionAction: (
    fieldId: string,
    action: (selection: string) => void,
  ) => () => void;
  acquireAnonymizationActive: () => void;
  releaseAnonymizationActive: () => void;
  publishDocumentTextSelection: (fieldId: string, text: string) => void;
  clearDocumentTextSelection: (fieldId: string) => void;
  publishAnonymizationMatches: (
    fieldId: string,
    snapshot: AnonymizationMatchSnapshot,
  ) => void;
  markAnonymizationPipelineStarted: (fieldId: string) => void;
  markAnonymizationPipelineRan: (fieldId: string) => void;
  markAnonymizationPipelineNoText: (fieldId: string) => void;
  markAnonymizationPipelineFailed: (fieldId: string) => void;
  retryAnonymizationPipeline: (fieldId: string) => void;
  clearAnonymizationMatches: (fieldId: string) => void;
  registerAnonymizationDetection: (
    fieldId: string,
    registration: AnonymizationDetectionRegistration,
  ) => void;
  unregisterAnonymizationDetection: (
    fieldId: string,
    confirm: AnonymizationDetectionConfirm,
  ) => void;
  selectAnonymizationTerm: (
    canonical: string,
    label: string,
    source: AnonymizationSelectionSource,
    fieldId: string,
  ) => void;
  clearAnonymizationSelection: () => void;
};

export type InspectorTabsStore = InspectorTabsState & InspectorTabsActions;

export type InspectorCommandStore = InspectorCommandState &
  InspectorCommandActions;

export type InspectorAnonymizationStore = InspectorAnonymizationState &
  InspectorAnonymizationActions;

export type InspectorTabsSet = StoreApi<InspectorTabsStore>["setState"];

export type InspectorCommandSet = StoreApi<InspectorCommandStore>["setState"];

export type InspectorAnonymizationSet =
  StoreApi<InspectorAnonymizationStore>["setState"];
