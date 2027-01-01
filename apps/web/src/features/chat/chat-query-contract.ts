import type { ChatSendMode } from "@stll/anonymize-chat";
import { CHAT_TOOL_SCOPE, type SkillState } from "@stll/api-contract";
import type {
  DocxEditSnapshot,
  DocxSuggestionSurface,
} from "@stll/api-contract/chat-docx-suggestions";
import type { ExternalChatEditorContext as ActiveExternalContext } from "@stll/api-contract/chat-external";
import type { ChatRunTarget } from "@stll/api-contract/chat-run-target";
import {
  CHAT_THREAD_ACCESS_TYPE,
  CHAT_THREAD_SHARING,
  type ChatThreadAccess,
} from "@stll/api-contract/chat-thread-shares";
import type { ChatThreadPinState } from "@stll/api-contract/chat-thread-state";

import type { SearchQuery } from "@/components/collection-empty.logic";
import type {
  ChatThreadId,
  ChatThreadRef,
} from "@/features/chat/chat-thread-ref-types";
import type { ChatUserContext } from "@/features/chat/hooks/use-chat-user-context";
import type {
  ChatEditApplyMode,
  DocxEditRepresentation,
} from "@/lib/chat-edit-mode";
import { matchesChatThreadKey, toChatThreadId } from "@/lib/chat-thread-ref";
import type { QueryOptionsInput } from "@/lib/react-query";

type SnapshotBlock = DocxEditSnapshot["blocks"][number];

// Editor snapshots may include explicit undefined for optional attributes.
type EditorBlock = {
  [K in keyof SnapshotBlock]:
    SnapshotBlock[K] | (undefined extends SnapshotBlock[K] ? undefined : never);
};

type ActiveFileContext = {
  docxEditSnapshot?:
    | {
        blocks: readonly EditorBlock[];
        canApplyEdits?: boolean | undefined;
      }
    | undefined;
  entityId: string;
  fileFieldId?: string | undefined;
  fileName: string;
  supportsDocxEdits?: boolean | undefined;
};

type ActiveDraftContext = {
  docxEditSnapshot: NonNullable<ActiveFileContext["docxEditSnapshot"]>;
  fileName: string;
  originChatMessageId: string;
  originChatThreadId: string;
  toolCallId: string;
};

type ActiveTemplateContext = {
  docxEditSnapshot?: ActiveFileContext["docxEditSnapshot"];
  fileName: string;
  templateId: string;
};

type ActiveDecisionContext = {
  decisionId: string;
};

/**
 * The statute consolidation the reader has open. Only the id travels: the
 * act's identity, its wording and the reader's marks on it are resolved
 * server-side from the corpus.
 */
type ActiveLibraryEditionContext = {
  editionId: string;
  sectionId?: string | undefined;
};

type ActiveStatuteContext = {
  documentId: string;
};

type ActiveSkillContext = {
  /** The copy of the skill the chat runs. */
  state?: SkillState | undefined;
  /** Absent for a built-in skill, which has no row: `skillName` names it. */
  skillId?: string | undefined;
  skillName: string;
};

export type ChatThreadKey = ChatThreadRef;

export type FileChatThreadKey = {
  entityId: string;
  fieldId: string;
  userId: string;
  workspaceId: string;
};

export type TemplateChatThreadKey = {
  templateId: string;
  userId: string;
};

/** A reader's one conversation about a case-law decision. */
export type DecisionChatThreadKey = {
  decisionId: string;
  userId: string;
};

export type ChatThreadTitleKey = {
  threadId: string;
  workspaceId?: string | undefined;
};

export type GroupedChatThreadsKey = {
  activeOrganizationId: string;
  /** Only the reader's pinned, or only their unpinned, threads. */
  pinState?: ChatThreadPinState | undefined;
  /** Trimmed where it was typed (`toSearchQuery`); blank is no search. */
  search?: SearchQuery | undefined;
  userId: string;
  /** Only the threads that live in this matter. */
  workspaceId?: string | undefined;
};

export const SUGGEST_TEMPLATE_FIELDS_TOOL_SCOPE =
  CHAT_TOOL_SCOPE.suggestTemplateFields;

export type ChatThreadOptionsContext = {
  allowMissingThread?: boolean | undefined;
  getActiveDecision?: (() => ActiveDecisionContext | undefined) | undefined;
  getActiveDraft?: (() => ActiveDraftContext) | undefined;
  getActiveExternal?: (() => ActiveExternalContext | undefined) | undefined;
  getActiveFile?: (() => ActiveFileContext | undefined) | undefined;
  getActiveLibraryEdition?:
    (() => ActiveLibraryEditionContext | undefined) | undefined;
  getActiveSkill?: (() => ActiveSkillContext | undefined) | undefined;
  getActiveStatute?: (() => ActiveStatuteContext | undefined) | undefined;
  getActiveTemplate?: (() => ActiveTemplateContext | undefined) | undefined;
  getContextMatterIds?: (() => string[]) | undefined;
  getEditApplyMode?: (() => ChatEditApplyMode) | undefined;
  getDocxEditRepresentation?:
    (() => DocxEditRepresentation | undefined) | undefined;
  getSendMode?: (() => ChatSendMode) | undefined;
  getUserContext?: (() => ChatUserContext) | undefined;
  /**
   * Present on a surface that mounts a `suggest_changes` review-queue
   * bridge (the file overlay). Its presence, not its value, keys the
   * thread cache as "active-docx-edit"; see `getChatRuntimeContextKind`.
   */
  getDocxSuggestionSurface?: (() => DocxSuggestionSurface) | undefined;
};

/**
 * The caller's own thread where the read says nothing of its shares: a draft
 * not saved yet (shared with nobody), or a file thread seeded from its
 * document, whose surface shows no sharing.
 */
export const OWN_THREAD_ACCESS: ChatThreadAccess = {
  type: CHAT_THREAD_ACCESS_TYPE.owner,
  sharing: CHAT_THREAD_SHARING.private,
};

/**
 * What a surface that sends gives its runtime. Where its turns run is always
 * part of it: a turn that names no place runs where the server last stored the
 * chat, which the surface may not show.
 */
export type ChatSurfaceContext = ChatThreadOptionsContext & {
  /** Where the next turn runs, as the surface shows it. */
  getRunTarget: () => ChatRunTarget;
};

export type ChatRuntimeContextKind =
  | "active-docx-edit"
  | "active-external"
  | "active-file"
  | "active-template"
  | "plain";

type ChatThreadQueryKey = ChatThreadRef & {
  allowMissingThread?: boolean | undefined;
  contextKind?: ChatRuntimeContextKind | undefined;
};

/**
 * A chat's skill never selects a kind: the thread response itself
 * restores it (`activeSkill`), so a surface learns the skill only after
 * reading the thread. Keying by it would read the thread under one key
 * and run its runtime under another.
 */
export const getChatRuntimeContextKind = (
  context: ChatThreadOptionsContext | undefined,
): ChatRuntimeContextKind => {
  if (context?.getDocxSuggestionSurface) {
    return "active-docx-edit";
  }
  if (context?.getActiveFile) {
    return "active-file";
  }
  if (context?.getActiveDraft) {
    return "active-docx-edit";
  }
  if (context?.getActiveExternal) {
    return "active-external";
  }
  if (context?.getActiveTemplate) {
    return "active-template";
  }
  return "plain";
};

const CHAT_TRANSPORT_VERSION = 2;

/** Bump when `GET /chat/model-options` changes shape so cached rows refetch. */
const MODEL_OPTIONS_RESPONSE_VERSION = 2;

type AnswerRevisionQueryKey = {
  activeOrganizationId: string;
  userId: string;
  threadId: string;
  messageId: string;
  revision: number;
};

export const chatKeys = {
  all: ["chat"],
  /** The reader's own chats that are working or waiting on them, all matters. */
  activeRuns: (activeOrganizationId: string, userId: string) => [
    ...chatKeys.all,
    activeOrganizationId,
    userId,
    "runs",
    "active",
  ],
  /** The chats of one document's files, of every version and column. */
  documentFileThreads: (
    activeOrganizationId: string,
    key: Omit<FileChatThreadKey, "fieldId">,
  ) => [
    ...chatKeys.all,
    activeOrganizationId,
    key.userId,
    "file-thread",
    key.workspaceId,
    key.entityId,
  ],
  fileThread: (activeOrganizationId: string, key: FileChatThreadKey) => [
    ...chatKeys.documentFileThreads(activeOrganizationId, key),
    key.fieldId,
  ],
  templateThread: (
    activeOrganizationId: string,
    key: TemplateChatThreadKey,
  ) => [
    ...chatKeys.all,
    activeOrganizationId,
    key.userId,
    "template-thread",
    key.templateId,
  ],
  decisionThread: (
    activeOrganizationId: string,
    key: DecisionChatThreadKey,
  ) => [
    ...chatKeys.all,
    activeOrganizationId,
    key.userId,
    "decision-thread",
    key.decisionId,
  ],
  /** Every grouped thread list of the reader, whatever its filters. */
  groupedThreadLists: (activeOrganizationId: string, userId: string) => [
    ...chatKeys.all,
    activeOrganizationId,
    userId,
    "threads",
    "grouped",
  ],
  groupedThreads: ({
    activeOrganizationId,
    pinState,
    search,
    userId,
    workspaceId,
  }: GroupedChatThreadsKey) => [
    ...chatKeys.groupedThreadLists(activeOrganizationId, userId),
    pinState ?? "",
    search ?? "",
    workspaceId ?? "",
  ],
  toolGrants: (
    activeOrganizationId: string,
    userId: string,
    threadId: string,
  ) => [...chatKeys.all, activeOrganizationId, userId, "tool-grants", threadId],
  standingToolGrants: (activeOrganizationId: string, userId: string) => [
    ...chatKeys.all,
    activeOrganizationId,
    userId,
    "standing-tool-grants",
  ],
  limitReminder: (
    activeOrganizationId: string,
    userId: string,
    threadKey: string,
  ) => [
    ...chatKeys.all,
    activeOrganizationId,
    userId,
    "limit-reminder",
    threadKey,
  ],
  localFilesUndo: (
    activeOrganizationId: string,
    userId: string,
    threadId: string,
    messageId: string,
  ) => [
    ...chatKeys.all,
    activeOrganizationId,
    userId,
    "local-files-undo",
    threadId,
    messageId,
  ],
  /** Every chat's background count of the reader, for one refresh. */
  backgroundTaskCounts: (activeOrganizationId: string, userId: string) => [
    ...chatKeys.all,
    activeOrganizationId,
    userId,
    "background-tasks",
  ],
  backgroundTasks: (
    activeOrganizationId: string,
    userId: string,
    threadId: string,
  ) => [
    ...chatKeys.backgroundTaskCounts(activeOrganizationId, userId),
    threadId,
  ],
  /** Every chat queue of the reader, for one refresh. */
  queues: (activeOrganizationId: string, userId: string) => [
    ...chatKeys.all,
    activeOrganizationId,
    userId,
    "queue",
  ],
  /** The messages the reader queued in one thread, and what holds them. */
  queue: (activeOrganizationId: string, userId: string, threadId: string) => [
    ...chatKeys.queues(activeOrganizationId, userId),
    threadId,
  ],
  /** People's comments in every chat of the reader, for one refresh. */
  commentLists: (activeOrganizationId: string, userId: string) => [
    ...chatKeys.all,
    activeOrganizationId,
    userId,
    "comments",
  ],
  /** People's comments in one thread, whose `mine` is the reader's own. */
  comments: (
    activeOrganizationId: string,
    userId: string,
    threadId: string,
  ) => [...chatKeys.commentLists(activeOrganizationId, userId), threadId],
  /** Whom the reader can name in a comment in one thread. */
  commentPeople: (
    activeOrganizationId: string,
    userId: string,
    threadId: string,
  ) => [
    ...chatKeys.all,
    activeOrganizationId,
    userId,
    "comment-people",
    threadId,
  ],
  /** Every stored step of one thread, as a fork's copy completes them. */
  localRunStepOutputs: ({
    activeOrganizationId,
    userId,
    threadId,
  }: {
    activeOrganizationId: string;
    userId: string;
    threadId: string;
  }) => [
    ...chatKeys.all,
    activeOrganizationId,
    userId,
    "local-run-step-output",
    threadId,
  ],
  localRunStepOutput: ({
    callId,
    ...thread
  }: {
    activeOrganizationId: string;
    userId: string;
    threadId: string;
    callId: string;
  }) => [...chatKeys.localRunStepOutputs(thread), callId],
  /** What a waiting call to a connected service will send. */
  waitingCallInput: ({
    activeOrganizationId,
    userId,
    threadId,
    toolCallId,
  }: {
    activeOrganizationId: string;
    userId: string;
    threadId: string;
    toolCallId: string;
  }) => [
    ...chatKeys.all,
    activeOrganizationId,
    userId,
    "waiting-call-input",
    threadId,
    toolCallId,
  ],
  browserSiteGrants: (activeOrganizationId: string, userId: string) => [
    ...chatKeys.all,
    activeOrganizationId,
    userId,
    "browser-site-grants",
  ],
  agentPermissions: (activeOrganizationId: string, userId: string) => [
    ...chatKeys.all,
    activeOrganizationId,
    userId,
    "agent-permissions",
  ],
  browserSiteNotes: (activeOrganizationId: string, userId: string) => [
    ...chatKeys.all,
    activeOrganizationId,
    userId,
    "browser-site-notes",
  ],
  modelOptions: (activeOrganizationId: string) => [
    ...chatKeys.all,
    activeOrganizationId,
    "modelOptions",
    MODEL_OPTIONS_RESPONSE_VERSION,
  ],
  localRunners: (activeOrganizationId: string) => [
    ...chatKeys.all,
    activeOrganizationId,
    "localRunners",
  ],
  threadTitle: (activeOrganizationId: string, key: ChatThreadTitleKey) => [
    ...chatKeys.all,
    activeOrganizationId,
    "thread-title",
    key.workspaceId ?? "global",
    key.threadId,
  ],
  /** Every cached thread read of one organization (for shared-access refreshes). */
  threads: (activeOrganizationId: string) => [
    ...chatKeys.all,
    activeOrganizationId,
    "thread",
  ],
  threadPrefix: (activeOrganizationId: string, threadRef: ChatThreadRef) =>
    threadRef.scope === "global"
      ? [
          ...chatKeys.threads(activeOrganizationId),
          threadRef.scope,
          threadRef.threadId,
        ]
      : [
          ...chatKeys.threads(activeOrganizationId),
          threadRef.scope,
          threadRef.workspaceId,
          threadRef.threadId,
        ],
  thread: (activeOrganizationId: string, key: ChatThreadQueryKey) => [
    ...chatKeys.threadPrefix(activeOrganizationId, key),
    key.allowMissingThread ?? false,
    key.contextKind ?? "plain",
    CHAT_TRANSPORT_VERSION,
  ],
  answerSnapshot: ({
    activeOrganizationId,
    userId,
    threadId,
    messageId,
    revision,
  }: AnswerRevisionQueryKey) => [
    ...chatKeys.all,
    activeOrganizationId,
    userId,
    "answer",
    threadId,
    messageId,
    revision,
  ],
  answerHistory: ({
    activeOrganizationId,
    userId,
    threadId,
    messageId,
    revision,
  }: AnswerRevisionQueryKey) => [
    ...chatKeys.answerSnapshot({
      activeOrganizationId,
      userId,
      threadId,
      messageId,
      revision,
    }),
    "history",
  ],
  draftMeta: (activeOrganizationId: string, threadRef: ChatThreadRef) => [
    ...chatKeys.threadPrefix(activeOrganizationId, threadRef),
    "draftMeta",
  ],
  /** One kept rewrite of a shared thread's message: it never changes. */
  messageRewrite: (
    activeOrganizationId: string,
    threadRef: ChatThreadRef,
    messageId: string,
    rewriteId: string,
  ) => [
    ...chatKeys.threadPrefix(activeOrganizationId, threadRef),
    "rewrite",
    messageId,
    rewriteId,
  ],
  /** Where the thread's files were saved, in matters this reader can open. */
  fileDocuments: (
    activeOrganizationId: string,
    userId: string,
    threadRef: ChatThreadRef,
  ) => [
    ...chatKeys.threadPrefix(activeOrganizationId, threadRef),
    "fileDocuments",
    userId,
  ],
  /** Whom the owner shared one of their threads with. */
  shares: (activeOrganizationId: string, threadRef: ChatThreadRef) => [
    ...chatKeys.threadPrefix(activeOrganizationId, threadRef),
    "shares",
  ],
  recap: (
    activeOrganizationId: string,
    threadRef: ChatThreadRef,
    lastMessageId: string,
  ) => [
    ...chatKeys.threadPrefix(activeOrganizationId, threadRef),
    "recap",
    lastMessageId,
  ],
  suggestedPrompts: (
    activeOrganizationId: string,
    threadRef: ChatThreadRef,
    lastMessageId: string,
  ) => [
    ...chatKeys.threadPrefix(activeOrganizationId, threadRef),
    "suggestedPrompts",
    lastMessageId,
  ],
};

export type ChatThreadOptionsInput = QueryOptionsInput<
  ChatThreadKey,
  ChatThreadOptionsContext
>;

/**
 * Narrow a query key to a main `chatKeys.thread(...)` read for the given
 * organization, excluding sibling keys under `threadPrefix` (recap, rewrite,
 * suggested prompts, shares, draftMeta).
 */
export const parseChatThreadQueryKey = (
  queryKey: readonly unknown[],
  activeOrganizationId: string,
): ChatThreadRef | null => {
  if (
    queryKey.at(0) !== "chat" ||
    queryKey.at(1) !== activeOrganizationId ||
    queryKey.at(2) !== "thread"
  ) {
    return null;
  }
  const scope = queryKey.at(3);
  if (scope === "global") {
    const threadId = queryKey.at(4);
    if (
      queryKey.length === 8 &&
      typeof threadId === "string" &&
      typeof queryKey.at(5) === "boolean" &&
      typeof queryKey.at(6) === "string" &&
      queryKey.at(7) === CHAT_TRANSPORT_VERSION
    ) {
      return { scope: "global", threadId: toChatThreadId(threadId) };
    }
    return null;
  }
  if (scope === "workspace") {
    const workspaceId = queryKey.at(4);
    const threadId = queryKey.at(5);
    if (
      queryKey.length === 9 &&
      typeof workspaceId === "string" &&
      typeof threadId === "string" &&
      typeof queryKey.at(6) === "boolean" &&
      typeof queryKey.at(7) === "string" &&
      queryKey.at(8) === CHAT_TRANSPORT_VERSION
    ) {
      return {
        scope: "workspace",
        workspaceId,
        threadId: toChatThreadId(threadId),
      };
    }
    return null;
  }
  return null;
};

/**
 * Total classification of every `chatKeys` builder as either org/user-wide
 * (`"collection"`) or scoped to a single thread (`"thread"`). Adding a new
 * key to `chatKeys` fails compilation until classified here, and the cache
 * eviction test verifies every `"thread"` key is matched by
 * `matchesAnyChatThreadQueryKey`.
 */
export const CHAT_KEY_SCOPE = {
  all: "collection",
  activeRuns: "collection",
  documentFileThreads: "collection",
  fileThread: "collection",
  templateThread: "collection",
  decisionThread: "collection",
  groupedThreadLists: "collection",
  groupedThreads: "collection",
  backgroundTaskCounts: "collection",
  queues: "collection",
  commentLists: "collection",
  browserSiteGrants: "collection",
  agentPermissions: "collection",
  standingToolGrants: "collection",
  browserSiteNotes: "collection",
  modelOptions: "collection",
  localRunners: "collection",
  threads: "collection",
  threadPrefix: "thread",
  thread: "thread",
  draftMeta: "thread",
  messageRewrite: "thread",
  fileDocuments: "thread",
  shares: "thread",
  recap: "thread",
  suggestedPrompts: "thread",
  threadTitle: "thread",
  toolGrants: "thread",
  limitReminder: "thread",
  localFilesUndo: "thread",
  backgroundTasks: "thread",
  queue: "thread",
  comments: "thread",
  commentPeople: "thread",
  localRunStepOutputs: "thread",
  localRunStepOutput: "thread",
  waitingCallInput: "thread",
  answerSnapshot: "thread",
  answerHistory: "thread",
} as const satisfies Record<keyof typeof chatKeys, "collection" | "thread">;

const PER_USER_THREAD_QUERY_SEGMENTS: ReadonlySet<unknown> = new Set([
  "answer",
  "background-tasks",
  "comment-people",
  "comments",
  "local-files-undo",
  "local-run-step-output",
  "queue",
  "tool-grants",
  "waiting-call-input",
]);

/**
 * Whether a query key is any server-read cache entry for `threadId` in
 * `activeOrganizationId`, across scopes (`global` / `workspace`) and all
 * sibling thread queries classified as `"thread"` in `CHAT_KEY_SCOPE`.
 */
export const matchesAnyChatThreadQueryKey = (
  queryKey: readonly unknown[],
  activeOrganizationId: string,
  threadId: ChatThreadId,
): boolean => {
  if (queryKey.at(0) !== "chat" || queryKey.at(1) !== activeOrganizationId) {
    return false;
  }
  if (queryKey.at(2) === "thread") {
    const scope = queryKey.at(3);
    if (scope === "global") {
      return queryKey.at(4) === threadId;
    }
    if (scope === "workspace") {
      return queryKey.at(5) === threadId;
    }
    return false;
  }
  if (queryKey.at(2) === "thread-title") {
    return queryKey.at(4) === threadId;
  }
  if (queryKey.at(3) === "limit-reminder") {
    const target = queryKey.at(4);
    return typeof target === "string" && matchesChatThreadKey(target, threadId);
  }
  return (
    PER_USER_THREAD_QUERY_SEGMENTS.has(queryKey.at(3)) &&
    queryKey.at(4) === threadId
  );
};

export type { ActiveFileContext };
