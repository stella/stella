import type { Ref } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, jest, test } from "bun:test";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";
import { rejectionOf } from "@stll/property-testing/rejection";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import type { SessionChangeKind } from "@/hooks/open-work";
import messages from "@/i18n/langs/en.json";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

import type {
  ChatDraftAttachment,
  ChatEditorController,
  ChatInputDraft,
  ChatSendOutcome,
} from "./chat-editor-provider";

GlobalRegistrator.register({ url: "https://app.example.test" });
const { createRef, useImperativeHandle } = await import("react");
const { useLayoutSyncEffect, useMountLayoutEffect } =
  await import("@stll/ui/effects");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { ToastProvider } = await import("@stll/ui/toast");
const {
  CHAT_SEND_KEPT,
  CHAT_SEND_SENT,
  ChatEditorProvider,
  useChatEditor,
  useChatEditorManager,
} = await import("./chat-editor-provider");
const { composerText } = await import("./chat-editor-source");
const { PromptEditorContent } = await import("./prompt-editor");
const { getLiveEditor } = await import("./live-editor");
const { ChatDraftAttachmentChips } =
  await import("./chat/chat-draft-attachment-chips");
const { createChatDraftState, useChatDraftStore } =
  await import("@/lib/chat-draft-store");
const { getChatThreadKey, toChatThreadId } =
  await import("@/lib/chat-thread-ref");

const firstThread = {
  scope: "global",
  threadId: toChatThreadId("draft-thread-first"),
} as const satisfies ChatThreadRef;
const secondThread = {
  scope: "global",
  threadId: toChatThreadId("draft-thread-second"),
} as const satisfies ChatThreadRef;
const firstKey = getChatThreadKey(firstThread);
const secondKey = getChatThreadKey(secondThread);

const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  useChatDraftStore.setState({ draftsByThreadKey: {} });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

type ChatEditorManager = ReturnType<typeof useChatEditorManager>;

const ComposerHarness = ({
  managerRef,
  ref,
  threadRef,
}: {
  managerRef: Ref<ChatEditorManager>;
  ref: Ref<ChatEditorController>;
  threadRef: ChatThreadRef;
}) => {
  const controller = useChatEditor({ threadRef });
  const manager = useChatEditorManager();
  useImperativeHandle(ref, () => controller, [controller]);
  useImperativeHandle(managerRef, () => manager, [manager]);
  return (
    <div onDrop={controller.handleDrop}>
      <ChatDraftAttachmentChips
        files={controller.attachments}
        onExpand={controller.expandPastedText}
        onRemove={controller.removeFile}
      />
      <PromptEditorContent editor={controller.editor} />
    </div>
  );
};

/** One composer, rebindable to another thread the way a route change does. */
const mount = async (threadRef: ChatThreadRef) => {
  const ref = createRef<ChatEditorController>();
  const managerRef = createRef<ChatEditorManager>();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  const tree = (target: ChatThreadRef, key = "initial") => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        <FormattingProvider locale="en" timeZone="UTC">
          <ChatThreadTestRouter>
            <ChatEditorProvider>
              <ComposerHarness
                key={key}
                managerRef={managerRef}
                ref={ref}
                threadRef={target}
              />
            </ChatEditorProvider>
          </ChatThreadTestRouter>
          <ToastProvider closeLabel="Close notification" />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const ui = render(tree(threadRef));
  await waitFor(() => expect(ref.current?.editor?.isInitialized).toBe(true));
  const controller = () => {
    if (!ref.current?.editor) {
      throw new Error("Expected a mounted composer editor");
    }
    return ref.current;
  };
  const switchTo = (target: ChatThreadRef) => {
    act(() => {
      ui.rerender(tree(target));
    });
  };
  const replace = () => {
    act(() => ui.rerender(tree(threadRef, "replacement")));
  };
  const manager = () => managerRef.current ?? panic("Expected a manager");
  return { ui, controller, manager, switchTo, replace };
};

/** A keystroke burst: a real doc change that schedules the debounced mirror write. */
const type = (controller: ChatEditorController, text: string) => {
  act(() => {
    controller.editor?.chain().focus("end").insertContent(text).run();
  });
};

const dropFile = (textbox: HTMLElement, file: File) => {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(file);
  fireEvent.drop(textbox, { dataTransfer });
};

const storedText = (threadKey: string) =>
  useChatDraftStore
    .getState()
    .getDraft(threadKey)
    ?.doc.content?.flatMap((block) => block.content ?? [])
    .map((inline) => inline.text ?? "")
    .join("");

test("switching threads mid-typing keeps both drafts with their own attachments", async () => {
  const { ui, controller, switchTo } = await mount(firstThread);
  const brief = new File(["brief"], "brief.txt", { type: "text/plain" });
  dropFile(ui.getByRole("textbox"), brief);
  await waitFor(() => expect(controller().attachments).toHaveLength(1));
  type(controller(), "Alpha question");
  // Still inside the debounce window: the store has not seen the text yet,
  // so only the thread-switch flush can save it.
  expect(storedText(firstKey)).toBe("");

  switchTo(secondThread);
  expect(storedText(firstKey)).toBe("Alpha question");
  expect(controller().editor?.getText()).toBe("");
  expect(controller().attachments).toEqual([]);

  type(controller(), "Beta question");
  expect(storedText(secondKey)).toBeUndefined();

  switchTo(firstThread);
  await waitFor(() =>
    expect(controller().editor?.getText()).toBe("Alpha question"),
  );
  // The restored attachments are the ones the store saved for this thread.
  expect(
    useChatDraftStore
      .getState()
      .getDraft(firstKey)
      ?.attachments.map((item) => item.id),
  ).toEqual(controller().attachments.map((item) => item.id));
  expect(controller().attachments).toMatchObject([
    { type: "file", filename: "brief.txt" },
  ]);
  expect(storedText(secondKey)).toBe("Beta question");
  expect(useChatDraftStore.getState().getDraft(secondKey)?.attachments).toEqual(
    [],
  );

  switchTo(secondThread);
  await waitFor(() =>
    expect(controller().editor?.getText()).toBe("Beta question"),
  );
  expect(controller().attachments).toEqual([]);
});

test("a draft typed just before the composer unmounts is there when it mounts again", async () => {
  const first = await mount(firstThread);
  type(first.controller(), "Keep this wording");
  expect(storedText(firstKey)).toBeUndefined();
  first.ui.unmount();

  expect(storedText(firstKey)).toBe("Keep this wording");
  const second = await mount(firstThread);
  expect(second.controller().editor?.getText()).toBe("Keep this wording");
});

// The editor is cleared synchronously. A later refusal belongs to the
// submitted thread, even if a different composer now owns that thread.
const beginPendingSend = (controller: ChatEditorController) => {
  const result = Promise.withResolvers<ChatSendOutcome>();
  let pending: Promise<void> | undefined;
  act(() => {
    pending = controller.submit(async () => await result.promise);
  });
  expect(controller.editor?.isEmpty).toBe(true);
  return { result, finished: pending ?? panic("Send did not start") };
};

test.each([{ owner: "same" }, { owner: "replacement" }])(
  "a refused send preserves both drafts in the $owner composer, including unflushed keys",
  async ({ owner }) => {
    const { ui, controller, switchTo, replace } = await mount(firstThread);
    dropFile(
      ui.getByRole("textbox"),
      new File(["one"], "one.txt", { type: "text/plain" }),
    );
    type(controller(), "Compare these files");
    const previous = controller().attachments;
    expect(previous).toHaveLength(1);
    const { result, finished } = beginPendingSend(controller());

    if (owner === "replacement") {
      replace();
      await waitFor(() =>
        expect(controller().editor?.isInitialized).toBe(true),
      );
    }
    dropFile(
      ui.getByRole("textbox"),
      new File(["two"], "two.txt", { type: "text/plain" }),
    );
    const next = controller().attachments;
    expect(next).toHaveLength(1);
    expect(next.at(0)?.id).not.toBe(previous.at(0)?.id);
    type(controller(), "Also check");
    type(controller(), " the annex");
    expect(storedText(firstKey)).not.toContain("the annex");

    await act(async () => {
      result.resolve(CHAT_SEND_KEPT);
      await finished;
    });

    expect(controller().editor?.getText()).toContain("Compare these files");
    expect(controller().editor?.getText()).toContain("Also check the annex");
    expect(controller().attachments).toEqual([...previous, ...next]);
    expect(storedText(firstKey)).toBe(
      "Compare these filesAlso check the annex",
    );

    switchTo(secondThread);
    switchTo(firstThread);
    const retried: ChatInputDraft[] = [];
    await act(async () =>
      controller().submit((draft) => {
        retried.push(draft);
        return CHAT_SEND_SENT;
      }),
    );
    expect(retried).toHaveLength(1);
    expect(retried.at(0)?.html).toContain("Compare these files");
    expect(retried.at(0)?.html).toContain("Also check the annex");
    expect(retried.at(0)?.files).toEqual([...previous, ...next]);
  },
);

test("a rejected send cannot put text or files into a different thread after navigation", async () => {
  const { ui, controller, switchTo } = await mount(firstThread);
  dropFile(
    ui.getByRole("textbox"),
    new File(["one"], "one.txt", { type: "text/plain" }),
  );
  type(controller(), "For the first matter");
  const original = controller().attachments;
  expect(original).toHaveLength(1);
  const { result, finished } = beginPendingSend(controller());
  type(controller(), "Additional context");
  switchTo(secondThread);
  dropFile(
    ui.getByRole("textbox"),
    new File(["two"], "two.txt", { type: "text/plain" }),
  );
  type(controller(), "Separate matter");
  const unrelated = controller().attachments;
  expect(unrelated).toHaveLength(1);
  await act(async () => {
    const error = new Error("Send unavailable");
    result.reject(error);
    expect(await rejectionOf(finished)).toBe(error);
  });

  expect(controller().editor?.getText()).toBe("Separate matter");
  expect(controller().attachments).toEqual(unrelated);
  switchTo(firstThread);
  expect(storedText(secondKey)).toBe("Separate matter");
  expect(storedText(firstKey)).toBe("For the first matterAdditional context");
  expect(controller().editor?.getText()).toContain("For the first matter");
  expect(controller().editor?.getText()).toContain("Additional context");
  expect(controller().attachments).toEqual(original);
});

test("a failed send restores typed text and file attachments once, for an identical retry", async () => {
  const { ui, controller } = await mount(firstThread);
  dropFile(
    ui.getByRole("textbox"),
    new File(["one"], "one.txt", { type: "text/plain" }),
  );
  dropFile(
    ui.getByRole("textbox"),
    new File(["two"], "two.txt", { type: "text/plain" }),
  );
  await waitFor(() => expect(controller().attachments).toHaveLength(2));
  type(controller(), "Compare both files");
  const originalAttachments = controller().attachments;
  const originalDoc = controller().editor?.getJSON();

  const sent: ChatInputDraft[] = [];
  await act(async () => {
    const failure = await rejectionOf(
      controller().submit((draft) => {
        sent.push(draft);
        // Cleared while the request is in flight, so a retry cannot double up.
        expect(controller().editor?.isEmpty).toBe(true);
        expect(useChatDraftStore.getState().getDraft(firstKey)).toBeNull();
        throw new Error("Send unavailable");
      }),
    );
    expect(failure instanceof Error && failure.message).toBe(
      "Send unavailable",
    );
  });

  expect(controller().editor?.getJSON()).toEqual(originalDoc);
  expect(controller().editor?.getText()).toBe("Compare both files");
  expect(controller().attachments).toEqual(originalAttachments);
  expect(Object.keys(useChatDraftStore.getState().draftsByThreadKey)).toEqual([
    firstKey,
  ]);
  const stored = useChatDraftStore.getState().getDraft(firstKey);
  expect(stored?.doc).toEqual(originalDoc);
  expect(stored?.attachments).toHaveLength(2);
  for (const [index, attachment] of originalAttachments.entries()) {
    expect(stored?.attachments.at(index)).toBe(attachment);
  }
  expect(
    ui.getAllByRole("button", { name: messages.common.remove }),
  ).toHaveLength(2);

  await act(async () =>
    controller().submit((draft) => {
      sent.push(draft);
      return CHAT_SEND_SENT;
    }),
  );
  expect(sent).toHaveLength(2);
  expect(sent.at(1)).toEqual(sent.at(0));
  expect(useChatDraftStore.getState().getDraft(firstKey)).toBeNull();
});

// A send that declines (no AI key, a model choice that did not save, a busy
// thread) reports `kept` instead of throwing: the draft comes back without an
// error toast, exactly as typed.
test("a send that keeps the draft restores it in place", async () => {
  const { ui, controller } = await mount(firstThread);
  dropFile(
    ui.getByRole("textbox"),
    new File(["memo"], "memo.txt", { type: "text/plain" }),
  );
  await waitFor(() => expect(controller().attachments).toHaveLength(1));
  type(controller(), "Check the notice period");
  const originalAttachments = controller().attachments;
  const originalDoc = controller().editor?.getJSON();

  await act(async () =>
    controller().submit(() => {
      expect(controller().editor?.isEmpty).toBe(true);
      return CHAT_SEND_KEPT;
    }),
  );

  expect(controller().editor?.getJSON()).toEqual(originalDoc);
  expect(controller().attachments).toEqual(originalAttachments);
  const stored = useChatDraftStore.getState().getDraft(firstKey);
  expect(stored?.doc).toEqual(originalDoc);
  expect(stored?.attachments).toHaveLength(1);
  expect(stored?.attachments.at(0)).toBe(originalAttachments.at(0));
  expect(controller().canSubmit).toBe(true);
});

test("a send that went out leaves the composer and the stored draft empty", async () => {
  const { controller } = await mount(firstThread);
  type(controller(), "Send this one");

  await act(async () => controller().submit(() => CHAT_SEND_SENT));

  expect(controller().editor?.isEmpty).toBe(true);
  expect(useChatDraftStore.getState().getDraft(firstKey)).toBeNull();
  expect(controller().canSubmit).toBe(false);
});

test("a draft kept for a materialized thread is restored under that thread only", async () => {
  const { controller } = await mount(firstThread);
  type(controller(), "Start the review");

  await act(async () =>
    controller().submit(() => ({ kind: "kept", restoreThreadKey: secondKey })),
  );

  expect(Object.keys(useChatDraftStore.getState().draftsByThreadKey)).toEqual([
    secondKey,
  ]);
  expect(storedText(secondKey)).toBe("Start the review");
  expect(controller().editor?.isEmpty).toBe(true);
});

test("a draft kept for a materialized thread takes what the box holds by then along", async () => {
  const { ui, controller, switchTo } = await mount(firstThread);
  type(controller(), "Start the review");
  const { result, finished } = beginPendingSend(controller());
  type(controller(), "And the annex");
  dropFile(
    ui.getByRole("textbox"),
    new File(["one"], "one.txt", { type: "text/plain" }),
  );
  const files = controller().attachments;
  expect(files).toHaveLength(1);
  type(controller(), " as well");

  await act(async () => {
    result.resolve({ kind: "kept", restoreThreadKey: secondKey });
    await finished;
  });

  expect(Object.keys(useChatDraftStore.getState().draftsByThreadKey)).toEqual([
    secondKey,
  ]);
  expect(controller().editor?.isEmpty).toBe(true);
  // A key pressed before the surface turns to the other thread follows too.
  type(controller(), "Late words");
  switchTo(secondThread);
  expect(storedText(firstKey)).toBeUndefined();
  const text = controller().editor?.getText({ blockSeparator: "\n" });
  expect(text).toContain("Start the review\n\nAnd the annex as well");
  expect(text).toContain("Late words");
  expect(controller().attachments).toEqual(files);
});

test.each([{ bound: "before" }, { bound: "after" }])(
  "a button's prompt kept for a materialized thread moves the box there too (turned $bound the answer)",
  async ({ bound }) => {
    const { ui, controller, switchTo } = await mount(firstThread);
    type(controller(), "My own words");
    dropFile(
      ui.getByRole("textbox"),
      new File(["one"], "one.txt", { type: "text/plain" }),
    );
    const files = controller().attachments;
    expect(files).toHaveLength(1);
    const answer = Promise.withResolvers<ChatSendOutcome>();
    let sending: Promise<void> | undefined;
    act(() => {
      sending = controller().sendPrompt(
        composerText("Explain this"),
        async () => await answer.promise,
      );
    });
    if (bound === "before") {
      switchTo(secondThread);
    }
    await act(async () => {
      answer.resolve({ kind: "kept", restoreThreadKey: secondKey });
      await sending;
    });
    if (bound === "after") {
      switchTo(secondThread);
    }

    expect(controller().editor?.getText({ blockSeparator: "\n" })).toBe(
      "Explain this\n\nMy own words",
    );
    expect(controller().attachments).toEqual(files);
    expect(Object.keys(useChatDraftStore.getState().draftsByThreadKey)).toEqual(
      [secondKey],
    );
  },
);

const SECRET_PROMPT = `Explain sk-${"a".repeat(32)}`;

/** A composer with words in its box and a button's prompt held by the warning. */
const holdPrompt = async () => {
  const mounted = await mount(firstThread);
  type(mounted.controller(), "My own words");
  const sent: ChatInputDraft[] = [];
  const press = async (prompt: string) =>
    await act(
      async () =>
        await mounted.controller().sendPrompt(composerText(prompt), (draft) => {
          sent.push(draft);
          return CHAT_SEND_SENT;
        }),
    );
  await press(SECRET_PROMPT);
  expect(sent).toEqual([]);
  expect(mounted.controller().editor?.getText()).toBe("My own words");
  const warnings = () =>
    mounted.ui.queryAllByRole("button", {
      name: messages.chat.credentialSendAction,
    });
  await waitFor(() => expect(warnings()).toHaveLength(1));
  const boxText = () =>
    mounted.controller().editor?.getText({ blockSeparator: "\n" });
  return { ...mounted, boxText, press, sent, warnings };
};

test("a prompt held by the credential warning is sent alone, once, and leaves the box", async () => {
  const { boxText, sent, ui, warnings } = await holdPrompt();
  const [anyway] = warnings();
  await act(async () => {
    fireEvent.click(anyway ?? panic("Expected the warning's action"));
    fireEvent.click(anyway ?? panic("Expected the warning's action"));
  });
  expect(sent).toEqual([{ files: [], html: `<p>${SECRET_PROMPT}</p>` }]);
  expect(boxText()).toBe("My own words");
  ui.unmount();
  expect(storedText(firstKey)).toBe("My own words");
  expect(sent).toHaveLength(1);
});

test("a prompt held by the credential warning comes back when the warning is closed", async () => {
  const { boxText, sent } = await holdPrompt();
  const close = document.querySelector('[data-slot="toast-close"]');
  await act(async () => {
    fireEvent.click(close ?? panic("Expected the warning's close button"));
  });
  expect(boxText()).toBe(`${SECRET_PROMPT}\n\nMy own words`);
  expect(sent).toEqual([]);
});

test("a prompt held by the credential warning comes back when the warning times out", async () => {
  jest.useFakeTimers();
  try {
    const mounted = await mount(firstThread);
    type(mounted.controller(), "My own words");
    await act(
      async () =>
        await mounted
          .controller()
          .sendPrompt(composerText(SECRET_PROMPT), () =>
            panic("Nothing may be sent"),
          ),
    );
    await act(async () => {
      jest.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(mounted.controller().editor?.getText({ blockSeparator: "\n" })).toBe(
      `${SECRET_PROMPT}\n\nMy own words`,
    );
  } finally {
    restoreRealTimers();
  }
});

test("a prompt held by the credential warning comes back when another one is held", async () => {
  const { boxText, press, sent, warnings } = await holdPrompt();
  const next = `Shorten sk-${"b".repeat(32)}`;
  await press(next);
  expect(boxText()).toBe(`${SECRET_PROMPT}\n\nMy own words`);
  await waitFor(() =>
    expect(
      warnings().filter((button) => !isDisabledControl(button)),
    ).toHaveLength(1),
  );
  await act(async () => {
    for (const button of warnings()) {
      fireEvent.click(button);
    }
  });
  expect(sent).toEqual([{ files: [], html: `<p>${next}</p>` }]);
  expect(boxText()).toBe(`${SECRET_PROMPT}\n\nMy own words`);
});

test("a prompt held by the credential warning comes back when the page is left", async () => {
  const { sent, ui } = await holdPrompt();
  ui.unmount();
  expect(storedText(firstKey)).toBe(`${SECRET_PROMPT}My own words`);
  expect(sent).toEqual([]);
});

test("a prompt held by the credential warning stays with the chat it was pressed in", async () => {
  const { boxText, controller, sent, switchTo, warnings } = await holdPrompt();
  switchTo(secondThread);
  type(controller(), "Other chat");
  await act(async () => {
    for (const button of warnings()) {
      fireEvent.click(button);
    }
  });
  expect(sent).toEqual([]);
  expect(boxText()).toBe("Other chat");
  switchTo(firstThread);
  expect(boxText()).toBe(`${SECRET_PROMPT}\n\nMy own words`);
  expect(storedText(secondKey)).toBe("Other chat");
});

test("a held prompt follows its box to a materialized thread", async () => {
  const { boxText, controller, switchTo } = await holdPrompt();
  await act(
    async () =>
      await controller().sendPrompt(composerText("Who pays?"), () => ({
        kind: "kept",
        restoreThreadKey: secondKey,
      })),
  );
  switchTo(secondThread);
  expect(boxText()).toContain(SECRET_PROMPT);
  expect(boxText()).toContain("Who pays?\n\nMy own words");
  expect(storedText(firstKey)).toBeUndefined();
});

test("a prompt given back keeps the last keys of a composer in another provider", async () => {
  const sender = await mount(firstThread);
  const answer = Promise.withResolvers<ChatSendOutcome>();
  let sending: Promise<void> | undefined;
  act(() => {
    sending = sender
      .controller()
      .sendPrompt(
        composerText("Explain this"),
        async () => await answer.promise,
      );
  });
  sender.switchTo(secondThread);
  const other = await mount(firstThread);
  type(other.controller(), "Typed a moment ago");
  expect(storedText(firstKey)).toBeUndefined();

  await act(async () => {
    answer.resolve(CHAT_SEND_KEPT);
    await sending;
  });

  await waitFor(() =>
    expect(other.controller().editor?.getText({ blockSeparator: "\n" })).toBe(
      "Explain this\n\nTyped a moment ago",
    ),
  );
});

type Mounted = Awaited<ReturnType<typeof mount>>;

const holdsPassage = ({ controller }: Mounted) =>
  JSON.stringify(controller().editor?.getJSON()).includes("The added passage");

const undo = ({ controller }: Mounted) =>
  act(() => {
    controller().editor?.commands.undo();
  });

const BUTTONS: readonly {
  button: string;
  press: (mounted: Mounted) => void;
}[] = [
  {
    button: "a law passage",
    press: () =>
      useChatDraftStore.getState().addPassage(firstKey, {
        type: "paragraphs",
        content: [{ type: "text", text: "The added passage" }],
      }),
  },
  {
    button: "a quoted passage",
    press: ({ manager }: Mounted) =>
      manager().insertPastedTextIntoThread(firstThread, {
        label: "The added passage",
        source: "paste",
        text: "The added passage",
      }),
  },
  {
    button: "a mentioned matter",
    press: ({ manager }: Mounted) =>
      manager().insertMentionIntoThread(firstThread, {
        category: "workspace",
        kind: "workspace",
        label: "The added passage",
        mimeType: null,
        color: null,
        resource: resourceRef({
          type: RESOURCE_TYPE.WORKSPACE,
          id: toSafeId<"workspace">("00000000-0000-7000-8000-0000000000a2"),
        }),
      }),
  },
  {
    button: "a paragraph",
    press: ({ manager }: Mounted) =>
      manager().appendParagraphToThread(firstThread, "The added passage"),
  },
  {
    button: "a review finding",
    press: ({ controller }: Mounted) =>
      controller().addContent(composerText("The added passage")),
  },
];

test.each(BUTTONS)(
  "one undo right after typing takes back $button alone",
  async ({ press }) => {
    const mounted = await mount(firstThread);
    type(mounted.controller(), "My own words");
    act(() => press(mounted));
    await waitFor(() => expect(holdsPassage(mounted)).toBe(true));

    undo(mounted);
    expect(holdsPassage(mounted)).toBe(false);
    expect(mounted.controller().editor?.getText()).toBe("My own words");
  },
);

test.each(BUTTONS)(
  "one undo of the words typed right after $button leaves it",
  async ({ press }) => {
    const mounted = await mount(firstThread);
    type(mounted.controller(), "My own words");
    act(() => press(mounted));
    await waitFor(() => expect(holdsPassage(mounted)).toBe(true));
    type(mounted.controller(), " and more");

    undo(mounted);
    expect(mounted.controller().editor?.getText()).not.toContain("and more");
    expect(holdsPassage(mounted)).toBe(true);
  },
);

test("a suggestion picked in one chat never lets the next one replace another chat's words", async () => {
  const { controller, switchTo } = await mount(firstThread);
  const pick = (id: string, body: string) =>
    act(() =>
      controller().selectPrompt({ type: "question", id, name: id, body }),
    );
  pick("first", "Who won?");
  switchTo(secondThread);
  type(controller(), "Who won?");
  pick("second", "Who pays?");
  expect(controller().editor?.getText({ blockSeparator: "\n" })).toBe(
    "Who won?\nWho pays?",
  );
});

const insertHardBreak = (controller: ChatEditorController) => {
  act(() => {
    controller.editor?.chain().focus("end").setHardBreak().run();
  });
};

const insertBlankText =
  (text: string) => (controller: ChatEditorController) => {
    act(() => {
      controller.editor
        ?.chain()
        .focus("end")
        .insertContent({ type: "text", text })
        .run();
    });
  };

// The editor's own emptiness check counts spaces and a line break as content,
// so these drafts used to go out and reach the provider as an empty message.
test.each([
  ["spaces", insertBlankText("   ")],
  ["a line break", insertHardBreak],
  ["the spaces left after removing chips", insertBlankText("   ")],
])(
  "a draft of only %s is not sent and stays in the composer",
  async (_label, fill) => {
    const { controller } = await mount(firstThread);
    fill(controller());
    // The fault boundary: the editor itself does not call this draft empty.
    expect(controller().editor?.isEmpty).toBe(false);
    const originalDoc = controller().editor?.getJSON();
    const sent: ChatInputDraft[] = [];

    await act(async () =>
      controller().submit((draft) => {
        sent.push(draft);
        return CHAT_SEND_SENT;
      }),
    );

    expect(sent).toEqual([]);
    expect(controller().editor?.getJSON()).toEqual(originalDoc);
  },
);

test("a draft of chips alone is sent: a quoted passage is content", async () => {
  const { controller } = await mount(firstThread);
  act(() => {
    controller()
      .editor?.chain()
      .focus("end")
      .insertContent([
        {
          type: "pastedText",
          attrs: { label: "1 Afs 2/2020", source: "paste", text: "Quoted" },
        },
        { type: "text", text: " " },
      ])
      .run();
  });
  const sent: ChatInputDraft[] = [];

  await act(async () =>
    controller().submit((draft) => {
      sent.push(draft);
      return CHAT_SEND_SENT;
    }),
  );

  expect(sent).toHaveLength(1);
  expect(sent[0]?.html).toContain("Quoted");
});

/** What a composer page saw at the end of the commit that mounted it. */
type CommitView = { focused: boolean; text: string | undefined };

/** The composer surface's autofocus, as `ChatInputSurface` does it. */
const AutoFocus = ({ controller }: { controller: ChatEditorController }) => {
  const { focus } = controller;
  useLayoutSyncEffect(() => {
    focus();
  }, [focus]);
  return null;
};

/**
 * A chat page: its own composer for `threadRef`, autofocused. `keysAtCommit`
 * are typed as the commit that mounts it ends, before its passive effects
 * run: keys a member presses right after the page appears.
 */
const ComposerPage = ({
  keysAtCommit,
  onCommit,
  ref,
  threadRef,
}: {
  keysAtCommit?: string;
  onCommit: (view: CommitView) => void;
  ref: Ref<ChatEditorController>;
  threadRef: ChatThreadRef;
}) => {
  const controller = useChatEditor({ threadRef });
  useImperativeHandle(ref, () => controller, [controller]);
  // Runs last in the commit, as a key pressed right after it would meet the
  // page: after the surface's focus and the composer's own layout work.
  useMountLayoutEffect(() => {
    const editor = getLiveEditor(controller.editor);
    onCommit({
      focused: editor !== null && document.activeElement === editor.view.dom,
      text: editor?.getText(),
    });
    if (keysAtCommit !== undefined) {
      editor?.chain().focus("end").insertContent(keysAtCommit).run();
    }
  });
  return (
    <>
      <PromptEditorContent editor={controller.editor} />
      <AutoFocus controller={controller} />
    </>
  );
};

// A new chat's first send moves to the chat's own page while the member may
// still be typing: the page's composer replaces the new-chat composer in one
// commit. A key pressed right after that commit must reach the page's
// composer, holding everything typed before it; one that met the page itself,
// or a composer without the draft's last keys, was lost.
const openNewChatThenItsPage = async ({
  keysAtCommit,
  typedBefore,
}: {
  keysAtCommit?: string;
  typedBefore: string;
}) => {
  const indexRef = createRef<ChatEditorController>();
  const pageRef = createRef<ChatEditorController>();
  const commits = new Map<string, CommitView>();
  const client = new QueryClient();
  clients.push(client);
  const tree = (route: "index" | "thread") => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        <FormattingProvider locale="en" timeZone="UTC">
          <ChatThreadTestRouter>
            <ChatEditorProvider>
              <ComposerPage
                key={route}
                {...(route === "thread" && keysAtCommit !== undefined
                  ? { keysAtCommit }
                  : {})}
                onCommit={(view) => {
                  commits.set(route, view);
                }}
                ref={route === "index" ? indexRef : pageRef}
                threadRef={firstThread}
              />
            </ChatEditorProvider>
          </ChatThreadTestRouter>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const ui = render(tree("index"));
  await waitFor(() =>
    expect(indexRef.current?.editor?.isInitialized).toBe(true),
  );
  if (typedBefore !== "") {
    type(
      indexRef.current ?? panic("Expected the new-chat composer"),
      typedBefore,
    );
  }
  // Still inside the debounce window: only the composer holds these keys.
  expect(storedText(firstKey)).toBeUndefined();

  act(() => {
    ui.rerender(tree("thread"));
  });
  return {
    commit: commits.get("thread"),
    page: () => pageRef.current ?? panic("Expected the page's composer"),
  };
};

test("a composer replacing another of the same thread holds its keys and the focus as the commit ends", async () => {
  const { commit, page } = await openNewChatThenItsPage({
    typedBefore: "Also check",
  });

  expect(commit).toEqual({ focused: true, text: "Also check" });
  type(page(), " the annex");
  await waitFor(() =>
    expect(page().editor?.getText()).toBe("Also check the annex"),
  );
});

// The page's composer syncs the stored draft in a passive effect, after the
// browser may already have handed it a key; the store has no draft yet then.
test("a key pressed as the chat's page appears outlives the page's first draft sync", async () => {
  const { page } = await openNewChatThenItsPage({
    keysAtCommit: "A",
    typedBefore: "",
  });

  type(page(), "lso check the annex");
  await waitFor(() =>
    expect(page().editor?.getText()).toBe("Also check the annex"),
  );
});

const checkLastKeystroke = async (kind: SessionChangeKind) => {
  const { registerOpenWorkQuestion } = await import("@/hooks/open-work");
  const { settleBeforeSessionChange } =
    await import("@/hooks/settle-open-work");
  const { controller } = await mount(firstThread);
  const questions: unknown[] = [];
  const stop = registerOpenWorkQuestion({
    ask: async ({ readRisk }) => {
      questions.push(readRisk());
      return "stay";
    },
    showWait: () => () => undefined,
  });
  const leave = async () =>
    await act(async () =>
      settleBeforeSessionChange(async () => "changed", kind),
    );
  jest.useFakeTimers();
  try {
    const question = "Quote every statute with its date";
    type(controller(), question);
    expect(storedText(firstKey)).toBeUndefined();
    expect(await leave()).toEqual({ type: "stayed" });
    expect(questions).toEqual(["unsaved-changes"]);
    expect(controller().editor?.getText()).toBe(question);
    act(() => {
      controller().editor?.commands.clearContent();
    });
    expect(await leave()).toEqual({ type: "ran", result: "changed" });
    expect(questions).toHaveLength(1);
  } finally {
    stop();
    restoreRealTimers();
  }
};

test("sign-out asks about the last keystroke before the draft store catches up", async () => {
  await checkLastKeystroke("sign-out");
});

test("switching organizations asks about the last keystroke before the draft store catches up", async () => {
  await checkLastKeystroke("organization");
});

test("the credential warning of an ordinary message ends with its chat", async () => {
  const { controller, switchTo, ui } = await mount(firstThread);
  const sent: ChatInputDraft[] = [];
  const send = async () =>
    await controller().submit((draft) => {
      sent.push(draft);
      return CHAT_SEND_SENT;
    });
  const bindHandler = () => {
    act(() => controller().setSubmitHandler(send));
  };
  const pressAnyway = async () =>
    await act(async () => {
      for (const button of ui.queryAllByRole("button", {
        name: messages.chat.credentialSendAction,
      })) {
        fireEvent.click(button);
      }
    });
  type(controller(), SECRET_PROMPT);
  bindHandler();
  await act(send);
  expect(sent).toEqual([]);
  await waitFor(() =>
    expect(
      ui.queryAllByRole("button", { name: messages.chat.credentialSendAction })
        .length,
    ).toBe(1),
  );

  switchTo(secondThread);
  bindHandler();
  type(controller(), "Half a thought");
  await pressAnyway();
  expect(sent).toEqual([]);
  expect(controller().editor?.getText()).toBe("Half a thought");

  // The confirmation did not stay behind either: this chat is checked itself.
  type(controller(), ` ${SECRET_PROMPT}`);
  await act(send);
  expect(sent).toEqual([]);

  switchTo(firstThread);
  expect(controller().editor?.getText()).toBe(SECRET_PROMPT);
});

test.each([
  { name: "an empty chat", second: "", first: "Words of the first chat" },
  {
    name: "a chat with a draft",
    second: "Words of the second chat",
    first: "Words of the first chat",
  },
])(
  "undo and redo in $name never bring back words of another chat",
  async ({ first, second }) => {
    const { controller, switchTo, ui } = await mount(secondThread);
    if (second !== "") {
      type(controller(), second);
    }
    switchTo(firstThread);
    type(controller(), first);
    switchTo(secondThread);
    for (const _ of [1, 2, 3]) {
      act(() => {
        controller().editor?.commands.undo();
      });
      expect(controller().editor?.getText()).not.toContain(first);
    }
    expect(controller().editor?.getText()).toBe(second);
    // What is typed here afterwards can still be undone here.
    type(controller(), " and more");
    act(() => {
      controller().editor?.commands.undo();
    });
    expect(controller().editor?.getText()).toBe(second);
    ui.unmount();
    expect(storedText(secondKey) ?? "").toBe(second);
    expect(storedText(firstKey)).toBe(first);
  },
);

const undoIn = (controller: ChatEditorController) => {
  act(() => {
    getLiveEditor(controller.editor)?.commands.undo();
  });
};
const redoIn = (controller: ChatEditorController) => {
  act(() => {
    getLiveEditor(controller.editor)?.commands.redo();
  });
};
const PASSAGE_TEXT = "The added passage";

test("undo and redo stay in their chat on the way there and back", async () => {
  const { controller, switchTo, ui } = await mount(firstThread);
  type(controller(), "Words of the first chat");
  // Leaves a step to redo behind.
  undoIn(controller());
  expect(controller().editor?.getText()).toBe("");
  redoIn(controller());
  type(controller(), ", then more");
  undoIn(controller());

  switchTo(secondThread);
  for (const step of [redoIn, undoIn, redoIn]) {
    step(controller());
    expect(controller().editor?.getText()).toBe("");
  }
  type(controller(), "Words of the second chat");

  const back = [
    { own: "Words of the first chat", thread: firstThread },
    { own: "Words of the second chat", thread: secondThread },
    { own: "Words of the first chat", thread: firstThread },
  ];
  for (const { own, thread } of back) {
    switchTo(thread);
    for (const step of [undoIn, undoIn, redoIn, redoIn, redoIn]) {
      step(controller());
      expect(controller().editor?.getText()).toBe(own);
    }
  }
  ui.unmount();
  expect(storedText(firstKey)).toBe("Words of the first chat");
  expect(storedText(secondKey)).toBe("Words of the second chat");
});

test("a passage added to a chat can be undone there, and nothing of the chat before it comes back", async () => {
  const { controller, manager, switchTo, ui } = await mount(firstThread);
  type(controller(), "Words of the first chat");
  // Added while the other chat is open, then that chat is opened.
  act(() => {
    manager().appendParagraphToThread(secondThread, PASSAGE_TEXT);
  });
  switchTo(secondThread);
  for (const step of [undoIn, undoIn, redoIn, redoIn]) {
    step(controller());
    expect(controller().editor?.getText()).toBe(PASSAGE_TEXT);
  }
  // Added to the open chat: one step of its own, and the last one.
  act(() => {
    manager().appendParagraphToThread(secondThread, "Another one");
  });
  expect(controller().editor?.getText()).toContain("Another one");
  undoIn(controller());
  expect(controller().editor?.getText()).toBe(PASSAGE_TEXT);
  undoIn(controller());
  expect(controller().editor?.getText()).toBe(PASSAGE_TEXT);
  redoIn(controller());
  expect(controller().editor?.getText()).toContain("Another one");
  ui.unmount();
  expect(storedText(firstKey)).toBe("Words of the first chat");
  expect(storedText(secondKey)).not.toContain("Words of the first chat");
});

test("the credential warning of an ordinary message holds for the text it was shown for", async () => {
  const { controller, ui } = await mount(firstThread);
  const sent: string[] = [];
  const send = async () =>
    await controller().submit(({ html }) => {
      sent.push(html);
      return CHAT_SEND_SENT;
    });
  const anyway = () =>
    ui.queryAllByRole("button", { name: messages.chat.credentialSendAction });
  act(() => controller().setSubmitHandler(send));
  type(controller(), SECRET_PROMPT);
  await act(send);
  await waitFor(() => expect(anyway().length).toBe(1));
  const [shownFirst] = anyway();

  // The text changes under the open warning: that warning is over.
  type(controller(), " and more");
  await act(async () => {
    fireEvent.click(shownFirst ?? panic("Expected the warning's action"));
  });
  expect(sent).toEqual([]);

  // The new text is warned about itself, and goes out once confirmed.
  await act(send);
  expect(sent).toEqual([]);
  await waitFor(() => expect(anyway().length).toBeGreaterThan(0));
  await act(async () => {
    fireEvent.click(anyway().at(-1) ?? panic("Expected the warning's action"));
  });
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent.at(0)).toContain("and more");
});

const mountConfirmable = async () => {
  const mounted = await mount(firstThread);
  const { controller, ui } = mounted;
  const sent: string[] = [];
  let heldBack = 0;
  const submitNow = async () =>
    await controller().submit(({ html }) => {
      sent.push(html);
      return CHAT_SEND_SENT;
    });
  const anyway = () =>
    ui.queryAllByRole("button", { name: messages.chat.credentialSendAction });
  const press = async () => {
    await act(async () => {
      fireEvent.click(anyway().at(-1) ?? panic("Expected the action"));
    });
  };
  // A page can hold a confirmed send back to ask something first, and sends
  // the same words itself once that is answered.
  const confirmHeldBack = async () => {
    act(() =>
      controller().setSubmitHandler(async () => {
        heldBack += 1;
        await Promise.resolve();
      }),
    );
    type(controller(), SECRET_PROMPT);
    await act(submitNow);
    await waitFor(() => expect(anyway().length).toBe(1));
    await press();
    expect(heldBack).toBe(1);
    expect(sent).toEqual([]);
  };
  return { ...mounted, anyway, confirmHeldBack, press, sent, submitNow };
};

test("a confirmed send that was held back goes out once, and the same words later are warned about again", async () => {
  const { confirmHeldBack, controller, sent, submitNow } =
    await mountConfirmable();
  await confirmHeldBack();
  await act(submitNow);
  expect(sent.length).toBe(1);

  type(controller(), SECRET_PROMPT);
  await act(submitNow);
  expect(sent.length).toBe(1);
});

type Confirmable = Awaited<ReturnType<typeof mountConfirmable>>;
const noteFile = () => new File(["one"], "one.txt", { type: "text/plain" });

/** The same chat open in another place changes its files there. */
const changeFilesElsewhere = (
  { controller }: Confirmable,
  next: (files: readonly ChatDraftAttachment[]) => ChatDraftAttachment[],
) => {
  const { attachments, editor } = controller();
  act(() =>
    useChatDraftStore.getState().setDraft(
      firstKey,
      createChatDraftState({
        attachments: next(attachments),
        doc: (editor ?? panic("Expected an editor")).getJSON(),
      }),
    ),
  );
};

test.each<{
  before?: (mounted: Confirmable) => void;
  change: (mounted: Confirmable) => void;
  name: string;
}>([
  {
    change: ({ controller }) => type(controller(), " and more"),
    name: "its text changes",
  },
  {
    change: ({ controller }) => {
      type(controller(), " and more");
      undoIn(controller());
    },
    name: "its text changes and is changed back",
  },
  {
    change: ({ ui }) => dropFile(ui.getByRole("textbox"), noteFile()),
    name: "a file is added",
  },
  {
    before: ({ ui }) => dropFile(ui.getByRole("textbox"), noteFile()),
    change: ({ controller }) => {
      const [file] = controller().attachments;
      act(() => controller().removeFile((file ?? panic("Expected a file")).id));
    },
    name: "a file is removed",
  },
  {
    change: (mounted) =>
      changeFilesElsewhere(mounted, (files) => [
        ...files,
        {
          file: noteFile(),
          filename: "one.txt",
          id: "added-elsewhere",
          mimeType: "text/plain",
          type: "file",
        },
      ]),
    name: "a file is added where the chat is open too",
  },
  {
    before: ({ ui }) => {
      dropFile(ui.getByRole("textbox"), noteFile());
      dropFile(ui.getByRole("textbox"), noteFile());
    },
    change: (mounted) =>
      changeFilesElsewhere(mounted, (files) => files.toReversed()),
    name: "its files change places where the chat is open too",
  },
  {
    change: ({ switchTo }) => {
      switchTo(secondThread);
      switchTo(firstThread);
    },
    name: "another chat was opened in between",
  },
])("a confirmation ends once $name", async ({ before, change }) => {
  const mounted = await mountConfirmable();
  before?.(mounted);
  await mounted.confirmHeldBack();
  change(mounted);
  await act(async () => {
    await mounted.submitNow();
  });
  expect(mounted.sent).toEqual([]);
});

test("a confirmation ends once the file of a refused message comes back", async () => {
  const mounted = await mountConfirmable();
  const { controller, ui } = mounted;
  dropFile(ui.getByRole("textbox"), noteFile());
  const { result, finished } = beginPendingSend(controller());
  expect(controller().attachments.length).toBe(0);
  await mounted.confirmHeldBack();

  await act(async () => {
    result.resolve(CHAT_SEND_KEPT);
    await finished;
  });
  expect(controller().attachments.length).toBe(1);
  await act(async () => {
    await mounted.submitNow();
  });
  expect(mounted.sent).toEqual([]);
});

test("the credential warning stays while the composer is locked and unlocked", async () => {
  const { controller, ui } = await mount(firstThread);
  const sent: string[] = [];
  const submitNow = async () =>
    await controller().submit(({ html }) => {
      sent.push(html);
      return CHAT_SEND_SENT;
    });
  const anyway = () =>
    ui.queryAllByRole("button", { name: messages.chat.credentialSendAction });
  act(() => controller().setSubmitHandler(submitNow));
  type(controller(), SECRET_PROMPT);
  await act(submitNow);
  await waitFor(() => expect(anyway().length).toBe(1));
  const [shown] = anyway();
  act(() => {
    controller().setEditable(false);
    controller().setEditable(true);
  });
  await act(async () => {
    fireEvent.click(shown ?? panic("Expected the warning's action"));
  });
  await waitFor(() => expect(sent.length).toBe(1));
});

test.each([
  { name: "an empty chat", second: "" },
  { name: "a chat with a draft", second: "Words of the second chat" },
])(
  "pressing undo and then send in $name sends nothing of the chat before it",
  async ({ second }) => {
    const first = "Words of the first chat";
    const { controller, switchTo, ui } = await mount(secondThread);
    if (second !== "") {
      type(controller(), second);
    }
    switchTo(firstThread);
    type(controller(), first);
    switchTo(secondThread);
    const sent: string[] = [];
    undoIn(controller());
    await act(
      async () =>
        await controller().submit(({ html }) => {
          sent.push(html);
          return CHAT_SEND_SENT;
        }),
    );
    expect(sent.join("")).not.toContain(first);
    expect(sent).toHaveLength(second === "" ? 0 : 1);
    expect(sent.join("")).toContain(second);
    ui.unmount();
    expect(storedText(firstKey)).toBe(first);
  },
);

test("opening a chat, undo and redo leave every stored draft as it is", async () => {
  const { controller, switchTo, ui } = await mount(firstThread);
  type(controller(), "Words of the first chat");
  switchTo(secondThread);
  type(controller(), "A draft stored earlier, whatever it says");
  switchTo(firstThread);
  const stored = () =>
    JSON.stringify([
      useChatDraftStore.getState().getDraft(firstKey)?.doc,
      useChatDraftStore.getState().getDraft(secondKey)?.doc,
    ]);
  const before = stored();
  expect(before).toContain("A draft stored earlier, whatever it says");
  for (const thread of [secondThread, firstThread, secondThread]) {
    switchTo(thread);
    for (const step of [undoIn, redoIn]) {
      step(controller());
    }
    expect(stored()).toBe(before);
  }
  ui.unmount();
  expect(stored()).toBe(before);
});
