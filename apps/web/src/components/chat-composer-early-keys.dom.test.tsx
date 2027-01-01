import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { keysOf } from "@/lib/arrays";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";
import type { PromptSuggestion } from "@/lib/prompts/types";

import type {
  ChatDraftAttachment,
  ChatEditorController,
  ChatInputDraft,
  ChatSendOutcome,
} from "./chat-editor-provider";

GlobalRegistrator.register({ url: "https://app.example.test" });
const { Suspense, startTransition, use, useState, useSyncExternalStore } =
  await import("react");
const { useLatestCallback, useLayoutSyncEffect } =
  await import("@stll/ui/effects");
const { act, cleanup, createEvent, render, waitFor } =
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
  useChatComposerWiring,
  useChatEditor,
} = await import("./chat-editor-provider");
const { PromptEditorContent } = await import("./prompt-editor");
const { getLiveEditor } = await import("./live-editor");
const { createChatDraftState, useChatDraftStore } =
  await import("@/lib/chat-draft-store");
const { getChatThreadKey, toChatThreadId } =
  await import("@/lib/chat-thread-ref");

const FIRST_ID = toChatThreadId("early-keys-first");
const SECOND_ID = toChatThreadId("early-keys-second");

type Chats = { first: ChatThreadRef; second: ChatThreadRef };
const ONE_PLACE: Chats = {
  first: { scope: "global", threadId: FIRST_ID },
  second: { scope: "global", threadId: SECOND_ID },
};
const TWO_MATTERS: Chats = {
  first: { scope: "workspace", threadId: FIRST_ID, workspaceId: "matter-one" },
  second: {
    scope: "workspace",
    threadId: SECOND_ID,
    workspaceId: "matter-two",
  },
};

const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  cleanup();
  mock.restore();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  useChatDraftStore.setState({ draftsByThreadKey: {} });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

type Draft = { files: readonly string[]; text: string };
/** Stands among the files: a long paste, kept as its text. */
const PASTED = "A long passage";
const FIRST: Draft = { files: ["first.txt"], text: "First words" };
const SECOND: Draft = { files: ["second.txt", PASTED], text: "Second words" };
const NOTHING: Draft = { files: [], text: "" };

const fileNames = (files: readonly ChatDraftAttachment[]) =>
  files.map((file) =>
    file.type === "pasted_text" ? file.text : file.filename,
  );

const storeDraft = (thread: ChatThreadRef, { files, text }: Draft) => {
  useChatDraftStore.getState().setDraft(
    getChatThreadKey(thread),
    createChatDraftState({
      attachments: files.map((name) =>
        name === PASTED
          ? { id: name, text: name, type: "pasted_text" }
          : {
              file: new File(["note"], name, { type: "text/plain" }),
              filename: name,
              id: name,
              mimeType: "text/plain",
              type: "file",
            },
      ),
      doc: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text }] }],
      },
    }),
  );
};

const draftOf = (thread: ChatThreadRef): Draft => {
  const draft = useChatDraftStore.getState().getDraft(getChatThreadKey(thread));
  return {
    files: fileNames(draft?.attachments ?? []),
    text: (draft?.doc.content ?? [])
      .flatMap((block) => block.content ?? [])
      .map((inline) => inline.text ?? "")
      .join(""),
  };
};

type Editor = NonNullable<ChatEditorController["editor"]>;

/** What runs before the browser's next task, and so before passive effects. */
const microtasks = async () => {
  for (let index = 0; index < 6; index += 1) {
    await Promise.resolve();
  }
};

const pressKey = (editor: Editor, key: string) =>
  editor.view.dom.dispatchEvent(
    new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key }),
  );

const pressEnter = async (editor: Editor) => {
  pressKey(editor, "Enter");
  await microtasks();
};

const pressArrowUp = async (editor: Editor) => {
  pressKey(editor, "ArrowUp");
  await microtasks();
};

/** A letter as a browser writes it: the key, then the text in the page. */
const pressLetter = async (editor: Editor) => {
  pressKey(editor, "x");
  const block =
    editor.view.dom.lastElementChild ?? panic("Expected a paragraph");
  const letter = document.createTextNode("x");
  const filler = block.querySelector("br");
  if (filler === null) {
    block.append(letter);
  } else {
    filler.before(letter);
  }
  document.getSelection()?.collapse(letter, 1);
  await microtasks();
};

/** Later than any placeholder of this file. */
const ONE_HOUR_MS = 3_600_000;

/**
 * A letter whose draft is still to be written when the chat appears. React
 * shows what a placeholder stood for 300 ms after it at the earliest, and the
 * composer writes its draft 250 ms after the last key: a letter right after the
 * placeholder would be stored by then. So React's clock moves on first.
 */
const pressLetterLate = async (editor: Editor) => {
  spyOn(performance, "now").mockReturnValue(ONE_HOUR_MS);
  await pressLetter(editor);
};

/** Dispatched by hand: `fireEvent` would finish the page's work with `act`. */
const dropFile = (editor: Editor, name: string) => {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(["note"], name, { type: "text/plain" }));
  editor.view.dom.dispatchEvent(
    createEvent.drop(editor.view.dom, { dataTransfer }),
  );
};

/** One of a page's many handlers that follow the chat shown. */
const Handler = ({ threadRef }: { threadRef: ChatThreadRef }) => {
  useLatestCallback(() => threadRef);
  return null;
};

const Loaded = ({
  onRead,
  until,
}: {
  onRead: () => void;
  until: Promise<"loaded">;
}) => {
  onRead();
  use(until);
  return null;
};

/** How the surfaces change chats. */
const CHANGES = {
  /** A document's chat: the one before stays until the next one is ready. */
  "in a transition": { inTransition: true, loads: "late" },
  /** The router and a side panel's tab, when the next chat is there already. */
  "by a store": { inTransition: false, loads: "at once" },
  /** A side panel's tab whose next chat is still read: a placeholder first. */
  "by a store, loading": { inTransition: false, loads: "late" },
} as const;
type Change = keyof typeof CHANGES;
const EVERY_CHANGE = keysOf(CHANGES);

type Press = (editor: Editor, controller: ChatEditorController) => unknown;

const SENT_BEFORE = {
  [FIRST_ID]: ["Sent in the first chat"],
  [SECOND_ID]: ["Sent in the second chat"],
};

/**
 * Opens the second chat from the first, outside `act`, which would run the
 * passive effects at once. `press` runs while the second chat is not there yet
 * ("before"), right after the commit that shows it, ahead of the browser's next
 * task ("appeared"), or within that commit, as its last layout effect ("same
 * step"), when none of its passive effects has run.
 */
const openSecondChat = async ({
  at,
  change = "in a transition",
  chats: { first, second } = ONE_PLACE,
  handlers = 0,
  inFirst,
  outcome = CHAT_SEND_SENT,
  press,
}: {
  at: "before" | "appeared" | "same step";
  change?: Change;
  chats?: Chats;
  /** How many more handlers of the page change ahead of the composer's. */
  handlers?: number;
  inFirst?: Press;
  outcome?: ChatSendOutcome;
  press: Press;
}) => {
  const { inTransition, loads } = CHANGES[change];
  const sent: (Draft & { to: string })[] = [];
  const shown = Promise.resolve("loaded" as const);
  const loaded = Promise.withResolvers<"loaded">();
  if (loads === "at once") {
    loaded.resolve("loaded");
  }
  /** The second chat is being prepared: its page asked for its messages. */
  const asked = Promise.withResolvers<"asked">();
  const appeared = Promise.withResolvers<"appeared">();
  const pressed = Promise.withResolvers<unknown>();
  let latest: ChatEditorController | null = null;

  const controllerNow = () => latest ?? panic("Expected a controller");
  const live = () =>
    getLiveEditor(latest?.editor ?? null) ?? panic("Expected an editor");
  const pressNow = async () => await press(live(), controllerNow());
  const run = () => {
    pressed.resolve(pressNow());
  };

  // The open chat, as the router's or the tabs' store holds it.
  let open = first;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  let openInTransition: (thread: ChatThreadRef) => void = () =>
    panic("Expected a page");

  const Composer = ({ threadRef }: { threadRef: ChatThreadRef }) => {
    const controller = useChatEditor({
      sentMessageHistory:
        threadRef === first ? SENT_BEFORE[FIRST_ID] : SENT_BEFORE[SECOND_ID],
      threadRef,
    });
    const onSubmit = useLatestCallback(({ files, html }: ChatInputDraft) => {
      sent.push({
        files: fileNames(files),
        text: html.replaceAll(/<[^>]+>/gu, ""),
        to: getChatThreadKey(threadRef),
      });
      return outcome;
    });
    useChatComposerWiring({
      controller,
      inputDisabled: false,
      onSubmit,
      submitDisabled: false,
    });
    useLayoutSyncEffect(() => {
      latest = controller;
    }, [controller]);
    return (
      <div onDrop={controller.handleDrop}>
        <PromptEditorContent editor={controller.editor} />
      </div>
    );
  };
  /** Its layout effect is the last one of the commit that shows a chat. */
  const Appeared = ({ isSecond }: { isSecond: boolean }) => {
    useLayoutSyncEffect(() => {
      if (!isSecond) {
        return;
      }
      appeared.resolve("appeared");
      if (at === "appeared") {
        queueMicrotask(run);
      }
      if (at === "same step") {
        run();
      }
    }, [isSecond]);
    return null;
  };
  const Page = ({ threadRef }: { threadRef: ChatThreadRef }) => (
    <Suspense fallback={null}>
      {Array.from({ length: handlers }, (_, index) => (
        <Handler key={index} threadRef={threadRef} />
      ))}
      <Composer threadRef={threadRef} />
      <Loaded
        onRead={() => {
          if (threadRef === second) {
            asked.resolve("asked");
          }
        }}
        until={threadRef === second ? loaded.promise : shown}
      />
      <Appeared isSecond={threadRef === second} />
    </Suspense>
  );
  const DocumentPage = () => {
    const [threadRef, setThreadRef] = useState<ChatThreadRef>(first);
    useLayoutSyncEffect(() => {
      openInTransition = setThreadRef;
    }, []);
    return <Page threadRef={threadRef} />;
  };
  const StorePage = () => (
    <Page threadRef={useSyncExternalStore(subscribe, () => open)} />
  );

  const client = new QueryClient();
  clients.push(client);
  await act(async () => {
    render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages}>
          <FormattingProvider locale="en" timeZone="UTC">
            <ChatThreadTestRouter>
              <ChatEditorProvider>
                {inTransition ? <DocumentPage /> : <StorePage />}
              </ChatEditorProvider>
            </ChatThreadTestRouter>
            <ToastProvider closeLabel="Close notification" />
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
  });
  await waitFor(() =>
    expect(getLiveEditor(latest?.editor ?? null)?.isInitialized).toBe(true),
  );
  live().commands.focus("end");
  live().view.focus();
  await act(async () => {
    await inFirst?.(live(), controllerNow());
  });

  const previous: unknown = Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", false);
  try {
    if (inTransition) {
      startTransition(() => openInTransition(second));
    } else {
      open = second;
      for (const listener of listeners) {
        listener();
      }
    }
    await asked.promise;
    if (at === "before") {
      run();
      await pressed.promise;
    }
    loaded.resolve("loaded");
    await appeared.promise;
    await pressed.promise;
  } finally {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previous);
  }
  // Leaving the page stores what the draft store had yet to take over.
  cleanup();
  return { first: draftOf(first), second: draftOf(second), sent };
};

const storeBothDrafts = ({ first, second }: Chats) => {
  storeDraft(first, FIRST);
  storeDraft(second, SECOND);
};

const CASES = EVERY_CHANGE.flatMap((change) => [
  { change, chats: ONE_PLACE, where: "of one place" },
  { change, chats: TWO_MATTERS, where: "of two matters" },
]);

test.each(CASES)(
  "the text, files, target and sent messages of a chat change in one step ($change, chats $where)",
  async ({ change, chats }) => {
    storeDraft(chats.first, FIRST);
    const recalled: string[] = [];
    expect(
      await openSecondChat({
        at: "same step",
        change,
        chats,
        press: async (editor) => {
          // Both before the first wait, and so within the step.
          const recall = pressArrowUp(editor);
          recalled.push(editor.getText());
          dropFile(editor, "added.txt");
          await recall;
        },
      }),
    ).toEqual({
      first: FIRST,
      second: { files: ["added.txt"], text: "Sent in the second chat" },
      sent: [],
    });
    expect(recalled).toEqual(["Sent in the second chat"]);
  },
);

const QUESTIONS = ["First question", "Second question"].map(
  (body) =>
    ({
      body,
      id: body,
      name: body,
      type: "question",
    }) satisfies PromptSuggestion,
);

test.each(EVERY_CHANGE)(
  "a question picked as a chat opens joins its words, and undo takes only that back (%s)",
  async (change) => {
    const [earlier = panic("Expected a question"), picked = earlier] =
      QUESTIONS;
    // The same words as the question standing alone in the chat before.
    storeDraft(ONE_PLACE.second, { files: [], text: earlier.body });
    const texts: string[] = [];
    await openSecondChat({
      at: "same step",
      change,
      inFirst: (_editor, { selectPrompt }) => {
        selectPrompt(earlier);
      },
      press: (editor, { selectPrompt }) => {
        selectPrompt(picked);
        texts.push(editor.getText({ blockSeparator: "|" }));
        for (let index = 0; index < 3; index += 1) {
          editor.commands.undo();
        }
        texts.push(editor.getText({ blockSeparator: "|" }));
      },
    });
    expect(texts).toEqual([`${earlier.body}|${picked.body}`, earlier.body]);
  },
);

test.each(CASES)(
  "Enter as a chat appears sends its words and files to it ($change, chats $where)",
  async ({ change, chats }) => {
    storeBothDrafts(chats);
    expect(
      await openSecondChat({
        at: "appeared",
        change,
        chats,
        press: pressEnter,
      }),
    ).toEqual({
      first: FIRST,
      second: NOTHING,
      sent: [{ ...SECOND, to: getChatThreadKey(chats.second) }],
    });
  },
);

test.each([0, 110, 1000])(
  "Enter as a chat appears goes to it on a page with %i more handlers",
  async (handlers) => {
    storeBothDrafts(TWO_MATTERS);
    expect(
      await openSecondChat({
        at: "appeared",
        chats: TWO_MATTERS,
        handlers,
        press: pressEnter,
      }),
    ).toEqual({
      first: FIRST,
      second: NOTHING,
      sent: [{ ...SECOND, to: getChatThreadKey(TWO_MATTERS.second) }],
    });
  },
);

test.each(CASES)(
  "a letter typed as a chat appears joins its words ($change, chats $where)",
  async ({ change, chats }) => {
    storeBothDrafts(chats);
    expect(
      await openSecondChat({
        at: "appeared",
        change,
        chats,
        press: pressLetter,
      }),
    ).toEqual({
      first: FIRST,
      second: { files: SECOND.files, text: "Second wordsx" },
      sent: [],
    });
  },
);

test.each(EVERY_CHANGE)(
  "a message that is not sent as a chat appears stays in that chat (%s)",
  async (change) => {
    storeBothDrafts(TWO_MATTERS);
    expect(
      await openSecondChat({
        at: "appeared",
        change,
        chats: TWO_MATTERS,
        outcome: CHAT_SEND_KEPT,
        press: pressEnter,
      }),
    ).toEqual({
      first: FIRST,
      second: SECOND,
      sent: [{ ...SECOND, to: getChatThreadKey(TWO_MATTERS.second) }],
    });
  },
);

test("a letter and Enter as an empty chat appears go to that chat", async () => {
  expect(
    await openSecondChat({
      at: "appeared",
      press: async (editor) => {
        await pressLetter(editor);
        await pressEnter(editor);
      },
    }),
  ).toEqual({
    first: NOTHING,
    second: NOTHING,
    sent: [{ files: [], text: "x", to: getChatThreadKey(ONE_PLACE.second) }],
  });
});

test.each([
  { chats: ONE_PLACE, where: "of one place" },
  { chats: TWO_MATTERS, where: "of two matters" },
])(
  "Enter while the next chat is prepared sends the open chat's own files (chats $where)",
  async ({ chats }) => {
    storeBothDrafts(chats);
    expect(
      await openSecondChat({ at: "before", chats, press: pressEnter }),
    ).toEqual({
      first: NOTHING,
      second: SECOND,
      sent: [{ ...FIRST, to: getChatThreadKey(chats.first) }],
    });
  },
);

test.each([
  { name: "other words", second: { files: [], text: "Second words" } },
  // Equal words leave the message field as it is.
  { name: "the same words", second: { files: [], text: FIRST.text } },
])(
  "a file of the chat before does not go along with a chat of $name",
  async ({ second }) => {
    for (const change of EVERY_CHANGE) {
      storeDraft(TWO_MATTERS.first, FIRST);
      storeDraft(TWO_MATTERS.second, second);
      expect(
        await openSecondChat({
          at: "appeared",
          change,
          chats: TWO_MATTERS,
          press: pressEnter,
        }),
      ).toEqual({
        first: FIRST,
        second: NOTHING,
        sent: [{ ...second, to: getChatThreadKey(TWO_MATTERS.second) }],
      });
      cleanup();
    }
  },
);

test("a letter typed behind a panel's placeholder stays with the chat before", async () => {
  storeBothDrafts(ONE_PLACE);
  expect(
    await openSecondChat({
      at: "before",
      change: "by a store, loading",
      press: pressLetterLate,
    }),
  ).toEqual({
    first: { files: FIRST.files, text: "First wordsx" },
    second: SECOND,
    sent: [],
  });
});

test("a letter typed behind a panel's placeholder stands when the same chat comes back", async () => {
  const chat = ONE_PLACE.first;
  storeDraft(chat, FIRST);
  const withLetter = { files: FIRST.files, text: "First wordsx" };
  expect(
    await openSecondChat({
      at: "before",
      change: "by a store, loading",
      // The same chat, read again.
      chats: { first: chat, second: { ...chat } },
      press: pressLetterLate,
    }),
  ).toEqual({ first: withLetter, second: withLetter, sent: [] });
});

test.each([
  { chats: ONE_PLACE, where: "of one place" },
  { chats: TWO_MATTERS, where: "of two matters" },
])(
  "a letter and a file added while the next chat is prepared stay with the open chat (chats $where)",
  async ({ chats }) => {
    storeBothDrafts(chats);
    expect(
      await openSecondChat({
        at: "before",
        chats,
        press: async (editor) => {
          await pressLetter(editor);
          dropFile(editor, "added.txt");
        },
      }),
    ).toEqual({
      first: { files: [...FIRST.files, "added.txt"], text: "First wordsx" },
      second: SECOND,
      sent: [],
    });
  },
);

test("ArrowUp while the next chat is prepared recalls the open chat's own message", async () => {
  expect(await openSecondChat({ at: "before", press: pressArrowUp })).toEqual({
    first: { files: [], text: "Sent in the first chat" },
    second: NOTHING,
    sent: [],
  });
});
