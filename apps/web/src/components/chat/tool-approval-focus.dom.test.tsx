import { type ReactNode, useRef, useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { useLayoutSyncEffect } from "@stll/ui/effects";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test" });
const { act, cleanup, fireEvent, render, screen, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { Input } = await import("@stll/ui/input");
const { Textarea } = await import("@stll/ui/textarea");
const { ChatApprovalContext } = await import("./chat-approval-context");
const { ToolApprovalCard } = await import("./tool-approval-card");
const { ConversationContent, ConversationScrollProvider } =
  await import("@/components/ai-elements/conversation");
const { CHAT_THREAD_SCROLL_SLOT, useThreadScroll } =
  await import("@/components/ai-suggestions/use-thread-scroll");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const pending = (id: string) =>
  ({
    approval: { id: engineApprovalId(id), needsApproval: true },
    arguments: JSON.stringify({ query: "court fees" }),
    id,
    input: { query: "court fees" },
    name: "web_search",
    state: "approval-requested",
    type: "tool-call",
  }) as const;

/** The card says what it asks. */
const asksToSearch = (name: string) =>
  name.includes(messages.chat.approval.externalMcpDescription);

/** A key goes to the focused element; Enter and space press a button. */
const press = (key: string) => {
  const target = document.activeElement ?? document.body;
  fireEvent.keyDown(target, { key });
  if (target instanceof HTMLButtonElement && (key === "Enter" || key === " ")) {
    fireEvent.click(target);
  }
};

/** The chat gives the focus once the commit that drew its cards is over. */
const settled = async () => {
  await act(async () => {});
};

/** A page with `field`; `ask` shows the card of another call in its chat. */
const chatWith = (field: ReactNode, held?: () => boolean) => {
  const answered: string[] = [];
  const answer = (id: string) => {
    answered.push(id);
  };
  const queryClient = new QueryClient();
  const page = (call: string | null) => (
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ChatApprovalContext
          value={{
            ...testChatApprovalContextValue,
            waitsForDocument: held,
            handleAllowInConversation: answer,
            handleAlwaysAllow: answer,
            handleApprove: answer,
            handleApproveForRun: answer,
            handleDeny: answer,
          }}
        >
          <ConversationScrollProvider>
            <ConversationContent>
              {call !== null && (
                <ToolApprovalCard
                  asked={null}
                  isAwaitingUser
                  isTurnActive={false}
                  key={call}
                  part={pending(call)}
                />
              )}
            </ConversationContent>
          </ConversationScrollProvider>
          {field}
        </ChatApprovalContext>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(page(null));
  return {
    answered,
    ask: async (call: string) => {
      view.rerender(page(call));
      await settled();
    },
    view,
  };
};

const FIELDS = {
  "a text field": <Input aria-label="Message" />,
  "a text area": <Textarea aria-label="Message" />,
  "an editor": (
    <div
      aria-label="Message"
      contentEditable
      role="textbox"
      suppressContentEditableWarning
      tabIndex={0}
    />
  ),
};

for (const [name, field] of Object.entries(FIELDS)) {
  test(`${name} keeps the keys when a question appears, and when the next one does`, async () => {
    const { answered, ask, view } = chatWith(field);
    const box = view.getByRole("textbox", { name: "Message" });
    act(() => box.focus());
    for (const call of ["first", "second"]) {
      await ask(call);
      expect(document.activeElement).toBe(box);
      for (const key of ["a", " ", "b", "Enter"]) {
        press(key);
      }
      expect(document.activeElement).toBe(box);
      expect(answered).toEqual([]);
    }
  });
}

test("with no field in use, the question takes the focus", async () => {
  const { ask, view } = chatWith(FIELDS["a text field"]);
  await ask("first");
  expect(document.activeElement).toBe(
    view.getByRole("button", { name: messages.chat.approval.allowOnce }),
  );
});

test("a question that cannot be allowed yet takes the focus too, and allows nothing", async () => {
  const { answered, ask, view } = chatWith(FIELDS["a text field"], () => true);
  await ask("first");
  const allow = view.getByRole("button", {
    name: messages.chat.approval.allowOnce,
  });
  expect(isDisabledControl(allow)).toBe(true);
  expect(document.activeElement).toBe(allow);
  press("Enter");
  expect(answered).toEqual([]);
});

/** A chat that scrolls, with the cards of `calls` in it. */
const scrollingChat = () => {
  const queryClient = new QueryClient();
  return (...calls: string[]) => (
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ChatApprovalContext value={testChatApprovalContextValue}>
          <ConversationScrollProvider>
            <ConversationContent>
              {calls.map((call) => (
                <ToolApprovalCard
                  asked={null}
                  isAwaitingUser
                  isTurnActive={false}
                  key={call}
                  part={pending(call)}
                />
              ))}
            </ConversationContent>
          </ConversationScrollProvider>
        </ChatApprovalContext>
      </IntlProvider>
    </QueryClientProvider>
  );
};

test("a chat opened with a question that waits gives it the focus", async () => {
  const view = render(scrollingChat()("first"));
  await settled();
  expect(document.activeElement).toBe(
    view.getByRole("button", { name: messages.chat.approval.allowOnce }),
  );
});

for (const [name, shown] of [
  ["comes after another", [["first"], ["first", "second"]]],
  ["comes together with another", [[], ["first", "second"]]],
  ["is there as the chat opens", [["first", "second"]]],
] as const) {
  test(`the focus stays at the first question when a second one ${name}`, async () => {
    const chat = scrollingChat();
    const [opened, ...later] = shown;
    const view = render(chat(...opened));
    await settled();
    for (const calls of later) {
      view.rerender(chat(...calls));
      await settled();
    }
    const [first, second] = view.getAllByRole("button", {
      name: messages.chat.approval.allowOnce,
    });
    expect(second).toBeDefined();
    expect(document.activeElement).toBe(first ?? null);
  });
}

test("a question the reader is not taken to leaves the focus where it is", async () => {
  const chat = scrollingChat();
  const view = render(chat());
  const box = view.container.querySelector<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  );
  if (box === null) {
    throw new TypeError("The chat has no scroll box");
  }
  Object.defineProperties(box, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 1000 },
  });
  fireEvent.wheel(box, { deltaY: -20 });
  view.rerender(chat("first"));
  await settled();
  const allow = view.getByRole("button", {
    name: messages.chat.approval.allowOnce,
  });
  expect(document.activeElement).toBe(document.body);

  // Back at the end, the next one takes it.
  box.scrollTop = 700;
  fireEvent.scroll(box);
  view.rerender(chat("second"));
  await settled();
  expect(document.activeElement).not.toBe(allow);
  expect(document.activeElement).toBe(
    view.getByRole("button", { name: messages.chat.approval.allowOnce }),
  );
});

const allowIn = (chat: HTMLElement) =>
  within(chat).getByRole("button", { name: messages.chat.approval.allowOnce });

const VIEW_HEIGHT = 300;

/** A document's chat, with the cards of `calls` in it. */
const DockedChat = ({
  calls,
  file = "file-v1",
  lastMessageId = "answer",
}: {
  calls: readonly string[];
  file?: string;
  lastMessageId?: string;
}) => {
  const { setScrollBox } = useThreadScroll({
    file: { entityId: "lease", fileFieldId: file },
    lastMessageId,
    threadKey: "chat",
  });
  return (
    <div data-slot={CHAT_THREAD_SCROLL_SLOT} ref={setScrollBox} role="log">
      <div>
        {calls.map((call) => (
          <ToolApprovalCard
            asked={null}
            isAwaitingUser
            isTurnActive={false}
            key={call}
            part={pending(call)}
          />
        ))}
      </div>
    </div>
  );
};

const dockedChat = (props: Parameters<typeof DockedChat>[0]) => (
  <QueryClientProvider client={new QueryClient()}>
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <ChatApprovalContext value={testChatApprovalContextValue}>
        <DockedChat {...props} />
      </ChatApprovalContext>
    </IntlProvider>
  </QueryClientProvider>
);

/** Lays every box out as a chat of 1000 px in a window of 300, whose cards end
 *  at `cardEnd`, until the returned function is called. */
const layOut = (cardEnd: number) => {
  const own = {
    clientHeight: Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientHeight",
    ),
    scrollHeight: Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollHeight",
    ),
  };
  const plainRect = HTMLElement.prototype.getBoundingClientRect;
  Object.defineProperties(HTMLElement.prototype, {
    clientHeight: { configurable: true, get: () => VIEW_HEIGHT },
    scrollHeight: { configurable: true, get: () => 1000 },
  });
  HTMLElement.prototype.getBoundingClientRect = function () {
    const box = this.parentElement?.closest("[role=log]");
    return box
      ? new DOMRect(0, cardEnd - 200 - box.scrollTop, 100, 200)
      : plainRect.call(this);
  };
  return () => {
    HTMLElement.prototype.getBoundingClientRect = plainRect;
    for (const [name, descriptor] of Object.entries(own)) {
      if (descriptor === undefined) {
        Reflect.deleteProperty(HTMLElement.prototype, name);
      } else {
        Object.defineProperty(HTMLElement.prototype, name, descriptor);
      }
    }
  };
};

for (const [name, cardEnd, readingAt] of [
  ["above", 1000, 100],
  ["below", 400, 600],
] as const) {
  test(`another version of the document gives no answer the focus while the reader is ${name} the question`, async () => {
    const restore = layOut(cardEnd);
    try {
      const view = render(dockedChat({ calls: ["first"] }));
      await settled();
      const chat = view.getByRole("log");
      for (const scrollTop of [chat.scrollTop - 1, readingAt]) {
        chat.scrollTop = scrollTop;
        fireEvent.scroll(chat);
      }
      view.unmount();

      const other = render(dockedChat({ calls: ["first"], file: "file-v2" }));
      await settled();
      expect(other.getByRole("log").scrollTop).toBe(readingAt);
      expect(document.activeElement).toBe(document.body);
    } finally {
      restore();
    }
  });
}

test("a chat that opens beside another one gives its own question the focus", async () => {
  const chats = scrollingChat();
  const page = (...opened: string[]) => (
    <>
      {opened.map((call) => (
        <section aria-label={call} key={call}>
          {chats(call)}
        </section>
      ))}
    </>
  );
  const view = render(page("one"));
  await settled();
  expect(document.activeElement).toBe(
    allowIn(view.getByRole("region", { name: "one" })),
  );
  view.rerender(page("one", "two"));
  await settled();
  expect(document.activeElement).toBe(
    allowIn(view.getByRole("region", { name: "two" })),
  );
});

test("a message that takes the reader to the end gives its question the focus", async () => {
  const restore = layOut(1000);
  try {
    const view = render(dockedChat({ calls: [] }));
    const chat = view.getByRole("log");
    for (const scrollTop of [650, 100]) {
      chat.scrollTop = scrollTop;
      fireEvent.scroll(chat);
    }
    view.rerender(dockedChat({ calls: ["first"], lastMessageId: "sent" }));
    await settled();
    expect(document.activeElement).toBe(
      view.getByRole("button", { name: messages.chat.approval.allowOnce }),
    );
  } finally {
    restore();
  }
});

/** Two questions wait; `before` is done while the first one has the focus. */
const answerFirst = async (before: () => void) => {
  const chats = scrollingChat();
  const page = (...calls: string[]) => (
    <>
      {chats(...calls)}
      <button aria-label="Elsewhere" type="button" />
    </>
  );
  const view = render(page("first", "second"));
  await settled();
  const [first] = view.getAllByRole("button", {
    name: messages.chat.approval.allowOnce,
  });
  expect(document.activeElement).toBe(first ?? null);
  await act(async () => before());
  view.rerender(page("second"));
  await settled();
  return view;
};

test("once the first question is answered, the next one has the focus and no answer has", async () => {
  const view = await answerFirst(() => {});
  const card = view.getByRole("group", { name: asksToSearch });
  expect(card.contains(allowIn(view.container))).toBe(true);
  expect(document.activeElement).toBe(card);
});

test("the next question takes no focus that is elsewhere", async () => {
  const view = await answerFirst(() => {
    screen.getByRole("button", { name: "Elsewhere" }).focus();
  });
  expect(document.activeElement).toBe(
    view.getByRole("button", { name: "Elsewhere" }),
  );
});

test("the next question takes no focus the reader let go of", async () => {
  await answerFirst(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });
  expect(document.activeElement).toBe(document.body);
});

test("a key still held down as the first question is answered allows nothing on the next one", async () => {
  const answered: string[] = [];
  const queryClient = new QueryClient();
  const Chat = () => {
    const [calls, setCalls] = useState(["first", "second"]);
    return (
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <ChatApprovalContext
            value={{
              ...testChatApprovalContextValue,
              handleApprove: (id: string) => {
                answered.push(id);
                setCalls((current) => current.slice(1));
              },
            }}
          >
            <ConversationScrollProvider>
              <ConversationContent>
                {calls.map((call) => (
                  <ToolApprovalCard
                    asked={null}
                    isAwaitingUser
                    isTurnActive={false}
                    key={call}
                    part={pending(call)}
                  />
                ))}
              </ConversationContent>
            </ConversationScrollProvider>
          </ChatApprovalContext>
        </IntlProvider>
      </QueryClientProvider>
    );
  };
  const view = render(<Chat />);
  await settled();
  for (let repeat = 0; repeat < 5; repeat++) {
    press("Enter");
    await settled();
  }
  expect(answered).toEqual([engineApprovalId("first")]);
  expect(document.activeElement).toBe(
    view.getByRole("group", { name: asksToSearch }),
  );
});

/** Takes the focus in the commit that draws it, as a dialog does. */
const TakesFocus = () => {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutSyncEffect(() => {
    ref.current?.focus();
  }, []);
  return <button aria-label="Dialog" ref={ref} type="button" />;
};

test("the focus stays where the commit that drew the question put it", async () => {
  const chats = scrollingChat();
  const view = render(<div>{chats()}</div>);
  await settled();
  view.rerender(
    <div>
      {chats("first")}
      <TakesFocus />
    </div>,
  );
  await settled();
  expect(document.activeElement).toBe(
    view.getByRole("button", { name: "Dialog" }),
  );
});

for (const [name, steps, focused] of [
  ["open at the same time with a question each", [[["a"], ["b"]]], 0],
  [
    "get a question at the same time",
    [
      [[], []],
      [["a"], ["b"]],
    ],
    0,
  ],
  [
    "are open, and the other one gets a question later",
    [
      [[], []],
      [[], ["b"]],
      [["a"], ["b"]],
    ],
    1,
  ],
] as const) {
  test(`two chats that ${name}: the focus stays at the first question given`, async () => {
    const left = scrollingChat();
    const right = scrollingChat();
    const view = render(<div />);
    for (const [inLeft, inRight] of steps) {
      view.rerender(
        <div>
          <section aria-label="Chat 0">{left(...inLeft)}</section>
          <section aria-label="Chat 1">{right(...inRight)}</section>
        </div>,
      );
      await settled();
    }
    expect(document.activeElement).toBe(
      allowIn(view.getByRole("region", { name: `Chat ${focused}` })),
    );
  });
}

test("a chat closed before it gave the focus gives none", async () => {
  const chat = scrollingChat();
  const view = render(chat());
  await settled();
  // The card goes out of the page in the same breath, but stays in reach.
  view.rerender(chat("first"));
  const allow = allowIn(view.container);
  view.unmount();
  document.body.append(allow);
  await settled();
  expect(document.activeElement).toBe(document.body);
  allow.remove();
});
