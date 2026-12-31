import type { JSONContent } from "@tiptap/react";
import { create } from "zustand";

import type {
  CHAT_RUN_TARGET_SOURCE,
  ChatLastRunOn,
  ChatRunTarget,
  ChatRunTargetSource,
} from "@stll/api-contract/chat-run-target";
import { ownEntry } from "@stll/api-contract/own-key";
import { Temporal } from "@stll/time";

import type { ChatDraftAttachment } from "@/components/chat-editor-provider";
import type { ChatMentionOption } from "@/components/chat-mention-extension";
import { toChatMentionNodeAttrs } from "@/components/chat-mention-node-attrs";
import {
  chatDraftDocPlainText,
  chatDraftTextContent,
} from "@/components/chat/chat-draft-text";
import type { DraftNotice } from "@/features/chat/draft-notice";
import { normalizeOptionalArray } from "@/lib/arrays";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";
import { getChatThreadKey } from "@/lib/chat-thread-ref";

export type ChatDraftState = {
  attachments: ChatDraftAttachment[];
  doc: JSONContent;
  updatedAt: number;
};

/** Where a chat that stores no place of its own runs, as its read says it. */
export type ChatDraftPlace = {
  runTarget: ChatRunTarget;
  runTargetSource: Exclude<
    ChatRunTargetSource,
    typeof CHAT_RUN_TARGET_SOURCE.chat
  >;
  /** The last choice that start was decided on; `null` when the member
   *  picked the place instead. */
  lastRunOn: ChatLastRunOn | null;
};

type ChatDraftStore = {
  noticesByThreadKey: Record<string, DraftNotice>;
  setDraftNotice: (
    threadKey: string,
    key: DraftNotice["key"] | undefined,
  ) => void;
  /** The composer clears its draft before a send it may get back, so the
   *  draft's matters stay; `dropDraftMatters` ends them. */
  clearDraft: (threadKey: string) => void;
  draftsByThreadKey: Record<string, ChatDraftState>;
  /** The matters a new chat's first message was sent with, kept until the
   *  server takes a message: no stored chat has them yet, and the chat's
   *  picker shows them whatever becomes of the draft's text. */
  draftMattersByThreadKey: Record<string, readonly string[]>;
  /** Keeps the matters unless the draft already has some: a choice made
   *  since stands. */
  holdDraftMatters: (threadKey: string, matterIds: readonly string[]) => void;
  /** The member's new choice, for a draft that has matters. */
  changeDraftMatters: (threadKey: string, matterIds: readonly string[]) => void;
  dropDraftMatters: (threadKey: string) => void;
  /** Where a new chat's first message was sent to run, kept until the chat
   *  stores a place of its own: a refused message goes there again, wherever
   *  the server would start the chat by then. */
  draftPlaceByThreadKey: Record<string, ChatDraftPlace>;
  holdDraftPlace: (threadKey: string, place: ChatDraftPlace) => void;
  dropDraftPlace: (threadKey: string) => void;
  /** What the app put into a composer by itself. */
  filledTextByThreadKey: Record<string, string>;
  /** Writes a draft the person has not typed; it replaces what was unsent. */
  fillDraft: (threadKey: string, doc: JSONContent) => void;
  getDraft: (threadKey: string) => ChatDraftState | null;
  /** Adds text as its own paragraph, or fills the draft when it is empty,
   *  so it never runs into words already there. */
  appendParagraph: (threadKey: string, text: string) => void;
  /** Appends inline nodes (a chip and the space after it) to the draft. */
  insertInlineContent: (
    threadKey: string,
    content: readonly JSONContent[],
  ) => void;
  insertMention: (threadKey: string, mention: ChatMentionOption) => void;
  setDraft: (threadKey: string, draft: ChatDraftState) => void;
};

export const createEmptyChatDraftDoc = (): JSONContent => ({
  type: "doc",
  content: [
    {
      type: "paragraph",
    },
  ],
});

const createMentionNode = (mention: ChatMentionOption): JSONContent => ({
  type: "mention",
  attrs: toChatMentionNodeAttrs(mention),
});

const createTextNode = (text: string): JSONContent => ({
  type: "text",
  text,
});

const appendInlineToParagraph = (
  paragraph: JSONContent,
  inline: readonly JSONContent[],
): JSONContent => ({
  ...paragraph,
  content: [...normalizeOptionalArray(paragraph.content), ...inline],
});

/** Appends inline nodes to the draft's last paragraph, opening a paragraph
 *  when the draft ends in anything else. */
export const appendInlineContentToDraftDoc = (
  doc: JSONContent,
  inline: readonly JSONContent[],
): JSONContent => {
  const content = [...normalizeOptionalArray(doc.content)];
  const lastNode = content.at(-1);

  if (lastNode?.type === "paragraph") {
    content[content.length - 1] = appendInlineToParagraph(lastNode, inline);
    return {
      ...doc,
      content,
    };
  }

  return {
    ...doc,
    content: [
      ...content,
      appendInlineToParagraph({ type: "paragraph" }, inline),
    ],
  };
};

const isEmptyParagraph = (node: JSONContent | undefined): boolean =>
  node?.type === "paragraph" &&
  normalizeOptionalArray(node.content).length === 0;

/** The text as the draft's own paragraph; an empty draft becomes just it. */
export const appendParagraphToDraftDoc = (
  doc: JSONContent,
  text: string,
): JSONContent => {
  const content = normalizeOptionalArray(doc.content);
  const paragraph = { type: "paragraph", content: chatDraftTextContent(text) };
  if (content.every(isEmptyParagraph)) {
    return { ...doc, content: [paragraph] };
  }
  return { ...doc, content: [...content, paragraph] };
};

const mentionContent = (mention: ChatMentionOption): JSONContent[] => [
  createMentionNode(mention),
  createTextNode(" "),
];

export const appendMentionToDraftDoc = (
  doc: JSONContent,
  mention: ChatMentionOption,
): JSONContent => appendInlineContentToDraftDoc(doc, mentionContent(mention));

export const createChatDraftState = (
  overrides?: Partial<ChatDraftState>,
): ChatDraftState => ({
  attachments: normalizeOptionalArray(overrides?.attachments),
  doc: overrides?.doc ?? createEmptyChatDraftDoc(),
  updatedAt: overrides?.updatedAt ?? Temporal.Now.instant().epochMilliseconds,
});

export const areDraftDocsEqual = (
  left: JSONContent,
  right: JSONContent,
): boolean => JSON.stringify(left) === JSON.stringify(right);

type NextDraftForEditorUpdateOptions = {
  attachments: ChatDraftAttachment[];
  nextDoc: JSONContent;
  storedDoc: JSONContent;
};

// Decides whether a tiptap `update` event should be persisted to the draft
// store. Returns `null` for no-op updates whose document matches what is
// already stored: tiptap emits `update` even for transactions that leave the
// document unchanged (e.g. editor props re-applied while the page re-renders
// during response streaming). Persisting an identical draft would churn the
// store entry's reference, retrigger the editor's onUpdate, and loop until
// React's max-update-depth guard throws. Only genuine edits yield a new
// state. Store->editor echoes never reach this decision at all: the provider
// drops updates whose transactions carry the draft-echo meta (see
// `updateCarriesDraftEcho` in chat-editor-echo) before scheduling a persist,
// because a `setContent`/`getJSON` roundtrip can normalize the doc and make
// an echo compare unequal here.
export const nextDraftForEditorUpdate = ({
  attachments,
  nextDoc,
  storedDoc,
}: NextDraftForEditorUpdateOptions): ChatDraftState | null =>
  areDraftDocsEqual(nextDoc, storedDoc)
    ? null
    : createChatDraftState({ attachments, doc: nextDoc });

type ShouldApplyStoredDraftOptions = {
  draftDoc: JSONContent;
  editorAuthoredDraft: boolean;
  editorDoc: JSONContent;
};

// Decides whether the draft-apply sync effect should push a stored draft back
// into the editor via `setContent`. The chat editor owns its own content; the
// draft store only mirrors it. Two invariants make re-applying an
// editor-authored draft actively harmful, so this returns false for any draft
// the editor itself produced:
//
//   1. The sync effect is a passive effect (runs post-paint), so during fast
//      input it lags the live editor: by the time it runs, `editorDoc` (read
//      live) is several keystrokes ahead of the `draftDoc` snapshot the effect
//      closed over. `setContent`-ing that stale snapshot would revert the
//      in-flight keystrokes.
//   2. ProseMirror's DOMObserver can flush a pending DOM mutation as a
//      transaction after the effect's synchronous `isApplyingStoredDraftRef`
//      window has already closed, so a boolean guard cannot bound the churn.
//
// Either way, re-applying editor-authored content loops
// render -> effect -> setContent -> update -> render until React throws
// "Maximum update depth exceeded". Only genuinely external drafts (thread
// switch, restore, a mention inserted while this editor was inactive) are
// applied, and only when they actually differ from the live editor content.
// Because the authored check is identity-based, it is immune to non-idempotent
// `setContent`/`getJSON` roundtrips (split text nodes, dropped default attrs,
// mark ordering) that would make a structural equality check ping-pong.
export const shouldApplyStoredDraftToEditor = ({
  draftDoc,
  editorAuthoredDraft,
  editorDoc,
}: ShouldApplyStoredDraftOptions): boolean => {
  if (editorAuthoredDraft) {
    return false;
  }
  return !areDraftDocsEqual(editorDoc, draftDoc);
};

export const useChatDraftStore = create<ChatDraftStore>((set, get) => ({
  noticesByThreadKey: {},
  setDraftNotice: (threadKey, key) =>
    set((state) => {
      const { [threadKey]: _previous, ...noticesByThreadKey } =
        state.noticesByThreadKey;
      if (!key) {
        return { noticesByThreadKey };
      }
      return {
        noticesByThreadKey: {
          ...noticesByThreadKey,
          [threadKey]: {
            key,
            dismiss: () => get().setDraftNotice(threadKey, undefined),
          },
        },
      };
    }),
  clearDraft: (threadKey) =>
    set((state) => {
      const { [threadKey]: _removed, ...draftsByThreadKey } =
        state.draftsByThreadKey;
      const { [threadKey]: _filled, ...filledTextByThreadKey } =
        state.filledTextByThreadKey;

      const { [threadKey]: _notice, ...noticesByThreadKey } =
        state.noticesByThreadKey;
      return { draftsByThreadKey, filledTextByThreadKey, noticesByThreadKey };
    }),
  appendParagraph: (threadKey, text) =>
    set((state) => {
      const currentDraft =
        state.draftsByThreadKey[threadKey] ?? createChatDraftState();

      return {
        draftsByThreadKey: {
          ...state.draftsByThreadKey,
          [threadKey]: {
            ...currentDraft,
            doc: appendParagraphToDraftDoc(currentDraft.doc, text),
            updatedAt: Temporal.Now.instant().epochMilliseconds,
          },
        },
      };
    }),
  draftsByThreadKey: {},
  filledTextByThreadKey: {},
  fillDraft: (threadKey, doc) =>
    set((state) => ({
      draftsByThreadKey: {
        ...state.draftsByThreadKey,
        [threadKey]: createChatDraftState({ doc }),
      },
      filledTextByThreadKey: {
        ...state.filledTextByThreadKey,
        [threadKey]: chatDraftDocPlainText(doc),
      },
    })),
  getDraft: (threadKey) => get().draftsByThreadKey[threadKey] ?? null,
  insertInlineContent: (threadKey, content) =>
    set((state) => {
      const currentDraft =
        state.draftsByThreadKey[threadKey] ?? createChatDraftState();

      return {
        draftsByThreadKey: {
          ...state.draftsByThreadKey,
          [threadKey]: {
            ...currentDraft,
            doc: appendInlineContentToDraftDoc(currentDraft.doc, content),
            updatedAt: Temporal.Now.instant().epochMilliseconds,
          },
        },
      };
    }),
  insertMention: (threadKey, mention) =>
    get().insertInlineContent(threadKey, mentionContent(mention)),
  setDraft: (threadKey, draft) =>
    set((state) => ({
      draftsByThreadKey: {
        ...state.draftsByThreadKey,
        [threadKey]: draft,
      },
    })),
  draftMattersByThreadKey: {},
  holdDraftMatters: (threadKey, matterIds) =>
    set((state) =>
      ownEntry(state.draftMattersByThreadKey, threadKey) === undefined
        ? {
            draftMattersByThreadKey: {
              ...state.draftMattersByThreadKey,
              [threadKey]: matterIds,
            },
          }
        : state,
    ),
  changeDraftMatters: (threadKey, matterIds) =>
    set((state) =>
      ownEntry(state.draftMattersByThreadKey, threadKey) === undefined
        ? state
        : {
            draftMattersByThreadKey: {
              ...state.draftMattersByThreadKey,
              [threadKey]: matterIds,
            },
          },
    ),
  dropDraftMatters: (threadKey) =>
    set((state) => {
      if (ownEntry(state.draftMattersByThreadKey, threadKey) === undefined) {
        return state;
      }
      const { [threadKey]: _dropped, ...draftMattersByThreadKey } =
        state.draftMattersByThreadKey;
      return { draftMattersByThreadKey };
    }),
  draftPlaceByThreadKey: {},
  holdDraftPlace: (threadKey, place) =>
    set((state) => ({
      draftPlaceByThreadKey: {
        ...state.draftPlaceByThreadKey,
        [threadKey]: place,
      },
    })),
  dropDraftPlace: (threadKey) =>
    set((state) => {
      if (ownEntry(state.draftPlaceByThreadKey, threadKey) === undefined) {
        return state;
      }
      const { [threadKey]: _dropped, ...draftPlaceByThreadKey } =
        state.draftPlaceByThreadKey;
      return { draftPlaceByThreadKey };
    }),
}));

export const readDraftMatters = (
  threadKey: string,
): readonly string[] | undefined =>
  ownEntry(useChatDraftStore.getState().draftMattersByThreadKey, threadKey);

export const useDraftMatters = (
  threadKey: string,
): readonly string[] | undefined =>
  useChatDraftStore((state) =>
    ownEntry(state.draftMattersByThreadKey, threadKey),
  );

export const readDraftPlace = (threadKey: string): ChatDraftPlace | undefined =>
  ownEntry(useChatDraftStore.getState().draftPlaceByThreadKey, threadKey);

export const isEmptyChatDraftDoc = (doc: JSONContent): boolean => {
  if (doc.type !== "doc") {
    return false;
  }
  const nodes = doc.content;
  if (!nodes || nodes.length !== 1) {
    return false;
  }
  const [only] = nodes;
  // A paragraph with children (text, mentions, pasted-text chips) is not empty.
  return only?.type === "paragraph" && (only.content?.length ?? 0) === 0;
};

export const isChatDraftEmpty = (draft: ChatDraftState | null): boolean => {
  if (!draft) {
    return true;
  }
  return draft.attachments.length === 0 && isEmptyChatDraftDoc(draft.doc);
};

export const useIsChatDraftEmpty = (threadRef: ChatThreadRef): boolean => {
  const threadKey = getChatThreadKey(threadRef);
  return useChatDraftStore((state) =>
    isChatDraftEmpty(state.draftsByThreadKey[threadKey] ?? null),
  );
};

export const useHasUnsentChatDraft = (): boolean =>
  useChatDraftStore((state) =>
    Object.values(state.draftsByThreadKey).some(
      (draft) => !isChatDraftEmpty(draft),
    ),
  );

/** Whether any unsent draft holds a file. */
export const hasFileInChatDraft = (): boolean =>
  Object.values(useChatDraftStore.getState().draftsByThreadKey).some(
    ({ attachments }) => attachments.length > 0,
  );

/** Whether any unsent draft holds words of the person's own: not only chips,
 *  files or what the app filled in. */
export const hasTypedChatDraft = (): boolean => {
  const { draftsByThreadKey, filledTextByThreadKey } =
    useChatDraftStore.getState();
  return Object.entries(draftsByThreadKey).some(([threadKey, { doc }]) => {
    const text = chatDraftDocPlainText(doc);
    return text !== "" && text !== ownEntry(filledTextByThreadKey, threadKey);
  });
};
