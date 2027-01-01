import type { JSONContent } from "@tiptap/react";
import { afterEach, describe, expect, test } from "bun:test";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";

import type { ChatDraftAttachment } from "@/components/chat-editor-provider";
import type { ChatMentionOption } from "@/components/chat-mention-extension";
import {
  appendInlineContentToDraftDoc,
  appendMentionToDraftDoc,
  appendParagraphToDraftDoc,
  areDraftDocsEqual,
  createChatDraftState,
  createEmptyChatDraftDoc,
  hasTypedChatDraft,
  nextDraftForEditorUpdate,
  readDraftMatters,
  registerComposerFlush,
  shouldApplyStoredDraftToEditor,
  useChatDraftStore,
} from "@/lib/chat-draft-store";
import { getChatThreadKey, toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

const docWithText = (text: string): JSONContent => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

const mention: ChatMentionOption = {
  resource: resourceRef({
    type: RESOURCE_TYPE.ENTITY,
    id: toSafeId<"entity">("entity-1"),
  }),
  label: "Draft contract",
  category: "entity",
  kind: "document",
  mimeType: "application/pdf",
  matterId: "matter-1",
};

afterEach(() => {
  useChatDraftStore.setState({
    draftMattersByThreadKey: {},
    draftsByThreadKey: {},
    filledTextsByThreadKey: {},
  });
});

describe("appendMentionToDraftDoc", () => {
  test("appends a mention node to the trailing paragraph", () => {
    const nextDoc = appendMentionToDraftDoc(createEmptyChatDraftDoc(), mention);

    expect(nextDoc.content).toEqual([
      {
        type: "paragraph",
        content: [
          {
            type: "mention",
            attrs: {
              id: "entity-1",
              label: "Draft contract",
              category: "entity",
              kind: "document",
              mimeType: "application/pdf",
              matterId: "matter-1",
              sourceWorkspaceId: undefined,
            },
          },
          {
            type: "text",
            text: " ",
          },
        ],
      },
    ]);
  });
});

describe("appendInlineContentToDraftDoc", () => {
  const chip: JSONContent[] = [
    {
      type: "pastedText",
      attrs: { label: "“a”", source: "paste", text: "“a”" },
    },
    { type: "text", text: " " },
  ];

  test("continues the draft's last paragraph after what is typed", () => {
    expect(
      appendInlineContentToDraftDoc(docWithText("See "), chip).content,
    ).toEqual([
      {
        type: "paragraph",
        content: [{ type: "text", text: "See " }, ...chip],
      },
    ]);
  });

  test("opens a paragraph when the draft ends in another block", () => {
    const doc: JSONContent = {
      type: "doc",
      content: [{ type: "bulletList" }],
    };

    expect(appendInlineContentToDraftDoc(doc, chip).content).toEqual([
      { type: "bulletList" },
      { type: "paragraph", content: chip },
    ]);
  });
});

describe("appendParagraphToDraftDoc", () => {
  const paragraph = (text: string): JSONContent => ({
    type: "paragraph",
    content: [{ type: "text", text }],
  });

  test("keeps recovered words apart from what is already typed", () => {
    expect(
      appendParagraphToDraftDoc(
        docWithText("Review clause 4"),
        "The guarantor signs",
      ).content,
    ).toEqual([paragraph("Review clause 4"), paragraph("The guarantor signs")]);
  });

  test("keeps the line breaks of recovered words", () => {
    expect(
      appendParagraphToDraftDoc(
        createEmptyChatDraftDoc(),
        "Who signs?\nThe guarantor",
      ).content,
    ).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Who signs?" },
          { type: "hardBreak" },
          { type: "text", text: "The guarantor" },
        ],
      },
    ]);
  });

  test("an empty draft becomes just the recovered words", () => {
    expect(
      appendParagraphToDraftDoc(
        createEmptyChatDraftDoc(),
        "The guarantor signs",
      ).content,
    ).toEqual([paragraph("The guarantor signs")]);
  });
});

describe("areDraftDocsEqual", () => {
  test("compares by value, not reference", () => {
    expect(
      areDraftDocsEqual(createEmptyChatDraftDoc(), createEmptyChatDraftDoc()),
    ).toBe(true);
    expect(areDraftDocsEqual(docWithText("a"), docWithText("b"))).toBe(false);
  });
});

describe("nextDraftForEditorUpdate", () => {
  // Regression guard: tiptap emits `update` for transactions that leave the
  // document unchanged (e.g. while the page re-renders during response
  // streaming). Returning a fresh draft for those no-op updates churned the
  // store reference and looped the editor's onUpdate until React threw
  // "Maximum update depth exceeded". A no-op update must yield null.
  test("returns null when the document is unchanged (distinct but equal docs)", () => {
    const result = nextDraftForEditorUpdate({
      attachments: [],
      nextDoc: createEmptyChatDraftDoc(),
      storedDoc: createEmptyChatDraftDoc(),
    });

    expect(result).toBeNull();
  });

  test("returns a new draft state carrying the edited doc and attachments", () => {
    const attachments: ChatDraftAttachment[] = [
      {
        file: new File(["x"], "a.pdf", { type: "application/pdf" }),
        filename: "a.pdf",
        type: "file",
        id: "att-1",
        mimeType: "application/pdf",
      },
    ];
    const nextDoc = docWithText("hello");

    const result = nextDraftForEditorUpdate({
      attachments,
      nextDoc,
      storedDoc: createEmptyChatDraftDoc(),
    });

    expect(result).not.toBeNull();
    expect(result?.doc).toEqual(nextDoc);
    expect(result?.attachments).toBe(attachments);
  });
});

describe("shouldApplyStoredDraftToEditor", () => {
  // Regression guard for the "Maximum update depth exceeded" loop that
  // returned via the DOM-mutation (`readDOMChange`) path during fast typing.
  // The draft-apply effect runs post-paint, so it lags the live editor: it
  // closes over an old `draftDoc` snapshot while `editorDoc` (read live) is
  // already several keystrokes ahead. Re-applying that editor-authored
  // snapshot would `setContent` the editor back to stale content, drop the
  // in-flight keystrokes, and thrash. An editor-authored draft must never be
  // applied, even when it differs structurally from the live editor doc.
  test("never re-applies an editor-authored draft, even when it differs", () => {
    expect(
      shouldApplyStoredDraftToEditor({
        draftDoc: docWithText("stale"),
        editorAuthoredDraft: true,
        editorDoc: docWithText("live and ahead"),
      }),
    ).toBe(false);
  });

  // A non-idempotent `setContent`/`getJSON` roundtrip (split text nodes here;
  // the same class covers dropped default attrs and mark reordering) makes two
  // semantically-equal docs compare unequal by value. Because the
  // editor-authored check is identity-based, such drift can never ping-pong.
  test("ignores structural roundtrip drift for editor-authored drafts", () => {
    const splitTextDoc: JSONContent = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "a" },
            { type: "text", text: "b" },
          ],
        },
      ],
    };
    const mergedTextDoc = docWithText("ab");

    // The two docs are semantically identical but not JSON-equal.
    expect(areDraftDocsEqual(splitTextDoc, mergedTextDoc)).toBe(false);
    expect(
      shouldApplyStoredDraftToEditor({
        draftDoc: splitTextDoc,
        editorAuthoredDraft: true,
        editorDoc: mergedTextDoc,
      }),
    ).toBe(false);
  });

  test("applies an external draft that differs from the live editor doc", () => {
    // Thread switch / restore: the store holds content this editor did not
    // author *under the current thread*, so it must be pushed into the editor.
    // A draft the editor authored in a prior thread also reaches the helper as
    // `editorAuthoredDraft: false`, because the provider resets its per-thread
    // authored-doc WeakSet on every thread switch; that ref lifecycle lives in
    // chat-editor-provider and is not reproducible in this pure-logic test.
    expect(
      shouldApplyStoredDraftToEditor({
        draftDoc: docWithText("restored"),
        editorAuthoredDraft: false,
        editorDoc: createEmptyChatDraftDoc(),
      }),
    ).toBe(true);
  });

  test("skips an external draft already matching the live editor doc", () => {
    // e.g. an attachments-only change stores the editor's current doc verbatim;
    // no `setContent` should run.
    expect(
      shouldApplyStoredDraftToEditor({
        draftDoc: docWithText("same"),
        editorAuthoredDraft: false,
        editorDoc: docWithText("same"),
      }),
    ).toBe(false);
  });
});

describe("useChatDraftStore", () => {
  test("keeps drafts isolated by normalized thread key", () => {
    const threadId = toChatThreadId("thread-1");
    const globalThreadKey = getChatThreadKey({
      scope: "global",
      threadId,
    });
    const workspaceThreadKey = getChatThreadKey({
      scope: "workspace",
      threadId,
      workspaceId: "workspace-1",
    });

    useChatDraftStore
      .getState()
      .setDraft(globalThreadKey, createChatDraftState());
    useChatDraftStore.getState().insertMention(workspaceThreadKey, mention);

    expect(useChatDraftStore.getState().getDraft(globalThreadKey)?.doc).toEqual(
      createEmptyChatDraftDoc(),
    );
    expect(
      useChatDraftStore
        .getState()
        .getDraft(workspaceThreadKey)
        ?.doc.content?.at(0),
    ).toEqual({
      type: "paragraph",
      content: [
        {
          type: "mention",
          attrs: {
            id: "entity-1",
            label: "Draft contract",
            category: "entity",
            kind: "document",
            mimeType: "application/pdf",
            matterId: "matter-1",
            sourceWorkspaceId: undefined,
          },
        },
        {
          type: "text",
          text: " ",
        },
      ],
    });
  });
});

describe("a draft's matters", () => {
  const store = () => useChatDraftStore.getState();
  const waitingDraft = () => {
    store().holdDraftMatters("thread", ["matter-1"]);
    store().setDraft(
      "thread",
      createChatDraftState({ doc: docWithText("Check clause 4") }),
    );
  };

  test("a choice made since stands when the same matters come back", () => {
    waitingDraft();
    store().changeDraftMatters("thread", ["matter-2"]);
    store().holdDraftMatters("thread", ["matter-1"]);

    expect(readDraftMatters("thread")).toEqual(["matter-2"]);
  });

  test("a send that may still be refused keeps them", () => {
    waitingDraft();
    store().clearDraft("thread");

    expect(readDraftMatters("thread")).toEqual(["matter-1"]);
  });

  test("a draft emptied and written again keeps them", () => {
    waitingDraft();
    store().setDraft("thread", createChatDraftState());
    store().setDraft(
      "thread",
      createChatDraftState({ doc: docWithText("Check clause 5") }),
    );

    expect(readDraftMatters("thread")).toEqual(["matter-1"]);
  });

  test("once the server has them, a later choice holds none here", () => {
    waitingDraft();
    store().dropDraftMatters("thread");
    store().changeDraftMatters("thread", ["matter-2"]);

    expect(readDraftMatters("thread")).toBeUndefined();
  });
});

describe("hasTypedChatDraft", () => {
  const store = () => useChatDraftStore.getState();
  const type = (doc: JSONContent) =>
    store().setDraft("thread", createChatDraftState({ doc }));
  const addPassage = (
    text: string,
    kind: "paragraphs" | "inline" = "paragraphs",
  ) => {
    const words = [{ type: "text", text }];
    store().addPassage("thread", {
      type: kind,
      content:
        kind === "inline" ? words : [{ type: "paragraph", content: words }],
    });
  };

  test.each([
    { name: "nothing", doc: createEmptyChatDraftDoc(), isTyped: false },
    { name: "only spaces", doc: docWithText("  \n "), isTyped: false },
    {
      name: "only a mention",
      doc: appendMentionToDraftDoc(createEmptyChatDraftDoc(), mention),
      isTyped: false,
    },
    { name: "words", doc: docWithText("Check clause 4"), isTyped: true },
    {
      name: "words after a mention",
      doc: appendParagraphToDraftDoc(
        appendMentionToDraftDoc(createEmptyChatDraftDoc(), mention),
        "Check this",
      ),
      isTyped: true,
    },
  ])("a composer with $name: $isTyped", ({ doc, isTyped }) => {
    type(doc);
    expect(hasTypedChatDraft()).toBe(isTyped);
  });

  test("what the app filled in counts once the person has changed it", () => {
    addPassage("What does section 5 say?");
    expect(hasTypedChatDraft()).toBe(false);

    type(docWithText("What does section 5 say about notice?"));
    expect(hasTypedChatDraft()).toBe(true);

    // Sent; the same words typed by hand are the person's own.
    store().clearDraft("thread");
    type(docWithText("What does section 5 say?"));
    expect(hasTypedChatDraft()).toBe(true);
  });

  test.each([{ kind: "paragraphs" }, { kind: "inline" }] as const)(
    "words before or after a passage are the person's own, the passage is not ($kind)",
    ({ kind }) => {
      const passage = "What does section 5 say?";
      type(docWithText("My own question"));
      addPassage(passage, kind);
      // A part of the other passage.
      addPassage("section 5", kind);
      expect(hasTypedChatDraft()).toBe(true);

      // The person takes their own words out again.
      type(docWithText(`${passage} section 5`));
      expect(hasTypedChatDraft()).toBe(false);

      type(docWithText(`${passage} And when?`));
      expect(hasTypedChatDraft()).toBe(true);
    },
  );
});

test("adding to a draft first takes the keystrokes its composer still holds", () => {
  const store = () => useChatDraftStore.getState();
  const unregister = registerComposerFlush("thread", () =>
    store().setDraft(
      "thread",
      createChatDraftState({ doc: docWithText("My own question") }),
    ),
  );
  store().addPassage("thread", {
    type: "paragraphs",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Passage" }] },
    ],
  });
  expect(store().getDraft("thread")?.doc.content).toEqual([
    { type: "paragraph", content: [{ type: "text", text: "My own question" }] },
    { type: "paragraph", content: [{ type: "text", text: "Passage" }] },
  ]);

  unregister();
  store().clearDraft("thread");
  store().appendParagraph("thread", "Passage");
  expect(store().getDraft("thread")?.doc.content).toHaveLength(1);
});
