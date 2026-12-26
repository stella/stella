import type { ReactNode, Ref } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { JSONContent } from "@tiptap/core";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";

import type { ChatLocalFilesUndoRead } from "@stll/api-contract/chat-local-files-undo";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import type { ChatEditorController } from "@/components/chat-editor-provider";
import type { UserMessageEditActions } from "@/components/chat/user-message-edit";
import en from "@/i18n/langs/en.json";
import { createUuid } from "@/lib/uuid";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

// Safari on an iPad, which names itself a Mac. ProseMirror reads these once,
// as it loads, so they are set before the first import that reaches it.
for (const [name, value] of Object.entries({
  maxTouchPoints: 5,
  platform: "MacIntel",
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15",
  vendor: "Apple Computer, Inc.",
})) {
  Object.defineProperty(navigator, name, { configurable: true, value });
}

const { createRef, useImperativeHandle } = await import("react");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { Editor } = await import("@tiptap/core");
const { EditorContent } = await import("@tiptap/react");
const { IntlProvider } = await import("use-intl");
const { useMountEffect } = await import("@stll/ui/effects");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { ChatEditorProvider, useChatEditor } =
  await import("@/components/chat-editor-provider");
const { EditableUserMessage } =
  await import("@/components/chat/user-message-edit");
const { createUserMessageEditSessions } =
  await import("@/components/chat/user-message-edit.logic");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { useChatDraftStore } = await import("@/lib/chat-draft-store");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { getChatThreadKey, toChatThreadId } =
  await import("@/lib/chat-thread-ref");

const threadRef = {
  scope: "global",
  threadId: toChatThreadId("018f0000-0000-7000-8000-0000000000a1"),
} as const;
const MESSAGE = "Which leases end this year?";
/** Longer than ProseMirror waits before it replays an Enter it let through. */
const PAST_THE_REPLAY_MS = 1000;

/** What an edit reads before it goes out: no local files to put back. */
const NOTHING_TO_UNDO: ChatLocalFilesUndoRead = {
  files: { type: "none" },
  conversation: { type: "continues" },
  undo: null,
};

const clients: InstanceType<typeof QueryClient>[] = [];
beforeEach(() => {
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => Response.json(NOTHING_TO_UNDO), {
      preconnect: () => undefined,
    }),
  );
});
afterEach(() => {
  act(() => restoreRealTimers());
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
  useChatDraftStore.getState().clearDraft(getChatThreadKey(threadRef));
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

type ComposerProps = {
  onSend: () => void;
  ref: Ref<ChatEditorController>;
};

const Composer = ({ onSend, ref }: ComposerProps) => {
  const controller = useChatEditor({ threadRef });
  useImperativeHandle(ref, () => controller, [controller]);
  useMountEffect(() => {
    controller.setSubmitHandler(async () => {
      onSend();
      await Promise.resolve();
    });
    return () => controller.setSubmitHandler(null);
  });
  return <EditorContent editor={controller.editor} />;
};

const renderInApp = (children: ReactNode) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={en} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: "018f0000-0000-7000-8000-0000000000b1",
              email: "member@example.test",
              id: "018f0000-0000-7000-8000-0000000000b2",
              image: null,
              name: "Member",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <TooltipProvider>
              <ChatThreadTestRouter>
                <ChatEditorProvider>{children}</ChatEditorProvider>
              </ChatThreadTestRouter>
            </TooltipProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

const editorOf = (field: HTMLElement) =>
  "editor" in field && field.editor instanceof Editor
    ? field.editor
    : panic("The field has no editor");

/** Each field a chat message is written in, holding `MESSAGE`. */
const FIELDS = {
  "the composer": async (onSend: () => void) => {
    const ref = createRef<ChatEditorController>();
    const view = renderInApp(<Composer onSend={onSend} ref={ref} />);
    await waitFor(() => expect(ref.current?.editor?.isInitialized).toBe(true));
    const field = view.getByRole("textbox");
    act(() => {
      editorOf(field).chain().insertContent(MESSAGE).focus("end").run();
    });
    return field;
  },
  "a sent message being edited": async (onSend: () => void) => {
    const sessions = createUserMessageEditSessions(createUuid);
    const actions: UserMessageEditActions = {
      threadId: threadRef.threadId,
      openSession: (messageId) => sessions.open(messageId),
      holdQueue: () => () => undefined,
      onStart: () => undefined,
      onSubmit: async () => {
        onSend();
        return await Promise.resolve({ type: "accepted" });
      },
    };
    const view = renderInApp(
      <EditableUserMessage
        actions={actions}
        isGenerating={false}
        message={{
          id: "018f0000-0000-7000-8000-0000000000a2",
          parts: [{ type: "text", content: MESSAGE }],
          role: "user",
        }}
      >
        <p>{MESSAGE}</p>
      </EditableUserMessage>,
    );
    fireEvent.click(view.getByRole("button", { name: en.chat.editMessage }));
    return await Promise.resolve(
      view.getByRole("textbox", { name: en.chat.editMessageInput }),
    );
  },
};

const lineBreaks = (node: JSONContent): number =>
  (node.type === "hardBreak" ? 1 : 0) +
  (node.content ?? []).reduce((sum, child) => sum + lineBreaks(child), 0);

const SHIFT = { key: "Shift", keyCode: 16 };
const ENTER = { key: "Enter", keyCode: 13 };

const passTheReplay = async () => {
  await act(async () => {
    jest.advanceTimersByTime(PAST_THE_REPLAY_MS);
    await Promise.resolve();
  });
};

/** Opens a field and counts what it sends; `sent` settles on the first. */
const openCounting = async (
  open: (onSend: () => void) => Promise<HTMLElement>,
) => {
  let sends = 0;
  const { promise: sent, resolve } = Promise.withResolvers<undefined>();
  const field = await open(() => {
    sends += 1;
    resolve(undefined);
  });
  return { field, sent, sends: () => sends };
};

for (const [name, open] of Object.entries(FIELDS)) {
  test(`Shift+Enter on an iPad's keyboard adds one line to ${name}`, async () => {
    const { field, sends } = await openCounting(open);
    jest.useFakeTimers();

    fireEvent.keyDown(field, { ...SHIFT, shiftKey: true });
    // False once prevented: Safari then adds no break of its own.
    expect(fireEvent.keyDown(field, { ...ENTER, shiftKey: true })).toBe(false);
    fireEvent.keyUp(field, SHIFT);
    await passTheReplay();

    expect(sends()).toBe(0);
    const doc = editorOf(field).getJSON();
    expect(lineBreaks(doc)).toBe(1);
    expect(doc.content).toHaveLength(1);
  });

  test(`Enter on an iPad sends ${name}, also after a released Shift`, async () => {
    const { field, sent, sends } = await openCounting(open);
    jest.useFakeTimers();

    fireEvent.keyDown(field, { ...SHIFT, shiftKey: true });
    fireEvent.keyUp(field, SHIFT);
    // ProseMirror lets the key through and sends only on its replay.
    expect(fireEvent.keyDown(field, ENTER)).toBe(true);
    expect(sends()).toBe(0);
    await passTheReplay();
    act(() => restoreRealTimers());

    await act(async () => await sent);
    expect(sends()).toBe(1);
  });

  test(`Enter on a capitalizing on-screen keyboard sends ${name}`, async () => {
    const { field, sent, sends } = await openCounting(open);
    jest.useFakeTimers();

    // The on-screen keyboard's own Shift has no keydown.
    fireEvent.keyDown(field, { ...ENTER, shiftKey: true });
    await passTheReplay();
    act(() => restoreRealTimers());

    await act(async () => await sent);
    expect(sends()).toBe(1);
  });
}
