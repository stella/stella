import type { Ref } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, jest, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { SessionChangeKind } from "@/hooks/open-work";
import messages from "@/i18n/langs/en.json";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";

import type {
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
const { CHAT_SEND_KEPT, CHAT_SEND_SENT, ChatEditorProvider, useChatEditor } =
  await import("./chat-editor-provider");
const { PromptEditorContent } = await import("./prompt-editor");
const { getLiveEditor } = await import("./live-editor");
const { ChatDraftAttachmentChips } =
  await import("./chat/chat-draft-attachment-chips");
const { useChatDraftStore } = await import("@/lib/chat-draft-store");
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

const ComposerHarness = ({
  ref,
  threadRef,
}: {
  ref: Ref<ChatEditorController>;
  threadRef: ChatThreadRef;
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
    </div>
  );
};

/** One composer, rebindable to another thread the way a route change does. */
const mount = async (threadRef: ChatThreadRef) => {
  const ref = createRef<ChatEditorController>();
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
              <ComposerHarness key={key} ref={ref} threadRef={target} />
            </ChatEditorProvider>
          </ChatThreadTestRouter>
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
  return { ui, controller, switchTo, replace };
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
