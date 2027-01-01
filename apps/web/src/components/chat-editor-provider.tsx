import {
  createContext,
  use,
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type React from "react";

import { useQueryClient } from "@tanstack/react-query";
import { generateJSON, getHTMLFromFragment } from "@tiptap/core";
import { Placeholder } from "@tiptap/extensions";
import { closeHistory } from "@tiptap/pm/history";
import type {
  EditorState,
  Plugin,
  PluginKey,
  Transaction,
} from "@tiptap/pm/state";
import type { EditorProps } from "@tiptap/pm/view";
import type { Editor, JSONContent } from "@tiptap/react";
import { useEditor } from "@tiptap/react";
import { panic, Result, TaggedError } from "better-result";
import { useTranslations } from "use-intl";

import { CHAT_FILE_INPUT_ACCEPT } from "@stll/api-contract/chat-file-types";
import {
  CHAT_MEMBER_SEND_ACTION,
  type ChatMemberSendAction,
} from "@stll/api-contract/chat-send-intent";
import { ChatComposerLinks } from "@stll/chat/link-editor";
import { pushEach } from "@stll/collections";
import {
  useDebouncedCallback,
  useExternalSyncEffect,
  useLatest,
  useLatestCallback,
  useLayoutSyncEffect,
  useWholeCommitOnChange,
} from "@stll/ui/effects";
import { openFilePicker as openBrowserFilePicker } from "@stll/ui/file-picker";

import {
  useCredentialPasteNotice,
  useCredentialSendNotice,
} from "@/components/chat-composer-paste";
import {
  chatComposerHtml,
  createChatComposerSchemaExtensions,
} from "@/components/chat-composer-schema";
import {
  decisionPassageContent,
  readDecisionPassage,
} from "@/components/chat-decision-passage";
import {
  applyDraftDocToEditor,
  asOwnUndoStep,
  CHAT_DRAFT_ECHO_META,
  ChatUndoRedo,
  startUndoHistory,
  updateCarriesDraftEcho,
} from "@/components/chat-editor-echo";
import {
  createChatComposerDocument,
  userMessageComposerContent,
} from "@/components/chat-editor-markdown.logic";
import { composerStoredMarkdown } from "@/components/chat-editor-source";
import type { ComposerSource } from "@/components/chat-editor-source";
import type { ChatMentionOption } from "@/components/chat-mention-extension";
import { insertChatMention } from "@/components/chat-mention-helpers";
import {
  ChatPastedTextAttachments,
  insertPastedTextChip,
  PASTED_TEXT_ATTACHMENTS_ATTR,
  pastedTextChipContent,
  readPastedTextAttachments,
} from "@/components/chat-pasted-text-extension";
import type {
  PastedTextAttachment,
  PastedTextAttrs,
} from "@/components/chat-pasted-text-extension";
import { containsCredentialCandidate } from "@/components/chat-secret-candidate.logic";
import { ChatAnonDecorations } from "@/components/chat/chat-anon-decorations-extension";
import { chatDraftTextContent } from "@/components/chat/chat-draft-text";
import {
  takeChatFiles,
  useChatFileRefusalNotice,
} from "@/components/chat/chat-files";
import { slashItemChipAttrs } from "@/components/chat/prompt-slash-extension";
import {
  mountedEditorFor,
  mountEditor,
} from "@/components/mounted-editors.logic";
import type { MountedEditors } from "@/components/mounted-editors.logic";
import { seedReferenceHints } from "@/components/references/reference-hints";
import { useRequiredRouteProvider } from "@/components/route-provider-scope/route-provider-scope";
import { chatDraftHasModelContent } from "@/features/chat/lib/chat-message-model-content";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import type { TranslationKey } from "@/i18n/types";
import { getAnalytics } from "@/lib/analytics/provider";
import { normalizeOptionalArray } from "@/lib/arrays";
import {
  areDraftDocsEqual,
  createChatDraftState,
  createEmptyChatDraftDoc,
  hasFileInChatDraft,
  hasTypedChatDraft,
  isChatDraftEmpty,
  isEmptyChatDraftDoc,
  nextDraftForEditorUpdate,
  readWholeChatDraft,
  registerComposerFlush,
  shouldApplyStoredDraftToEditor,
  useChatDraftStore,
  useHasUnsentChatDraft,
} from "@/lib/chat-draft-store";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";
import { getChatThreadKey } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import type { PromptSuggestion } from "@/lib/prompts/types";
import { createUuid } from "@/lib/uuid";
import { PROVIDER_SCOPE } from "@/routes/-app-frame-scope";

// Trailing debounce for mirroring the editor's doc into the draft store, with
// a hard upper bound so a continuous burst still persists periodically. See
// `debouncedPersistEditorDraft` in `useChatEditor` for why the deferral is
// load-bearing.
const CHAT_DRAFT_PERSIST_DEBOUNCE_MS = 250;
const CHAT_DRAFT_PERSIST_MAX_WAIT_MS = 1500;
const CHAT_PLACEHOLDER_CHANGED_META = "chatPlaceholderChanged";
const EMPTY_ATTACHMENTS: ChatDraftAttachment[] = [];
const EMPTY_SENT_MESSAGE_HISTORY: readonly string[] = [];
const EMPTY_CHAT_DRAFT_DOC = createEmptyChatDraftDoc();

export type ChatDraftFileAttachment = {
  type: "file";
  file: File;
  filename: string;
  id: string;
  mimeType: string;
};

/**
 * A chat file the server already stores (a queued message's, taken back into
 * the composer to be written again): shown like any file and sent again by
 * reference, never uploaded twice.
 */
type ChatDraftStoredFileAttachment = {
  type: "stored_file";
  filename: string;
  id: string;
  mimeType: string;
  /** The stored file's URL, as the message part named it. */
  url: string;
};

export type ChatDraftAttachment =
  | ChatDraftFileAttachment
  | ChatDraftStoredFileAttachment
  | PastedTextAttachment;

export type ChatInputDraft = {
  files: ChatDraftAttachment[];
  html: string;
};

/**
 * What a composer send did with the draft it was handed. `submit` clears the
 * composer before it calls the send, then restores the draft unless the send
 * reports `sent`; a send that throws restores it as well. Every send names
 * its outcome, so a send that declines (no AI key, a model choice that did
 * not save, a busy thread) cannot drop the user's draft by returning early.
 */
export type ChatSendOutcome =
  | { kind: "sent" }
  | {
      kind: "kept";
      /** A materialized thread can supersede the local draft id during submit. */
      restoreThreadKey?: string;
    };

/** The draft was sent or consumed (a command that ran), so it stays cleared. */
export const CHAT_SEND_SENT = {
  kind: "sent",
} as const satisfies ChatSendOutcome;
/** The send declined; the composer gets the draft back for a retry. */
export const CHAT_SEND_KEPT = {
  kind: "kept",
} as const satisfies ChatSendOutcome;

export type ChatSend = (
  draft: ChatInputDraft,
) => Promise<ChatSendOutcome> | ChatSendOutcome;

export const CHAT_MENTION_SOURCE_LABELS = {
  context: "chat.composerMenu.context",
  files: "common.files",
  caseLaw: "common.caseLaw",
} as const satisfies Record<string, TranslationKey>;

type ChatMentionSourceLabelKey =
  (typeof CHAT_MENTION_SOURCE_LABELS)[keyof typeof CHAT_MENTION_SOURCE_LABELS];

export type ChatInputMentionSource = {
  id: string;
  labelKey: ChatMentionSourceLabelKey;
  getItems: () => ChatMentionOption[] | Promise<ChatMentionOption[]>;
  searchItems?: ((query: string) => Promise<ChatMentionOption[]>) | undefined;
};

class ChatMentionSourceError extends TaggedError("ChatMentionSourceError")<{
  message: string;
  sourceId: string;
  labelKey: ChatMentionSourceLabelKey;
  operation: "getItems" | "searchItems";
  cause: unknown;
  retryable: true;
}> {}

type ChatMentionSourceResult = {
  items: ChatMentionOption[];
  failures: ChatMentionSourceError[];
};

const readMentionSources = async (
  sources: readonly ChatInputMentionSource[],
  read: { operation: "getItems" } | { operation: "searchItems"; query: string },
): Promise<ChatMentionSourceResult> => {
  const results = await Promise.all(
    sources.map(async (source) => ({
      sourceId: source.id,
      labelKey: source.labelKey,
      result: await Result.tryPromise(async () => {
        switch (read.operation) {
          case "getItems":
            return await source.getItems();
          case "searchItems":
            if (source.searchItems === undefined) {
              return [];
            }
            return await source.searchItems(read.query);
          default:
            read satisfies never;
            return panic("Unhandled mention read");
        }
      }),
    })),
  );
  const items: ChatMentionOption[] = [];
  const failures: ChatMentionSourceError[] = [];
  for (const { sourceId, labelKey, result } of results) {
    if (Result.isError(result)) {
      const error = new ChatMentionSourceError({
        message: "Mention source unavailable",
        sourceId,
        labelKey,
        operation: read.operation,
        cause: result.error,
        retryable: true,
      });
      getAnalytics().captureError(error, {
        fingerprintKey: "readMentionSources:failure",
        scope: {
          type: "handler",
          handlerId: `chat-mention.${labelKey}.${read.operation}`,
        },
      });
      failures.push(error);
      continue;
    }
    pushEach(items, result.value);
  }
  return { items, failures };
};

const EMPTY_MENTION_SOURCES: readonly ChatInputMentionSource[] = [];

type ChatInputPluginRegistration = {
  key: string | PluginKey;
  plugin: Plugin;
};

export type ChatInputExtensionRegistration = {
  mentionSources?: ChatInputMentionSource[];
  plugins?: ChatInputPluginRegistration[];
};

type RegisteredExtension = {
  registration: ChatInputExtensionRegistration;
  token: symbol;
};

export type ChatMessageDraftFile = Exclude<
  ChatDraftAttachment,
  PastedTextAttachment
>;

/**
 * A message the user wrote that has no other place on the page any more,
 * such as an edit of a message the server dropped: its composer markup, the
 * texts it carried as pasted-text attachments, and its files.
 */
export type ChatMessageDraftHandoff = {
  files: readonly ChatMessageDraftFile[];
  html: string;
  pastedTexts: readonly string[];
};

type UnsentDraft = {
  attachments: ChatDraftAttachment[];
  doc: JSONContent;
};

/** A message as the draft it was sent from, whether or not a composer is
 *  mounted to read its markup. */
const unsentDraftOfMessage = ({
  files,
  html,
  pastedTexts,
}: ChatMessageDraftHandoff): UnsentDraft => {
  const content = userMessageComposerContent(html);
  return {
    attachments: [
      ...pastedTexts.map((text) => ({
        type: "pasted_text" as const,
        id: createUuid(),
        text,
      })),
      ...files,
    ],
    doc:
      typeof content === "string"
        ? generateJSON(
            content,
            createChatComposerSchemaExtensions({
              onChip: () => undefined,
              onCredential: () => undefined,
            }),
          )
        : content,
  };
};

// As with Edit on a queued message, put the unsent draft before what the
// member typed next. Keep the original JSON, including mentions and marks.
const recoverUnsentDraft = ({
  submitted,
  current,
}: {
  submitted: UnsentDraft;
  current: UnsentDraft | null;
}) => {
  if (current === null) {
    return createChatDraftState(submitted);
  }
  const attachments = [...submitted.attachments, ...current.attachments];
  const content: JSONContent[] = [];
  for (const { doc } of [submitted, current]) {
    if (
      doc.content === undefined ||
      doc.content.length === 0 ||
      isEmptyChatDraftDoc(doc)
    ) {
      continue;
    }
    if (content.length > 0) {
      content.push({ type: "paragraph" });
    }
    for (const node of doc.content) {
      content.push(node);
    }
  }
  if (content.length === 0) {
    content.push({ type: "paragraph" });
  }
  return createChatDraftState({
    attachments,
    doc: {
      type: "doc",
      attrs: {
        ...submitted.doc.attrs,
        ...current.doc.attrs,
        [PASTED_TEXT_ATTACHMENTS_ATTR]: attachments.filter(
          (attachment) => attachment.type === "pasted_text",
        ),
      },
      content,
    },
  });
};

type ActiveChatEditorHandle = {
  appendParagraph: (text: string) => void;
  focus: () => void;
  insertMention: (mention: ChatMentionOption) => void;
  insertPastedText: (attrs: PastedTextAttrs) => void;
  restoreMessageDraft: (draft: ChatMessageDraftHandoff) => boolean;
  restoreUnsentDraft: (draft: UnsentDraft) => boolean;
  threadKey: string;
};

export type ChatEditorController = {
  attachments: ChatDraftAttachment[];
  blur: () => void;
  canSubmit: boolean;
  threadKey: string;
  /**
   * Read-only TipTap handle. TipTap nulls `commandManager` on destroy, so
   * any `editor.commands.*` access after teardown throws. Always narrow
   * with `getLiveEditor(editor)` at the point of use, or prefer the
   * controller's mutation
   * helpers (`blur`, `setEditable`, `setContent`, ...) which already
   * guard against the destroyed state.
   */
  editor: Editor | null;
  focus: () => void;
  handleDragOver: (event: React.DragEvent) => void;
  handleDrop: (event: React.DragEvent) => void;
  handlePaste: (
    event: Pick<ClipboardEvent, "clipboardData" | "preventDefault">,
  ) => void;
  isEmpty: boolean;
  openFilePicker: () => void;
  /**
   * The placeholder string the surface should render. Resolves the
   * suggested-followup "tab to ask" hint, an explicit override, and the
   * default in that order. Surfaces render this themselves (see
   * `ChatInputSurface`); TipTap's own placeholder is suppressed for the
   * chat editor to avoid a double-rendered overlay.
   */
  placeholder: string;
  removeFile: (id: string) => void;
  expandPastedText: (id: string) => void;
  /** Add a prompt in paragraphs of its own, after what the composer holds. */
  addContent: (content: ComposerSource) => void;
  /**
   * Replace the prompt, for a surface that rewrites or clears the member's own
   * words because they asked for that; any other button adds (`addContent`)
   * or sends beside them (`sendPrompt`). The composer parses its own inline
   * Markdown and has no HTML path, so the input is minted by `composerText`
   * (prose, verbatim) or one of the Markdown constructors beside it.
   */
  setContent: (content: ComposerSource) => void;
  /** Put a suggestion in: after what the member wrote, or in the place of the
   *  one picked before it. */
  selectPrompt: (prompt: PromptSuggestion) => void;
  /** Send a prompt a button brings, beside the draft: the composer keeps its
   *  words and files. A prompt that was not sent goes in front of them. */
  sendPrompt: (prompt: ComposerSource, send: ChatSend) => Promise<void>;
  setEditable: (editable: boolean) => void;
  setSubmitHandler: (handler: ChatComposerSubmitHandler | null) => void;
  /**
   * Send the draft through `send`. `action` names the member's action when
   * it went through the surface's submit handler, so a send confirmed after
   * a warning repeats that action.
   */
  submit: (send: ChatSend, action?: ChatMemberSendAction) => Promise<void>;
};

/**
 * A surface's submit: Enter and the send button are the plain `send`,
 * Cmd/Ctrl+Enter is `queue`. A surface that offers no queue sends both
 * alike.
 */
type ChatComposerSubmitHandler = (
  action: ChatMemberSendAction,
) => Promise<void>;

// The stable manager API: every field is a `useCallback`, so the whole value
// keeps one identity for the provider's lifetime. `extensionVersion` — the one
// value that changes as registrations come and go — deliberately lives in a
// SEPARATE context (`ChatEditorExtensionVersionContext`) rather than here.
// Folding it in would rebuild this value on every register/unregister and
// re-render every consumer of the API (including the mention-registration
// hooks, whose effects would then re-register and bump the version again — an
// update loop that trips React's max-update-depth guard under load).
type ChatEditorManagerContextValue = {
  focusThread: (threadRef: ChatThreadRef) => void;
  getMentionItems: () => Promise<ChatMentionSourceResult>;
  getPluginRegistrations: () => ChatInputPluginRegistration[];
  /** Whether a composer for the thread is on screen to take what is handed
   *  to it, rather than only its stored draft. */
  hasLiveComposer: (threadRef: ChatThreadRef) => boolean;
  searchMentionItems: (query: string) => Promise<ChatMentionSourceResult>;
  insertMentionIntoThread: (
    threadRef: ChatThreadRef,
    mention: ChatMentionOption,
  ) => void;
  /** A pasted-text chip (a quote) at the caret of the thread's live
   *  composer, or at the end of its stored draft when none is live. */
  insertPastedTextIntoThread: (
    threadRef: ChatThreadRef,
    attrs: PastedTextAttrs,
  ) => void;
  /** `text` after whatever the thread's live composer holds, or at the end
   *  of its stored draft when none is live. The live composer's latest
   *  keystrokes reach its stored draft only after a debounce, so appending
   *  to the stored draft while it is live would lose them. */
  appendParagraphToThread: (threadRef: ChatThreadRef, text: string) => void;
  registerActiveEditor: (handle: ActiveChatEditorHandle) => () => void;
  restoreUnsentDraftIntoThread: (threadKey: string, draft: UnsentDraft) => void;
  /** Put `draft` into the thread's live composer, ahead of whatever the
   *  composer already holds. False when the thread has no live composer. */
  restoreMessageDraftIntoThread: (
    threadRef: ChatThreadRef,
    draft: ChatMessageDraftHandoff,
  ) => boolean;
  /** Give a message that was not sent back to the thread: into its live
   *  composer, ahead of whatever it holds, or into its stored draft, which
   *  the thread's next composer takes. */
  returnMessageToThread: (
    threadRef: ChatThreadRef,
    message: ChatMessageDraftHandoff,
  ) => void;
  registerExtension: (
    id: string,
    registration: ChatInputExtensionRegistration,
  ) => () => void;
};

const ChatEditorManagerContext =
  createContext<ChatEditorManagerContextValue | null>(null);

// Carries only the registration version counter. Bumped on every
// register/unregister and read via `useChatEditorExtensionVersion` (the
// editor's plugin-sync effect, the Context picker's search key), so a bump
// re-renders those subscribers instead of every holder of the manager API.
const ChatEditorExtensionVersionContext = createContext<number>(0);

const isSuggestionPluginState = (
  value: unknown,
): value is { active: boolean } =>
  value !== null &&
  typeof value === "object" &&
  "active" in value &&
  typeof value.active === "boolean";

const isSuggestionPluginActive = (state: EditorState): boolean =>
  state.plugins.some((plugin) => {
    const pluginState: unknown = plugin.getState(state);
    return isSuggestionPluginState(pluginState) && pluginState.active;
  });

const isUsableEditor = (editor: Editor | null | undefined): editor is Editor =>
  editor !== null && editor !== undefined && !editor.isDestroyed;

/**
 * Focus the composer at the end of its text now. tiptap's `focus` command
 * moves focus on the next frame; a key pressed before then lands on the page
 * and is lost, as one typed while a new chat moves to its own page was.
 */
const focusEditorAtEnd = (editor: Editor) => {
  // `false` when the view is not mounted yet; there is nothing to focus then.
  if (editor.commands.focus("end")) {
    editor.view.focus();
  }
};

const noEditorSubscription = () => undefined;

const isSelectionAtStart = ({ selection }: EditorState) =>
  selection.empty && selection.from <= 1;

const isSelectionAtEnd = ({ doc, selection }: EditorState) =>
  selection.empty && selection.to >= doc.content.size - 1;

const handleDragOver = (event: React.DragEvent) => {
  event.preventDefault();
};

/** Lazily initializes a ref-held Map on first use instead of allocating a
 *  fresh (and discarded) instance on every render. Module-scope so callers can
 *  reference it inside memoized callbacks without listing it as a dependency. */
const getOrCreateMap = <K, V>(ref: {
  current: Map<K, V> | null;
}): Map<K, V> => {
  ref.current ??= new Map();
  return ref.current;
};

/** Same lazy-init pattern as {@link getOrCreateMap}, for a ref-held WeakSet. */
const getOrCreateWeakSet = <T extends object>(ref: {
  current: WeakSet<T> | null;
}): WeakSet<T> => {
  ref.current ??= new WeakSet();
  return ref.current;
};

export const ChatEditorProvider = ({ children }: React.PropsWithChildren) => {
  const registrationsRef = useRef<Map<string, RegisteredExtension> | null>(
    null,
  );
  // Every live composer, by thread (see `mounted-editors.logic`).
  const mountedEditorsRef =
    useRef<MountedEditors<ActiveChatEditorHandle> | null>(null);
  const [extensionVersion, setExtensionVersion] = useState(0);

  const getMentionItems = useCallback(async () => {
    const sources = Array.from(
      getOrCreateMap(registrationsRef).values(),
    ).flatMap(
      ({ registration }) =>
        registration.mentionSources ?? EMPTY_MENTION_SOURCES,
    );
    return await readMentionSources(sources, { operation: "getItems" });
  }, []);

  const getPluginRegistrations = useCallback(() => {
    const plugins: ChatInputPluginRegistration[] = [];

    for (const { registration } of getOrCreateMap(registrationsRef).values()) {
      if (!registration.plugins) {
        continue;
      }

      pushEach(plugins, registration.plugins);
    }

    return plugins;
  }, []);

  const searchMentionItems = useCallback(async (query: string) => {
    const sources = Array.from(
      getOrCreateMap(registrationsRef).values(),
    ).flatMap(
      ({ registration }) =>
        registration.mentionSources ?? EMPTY_MENTION_SOURCES,
    );
    return await readMentionSources(sources, {
      operation: "searchItems",
      query,
    });
  }, []);

  const registerExtension = useCallback(
    (id: string, registration: ChatInputExtensionRegistration) => {
      const token = Symbol(id);
      getOrCreateMap(registrationsRef).set(id, {
        registration,
        token,
      });
      setExtensionVersion((value) => value + 1);

      return () => {
        const current = getOrCreateMap(registrationsRef).get(id);
        if (current === undefined || current.token !== token) {
          return;
        }

        getOrCreateMap(registrationsRef).delete(id);
        setExtensionVersion((value) => value + 1);
      };
    },
    [],
  );

  const registerActiveEditor = useCallback(
    (handle: ActiveChatEditorHandle) =>
      mountEditor(getOrCreateMap(mountedEditorsRef), handle.threadKey, handle),
    [],
  );

  const insertMentionIntoThread = useCallback(
    (threadRef: ChatThreadRef, mention: ChatMentionOption) => {
      const threadKey = getChatThreadKey(threadRef);
      const activeEditor = mountedEditorFor(
        mountedEditorsRef.current,
        threadKey,
      );

      if (activeEditor !== null) {
        activeEditor.insertMention(mention);
        return;
      }

      useChatDraftStore.getState().insertMention(threadKey, mention);
    },
    [],
  );

  const insertPastedTextIntoThread = useCallback(
    (threadRef: ChatThreadRef, attrs: PastedTextAttrs) => {
      const threadKey = getChatThreadKey(threadRef);
      const activeEditor = mountedEditorFor(
        mountedEditorsRef.current,
        threadKey,
      );

      if (activeEditor !== null) {
        activeEditor.insertPastedText(attrs);
        return;
      }

      useChatDraftStore
        .getState()
        .insertInlineContent(threadKey, pastedTextChipContent(attrs));
    },
    [],
  );

  const appendParagraphToThread = useCallback(
    (threadRef: ChatThreadRef, text: string) => {
      const threadKey = getChatThreadKey(threadRef);
      const activeEditor = mountedEditorFor(
        mountedEditorsRef.current,
        threadKey,
      );

      if (activeEditor !== null) {
        activeEditor.appendParagraph(text);
        return;
      }

      useChatDraftStore.getState().appendParagraph(threadKey, text);
    },
    [],
  );

  const restoreMessageDraftIntoThread = useCallback(
    (threadRef: ChatThreadRef, draft: ChatMessageDraftHandoff): boolean => {
      const activeEditor = mountedEditorFor(
        mountedEditorsRef.current,
        getChatThreadKey(threadRef),
      );
      return activeEditor?.restoreMessageDraft(draft) ?? false;
    },
    [],
  );

  // The sending editor can now belong to another thread. Resolve the
  // destination at settlement, including a replacement composer's live keys.
  const restoreUnsentDraftIntoThread = useCallback(
    (threadKey: string, submitted: UnsentDraft) => {
      const activeEditor = mountedEditorFor(
        mountedEditorsRef.current,
        threadKey,
      );
      if (activeEditor?.restoreUnsentDraft(submitted)) {
        return;
      }
      useChatDraftStore.getState().setDraft(
        threadKey,
        recoverUnsentDraft({
          submitted,
          current: readWholeChatDraft(threadKey),
        }),
      );
    },
    [],
  );

  const focusThread = useCallback((threadRef: ChatThreadRef) => {
    mountedEditorFor(
      mountedEditorsRef.current,
      getChatThreadKey(threadRef),
    )?.focus();
  }, []);

  const returnMessageToThread = useCallback(
    (threadRef: ChatThreadRef, message: ChatMessageDraftHandoff) => {
      restoreUnsentDraftIntoThread(
        getChatThreadKey(threadRef),
        unsentDraftOfMessage(message),
      );
      focusThread(threadRef);
    },
    [focusThread, restoreUnsentDraftIntoThread],
  );

  const hasLiveComposer = useCallback(
    (threadRef: ChatThreadRef) =>
      mountedEditorFor(
        mountedEditorsRef.current,
        getChatThreadKey(threadRef),
      ) !== null,
    [],
  );

  const contextValue = useMemo<ChatEditorManagerContextValue>(
    () => ({
      appendParagraphToThread,
      focusThread,
      getMentionItems,
      hasLiveComposer,
      getPluginRegistrations,
      insertMentionIntoThread,
      insertPastedTextIntoThread,
      registerActiveEditor,
      registerExtension,
      restoreMessageDraftIntoThread,
      restoreUnsentDraftIntoThread,
      returnMessageToThread,
      searchMentionItems,
    }),
    [
      appendParagraphToThread,
      focusThread,
      getMentionItems,
      getPluginRegistrations,
      hasLiveComposer,
      insertMentionIntoThread,
      insertPastedTextIntoThread,
      registerActiveEditor,
      registerExtension,
      restoreMessageDraftIntoThread,
      restoreUnsentDraftIntoThread,
      returnMessageToThread,
      searchMentionItems,
    ],
  );

  return (
    <ChatEditorManagerContext value={contextValue}>
      <ChatEditorExtensionVersionContext value={extensionVersion}>
        <UnsentChatDraftGuard />
        {children}
      </ChatEditorExtensionVersionContext>
    </ChatEditorManagerContext>
  );
};

/**
 * The chat editor manager for a composer that may mount where no route put
 * one above it, such as the overlay of a public law reader. Under an existing
 * provider it passes that provider's manager through, so the composer shares
 * its registrations and drafts guard instead of starting a rival one.
 */
export const ChatEditorScope = ({ children }: React.PropsWithChildren) => {
  const manager = use(ChatEditorManagerContext);
  return manager === null ? (
    <ChatEditorProvider>{children}</ChatEditorProvider>
  ) : (
    <ChatEditorManagerContext value={manager}>
      {children}
    </ChatEditorManagerContext>
  );
};

/**
 * The manager when a provider is above, or null: for a surface that hands
 * content to a composer when one is there and does without otherwise, such as
 * a reader's selection toolbar on a page a visitor reads.
 */
export const useOptionalChatEditorManager =
  (): ChatEditorManagerContextValue | null => use(ChatEditorManagerContext);

// Drafts live in memory for every thread, including threads whose composer is
// not mounted, so the provider that owns their lifecycle reports them; a
// separate component keeps the flip from re-rendering the provider.
const UnsentChatDraftGuard = () => {
  const isDirty = useHasUnsentChatDraft();
  useUnsavedWork({
    surface: "chat-draft",
    guard: "unload",
    isDirty,
    isOwnWork: hasTypedChatDraft,
    isLostOnClose: hasFileInChatDraft,
  });
  return null;
};

export const useChatEditorExtensions = () => {
  const context = useChatEditorManager();
  return { registerExtension: context.registerExtension };
};

export const useChatEditorManager = () =>
  useRequiredRouteProvider({
    context: ChatEditorManagerContext,
    scope: PROVIDER_SCOPE.composer,
    missingMessage:
      "useChatEditorManager must be used within ChatEditorProvider",
  });

// Subscribes only to the registration version, so the editor's plugin-sync
// effect re-runs when extensions change without dragging the whole manager API
// into the volatile-value subscription (see `ChatEditorExtensionVersionContext`).
export const useChatEditorExtensionVersion = () =>
  use(ChatEditorExtensionVersionContext);

type UseChatComposerWiringOptions = {
  controller: ChatEditorController;
  inputDisabled: boolean;
  onSubmit: ChatSend;
  /**
   * The member's queue action (Cmd/Ctrl+Enter, a queue button); omitted, it
   * sends as `onSubmit` does.
   */
  onQueue?: ChatSend | undefined;
  onSubmitError?: ((error: unknown) => void) | undefined;
  /**
   * Pre-submit gate. Return `false` to abort the submit (e.g. when a
   * file-aware caller wants to block until a DOCX snapshot is ready).
   * Returning `true` or `undefined` lets the submit proceed.
   */
  onSubmitGuard?: (() => boolean | undefined) | undefined;
  submitDisabled: boolean;
};

/**
 * Wires the three effects every chat-composer surface needs:
 *   1. an Enter→submit handler registered with the controller,
 *   2. `setEditable`/`blur` synced to `inputDisabled`,
 *   3. a `submitDraft` callback that respects the disabled gate.
 *
 * New composer surfaces should consume this hook rather than
 * re-implementing the effects: the wiring lives next to the editor
 * itself, so the use-after-destroy hazard is centrally guarded.
 */
export const useChatComposerWiring = ({
  controller,
  inputDisabled,
  onSubmit,
  onQueue,
  onSubmitError,
  onSubmitGuard,
  submitDisabled,
}: UseChatComposerWiringOptions) => {
  const { blur, setEditable, setSubmitHandler, submit } = controller;

  const submitDraft = useCallback(
    async (action: ChatMemberSendAction) => {
      if (submitDisabled) {
        return;
      }
      if (onSubmitGuard?.() === false) {
        return;
      }
      const send =
        action === CHAT_MEMBER_SEND_ACTION.queue && onQueue !== undefined
          ? onQueue
          : onSubmit;
      try {
        await submit(send, action);
      } catch (error) {
        onSubmitError?.(error);
      }
    },
    [onQueue, onSubmit, onSubmitError, onSubmitGuard, submit, submitDisabled],
  );

  // In the same step as the content of the composer.
  useLayoutSyncEffect(() => {
    setSubmitHandler(submitDraft);
    return () => {
      setSubmitHandler(null);
    };
  }, [setSubmitHandler, submitDraft]);

  useExternalSyncEffect(() => {
    setEditable(!inputDisabled);
    if (inputDisabled) {
      blur();
    }
  }, [blur, inputDisabled, setEditable]);

  return { submitDraft };
};

/** What the composer's handlers read of the chat its content belongs to. */
type BoundChat = {
  attachments: ChatDraftAttachment[];
  /** How far back the arrow keys went through `sentMessageHistory`. */
  historyIndex: number | null;
  onDraftStart: (() => void) | undefined;
  sentMessageHistory: readonly string[];
  threadKey: string;
  threadRef: ChatThreadRef;
};

export const useChatEditor = ({
  defaultPlaceholder,
  onDraftStart,
  placeholder,
  sentMessageHistory,
  threadRef,
}: {
  /** Short visible prompt. Keep the shortcut hints in the accessible name. */
  defaultPlaceholder?: string | undefined;
  onDraftStart?: (() => void) | undefined;
  placeholder?: string | undefined;
  sentMessageHistory?: readonly string[] | undefined;
  threadRef: ChatThreadRef;
}): ChatEditorController => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  // Suggested follow-ups live under the answer they follow
  // (`SuggestedFollowups`), never in the composer as ghost text.
  const label = placeholder ?? t("chat.placeholder");
  const resolvedPlaceholder = placeholder ?? defaultPlaceholder ?? label;
  const placeholderRef = useRef({ label, text: resolvedPlaceholder });
  // oxlint-disable-next-line react/refs -- latest-ref mirror: the imperative editor's Placeholder plugin reads placeholderRef.current out-of-render, so it must hold this render's value
  placeholderRef.current = { label, text: resolvedPlaceholder };
  const submitHandlerRef = useRef<ChatComposerSubmitHandler | null>(null);
  // The message "Send anyway" was pressed for: that text with those files in
  // that thread.
  const confirmedCredentialSendRef = useRef<{
    files: readonly ChatDraftAttachment[];
    html: string;
    threadKey: string;
  } | null>(null);
  // The open warning before an ordinary message, which ends with its text.
  const endSendWarningRef = useRef<(() => void) | null>(null);
  // The warning and its confirmation hold for one message as it stands: its
  // text, its files and its chat.
  const endSendWarning = useCallback(() => {
    endSendWarningRef.current?.();
    endSendWarningRef.current = null;
    confirmedCredentialSendRef.current = null;
  }, []);
  const activePluginKeysRef = useRef<(string | PluginKey)[]>([]);
  const editorRef = useRef<Editor | null>(null);
  // Every `doc` object this editor's own `onUpdate` persists to the draft
  // store is recorded here by identity. The draft-apply effect consults it to
  // avoid ever pushing editor-authored content back into the editor (see
  // `shouldApplyStoredDraftToEditor`). A WeakSet lets superseded draft docs be
  // collected once the store drops them, and identity membership survives even
  // when the store has already advanced past a given snapshot, which is what a
  // lagging passive effect closes over during fast typing.
  //
  // Marks are per-thread: one mounted editor serves many threads, so a thread
  // switch resets this set (see the reset effect below). The stored draft for
  // the incoming thread was authored under the previous thread's set, so it
  // counts as external and gets restored into the editor.
  const editorAuthoredDocsRef = useRef<WeakSet<JSONContent> | null>(null);
  // The stored draft doc the binding commit took into the editor (the empty
  // sentinel for none), consumed by the passive sync's next run.
  const draftTakenAtBindingRef = useRef<JSONContent | null>(null);
  const isNavigatingHistoryRef = useRef(false);
  const draftStartedThreadKeyRef = useRef<string | null>(null);
  const threadKey = getChatThreadKey(threadRef);
  const {
    getPluginRegistrations,
    registerActiveEditor,
    restoreUnsentDraftIntoThread,
  } = useChatEditorManager();
  const extensionVersion = useChatEditorExtensionVersion();
  const draft = useChatDraftStore(
    (state) => state.draftsByThreadKey[threadKey] ?? null,
  );
  const setDraft = useChatDraftStore((state) => state.setDraft);
  const clearDraft = useChatDraftStore((state) => state.clearDraft);
  const draftDoc = draft?.doc ?? EMPTY_CHAT_DRAFT_DOC;
  // `useEditor` only reads `content` at creation; later drafts reach the
  // editor through the draft-apply effect below. Freezing the initial doc
  // keeps the option identity-stable so the react binding never re-applies
  // editor options mid-typing (see the `useEditor` call for why that matters).
  const [initialDraftDoc] = useState(() => ({
    ...draftDoc,
    attrs: {
      ...draftDoc.attrs,
      [PASTED_TEXT_ATTACHMENTS_ATTR]: (
        draft?.attachments ?? EMPTY_ATTACHMENTS
      ).filter((attachment) => attachment.type === "pasted_text"),
    },
  }));
  const attachments = draft?.attachments ?? EMPTY_ATTACHMENTS;
  const showCredentialPasteNotice = useCredentialPasteNotice();
  const warnCredentialSend = useCredentialSendNotice();
  const warnRefusedFiles = useChatFileRefusalNotice();
  const pastedTextAttachmentsRef = useRef<unknown>(null);
  // The chat the editor's content belongs to, with everything of that chat a
  // key, paste, drop or send reads. The layout effect that changes the content
  // replaces it (below), never a render: a page being prepared renders the next
  // chat while this one is still open. Handlers read the chat from here, not
  // from the render that made them.
  const renderedChat = {
    onDraftStart,
    sentMessageHistory: sentMessageHistory ?? EMPTY_SENT_MESSAGE_HISTORY,
    threadKey,
    threadRef,
  };
  const committedChatRef = useLatest(renderedChat);
  const boundChatRef = useRef<BoundChat>({
    ...renderedChat,
    attachments,
    historyIndex: null,
  });
  // A change within the same chat; the binding effect handles a change of chat.
  useLayoutSyncEffect(() => {
    const bound = boundChatRef.current;
    if (bound.threadKey === threadKey) {
      bound.attachments = attachments;
      bound.onDraftStart = onDraftStart;
    }
  }, [attachments, onDraftStart, threadKey]);
  useLayoutSyncEffect(() => {
    const bound = boundChatRef.current;
    if (bound.threadKey === threadKey) {
      bound.historyIndex = null;
      bound.sentMessageHistory =
        sentMessageHistory ?? EMPTY_SENT_MESSAGE_HISTORY;
    }
  }, [sentMessageHistory, threadKey]);
  useWholeCommitOnChange(threadKey);

  const markDraftStarted = useCallback(() => {
    const bound = boundChatRef.current;
    if (draftStartedThreadKeyRef.current === bound.threadKey) {
      return;
    }

    draftStartedThreadKeyRef.current = bound.threadKey;
    bound.onDraftStart?.();
  }, []);

  // Flush-time persist of the editor's live doc into the draft store. The
  // debounce is load-bearing, not cosmetic: the draft store is a mirror of
  // the editor, and this hook's own subscription re-renders the host surface
  // on every store write. Persisting synchronously per keystroke made fast
  // input outpace React's commits — every commit then finished with more
  // sync work already pending, which React's max-update-depth counter reads
  // as a loop (~50 keystrokes in one sustained burst) and turns into a crash
  // that also drops the backlogged keystrokes. Deferring the mirror write
  // caps the re-render rate while the editor remains the source of truth;
  // `maxWait` bounds how far the store can lag a continuous burst, and
  // submit/unmount/thread-switch below cancel or flush the pending write so
  // the mirror never resurrects or loses a draft across those boundaries.
  const persistEditorDraft = (
    targetEditor: Editor,
    targetThreadKey: string,
  ) => {
    // Every change of thread flushes first, so a write for another thread than
    // the content's has nothing of its own left to keep.
    if (
      targetEditor.isDestroyed ||
      boundChatRef.current.threadKey !== targetThreadKey
    ) {
      return;
    }
    const storedDraft =
      useChatDraftStore.getState().draftsByThreadKey[targetThreadKey] ?? null;
    // Returns null for no-op updates whose document already matches the
    // stored draft, so an update burst that ends where it started writes
    // nothing.
    const nextDraft = nextDraftForEditorUpdate({
      attachments: boundChatRef.current.attachments,
      nextDoc: targetEditor.getJSON(),
      storedDoc: storedDraft?.doc ?? EMPTY_CHAT_DRAFT_DOC,
    });
    if (!nextDraft) {
      return;
    }
    // Mark this doc as editor-authored so the (lagging) draft-apply effect
    // never reverts the editor to it. `nextDraft.doc` is the exact object
    // the store will hand back as `draftDoc`, so identity membership is
    // reliable. A change of thread starts a new set after its flush, so the
    // outgoing draft counts as external and restores into the editor when
    // the user switches back.
    getOrCreateWeakSet(editorAuthoredDocsRef).add(nextDraft.doc);
    setDraft(targetThreadKey, nextDraft);
  };
  const debouncedPersistEditorDraft = useDebouncedCallback(
    persistEditorDraft,
    CHAT_DRAFT_PERSIST_DEBOUNCE_MS,
    { maxWait: CHAT_DRAFT_PERSIST_MAX_WAIT_MS },
  );

  // Flush a pending mirror write when the composer rebinds to another thread
  // (the debounced call still carries the previous thread's editor + key) and
  // on unmount, so a draft typed within the debounce window is never lost.
  // It runs in the commit that rebinds or removes this composer, before that
  // commit's layout effects take the bound thread's draft (below), in this
  // composer or in one mounted in the same commit: a new chat's first send
  // moves to the chat's own page, whose composer takes every key typed here.
  useLayoutSyncEffect(
    () => () => {
      debouncedPersistEditorDraft.flush();
    },
    [debouncedPersistEditorDraft, threadKey],
  );

  const handleEditorUpdate = useLatestCallback(
    ({
      nextEditor,
      transactions,
    }: {
      nextEditor: Editor;
      transactions: readonly Transaction[];
    }) => {
      // A store->editor echo (the draft-apply effect or submit-restore
      // pushing an already-stored draft back in) must never re-enter the
      // persist path: a `setContent`/`getJSON` roundtrip can normalize the
      // doc, and persisting the normalized variant would churn the stored
      // reference and re-trigger the editor.
      if (updateCarriesDraftEcho(transactions)) {
        return;
      }

      // tiptap also emits `update` for events that leave the document alone
      // (e.g. `setEditable` re-applied while a response streams). Those must
      // not reset the message-history cursor, mark a draft started, or
      // schedule a persist — only genuine document changes do.
      if (!transactions.some((transaction) => transaction.docChanged)) {
        return;
      }

      const pastedAttachments: unknown =
        nextEditor.state.doc.attrs[PASTED_TEXT_ATTACHMENTS_ATTR];
      if (pastedTextAttachmentsRef.current !== pastedAttachments) {
        pastedTextAttachmentsRef.current = pastedAttachments;
        const nextAttachments = [
          ...boundChatRef.current.attachments.filter(
            (attachment) => attachment.type !== "pasted_text",
          ),
          ...readPastedTextAttachments(pastedAttachments),
        ];
        boundChatRef.current.attachments = nextAttachments;
        const doc = nextEditor.getJSON();
        getOrCreateWeakSet(editorAuthoredDocsRef).add(doc);
        setDraft(
          boundChatRef.current.threadKey,
          createChatDraftState({ attachments: nextAttachments, doc }),
        );
      }

      if (!isNavigatingHistoryRef.current) {
        boundChatRef.current.historyIndex = null;
      }

      if (!nextEditor.isEmpty) {
        markDraftStarted();
      }

      debouncedPersistEditorDraft(nextEditor, boundChatRef.current.threadKey);
    },
  );

  const handleMessageHistoryKeyDown = useCallback(
    (state: EditorState, event: KeyboardEvent) => {
      if (
        (event.key !== "ArrowUp" && event.key !== "ArrowDown") ||
        event.isComposing
      ) {
        return false;
      }

      if (isSuggestionPluginActive(state)) {
        return false;
      }

      if (boundChatRef.current.attachments.length > 0) {
        return false;
      }

      const targetEditor = editorRef.current;
      if (targetEditor === null) {
        return false;
      }

      const { historyIndex: currentIndex, sentMessageHistory: history } =
        boundChatRef.current;
      if (history.length === 0) {
        return false;
      }

      if (event.key === "ArrowDown" && currentIndex === null) {
        return false;
      }

      const currentHtml = chatComposerHtml(targetEditor);
      if (currentIndex === null && currentHtml !== "") {
        return false;
      }

      if (currentIndex !== null) {
        const isAtHistoryBoundary =
          event.key === "ArrowUp"
            ? isSelectionAtStart(state)
            : isSelectionAtEnd(state);
        if (!isAtHistoryBoundary) {
          return false;
        }
      }

      let nextIndex: number | null = null;
      if (event.key === "ArrowUp") {
        nextIndex = Math.min((currentIndex ?? -1) + 1, history.length - 1);
      } else if (currentIndex !== null && currentIndex > 0) {
        nextIndex = currentIndex - 1;
      }
      const nextMessage =
        nextIndex === null ? "" : (history.at(nextIndex) ?? "");

      event.preventDefault();
      isNavigatingHistoryRef.current = true;
      try {
        // A sent message is stored Markdown once the server has it; read it
        // the way an edit does, so a typed `1.` stays its text.
        targetEditor.commands.setContent(
          nextMessage === "" ? "" : userMessageComposerContent(nextMessage),
        );
        targetEditor.commands.focus("end");
      } finally {
        isNavigatingHistoryRef.current = false;
      }
      boundChatRef.current.historyIndex = nextIndex;
      if (nextMessage !== "") {
        markDraftStarted();
      }
      return true;
    },
    [markDraftStarted],
  );

  const addPastedTextAttachment = useLatestCallback((text: string) => {
    const targetEditor = editorRef.current;
    if (!isUsableEditor(targetEditor)) {
      return;
    }
    targetEditor.view.dispatch(
      closeHistory(targetEditor.state.tr).setDocAttribute(
        PASTED_TEXT_ATTACHMENTS_ATTR,
        [
          ...readPastedTextAttachments(
            targetEditor.state.doc.attrs[PASTED_TEXT_ATTACHMENTS_ATTR],
          ),
          { type: "pasted_text", id: createUuid(), text },
        ],
      ),
    );
    targetEditor.view.dispatch(closeHistory(targetEditor.state.tr));
    markDraftStarted();
  });

  // A message the user wrote comes back into the composer the way a sent
  // message is recalled (`userMessageComposerContent`), so its chips and
  // line breaks survive. What the composer already holds is kept, after it
  // and a paragraph between them.
  const restoreMessageDraft = useLatestCallback(
    ({ files, html, pastedTexts }: ChatMessageDraftHandoff) => {
      const targetEditor = editorRef.current;
      if (!isUsableEditor(targetEditor)) {
        return false;
      }
      const content = userMessageComposerContent(html);
      if (targetEditor.isEmpty) {
        if (!targetEditor.commands.setContent(content)) {
          return false;
        }
      } else {
        const sizeBefore = targetEditor.state.doc.content.size;
        if (!targetEditor.commands.insertContentAt(0, content)) {
          return false;
        }
        const inserted = targetEditor.state.doc.content.size - sizeBefore;
        targetEditor.commands.insertContentAt(inserted, {
          type: "paragraph",
        });
      }
      for (const text of pastedTexts) {
        addPastedTextAttachment(text);
      }
      // Flush even a text-only handoff before the queue removes its copy.
      debouncedPersistEditorDraft.cancel();
      const acceptedFiles = [...boundChatRef.current.attachments, ...files];
      boundChatRef.current.attachments = acceptedFiles;
      endSendWarning();
      const doc = targetEditor.getJSON();
      getOrCreateWeakSet(editorAuthoredDocsRef).add(doc);
      setDraft(
        boundChatRef.current.threadKey,
        createChatDraftState({ attachments: acceptedFiles, doc }),
      );
      markDraftStarted();
      targetEditor.commands.focus("end");
      return true;
    },
  );

  // Everything passed to `useEditor` below (except event handlers) must keep
  // a stable identity across renders: the react binding shallow-compares the
  // options on every render and re-applies them to the live editor
  // (`setOptions` -> `view.setProps` + `view.updateState`) whenever any value
  // differs. Re-applying view props while ProseMirror's DOMObserver holds
  // pending input mutations makes the observer flush re-parse the redrawn DOM
  // as a fresh doc-changing transaction; with the draft store re-rendering
  // this hook per keystroke, that feedback loop sustains itself until React
  // throws "Maximum update depth exceeded" and drops in-flight keystrokes.
  // Event handlers (`onCreate`, `onUpdate`, ...) are exempt: the binding
  // excludes them from the comparison and always calls the latest one.
  // oxlint-disable-next-line react/refs -- ref read deferred into the plugin's placeholder callback (invoked out-of-render), not read during render
  const [extensions] = useState(() => [
    // The composer's content; a sent message reopened for an edit uses the
    // same schema (`createChatComposerSchemaExtensions`).
    ...createChatComposerSchemaExtensions({
      onChip: addPastedTextAttachment,
      onCredential: showCredentialPasteNotice,
    }),
    ChatComposerLinks,
    Placeholder.configure({
      placeholder: () => placeholderRef.current.text,
    }),
    ChatUndoRedo,
    ChatPastedTextAttachments,
    // Decorates nothing until a chat surface's anonymization layer
    // stores pairs via `setChatAnonDecorationPairs`. Installed here
    // unconditionally so every surface sharing this editor gets
    // consistent in-editor highlights without a per-mount install.
    ChatAnonDecorations,
  ]);

  const [editorProps] = useState<EditorProps>(() => ({
    attributes: (state) => ({
      // A contenteditable div has no implicit ARIA role, so without
      // these the composer is invisible to assistive tech (and to
      // role-based queries); the visible placeholder span is
      // aria-hidden.
      role: "textbox",
      "aria-multiline": "true",
      "aria-label": placeholderRef.current.label,
      // While empty, inherit the ambient UI direction so the caret sits on
      // the RTL side; once there is content, switch to first-strong-character
      // detection to align mixed Arabic + Latin input. A static `dir="auto"`
      // would fall back to LTR on the empty doc and strand the caret left.
      ...(state.doc.textContent.length > 0 ? { dir: "auto" } : {}),
      class:
        // The editor is as tall as its text: the `ComposerFrame` it renders
        // in caps the height and scrolls it. Nothing may be wider than the
        // editor: long tokens break anywhere, and a reference chip clamps
        // itself to the line (`InlinePill`).
        "text-sm wrap-anywhere focus-visible:outline-none",
    }),
    handleKeyDown: (view, event) => {
      if (handleMessageHistoryKeyDown(view.state, event)) {
        return true;
      }

      // Submit on Enter (the plain send) or Cmd/Ctrl+Enter (the queue
      // action). Shift+Enter falls through to the HardBreak extension
      // (newline). A suggestion plugin a surface registers owns Enter
      // while its popup is open — let it pick the highlighted item instead
      // of submitting the prompt.
      if (event.key !== "Enter" || event.isComposing) {
        return false;
      }
      if (event.shiftKey) {
        return false;
      }
      if (isSuggestionPluginActive(view.state)) {
        return false;
      }

      event.preventDefault();
      detached(
        submitHandlerRef.current?.(
          event.metaKey || event.ctrlKey
            ? CHAT_MEMBER_SEND_ACTION.queue
            : CHAT_MEMBER_SEND_ACTION.send,
        ),
        "chat-editor-provider.submit",
      );
      return true;
    },
  }));

  const editor = useEditor({
    autofocus: false,
    content: initialDraftDoc,
    editorProps,
    extensions,
    onCreate: ({ editor: nextEditor }) => {
      editorRef.current = nextEditor;
      pastedTextAttachmentsRef.current =
        nextEditor.state.doc.attrs[PASTED_TEXT_ATTACHMENTS_ATTR];
    },
    onUpdate: ({ editor: nextEditor, transaction, appendedTransactions }) => {
      const transactions = [transaction, ...appendedTransactions];
      // `setEditable` emits `update` too, and leaves the text as it was.
      if (transactions.some(({ docChanged }) => docChanged)) {
        endSendWarning();
      }
      handleEditorUpdate({ nextEditor, transactions });
    },
  });

  // oxlint-disable-next-line react/refs -- latest-ref mirror: holds the live editor instance for imperative access from out-of-render handlers and plugins
  editorRef.current = editor;

  // Whether the composer holds nothing is read from the editor itself, which
  // is the store: every transaction notifies, and only a real empty <->
  // non-empty transition re-renders (a boolean snapshot), so sustained fast
  // typing enqueues no updates. A store->editor echo, a submit's clear and a
  // restored draft all arrive as transactions too.
  const subscribeEmptiness = (onChange: () => void) => {
    if (!isUsableEditor(editor)) {
      return noEditorSubscription;
    }
    editor.on("transaction", onChange);
    return () => {
      editor.off("transaction", onChange);
    };
  };
  const readIsEmpty = () =>
    isUsableEditor(editor)
      ? editor.isEmpty
      : areDraftDocsEqual(draftDoc, EMPTY_CHAT_DRAFT_DOC);
  const isEmpty = useSyncExternalStore(
    subscribeEmptiness,
    readIsEmpty,
    readIsEmpty,
  );

  const syncEditorPlugins = useCallback(
    (targetEditor: Editor) => {
      const nextPlugins = getPluginRegistrations();

      if (activePluginKeysRef.current.length > 0) {
        targetEditor.unregisterPlugin(activePluginKeysRef.current);
      }

      for (const plugin of nextPlugins) {
        targetEditor.registerPlugin(plugin.plugin);
      }

      activePluginKeysRef.current = nextPlugins.map((plugin) => plugin.key);
    },
    [getPluginRegistrations],
  );

  useExternalSyncEffect(() => {
    if (!isUsableEditor(editor)) {
      return undefined;
    }

    syncEditorPlugins(editor);

    return () => {
      if (editor.isDestroyed || activePluginKeysRef.current.length === 0) {
        return;
      }

      editor.unregisterPlugin(activePluginKeysRef.current);
      activePluginKeysRef.current = [];
    };
  }, [editor, extensionVersion, syncEditorPlugins]);

  // Both the Placeholder decoration and root attributes callback read
  // `placeholderRef` outside render. ProseMirror only re-evaluates them when a
  // transaction commits, so suggestion arrival or a locale switch must
  // explicitly repaint the view. This metadata-only transaction preserves the
  // document, selection, focus, and undo history.
  useExternalSyncEffect(() => {
    if (!isUsableEditor(editor)) {
      return;
    }
    editor.view.dispatch(
      editor.state.tr.setMeta(CHAT_PLACEHOLDER_CHANGED_META, true),
    );
  }, [editor, label, resolvedPlaceholder]);

  useExternalSyncEffect(() => {
    if (!isUsableEditor(editor)) {
      return undefined;
    }

    // This effect is passive (post-paint), so during fast typing it lags the
    // live editor: `editor.getJSON()` can be ahead of the `draftDoc` snapshot
    // this run closed over. Re-applying an editor-authored draft here would
    // `setContent` the editor back to stale content and drop in-flight
    // keystrokes, looping until React throws "Maximum update depth exceeded".
    // Only apply genuinely external drafts (thread switch, restore, mention
    // inserted while inactive); the draft-echo transaction meta keeps the
    // resulting `onUpdate` out of the persist path.
    // The draft the binding commit already took (below) is not news to the
    // editor: keys pressed since that commit must not be replaced by it, as
    // the first "A" of a message typed while a new chat opened its page was.
    const takenAtBinding = draftTakenAtBindingRef.current;
    draftTakenAtBindingRef.current = null;
    if (draftDoc === takenAtBinding) {
      return undefined;
    }
    // A run that closed over a draft the store no longer holds is stale (a
    // composer it replaced flushed its keys in the commit that mounted this
    // one): the render that read the newer draft runs this again.
    if (
      (useChatDraftStore.getState().draftsByThreadKey[threadKey]?.doc ??
        EMPTY_CHAT_DRAFT_DOC) !== draftDoc
    ) {
      return undefined;
    }
    if (
      !shouldApplyStoredDraftToEditor({
        draftDoc,
        editorAuthoredDraft: getOrCreateWeakSet(editorAuthoredDocsRef).has(
          draftDoc,
        ),
        editorDoc: editor.getJSON(),
      })
    ) {
      return undefined;
    }

    applyDraftDocToEditor(editor, {
      ...draftDoc,
      attrs: {
        ...draftDoc.attrs,
        [PASTED_TEXT_ATTACHMENTS_ATTR]: boundChatRef.current.attachments.filter(
          (attachment) => attachment.type === "pasted_text",
        ),
      },
    });
    pastedTextAttachmentsRef.current =
      editor.state.doc.attrs[PASTED_TEXT_ATTACHMENTS_ATTR];
    return undefined;
  }, [draftDoc, editor, threadKey]);

  // The editor takes the thread's stored draft in the commit that binds it,
  // before any key can reach it. A composer of the same thread unmounted in
  // that commit (a new chat's first send moving to the chat's own page) has
  // flushed what was typed into it by now. The draft read here counts as
  // the editor's own, so the passive sync above never replaces keys typed
  // after it with it.
  useLayoutSyncEffect(() => {
    if (!isUsableEditor(editor)) {
      return;
    }
    // Keys typed after the cleanup above, behind a placeholder that stood in
    // for this composer: their chat may be the one that comes back.
    debouncedPersistEditorDraft.flush();
    const stored =
      useChatDraftStore.getState().draftsByThreadKey[threadKey] ?? null;
    const storedDoc = stored?.doc ?? EMPTY_CHAT_DRAFT_DOC;
    const storedAttachments = stored?.attachments ?? EMPTY_ATTACHMENTS;
    if (boundChatRef.current.threadKey !== threadKey) {
      editorAuthoredDocsRef.current = new WeakSet();
    }
    boundChatRef.current = {
      ...committedChatRef.current,
      attachments: storedAttachments,
      historyIndex: null,
    };
    draftTakenAtBindingRef.current = storedDoc;
    // No stored draft stays external beyond that: a draft cleared elsewhere
    // later still clears this composer.
    if (stored !== null) {
      getOrCreateWeakSet(editorAuthoredDocsRef).add(storedDoc);
    }
    if (areDraftDocsEqual(editor.getJSON(), storedDoc)) {
      startUndoHistory(editor);
      return;
    }
    const hadFocus = editor.view.hasFocus();
    applyDraftDocToEditor(editor, {
      ...storedDoc,
      attrs: {
        ...storedDoc.attrs,
        [PASTED_TEXT_ATTACHMENTS_ATTR]: storedAttachments.filter(
          (attachment) => attachment.type === "pasted_text",
        ),
      },
    });
    pastedTextAttachmentsRef.current =
      editor.state.doc.attrs[PASTED_TEXT_ATTACHMENTS_ATTR];
    startUndoHistory(editor);
    if (hadFocus) {
      focusEditorAtEnd(editor);
    }
  }, [committedChatRef, debouncedPersistEditorDraft, editor, threadKey]);

  const focus = useCallback(() => {
    if (!isUsableEditor(editor)) {
      return;
    }
    focusEditorAtEnd(editor);
  }, [editor]);

  const blur = useCallback(() => {
    if (!isUsableEditor(editor)) {
      return;
    }
    editor.commands.blur();
  }, [editor]);

  const setEditable = useCallback(
    (editable: boolean) => {
      if (!isUsableEditor(editor)) {
        return;
      }
      editor.setEditable(editable);
    },
    [editor],
  );

  const setContent = useCallback(
    (content: ComposerSource) => {
      if (!isUsableEditor(editor)) {
        return;
      }
      editor.commands.setContent(createChatComposerDocument(content));
    },
    [editor],
  );

  const addContent = useCallback(
    (content: ComposerSource) => {
      if (!isUsableEditor(editor)) {
        return;
      }
      asOwnUndoStep(editor, () => {
        if (editor.isEmpty) {
          setContent(content);
          return;
        }
        editor.commands.insertContentAt(
          editor.state.doc.content.size,
          normalizeOptionalArray(createChatComposerDocument(content).content),
        );
      });
    },
    [editor, setContent],
  );

  const insertMention = useCallback(
    (mention: ChatMentionOption) => {
      if (!isUsableEditor(editor)) {
        return;
      }

      markDraftStarted();
      asOwnUndoStep(editor, () => insertChatMention(editor, mention));
    },
    [editor, markDraftStarted],
  );

  const insertPastedText = useCallback(
    (attrs: PastedTextAttrs) => {
      if (!isUsableEditor(editor)) {
        return;
      }

      markDraftStarted();
      asOwnUndoStep(editor, () => {
        insertPastedTextChip(editor, attrs);
      });
    },
    [editor, markDraftStarted],
  );

  // Only another question can replace an untouched suggested question.
  const untouchedQuestionRef = useRef<{
    doc: JSONContent;
    threadKey: string;
  } | null>(null);
  const selectPrompt = useLatestCallback((prompt: PromptSuggestion) => {
    if (!isUsableEditor(editor)) {
      return;
    }
    switch (prompt.type) {
      case "skill":
        untouchedQuestionRef.current = null;
        insertPastedText(
          slashItemChipAttrs({ kind: "skill", skill: prompt.skill }),
        );
        editor.view.focus();
        return;
      case "question": {
        const untouched = untouchedQuestionRef.current;
        const question = composerStoredMarkdown(prompt.body);
        const boundKey = boundChatRef.current.threadKey;
        if (
          editor.isEmpty ||
          (untouched?.threadKey === boundKey &&
            areDraftDocsEqual(editor.getJSON(), untouched.doc))
        ) {
          asOwnUndoStep(editor, () => setContent(question));
          untouchedQuestionRef.current = {
            doc: editor.getJSON(),
            threadKey: boundKey,
          };
        } else {
          addContent(question);
          untouchedQuestionRef.current = null;
        }
        focusEditorAtEnd(editor);
        return;
      }
      default:
        prompt satisfies never;
        panic("Unhandled prompt suggestion");
    }
  });

  // As the stored draft does (`appendParagraphToDraftDoc`): its own
  // paragraph, or the whole content of an empty composer.
  const appendParagraph = useCallback(
    (text: string) => {
      if (!isUsableEditor(editor)) {
        return;
      }

      markDraftStarted();
      const content = chatDraftTextContent(text);
      const { doc } = editor.state;
      asOwnUndoStep(editor, () => {
        // An empty composer is one empty paragraph: write inside it.
        if (editor.isEmpty && doc.firstChild?.type.name === "paragraph") {
          editor.commands.insertContentAt(1, content);
          return;
        }
        editor.commands.insertContentAt(doc.content.size, {
          type: "paragraph",
          content,
        });
      });
    },
    [editor, markDraftStarted],
  );

  const restoreUnsentDraft = useLatestCallback((submitted: UnsentDraft) => {
    if (!isUsableEditor(editor)) {
      return false;
    }
    debouncedPersistEditorDraft.cancel();
    const recovered = recoverUnsentDraft({
      submitted,
      current: {
        attachments: boundChatRef.current.attachments,
        doc: editor.getJSON(),
      },
    });
    boundChatRef.current.attachments = recovered.attachments;
    endSendWarning();
    applyDraftDocToEditor(editor, recovered.doc);
    pastedTextAttachmentsRef.current =
      editor.state.doc.attrs[PASTED_TEXT_ATTACHMENTS_ATTR];
    const boundKey = boundChatRef.current.threadKey;
    draftStartedThreadKeyRef.current = boundKey;
    getOrCreateWeakSet(editorAuthoredDocsRef).add(recovered.doc);
    setDraft(boundKey, recovered);
    return true;
  });

  useLayoutSyncEffect(
    () =>
      registerActiveEditor({
        appendParagraph,
        focus,
        insertMention,
        insertPastedText,
        restoreMessageDraft,
        restoreUnsentDraft,
        threadKey,
      }),
    [
      appendParagraph,
      focus,
      insertMention,
      insertPastedText,
      registerActiveEditor,
      restoreMessageDraft,
      restoreUnsentDraft,
      threadKey,
    ],
  );

  useLayoutSyncEffect(
    () => registerComposerFlush(threadKey, debouncedPersistEditorDraft.flush),
    [debouncedPersistEditorDraft, threadKey],
  );

  // The button's prompt that waits behind the credential warning.
  const endHeldPromptRef = useRef<(() => void) | null>(null);
  // The thread that took this composer's over (a file's chat another session
  // stored first). No surface opens the old one again.
  const supersededRef = useRef<{ by: string; threadKey: string } | null>(null);

  /** Empties the composer and its thread's draft. */
  const clearComposer = useCallback(() => {
    // A pending mirror write must not resurrect the cleared draft.
    debouncedPersistEditorDraft.cancel();
    clearDraft(boundChatRef.current.threadKey);
    draftStartedThreadKeyRef.current = null;
    if (!isUsableEditor(editor)) {
      return;
    }
    boundChatRef.current.attachments = [];
    editor
      .chain()
      .setMeta(CHAT_DRAFT_ECHO_META, true)
      .command(({ tr }) => {
        tr.setDocAttribute(PASTED_TEXT_ATTACHMENTS_ATTR, []);
        return true;
      })
      .clearContent()
      .run();
  }, [clearDraft, debouncedPersistEditorDraft, editor]);

  // Leaving the thread, for another one or with the page, ends the warning:
  // its prompt belongs to the thread it was pressed in. Runs after the cleanups
  // above, so the stored draft has the last keys and takes the prompt.
  useLayoutSyncEffect(
    () => () => {
      endSendWarning();
      endHeldPromptRef.current?.();
      endHeldPromptRef.current = null;
      const superseded = supersededRef.current;
      if (superseded?.threadKey !== threadKey) {
        return;
      }
      supersededRef.current = null;
      const late = readWholeChatDraft(threadKey);
      clearDraft(threadKey);
      if (late !== null && !isChatDraftEmpty(late)) {
        restoreUnsentDraftIntoThread(superseded.by, late);
      }
    },
    [clearDraft, endSendWarning, restoreUnsentDraftIntoThread, threadKey],
  );

  const updateAttachments = useCallback(
    (nextAttachments: ChatDraftAttachment[]) => {
      if (!isUsableEditor(editor)) {
        return;
      }

      const boundKey = boundChatRef.current.threadKey;
      useChatDraftStore.getState().noticesByThreadKey[boundKey]?.dismiss();
      endSendWarning();
      const previousPastedAttachments = boundChatRef.current.attachments.filter(
        (attachment) => attachment.type === "pasted_text",
      );
      const nextPastedAttachments = nextAttachments.filter(
        (attachment) => attachment.type === "pasted_text",
      );
      boundChatRef.current.attachments = nextAttachments;
      if (
        previousPastedAttachments.length !== nextPastedAttachments.length ||
        nextPastedAttachments.some(
          (item, index) => item !== previousPastedAttachments.at(index),
        )
      ) {
        editor.view.dispatch(
          closeHistory(editor.state.tr).setDocAttribute(
            PASTED_TEXT_ATTACHMENTS_ATTR,
            nextPastedAttachments,
          ),
        );
        editor.view.dispatch(closeHistory(editor.state.tr));
        return;
      }
      const doc = editor.getJSON();
      getOrCreateWeakSet(editorAuthoredDocsRef).add(doc);

      setDraft(
        boundKey,
        createChatDraftState({
          attachments: nextAttachments,
          doc,
        }),
      );

      if (nextAttachments.length > 0) {
        markDraftStarted();
      }
    },
    [editor, endSendWarning, markDraftStarted, setDraft],
  );

  const addFiles = useCallback(
    (files: FileList | File[]) => {
      const taken = takeChatFiles({
        current: boundChatRef.current.attachments,
        files: Array.from(files),
      });
      warnRefusedFiles(taken.refusals);
      if (taken.attachments.length > 0) {
        updateAttachments([
          ...boundChatRef.current.attachments,
          ...taken.attachments,
        ]);
      }
    },
    [updateAttachments, warnRefusedFiles],
  );

  const removeFile = useCallback(
    (id: string) => {
      updateAttachments(
        boundChatRef.current.attachments.filter(
          (attachment) => attachment.id !== id,
        ),
      );
      focus();
    },
    [focus, updateAttachments],
  );

  const expandPastedText = useCallback(
    (id: string) => {
      if (!isUsableEditor(editor)) {
        return;
      }
      const attachment = boundChatRef.current.attachments.find(
        (item) => item.id === id,
      );
      if (attachment?.type !== "pasted_text") {
        return;
      }
      // JSON text bypasses clipboard/HTML parsing and retains literal whitespace.
      editor
        .chain()
        .focus()
        .command(({ tr }) => {
          closeHistory(tr).setDocAttribute(
            PASTED_TEXT_ATTACHMENTS_ATTR,
            readPastedTextAttachments(
              tr.doc.attrs[PASTED_TEXT_ATTACHMENTS_ATTR],
            ).filter((item) => item.id !== id),
          );
          return true;
        })
        .insertContent(
          { type: "text", text: attachment.text },
          {
            applyInputRules: false,
            applyPasteRules: false,
          },
        )
        .run();
      editor.view.dispatch(closeHistory(editor.state.tr));
    },
    [editor],
  );

  const handleDrop = useCallback(
    (event: React.DragEvent) => {
      const passage = readDecisionPassage(event.dataTransfer);
      const targetEditor = editorRef.current;
      if (passage !== null && targetEditor !== null) {
        event.preventDefault();
        targetEditor
          .chain()
          .focus()
          .setTextSelection(targetEditor.state.selection.to)
          .insertContent(decisionPassageContent(passage))
          .run();
        targetEditor.commands.setTextSelection(targetEditor.state.selection.to);
        return;
      }
      if (event.dataTransfer.files.length > 0) {
        event.preventDefault();
        addFiles(event.dataTransfer.files);
      }
      // Anything else (dragged text) is the editor's own drop to handle.
    },
    [addFiles],
  );

  const handlePaste = useCallback(
    (event: Pick<ClipboardEvent, "clipboardData" | "preventDefault">) => {
      if (event.clipboardData === null) {
        return;
      }
      const files: File[] = [];

      for (const item of event.clipboardData.items) {
        if (item.kind !== "file") {
          continue;
        }

        const file = item.getAsFile();
        if (file !== null) {
          files.push(file);
        }
      }

      if (files.length === 0) {
        // Text and typed paste handling happens earlier inside
        // ProseMirror via `editorProps.handlePaste`; nothing to do
        // at the React layer here.
        return;
      }

      event.preventDefault();
      addFiles(files);
    },
    [addFiles],
  );

  const openFilePicker = useCallback(() => {
    openBrowserFilePicker({
      accept: CHAT_FILE_INPUT_ACCEPT,
      multiple: true,
      onPick: addFiles,
    });
  }, [addFiles]);

  /**
   * Sends `submitted` from the chat `sentFrom`, the one `send` was made for.
   * What was not sent goes back there: by then the composer may hold another
   * chat.
   */
  const deliver = useCallback(
    async ({
      html,
      send,
      sentFrom,
      submitted,
    }: {
      html: string;
      send: ChatSend;
      sentFrom: string;
      submitted: UnsentDraft;
    }) => {
      let outcome: ChatSendOutcome;
      try {
        outcome = await send({ files: submitted.attachments, html });
      } catch (error) {
        restoreUnsentDraftIntoThread(sentFrom, submitted);
        throw error;
      }
      if (outcome.kind !== "kept") {
        return;
      }
      const by = outcome.restoreThreadKey ?? sentFrom;
      if (by === sentFrom) {
        restoreUnsentDraftIntoThread(sentFrom, submitted);
        return;
      }
      // No surface opens this thread again: what its box holds by now goes
      // along, behind what was not sent.
      supersededRef.current = { by, threadKey: sentFrom };
      const held = readWholeChatDraft(sentFrom);
      if (boundChatRef.current.threadKey === sentFrom) {
        clearComposer();
      } else {
        clearDraft(sentFrom);
      }
      restoreUnsentDraftIntoThread(
        by,
        recoverUnsentDraft({ submitted, current: held }),
      );
    },
    [clearComposer, clearDraft, restoreUnsentDraftIntoThread],
  );

  const submit = useCallback(
    async (send: ChatSend, action?: ChatMemberSendAction) => {
      const bound = boundChatRef.current;
      // `send` and this callback come from one render: kept past a change of
      // chat, they must not take the words of the chat now in the composer.
      if (!isUsableEditor(editor) || bound.threadKey !== threadKey) {
        return;
      }
      const html = chatComposerHtml(editor);
      const doc = editor.getJSON();
      const files = bound.attachments;

      const confirmed = confirmedCredentialSendRef.current;
      confirmedCredentialSendRef.current = null;
      const isConfirmed =
        confirmed !== null &&
        confirmed.threadKey === threadKey &&
        confirmed.html === html &&
        // Another composer of this chat can change its files.
        confirmed.files.length === files.length &&
        confirmed.files.every(({ id }, index) => id === files[index]?.id);
      if (!isConfirmed && containsCredentialCandidate(editor.getText())) {
        endSendWarningRef.current?.();
        endSendWarningRef.current = warnCredentialSend({
          sendAnyway: () => {
            confirmedCredentialSendRef.current = { files, html, threadKey };
            detached(
              submitHandlerRef.current?.(
                action ?? CHAT_MEMBER_SEND_ACTION.send,
              ),
              "chat-editor-provider.credential-send-anyway",
            );
          },
        });
        return;
      }

      // Nothing a model reads (spaces, a lone line break): the draft stays
      // in the composer and nothing is sent.
      if (!chatDraftHasModelContent({ files, html })) {
        return;
      }

      // The persisted message keeps only each mention's identity; keep what
      // the composer chip already showed so the sent chip looks the same.
      seedReferenceHints(queryClient, doc);

      clearComposer();
      await deliver({
        html,
        send,
        sentFrom: threadKey,
        submitted: { attachments: files, doc },
      });
    },
    [
      clearComposer,
      deliver,
      editor,
      queryClient,
      threadKey,
      warnCredentialSend,
    ],
  );

  const sendPrompt = useCallback(
    async (prompt: ComposerSource, send: ChatSend) => {
      // As in `submit`: the prompt goes to the chat it was pressed in.
      if (
        !isUsableEditor(editor) ||
        boundChatRef.current.threadKey !== threadKey
      ) {
        return;
      }
      const doc = createChatComposerDocument(prompt);
      const { content } = editor.schema.nodeFromJSON(doc);
      const html = getHTMLFromFragment(content, editor.schema);
      const sendNow = async () =>
        await deliver({
          html,
          send,
          sentFrom: threadKey,
          submitted: { attachments: [], doc },
        });
      if (
        containsCredentialCandidate(
          content.textBetween(0, content.size, "\n", "\n"),
        )
      ) {
        // One prompt waits at a time: the earlier one goes back to the box.
        endHeldPromptRef.current?.();
        endHeldPromptRef.current = warnCredentialSend({
          sendAnyway: () => {
            detached(
              sendNow(),
              "chat-editor-provider.credential-send-prompt-anyway",
            );
          },
          onUnsent: () => {
            restoreUnsentDraftIntoThread(threadKey, { attachments: [], doc });
          },
        });
        return;
      }
      await sendNow();
    },
    [
      deliver,
      editor,
      restoreUnsentDraftIntoThread,
      threadKey,
      warnCredentialSend,
    ],
  );

  const canSubmit = !isEmpty || attachments.length > 0;

  const setSubmitHandler = useCallback(
    (handler: ChatComposerSubmitHandler | null) => {
      submitHandlerRef.current = handler;
    },
    [],
  );

  // React Compiler leaves this hook unmemoized, so the controller and the
  // callbacks above are memoized by hand: the page calling this hook
  // re-renders while a response streams, and a fresh controller would
  // re-render the composer with it.
  return useMemo(
    () => ({
      addContent,
      attachments,
      blur,
      canSubmit,
      editor,
      expandPastedText,
      focus,
      handleDragOver,
      handleDrop,
      handlePaste,
      isEmpty,
      openFilePicker,
      placeholder: resolvedPlaceholder,
      removeFile,
      selectPrompt,
      sendPrompt,
      setContent,
      setEditable,
      setSubmitHandler,
      submit,
      threadKey,
    }),
    [
      addContent,
      attachments,
      blur,
      canSubmit,
      editor,
      expandPastedText,
      focus,
      handleDrop,
      handlePaste,
      isEmpty,
      openFilePicker,
      resolvedPlaceholder,
      removeFile,
      selectPrompt,
      sendPrompt,
      setContent,
      setEditable,
      setSubmitHandler,
      submit,
      threadKey,
    ],
  );
};
