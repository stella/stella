import type { Ref } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Editor } from "@tiptap/core";
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf } from "@stll/property-testing/rejection";

import messages from "@/i18n/langs/en.json";
import type { PromptSuggestion } from "@/lib/prompts/types";

import type {
  ChatEditorController,
  ChatInputDraft,
} from "./chat-editor-provider";

GlobalRegistrator.register({ url: "https://app.example.test" });
const { createRef, useImperativeHandle } = await import("react");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { CHAT_SEND_KEPT, CHAT_SEND_SENT, ChatEditorProvider, useChatEditor } =
  await import("./chat-editor-provider");
const { decisionPassageChip, decisionPassageMention, writeDecisionPassage } =
  await import("./chat-decision-passage");
const { insertChatMention } = await import("./chat-mention-helpers");
const { insertPastedTextChip } = await import("./chat-pasted-text-extension");
const { composerText } = await import("./chat-editor-source");
const { PromptSuggestions } = await import("./chat/prompt-suggestions");
const { suggestedSkillsFromPages } = await import("./chat-editor-slash-items");
const { offeredSuggestedSkills } =
  await import("@/lib/prompts/use-suggested-skills");
const { PromptEditorContent } = await import("./prompt-editor");
const { ChatDraftAttachmentChips } =
  await import("./chat/chat-draft-attachment-chips");
const { buildChatRequestMessage } =
  await import("@/features/chat/lib/build-chat-request-message");
const { useChatDraftStore } = await import("@/lib/chat-draft-store");
const { getChatThreadKey, toChatThreadId } =
  await import("@/lib/chat-thread-ref");

const threadRef = {
  scope: "global",
  threadId: toChatThreadId("long-paste-composer"),
} as const;
const threadKey = getChatThreadKey(threadRef);

afterEach(() => {
  setSystemTime();
  cleanup();
  useChatDraftStore.getState().clearDraft(threadKey);
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const ComposerHarness = ({
  ref,
  prompts,
}: {
  ref: Ref<ChatEditorController>;
  prompts: readonly PromptSuggestion[];
}) => {
  const controller = useChatEditor({ threadRef });
  useImperativeHandle(ref, () => controller, [controller]);
  return (
    <div onDrop={controller.handleDrop}>
      <ChatDraftAttachmentChips
        files={controller.attachments}
        onExpand={controller.expandPastedText}
        onRemove={controller.removeFile}
      />
      <PromptEditorContent editor={controller.editor} />
      <PromptSuggestions prompts={prompts} onSelect={controller.selectPrompt} />
    </div>
  );
};

const mount = async (prompts: readonly PromptSuggestion[] = []) => {
  const ref = createRef<ChatEditorController>();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        <FormattingProvider locale="en" timeZone="UTC">
          <ChatThreadTestRouter>
            <ChatEditorProvider>
              <ComposerHarness prompts={prompts} ref={ref} />
            </ChatEditorProvider>
          </ChatThreadTestRouter>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(ref.current?.editor?.isInitialized).toBe(true));
  const controller = () => {
    if (!ref.current?.editor) {
      throw new Error("Expected a mounted composer editor");
    }
    return ref.current;
  };
  return { ui, controller, client };
};

const commandSkill = {
  id: "lease-review",
  slug: "check-lease",
  command: "review",
  scope: "team",
  enabled: true,
  name: "Review lease",
  description: "Check rent revisions.",
  body: "Read the attached guidance before beginning.",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  updatedBy: null,
  origin: "authored",
  usage: {
    uses: 0,
    people: 0,
    weekly: Array.from({ length: 13 }, () => 0),
    allTime: { uses: 0, lastUsedAt: null },
  },
} as const;

test("skill clicks stack at the caret and leave it ready for typing", async () => {
  const skills = [
    commandSkill,
    {
      ...commandSkill,
      id: "rent",
      slug: "check-rent",
      command: "rent",
      name: "Check rent",
      description: "Compare rent amounts.",
    },
    {
      ...commandSkill,
      id: "reply",
      slug: "draft-reply",
      command: "reply",
      name: "Draft reply",
      description: "Prepare a reply.",
    },
  ];
  const { ui, controller, client } = await mount(
    offeredSuggestedSkills({
      type: "loaded",
      feedback: { type: "empty" },
      skills: suggestedSkillsFromPages([{ installed: skills }], new Set()),
    }),
  );
  const editor = controller().editor;
  const references = skills.map(
    ({ name, slug }) => `[${name}](#stella-skill-ref=${slug}) `,
  );
  for (const [index, skill] of skills.entries()) {
    fireEvent.click(ui.getByText(skill.description));
    expect(editor?.getText()).toBe(references.slice(0, index + 1).join(""));
  }
  act(() => expect(editor?.commands.undo()).toBe(true));
  const firstTwo = references.slice(0, 2).join("");
  expect(editor?.getText()).toBe(firstTwo);
  act(() => {
    editor?.commands.insertContent("using the lease");
    editor?.commands.setTextSelection(
      editor.state.selection.to - "the lease".length,
    );
  });
  fireEvent.click(ui.getByText("Prepare a reply."));
  act(() => {
    editor?.commands.insertContent("on ");
  });
  const expected = `${firstTwo}using [Draft reply](#stella-skill-ref=draft-reply) on the lease`;
  expect(editor?.getText()).toBe(expected);
  ui.unmount();
  client.clear();
  const restored = await mount();
  expect(restored.controller().editor?.getText()).toBe(expected);
  const sent: string[] = [];
  await act(async () =>
    restored.controller().submit(({ html }) => {
      sent.push(html);
      return CHAT_SEND_SENT;
    }),
  );
  expect(sent).toHaveLength(1);
  const message = new DOMParser().parseFromString(sent.join(""), "text/html");
  expect(
    Array.from(message.querySelectorAll("a"), (link) =>
      link.getAttribute("href"),
    ),
  ).toEqual(skills.map(({ slug }) => `#stella-skill-ref=${slug}`));
  restored.client.clear();
});

test("a suggested command skill joins the written draft and submits its reference after remount", async () => {
  const prompts = offeredSuggestedSkills({
    type: "loaded",
    feedback: { type: "empty" },
    skills: suggestedSkillsFromPages(
      [{ installed: [commandSkill] }],
      new Set(),
    ),
  });

  const first = await mount([
    {
      type: "question",
      id: "holding",
      name: "Holding",
      body: "What did the court decide?",
    },
    { type: "question", id: "facts", name: "Facts", body: "What happened?" },
    ...prompts,
  ]);
  const editor = first.controller().editor;
  const skillReference = "[Review lease](#stella-skill-ref=check-lease) ";
  const written = "What did the court decide? Explain.";
  setSystemTime(new Date("2026-01-01T10:00:00Z"));
  fireEvent.click(first.ui.getByText("Facts"));
  expect(editor?.getText()).toBe("What happened?");
  fireEvent.click(first.ui.getByText("Holding"));
  expect(first.controller().editor?.getText()).toBe(
    "What did the court decide?",
  );
  expect(first.controller().editor?.getHTML()).not.toContain("pasted-text");
  expect(first.ui.queryByText(commandSkill.body)).toBeNull();
  act(() => {
    editor?.commands.insertContent(" Explain.");
  });
  expect(editor?.getText()).toBe(written);
  fireEvent.click(first.ui.getByText(commandSkill.description));
  expect(editor?.isFocused).toBe(true);
  expect(editor?.state.selection.empty).toBe(true);
  expect(editor?.state.doc.textContent).toBe(`${written} `);
  expect(first.controller().isEmpty).toBe(false);
  expect(first.controller().canSubmit).toBe(true);
  expect(editor?.getText()).toBe(`${written}${skillReference}`);
  act(() => {
    editor?.commands.insertContent("Check rent.");
  });
  expect(editor?.state.doc.textContent).toBe(`${written} Check rent.`);
  act(() => expect(editor?.commands.undo()).toBe(true));
  expect(editor?.getText()).toBe(`${written}${skillReference}`);
  act(() => expect(editor?.commands.undo()).toBe(true));
  expect(editor?.getText()).toBe(written);
  act(() => expect(editor?.commands.undo()).toBe(true));
  expect(editor?.getText()).toBe("What did the court decide?");
  act(() => expect(editor?.commands.redo()).toBe(true));
  expect(editor?.getText()).toBe(written);
  act(() => expect(editor?.commands.redo()).toBe(true));
  await waitFor(() =>
    expect(
      useChatDraftStore
        .getState()
        .getDraft(threadKey)
        ?.doc.content?.at(0)
        ?.content?.find((node) => node.type === "pastedText")?.attrs,
    ).toMatchObject({
      source: "skill",
      text: commandSkill.slug,
      label: commandSkill.name,
    }),
  );
  first.ui.unmount();
  first.client.clear();
  const restored = await mount();
  expect(restored.controller().canSubmit).toBe(true);
  expect(restored.controller().editor?.getText()).toBe(
    `${written}${skillReference}`,
  );
  const sent: string[] = [];
  await act(async () =>
    restored.controller().submit((draft) => {
      sent.push(draft.html);
      return CHAT_SEND_SENT;
    }),
  );
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain('href="#stella-skill-ref=check-lease"');
  expect(sent[0]).not.toContain(commandSkill.body);
  expect(sent[0]).toContain(written);
  expect(useChatDraftStore.getState().getDraft(threadKey)).toBeNull();
  restored.client.clear();
});

const TYPED_WORDS = "My own question";

/** A composer holding typed words and a pasted attachment. */
const mountWithDraft = async (prompts?: readonly PromptSuggestion[]) => {
  const mounted = await mount(prompts);
  act(() => mounted.controller().setContent(composerText(TYPED_WORDS)));
  paste(mounted.ui.getByRole("textbox"), "a".repeat(1501));
  await waitFor(() => expect(mounted.controller().attachments).toHaveLength(1));
  return mounted;
};

test("suggestions picked beside typed words all join them", async () => {
  const { ui, controller, client } = await mountWithDraft([
    { type: "question", id: "one", name: "First", body: "Who won?" },
    { type: "question", id: "two", name: "Second", body: "Who pays?" },
  ]);
  const attachments = controller().attachments;
  fireEvent.click(ui.getByText("First"));
  fireEvent.click(ui.getByText("Second"));
  expect(controller().editor?.getText({ blockSeparator: "\n" })).toBe(
    `${TYPED_WORDS}\nWho won?\nWho pays?`,
  );
  expect(controller().attachments).toEqual(attachments);
  client.clear();
});

test.each([
  {
    outcome: "sent",
    answer: async () => await Promise.resolve(CHAT_SEND_SENT),
  },
  {
    outcome: "kept",
    answer: async () => await Promise.resolve(CHAT_SEND_KEPT),
  },
  {
    outcome: "throws",
    answer: async () => await Promise.reject(new Error("Send unavailable")),
  },
])(
  "a button's prompt goes beside the typed words and the attachment ($outcome)",
  async ({ answer, outcome }) => {
    const { controller, client } = await mountWithDraft();
    const attachments = controller().attachments;
    const sent: ChatInputDraft[] = [];
    await act(async () => {
      const result = controller().sendPrompt(
        composerText("Explain *this* passage."),
        async (draft) => {
          sent.push(draft);
          return await answer();
        },
      );
      await (outcome === "throws" ? rejectionOf(result) : result);
    });
    expect(sent).toEqual([
      { files: [], html: "<p>Explain *this* passage.</p>" },
    ]);
    // A prompt that was not sent comes back in front of the person's words.
    expect(controller().editor?.getText({ blockSeparator: "\n" })).toBe(
      outcome === "sent"
        ? TYPED_WORDS
        : `Explain *this* passage.\n\n${TYPED_WORDS}`,
    );
    expect(controller().attachments).toEqual(attachments);
    client.clear();
  },
);

const PASSAGE = {
  caseNumber: "7 Azs 172/2025",
  court: "Nejvyšší správní soud",
  decisionId: "decision-1",
  quote: "The appeal is dismissed.",
};

test.each([
  {
    added: "chip",
    add: (editor: Editor) =>
      insertPastedTextChip(editor, decisionPassageChip(PASSAGE)),
  },
  {
    added: "mention",
    add: (editor: Editor) =>
      insertChatMention(editor, decisionPassageMention(PASSAGE)),
  },
  {
    added: "dropped passage",
    add: (_editor: Editor, textbox: HTMLElement) => {
      const dataTransfer = new DataTransfer();
      writeDecisionPassage(dataTransfer, PASSAGE);
      fireEvent.drop(textbox, { dataTransfer });
    },
  },
])(
  "a $added lands behind words selected in the composer, never in their place",
  async ({ add }) => {
    const { ui, controller, client } = await mount();
    act(() => controller().setContent(composerText(TYPED_WORDS)));
    const editor = controller().editor;
    if (!editor) {
      throw new Error("Expected a mounted composer editor");
    }
    act(() => {
      editor.commands.selectAll();
    });
    act(() => {
      add(editor, ui.getByRole("textbox"));
    });

    expect(editor.getText().startsWith(TYPED_WORDS)).toBe(true);
    expect(editor.getText().length).toBeGreaterThan(TYPED_WORDS.length + 1);
    client.clear();
  },
);

const paste = (textbox: HTMLElement, text: string) => {
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", text);
  fireEvent.paste(textbox, { clipboardData });
};

const multiline = (lines: number) => ({
  text: Array.from({ length: lines }).fill("line").join("\n"),
  lines,
});

for (const { text, attached, lines } of [
  { lines: 1, text: "a".repeat(1500), attached: false },
  { lines: 1, text: "a".repeat(1501), attached: true },
  { ...multiline(20), attached: false },
  { ...multiline(21), attached: true },
]) {
  test(`paste with ${text.length} characters and ${lines} lines ${attached ? "attaches" : "stays inline"}`, async () => {
    const { ui, controller, client } = await mount();
    paste(ui.getByRole("textbox"), text);
    if (attached) {
      await waitFor(() => expect(controller().attachments).toHaveLength(1));
      expect(controller().attachments.at(0)).toMatchObject({
        type: "pasted_text",
        text,
      });
      expect(controller().editor?.state.doc.textContent).toBe("");
      expect(controller().canSubmit).toBe(true);
      expect(
        ui.getByRole("button", {
          name: messages.chat.pastedText.showInTextField,
        }),
      ).toBeDefined();
    } else {
      expect(controller().attachments).toEqual([]);
      expect(controller().editor?.getText({ blockSeparator: "\n" })).toBe(text);
    }
    client.clear();
  });
}

test("expanding a pasted chip inserts exact text at the current selection and removes it", async () => {
  const text = ` \t<p>quoted &amp; text</p>\r\n${"x".repeat(1501)}\n\n trailing \r`;
  const { ui, controller, client } = await mount();
  act(() => controller().setContent(composerText("BeforeAfter")));
  paste(ui.getByRole("textbox"), text);
  act(() => {
    controller().editor?.commands.setTextSelection(7);
  });
  fireEvent.click(
    ui.getByRole("button", { name: messages.chat.pastedText.showInTextField }),
  );
  expect(controller().editor?.state.doc.textContent).toBe(`Before${text}After`);
  await waitFor(() => expect(controller().attachments).toEqual([]));
  expect(
    ui.queryByRole("button", {
      name: messages.chat.pastedText.showInTextField,
    }),
  ).toBeNull();
  expect(useChatDraftStore.getState().getDraft(threadKey)?.attachments).toEqual(
    [],
  );
  client.clear();
});

for (const editAfterExpand of [false, true]) {
  test(`pasted chips survive expansion history${editAfterExpand ? " after editing" : " and redo"}`, async () => {
    const text = ` \t<p>quoted &amp; text</p>\r\n${"x".repeat(1501)}\n\n trailing \r`;
    const { ui, controller, client } = await mount();
    paste(ui.getByRole("textbox"), text);
    await waitFor(() => expect(controller().attachments).toHaveLength(1));
    const originalAttachments = controller().attachments;
    const expandButton = { name: messages.chat.pastedText.showInTextField };
    fireEvent.click(ui.getByRole("button", expandButton));
    expect(controller().editor?.state.doc.textContent).toBe(text);
    expect(controller().attachments).toEqual([]);
    expect(ui.queryByRole("button", expandButton)).toBeNull();
    if (editAfterExpand) {
      act(() => {
        controller().editor?.commands.insertContent({
          type: "text",
          text: "edited",
        });
      });
      expect(controller().editor?.state.doc.textContent).toBe(`${text}edited`);
      act(() => expect(controller().editor?.commands.undo()).toBe(true));
      expect(controller().editor?.state.doc.textContent).toBe(text);
      expect(controller().attachments).toEqual([]);
    }
    act(() => expect(controller().editor?.commands.undo()).toBe(true));
    expect(controller().editor?.state.doc.textContent).toBe("");
    await waitFor(() =>
      expect(controller().attachments).toEqual(originalAttachments),
    );
    expect(ui.getByRole("button", expandButton)).toBeDefined();
    if (!editAfterExpand) {
      act(() => expect(controller().editor?.commands.redo()).toBe(true));
      expect(controller().editor?.state.doc.textContent).toBe(text);
      expect(controller().attachments).toEqual([]);
      expect(ui.queryByRole("button", expandButton)).toBeNull();
      act(() => expect(controller().editor?.commands.undo()).toBe(true));
      await waitFor(() =>
        expect(controller().attachments).toEqual(originalAttachments),
      );
    }
    const sent: ChatInputDraft[] = [];
    await act(async () =>
      controller().submit((draft) => {
        sent.push(draft);
        return CHAT_SEND_SENT;
      }),
    );
    expect(sent).toHaveLength(1);
    const draft = sent.at(0);
    if (!draft) {
      throw new Error("Expected a restored pasted chip to submit");
    }
    expect(draft.html).toBe("");
    expect(draft.files).toEqual(originalAttachments);
    expect((await buildChatRequestMessage(draft)).unwrap().content).toEqual([
      { type: "text", content: text, metadata: { type: "pasted_text" } },
    ]);
    client.clear();
  });
}

test("expansion undo restores its chip without changing other pastes or file attachments", async () => {
  const { ui, controller, client } = await mount();
  paste(ui.getByRole("textbox"), "a".repeat(1501));
  paste(ui.getByRole("textbox"), "b".repeat(1501));
  await waitFor(() => expect(controller().attachments).toHaveLength(2));
  const originalPastes = controller().attachments;
  const firstPaste = originalPastes.at(0);
  if (firstPaste?.type !== "pasted_text") {
    throw new Error("Expected two pasted attachments");
  }
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(
    new File(["document"], "review.txt", { type: "text/plain" }),
  );
  fireEvent.drop(ui.getByRole("textbox"), { dataTransfer });
  await waitFor(() => expect(controller().attachments).toHaveLength(3));
  const file = controller().attachments.find(
    (attachment) => attachment.type === "file",
  );
  if (!file) {
    throw new Error("Expected a file attachment");
  }
  act(() => controller().expandPastedText(firstPaste.id));
  expect(controller().editor?.state.doc.textContent).toBe(firstPaste.text);
  act(() => controller().removeFile(file.id));
  act(() => expect(controller().editor?.commands.undo()).toBe(true));
  expect(controller().editor?.state.doc.textContent).toBe("");
  await waitFor(() => expect(controller().attachments).toEqual(originalPastes));
  client.clear();
});

test("restoring a stored draft keeps pasted chip expansion undoable", async () => {
  const text = "a".repeat(1501);
  const first = await mount();
  paste(first.ui.getByRole("textbox"), text);
  await waitFor(() => expect(first.controller().attachments).toHaveLength(1));
  const originalAttachments = first.controller().attachments;
  first.ui.unmount();
  first.client.clear();
  const restored = await mount();
  expect(restored.controller().attachments).toEqual(originalAttachments);
  fireEvent.click(
    restored.ui.getByRole("button", {
      name: messages.chat.pastedText.showInTextField,
    }),
  );
  expect(restored.controller().editor?.state.doc.textContent).toBe(text);
  act(() => expect(restored.controller().editor?.commands.undo()).toBe(true));
  expect(restored.controller().editor?.state.doc.textContent).toBe("");
  await waitFor(() =>
    expect(restored.controller().attachments).toEqual(originalAttachments),
  );
  restored.client.clear();
});

test("expanded pasted chips preserve arbitrary text byte for byte", async () => {
  await assertProperty(
    "expanded pasted chips preserve arbitrary text byte for byte",
    fc.property(fc.string(), async (source) => {
      // Every generated input reaches the chip path; literal CRLF, tabs, and
      // leading/trailing whitespace challenge the editor's parsing boundary.
      const text = ` \t\r\n${source}\r\n${"x".repeat(1501)}\n `;
      const { ui, controller, client } = await mount();
      try {
        paste(ui.getByRole("textbox"), text);
        await waitFor(() => expect(controller().attachments).toHaveLength(1));
        fireEvent.click(
          ui.getByRole("button", {
            name: messages.chat.pastedText.showInTextField,
          }),
        );
        expect(controller().editor?.state.doc.textContent).toBe(text);
        expect(controller().attachments).toEqual([]);
      } finally {
        ui.unmount();
        client.clear();
        useChatDraftStore.getState().clearDraft(threadKey);
      }
    }),
    { numRuns: 25 },
  );
});

test("removing a pasted attachment preserves the typed draft", async () => {
  const { ui, controller, client } = await mount();
  act(() => controller().setContent(composerText("Existing question")));
  paste(ui.getByRole("textbox"), "a".repeat(1501));
  fireEvent.click(ui.getByRole("button", { name: messages.common.remove }));
  expect(controller().attachments).toEqual([]);
  expect(controller().editor?.state.doc.textContent).toBe("Existing question");
  expect(controller().canSubmit).toBe(true);
  client.clear();
});

test("sending keeps typed content and exact pasted attachment text in the request", async () => {
  const text = ` \r\n${"a".repeat(1501)}\t\n `;
  const { ui, controller, client } = await mount();
  act(() => controller().setContent(composerText("Review this passage")));
  paste(ui.getByRole("textbox"), text);
  const sent: ChatInputDraft[] = [];
  await act(async () =>
    controller().submit((draft) => {
      sent.push(draft);
      return CHAT_SEND_SENT;
    }),
  );
  const draft = sent.at(0);
  if (draft === undefined) {
    throw new Error("Expected the composer to submit its draft");
  }
  expect((await buildChatRequestMessage(draft)).unwrap()).toMatchObject({
    content: [
      { type: "text", content: "<p>Review this passage</p>" },
      { type: "text", content: text, metadata: { type: "pasted_text" } },
    ],
  });
  expect(controller().attachments).toEqual([]);
  expect(controller().editor?.isEmpty).toBe(true);
  expect(useChatDraftStore.getState().getDraft(threadKey)).toBeNull();
  client.clear();
});

test("a pasted chip alone submits without an empty prompt part", async () => {
  const text = "a".repeat(1501);
  const { ui, controller, client } = await mount();
  paste(ui.getByRole("textbox"), text);
  const sent: ChatInputDraft[] = [];
  await act(async () =>
    controller().submit((draft) => {
      sent.push(draft);
      return CHAT_SEND_SENT;
    }),
  );
  const draft = sent.at(0);
  if (draft === undefined) {
    throw new Error("Expected an attachment-only draft to submit");
  }
  expect(draft.html).toBe("");
  expect((await buildChatRequestMessage(draft)).unwrap()).toMatchObject({
    content: [
      { type: "text", content: text, metadata: { type: "pasted_text" } },
    ],
  });
  expect(controller().canSubmit).toBe(false);
  client.clear();
});

test("a failed send restores typed text and pasted chips for an identical retry", async () => {
  const text = ` ${"a".repeat(1501)}\r\n\t `;
  const { ui, controller, client } = await mount();
  act(() => controller().setContent(composerText("Review this passage")));
  paste(ui.getByRole("textbox"), text);
  const originalAttachments = controller().attachments;
  const originalDoc = controller().editor?.getJSON();
  const sent: ChatInputDraft[] = [];
  await act(async () => {
    const failure = await rejectionOf(
      controller().submit((draft) => {
        sent.push(draft);
        throw new Error("Send unavailable");
      }),
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure instanceof Error && failure.message).toBe(
      "Send unavailable",
    );
  });
  expect(controller().attachments).toEqual(originalAttachments);
  expect(controller().editor?.getJSON()).toEqual(originalDoc);
  expect(useChatDraftStore.getState().getDraft(threadKey)?.attachments).toEqual(
    originalAttachments,
  );
  await act(async () =>
    controller().submit((draft) => {
      sent.push(draft);
      return CHAT_SEND_SENT;
    }),
  );
  expect(sent).toHaveLength(2);
  expect(sent.at(1)).toEqual(sent.at(0));
  client.clear();
});
