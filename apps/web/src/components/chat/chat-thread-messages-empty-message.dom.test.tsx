import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";
import type { ChatUIMessage } from "@/components/chat/chat-ui-tools";

GlobalRegistrator.register({ url: "https://app.example.test/chat/thread" });

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async () => await Promise.resolve(Response.json(null)),
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, render } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { ChatApprovalContext } =
  await import("@/components/chat/chat-approval-context");
const { ChatMattersContext } =
  await import("@/components/chat/chat-matters-context");
const { ChatEditorProvider } =
  await import("@/components/chat-editor-provider");
const { ChatThreadMessages } =
  await import("@/components/chat/chat-thread-messages");

afterEach(async () => {
  await act(async () => cleanup());
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const question = {
  id: "question",
  parts: [{ type: "text", content: "Open Wikipedia." }],
  role: "user",
} satisfies ChatUIMessage;

// What a turn can persist ahead of the message holding its answer: reasoning
// the provider does not show, so nothing in it draws.
const hiddenReasoning = {
  id: "hidden-reasoning",
  parts: [{ type: "thinking", content: "" }],
  role: "assistant",
} satisfies ChatUIMessage;

const answer = {
  id: "answer",
  parts: [{ type: "text", content: "I opened Wikipedia." }],
  role: "assistant",
} satisfies ChatUIMessage;

const renderThread = async (
  threadMessages: ChatUIMessage[],
  stickyUserMessages: boolean,
  textDensity: "compact" | "default" = "default",
) => {
  const view = render(
    <ChatThreadTestRouter>
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <ChatMattersContext
              value={{ createDocumentMattersView: { type: "empty" } }}
            >
              <ChatApprovalContext value={testChatApprovalContextValue}>
                <ChatEditorProvider>
                  <ChatThreadMessages
                    threadAnonymization={{ status: "unknown" }}
                    activitySession={{
                      reportedUnknownActivityTypes: new Set<string>(),
                    }}
                    isGenerating={false}
                    messages={threadMessages}
                    onAskUserSubmit={() => {}}
                    onCreateDocumentResolve={() => {}}
                    onOpenCreatedDocument={() => {}}
                    textDensity={textDensity}
                    stickyUserMessages={stickyUserMessages}
                    streamdownComponents={{
                      a: ({ children, ...props }) => (
                        <a {...props}>{children}</a>
                      ),
                    }}
                  />
                </ChatEditorProvider>
              </ChatApprovalContext>
            </ChatMattersContext>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </ChatThreadTestRouter>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  return view;
};

const renderedMessageIds = (container: HTMLElement): string[] =>
  [...container.querySelectorAll<HTMLElement>("[data-chat-message-id]")].map(
    (node) => node.dataset["chatMessageId"] ?? "",
  );

for (const stickyUserMessages of [false, true]) {
  describe(`sticky questions ${stickyUserMessages ? "on" : "off"}`, () => {
    for (const compact of [false, true]) {
      const density = compact ? "compact" : "default";
      test(`the question uses the ${density} transcript scale`, async () => {
        const view = await renderThread(
          [question, answer],
          stickyUserMessages,
          density,
        );
        const bubble = view.container.querySelector(
          '.is-user [class*="group-[.is-user]:text-foreground"]',
        );
        expect(
          bubble?.classList.contains("group-[.is-user]:text-[0.8125rem]/5"),
        ).toBe(density === "compact");
        const defaultScale = stickyUserMessages
          ? "group-[.is-user]:text-xl/8"
          : "group-[.is-user]:text-base/6";
        expect(bubble?.classList.contains(defaultScale)).toBe(
          density === "default",
        );
      });
    }
    test("an assistant message that draws nothing leaves no block between the question and the answer", async () => {
      const view = await renderThread(
        [question, hiddenReasoning, answer],
        stickyUserMessages,
      );
      expect(renderedMessageIds(view.container)).toEqual([
        question.id,
        answer.id,
      ]);
    });

    test("the last message renders even when it draws nothing, so its footer stays reachable", async () => {
      const view = await renderThread(
        [question, hiddenReasoning],
        stickyUserMessages,
      );
      expect(renderedMessageIds(view.container)).toEqual([
        question.id,
        hiddenReasoning.id,
      ]);
    });

    test("reasoning with text still renders as its own message", async () => {
      const visibleReasoning = {
        ...hiddenReasoning,
        parts: [{ type: "thinking", content: "Finding the portal." }],
      } satisfies ChatUIMessage;
      const view = await renderThread(
        [question, visibleReasoning, answer],
        stickyUserMessages,
      );
      expect(renderedMessageIds(view.container)).toEqual([
        question.id,
        visibleReasoning.id,
        answer.id,
      ]);
    });
  });
}

const { ConversationScrollProvider } =
  await import("@/components/ai-elements/conversation");
const { ChatTurnNavigator } =
  await import("@/routes/_protected.chat/-components/chat-turn-navigator");

test("the index follows distinct sent questions through streaming, retries and edits", () => {
  const index = (items: ChatUIMessage[], hasOlder = false) => (
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <ConversationScrollProvider>
          <ChatTurnNavigator messages={items} hasOlder={hasOlder} />
        </ConversationScrollProvider>
      </FormattingProvider>
    </IntlProvider>
  );
  const view = render(index([question]));
  const links = () => view.container.querySelectorAll("[data-turn-link]");
  expect(links()).toHaveLength(0);
  const partial = {
    ...answer,
    parts: [{ type: "text", content: "I opened" }],
  } satisfies ChatUIMessage;
  const edited = {
    ...question,
    parts: [{ type: "text", content: "Open the notice." }],
  } satisfies ChatUIMessage;
  for (const items of [
    [question, hiddenReasoning, partial],
    [question, answer, { ...question }],
    [question, answer, { ...partial, id: "retry" }],
    [edited, partial],
  ]) {
    view.rerender(index(items));
    expect(links()).toHaveLength(0);
  }

  // Sending the same words again deliberately creates another turn.
  view.rerender(index([question, answer, { ...question, id: "second" }]));
  expect(links()).toHaveLength(2);
  const rows = Array.from({ length: 57 }, (_, i) => ({
    ...question,
    id: String(i),
  }));
  view.rerender(index(rows.slice(-2), true));
  const last = view.container.querySelector<HTMLButtonElement>(
    '[data-turn-link="56"]',
  );
  expect(last?.getAttribute("aria-label")).toBe(
    "Jump to this message Open Wikipedia.",
  );
  last?.focus();
  view.rerender(index(rows.slice(-40), true));
  expect(document.activeElement).toBe(last);
  expect(last?.getAttribute("aria-label")).toBe(
    "Jump to this message Open Wikipedia.",
  );
  view.rerender(index(rows));
  expect(links()).toHaveLength(40);
  expect(document.activeElement).toBe(last);
  expect(last?.getAttribute("aria-current")).toBe("location");
  expect(last?.getAttribute("aria-label")).toBe("Question 57: Open Wikipedia.");
  expect(links().item(0).getAttribute("aria-label")).toBe(
    "Question 18: Open Wikipedia.",
  );
});
