import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { createTestState } from "@stll/test-state";

import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";
import { projectCanonicalChatUIMessages } from "@/components/chat/chat-ui-tools";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import { takeChatMessageRow } from "@/features/chat/chat-message-row-keys";

GlobalRegistrator.register({ url: "https://app.example.test/chat/thread" });

const state = createTestState({ file: import.meta.path, config: {} });
state.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async () => await Promise.resolve(Response.json(null)),
  {
    preconnect: originalFetch.preconnect,
  },
);

const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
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

const INPUT = {
  analysis: "The draft depends on the side.",
  questions: [{ question: "Which side?", reason: "It decides the draft." }],
};
const OUTPUT = { answers: [{ answer: "Buyer", question: "Which side?" }] };

const answeredCard = (id: string): PersistedChatMessage => ({
  id,
  role: "assistant",
  parts: [
    {
      type: "tool-call",
      id: "call-ask",
      name: "ask-user",
      arguments: JSON.stringify(INPUT),
      input: INPUT,
      output: OUTPUT,
      state: "complete",
    },
  ],
});

const queryClient = new QueryClient();
const activitySession = { reportedUnknownActivityTypes: new Set<string>() };

/** A transcript whose loaded page starts at the answer: no question of the
 *  member's stands above it. */
const transcript = (answer: PersistedChatMessage) => (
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
                  messages={projectCanonicalChatUIMessages([answer])}
                  onAskUserEditAndRerun={() => undefined}
                  onAskUserSubmit={() => undefined}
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

test("a card at the top of the loaded page keeps its typed answer while its message changes id and back", async () => {
  const stored = answeredCard("answer-stored");
  const again = answeredCard("answer-again");
  const view = render(transcript(stored));
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Edit answers" }));
  });
  const field = () => view.getByPlaceholderText("Your answer");
  await act(async () => {
    fireEvent.change(field(), { target: { value: "Seller" } });
  });

  takeChatMessageRow({
    messageId: again.id,
    replacedId: stored.id,
    session: activitySession,
  });
  view.rerender(transcript(again));
  expect(field()).toHaveProperty("value", "Seller");
  view.rerender(transcript(stored));
  expect(field()).toHaveProperty("value", "Seller");
});
