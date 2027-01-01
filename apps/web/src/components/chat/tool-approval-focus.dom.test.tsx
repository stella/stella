import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test" });
const { act, cleanup, fireEvent, render } =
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

/** A key goes to the focused element; Enter and space press a button. */
const press = (key: string) => {
  const target = document.activeElement ?? document.body;
  fireEvent.keyDown(target, { key });
  if (target instanceof HTMLButtonElement && (key === "Enter" || key === " ")) {
    fireEvent.click(target);
  }
};

/** A page with `field`; `ask` shows the card of another call beside it. */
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
          {call !== null && (
            <ToolApprovalCard
              asked={null}
              isAwaitingUser
              isTurnActive={false}
              key={call}
              part={pending(call)}
            />
          )}
          {field}
        </ChatApprovalContext>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(page(null));
  return {
    answered,
    ask: (call: string) => {
      view.rerender(page(call));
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
  test(`${name} keeps the keys when a question appears, and when the next one does`, () => {
    const { answered, ask, view } = chatWith(field);
    const box = view.getByRole("textbox", { name: "Message" });
    act(() => box.focus());
    for (const call of ["first", "second"]) {
      ask(call);
      expect(document.activeElement).toBe(box);
      for (const key of ["a", " ", "b", "Enter"]) {
        press(key);
      }
      expect(document.activeElement).toBe(box);
      expect(answered).toEqual([]);
    }
  });
}

test("with no field in use, the question takes the focus", () => {
  const { ask, view } = chatWith(FIELDS["a text field"]);
  ask("first");
  expect(document.activeElement).toBe(
    view.getByRole("button", { name: messages.chat.approval.allowOnce }),
  );
});

test("a question that cannot be allowed yet takes the focus too, and allows nothing", () => {
  const { answered, ask, view } = chatWith(FIELDS["a text field"], () => true);
  ask("first");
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

// The card takes the focus before the chat knows its reader, who follows a
// chat that was just opened.
test("a chat opened with a question that waits gives it the focus", () => {
  const view = render(scrollingChat()("first"));
  expect(document.activeElement).toBe(
    view.getByRole("button", { name: messages.chat.approval.allowOnce }),
  );
});

for (const [name, shown] of [
  ["comes after another", [["first"], ["first", "second"]]],
  ["comes together with another", [[], ["first", "second"]]],
  ["is there as the chat opens", [["first", "second"]]],
] as const) {
  test(`the focus stays at the first question when a second one ${name}`, () => {
    const chat = scrollingChat();
    const [opened, ...later] = shown;
    const view = render(chat(...opened));
    for (const calls of later) {
      view.rerender(chat(...calls));
    }
    const [first, second] = view.getAllByRole("button", {
      name: messages.chat.approval.allowOnce,
    });
    expect(second).toBeDefined();
    expect(document.activeElement).toBe(first ?? null);
  });
}

test("a question the reader is not taken to leaves the focus where it is", () => {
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
  const allow = view.getByRole("button", {
    name: messages.chat.approval.allowOnce,
  });
  expect(document.activeElement).toBe(document.body);

  // Back at the end, the next one takes it.
  box.scrollTop = 700;
  fireEvent.scroll(box);
  view.rerender(chat("second"));
  expect(document.activeElement).not.toBe(allow);
  expect(document.activeElement).toBe(
    view.getByRole("button", { name: messages.chat.approval.allowOnce }),
  );
});
