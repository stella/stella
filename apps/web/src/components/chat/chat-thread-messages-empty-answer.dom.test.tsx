import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { endedApprovedCallOutput } from "@stll/api-contract/chat-approved-call";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { createTestState } from "@stll/test-state";

import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";
import {
  getChatAssistantTurnError,
  type PersistedChatMessage,
  projectCanonicalChatUIMessages,
} from "@/components/chat/chat-ui-tools";

GlobalRegistrator.register({ url: "https://app.example.test/chat/thread" });

const state = createTestState({ file: import.meta.path, config: {} });
state.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async () => await Promise.resolve(Response.json(null)),
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, render } = await import("@testing-library/react");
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

const CONNECTOR_CALL = {
  arguments: "{}",
  id: "call-delete",
  input: {},
  name: "mcp__external__delete_file",
  output: { deleted: true },
  state: "complete",
  type: "tool-call",
} satisfies PersistedChatMessage["parts"][number];

const READ = {
  arguments: JSON.stringify({ section: "11.2" }),
  id: "call-read",
  input: { section: "11.2" },
  name: "read_section",
  output: { text: "The cap is 30%." },
  state: "complete",
  type: "tool-call",
} satisfies PersistedChatMessage["parts"][number];

const SEARCH = {
  arguments: JSON.stringify({ query: "notice periods" }),
  id: "call-search",
  input: { query: "notice periods" },
  name: "web_search",
  output: endedApprovedCallOutput("may-have-started"),
  state: "error",
  type: "tool-call",
} satisfies PersistedChatMessage["parts"][number];

const EMPTY_ANSWER = {
  turnOutcome: { type: "failed", error: "empty_completion" },
} satisfies PersistedChatMessage["metadata"];

/** The thread as a page that has just loaded it shows it. */
const renderStored = (parts: PersistedChatMessage["parts"]) => {
  const queryClient = new QueryClient();
  const shown = projectCanonicalChatUIMessages([
    {
      id: "message-turn",
      metadata: EMPTY_ANSWER,
      parts,
      role: "assistant",
    },
  ]);
  const view = render(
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
                    error={getChatAssistantTurnError(shown.at(-1) ?? null)}
                    messages={shown}
                    onResend={() => undefined}
                    onAskUserSubmit={() => {}}
                    onCreateDocumentResolve={() => {}}
                    onOpenCreatedDocument={() => {}}
                    showToolCalls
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
  return { queryClient, view };
};

const { emptyReply, sendErrorEmptyCompletion, tool } = messages.chat;
const DELETE = "Delete file (External)";

const TURNS: { says: string; parts: PersistedChatMessage["parts"] }[] = [
  {
    says: emptyReply.done.replace("{done}", () => DELETE),
    parts: [READ, CONNECTOR_CALL],
  },
  {
    says: emptyReply.unknown.replace("{unknown}", () => tool.web_search),
    parts: [SEARCH],
  },
  {
    says: emptyReply.mixed
      .replace("{done}", () => DELETE)
      .replace("{unknown}", () => tool.web_search),
    parts: [CONNECTOR_CALL, SEARCH],
  },
  { says: sendErrorEmptyCompletion, parts: [READ] },
  { says: sendErrorEmptyCompletion, parts: [] },
];

test.each(TURNS)(
  "a stored empty answer says beside its retry: $says",
  async (turn) => {
    const { queryClient, view } = renderStored(turn.parts);
    const notice = (await view.findByText(turn.says)).parentElement;
    expect(notice?.textContent).toContain(messages.chat.resend);
    queryClient.clear();
  },
);
