import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";
import type { ChatUIMessage } from "@/components/chat/chat-ui-tools";

GlobalRegistrator.register({ url: "https://app.example.test/chat/thread" });

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async () => await Promise.resolve(Response.json(null)),
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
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

const queryClients: InstanceType<typeof QueryClient>[] = [];
afterEach(async () => {
  await act(async () => cleanup());
  for (const client of queryClients) {
    client.clear();
  }
  queryClients.length = 0;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const thread = (
  threadMessages: ChatUIMessage[],
  isGenerating: boolean,
  queryClient: InstanceType<typeof QueryClient>,
) => (
  <ChatThreadTestRouter>
    <QueryClientProvider client={queryClient}>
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
                  isGenerating={isGenerating}
                  messages={threadMessages}
                  onAskUserSubmit={() => {}}
                  onCreateDocumentResolve={() => {}}
                  onOpenCreatedDocument={() => {}}
                  streamdownComponents={{
                    a: ({ children, ...props }) => <a {...props}>{children}</a>,
                  }}
                />
              </ChatEditorProvider>
            </ChatApprovalContext>
          </ChatMattersContext>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  </ChatThreadTestRouter>
);

const renderThread = (
  threadMessages: ChatUIMessage[],
  isGenerating: boolean,
) => {
  const queryClient = new QueryClient();
  queryClients.push(queryClient);
  const view = render(thread(threadMessages, isGenerating, queryClient));
  return {
    view,
    rerender: (next: ChatUIMessage[], nextGenerating: boolean) => {
      view.rerender(thread(next, nextGenerating, queryClient));
    },
  };
};

const answer = (content: string): ChatUIMessage => ({
  id: "answer",
  parts: [{ type: "text", content }],
  role: "assistant",
});
const question: ChatUIMessage = {
  id: "question",
  parts: [{ type: "text", content: "<p>Show the snippet.</p>" }],
  role: "user",
};

test("code block actions of the streaming answer wait until the turn ends", async () => {
  const partial = "Here it is:\n\n```ts\nconst total = 1;";
  const { view, rerender } = renderThread([question, answer(partial)], true);
  const actions = () => [
    ...view.container.querySelectorAll(
      '[data-streamdown="code-block-actions"] button',
    ),
  ];
  await waitFor(() => {
    expect(
      view.container.querySelector<HTMLElement>(
        '[data-streamdown="code-block"]',
      )?.dataset["incomplete"],
    ).toBe("true");
  });
  expect(actions().length).toBeGreaterThan(0);
  expect(actions().every((button) => isDisabledControl(button))).toBe(true);

  await act(async () => {
    rerender([question, answer(`${partial}\n\`\`\`\n\nDone.`)], false);
  });
  await waitFor(() => {
    expect(view.container.querySelector("[data-incomplete]") === null).toBe(
      true,
    );
    expect(view.container.textContent).toContain("Done.");
  });
  expect(actions().length).toBeGreaterThan(0);
  expect(actions().some((button) => isDisabledControl(button))).toBe(false);
});

// The wide-block layout sizes and centres its frame's direct child, so a
// fenced block must render as that child whether streaming or settled.
test("a fenced block at the top of an answer is its wide frame's only child", async () => {
  const partial = "```ts\nconst total = 1;";
  const { view, rerender } = renderThread([question, answer(partial)], true);
  const codeBlockFrames = () =>
    [
      ...view.container.querySelectorAll<HTMLElement>(
        '[data-streamdown="code-block"]',
      ),
    ].map((block) => ({
      framed: block.parentElement?.dataset["answerWideBlock"] === "",
      onlyChild: block.parentElement?.childElementCount === 1,
    }));
  await waitFor(() => {
    expect(codeBlockFrames()).toEqual([{ framed: true, onlyChild: true }]);
  });

  await act(async () => {
    rerender([question, answer(`${partial}\n\`\`\`\n\nDone.`)], false);
  });
  await waitFor(() => {
    expect(view.container.textContent).toContain("Done.");
    expect(codeBlockFrames()).toEqual([{ framed: true, onlyChild: true }]);
  });
});

test("only the last text part of an active turn keeps code actions disabled", async () => {
  const activeAnswer: ChatUIMessage = {
    id: "answer",
    parts: [
      {
        type: "text",
        content: "```ts\nconst finished = true;\n```",
      },
      {
        type: "tool-call",
        id: "tool-call-search",
        name: "search-chat-history",
        arguments: JSON.stringify({ query: "deadline" }),
        state: "complete",
        input: { query: "deadline" },
        output: { query: "deadline", results: [] },
      },
      {
        type: "text",
        content: "```ts\nconst streaming = true;",
      },
    ],
    role: "assistant",
  };
  const { view } = renderThread([question, activeAnswer], true);
  const codeBlocks = () => [
    ...view.container.querySelectorAll<HTMLElement>(
      '[data-streamdown="code-block"]',
    ),
  ];
  const actionsForBlock = (index: number) => [
    ...(codeBlocks()
      .at(index)
      ?.querySelectorAll('[data-streamdown="code-block-actions"] button') ??
      []),
  ];

  await waitFor(() => {
    expect(codeBlocks()).toHaveLength(2);
    expect(actionsForBlock(0).length).toBeGreaterThan(0);
    expect(actionsForBlock(1).length).toBeGreaterThan(0);
  });
  expect(actionsForBlock(0).every((button) => !isDisabledControl(button))).toBe(
    true,
  );
  expect(actionsForBlock(1).every((button) => isDisabledControl(button))).toBe(
    true,
  );
});

test("an anonymized thread renders the user's message as text, not HTML source", async () => {
  const pairs = [{ placeholder: "[PERSON_1]", original: "Jana Nováková" }];
  const { view } = renderThread(
    [
      {
        id: "question",
        parts: [
          {
            type: "text",
            content: "<p>Draft a letter to Jana Nováková about &lt;b&gt;</p>",
          },
        ],
        role: "user",
      },
      {
        id: "answer",
        metadata: { anonRestorations: { pairs } },
        parts: [{ type: "text", content: "Dear Jana Nováková," }],
        role: "assistant",
      },
    ],
    false,
  );
  const userBubble = () =>
    view.container.querySelector('[data-chat-message-id="question"]');
  await waitFor(() => {
    // The restoration pill proves the anonymized rendering path is active.
    expect(
      userBubble()?.querySelectorAll(
        '[aria-label="Sent to the model as [PERSON_1]."]',
      ).length,
    ).toBe(1);
  });
  expect(userBubble()?.textContent).toBe(
    "Draft a letter to Jana Nováková about <b>",
  );
});

test("streaming chunks into the live turn does not re-render settled turns", async () => {
  const renderedTexts: string[] = [];
  const noop = () => {};
  const activitySession = {
    reportedUnknownActivityTypes: new Set<string>(),
  };
  const streamdownComponents = {
    a: ({
      children,
      ...props
    }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
      <a {...props}>{children}</a>
    ),
    p: ({ children, ...props }: React.HTMLAttributes<HTMLParagraphElement>) => {
      if (typeof children === "string") {
        renderedTexts.push(children);
      }
      return <p {...props}>{children}</p>;
    },
  };
  const settledUser1: ChatUIMessage = {
    id: "u1",
    role: "user",
    parts: [{ type: "text", content: "Question one" }],
  };
  const settledAnswer1: ChatUIMessage = {
    id: "a1",
    role: "assistant",
    parts: [{ type: "text", content: "Settled answer one" }],
  };
  const settledUser2: ChatUIMessage = {
    id: "u2",
    role: "user",
    parts: [{ type: "text", content: "Question two" }],
  };
  const settledAnswer2: ChatUIMessage = {
    id: "a2",
    role: "assistant",
    parts: [{ type: "text", content: "Settled answer two" }],
  };
  const liveUser: ChatUIMessage = {
    id: "u3",
    role: "user",
    parts: [{ type: "text", content: "Question three" }],
  };
  const liveAnswer = (text: string): ChatUIMessage => ({
    id: "a3",
    role: "assistant",
    parts: [{ type: "text", content: text }],
  });

  const queryClient = new QueryClient();
  queryClients.push(queryClient);
  const renderMessages = (threadMessages: ChatUIMessage[]) => (
    <ChatThreadTestRouter>
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <ChatMattersContext
              value={{ createDocumentMattersView: { type: "empty" } }}
            >
              <ChatApprovalContext value={testChatApprovalContextValue}>
                <ChatEditorProvider>
                  <ChatThreadMessages
                    threadAnonymization={{ status: "unknown" }}
                    activitySession={activitySession}
                    isGenerating
                    messages={threadMessages}
                    onAskUserSubmit={() => undefined}
                    onCreateDocumentResolve={noop}
                    onOpenCreatedDocument={noop}
                    streamdownComponents={streamdownComponents}
                  />
                </ChatEditorProvider>
              </ChatApprovalContext>
            </ChatMattersContext>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </ChatThreadTestRouter>
  );

  const view = render(
    renderMessages([
      settledUser1,
      settledAnswer1,
      settledUser2,
      settledAnswer2,
      liveUser,
      liveAnswer("Live chunk 0"),
    ]),
  );

  await waitFor(() => {
    expect(view.container.textContent).toContain("Settled answer one");
    expect(view.container.textContent).toContain("Live chunk 0");
  });

  renderedTexts.length = 0;
  for (let chunk = 1; chunk <= 5; chunk += 1) {
    view.rerender(
      renderMessages([
        settledUser1,
        settledAnswer1,
        settledUser2,
        settledAnswer2,
        liveUser,
        liveAnswer(`Live chunk ${chunk}`),
      ]),
    );
  }

  await waitFor(() => {
    expect(view.container.textContent).toContain("Live chunk 5");
  });
  expect(
    renderedTexts.filter(
      (text) => text === "Settled answer one" || text === "Settled answer two",
    ),
  ).toEqual([]);
});
