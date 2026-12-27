import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { createTestState } from "@stll/test-state";

import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";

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

test("opens the playbook an approved save wrote", async () => {
  const opened: string[] = [];
  const input = {
    name: "Mutual NDA",
    positions: [{ mode: "graded", issue: "Confidentiality term" }],
  };
  const queryClient = new QueryClient();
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
                    messages={[
                      {
                        id: "message-save",
                        parts: [
                          {
                            approval: {
                              approved: true,
                              id: engineApprovalId("tool-call-save"),
                              needsApproval: true,
                            },
                            arguments: JSON.stringify(input),
                            id: "tool-call-save",
                            input,
                            name: "save_playbook",
                            output: { playbookId: "playbook-1" },
                            state: "complete",
                            type: "tool-call",
                          },
                        ],
                        role: "assistant",
                      },
                    ]}
                    onAskUserSubmit={() => {}}
                    onCreateDocumentResolve={() => {}}
                    onOpenCreatedDocument={() => {}}
                    onOpenPlaybook={(playbookId) => {
                      opened.push(playbookId);
                    }}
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
  const openButton = await view.findByRole("button", {
    name: messages.knowledge.playbooks.openInPane,
  });
  fireEvent.click(openButton);
  expect(opened).toEqual(["playbook-1"]);
  queryClient.clear();
});

test("tells the user when an approved save failed", async () => {
  const input = { name: "Mutual NDA", positions: [] };
  const queryClient = new QueryClient();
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
                    messages={[
                      {
                        id: "message-save",
                        parts: [
                          {
                            approval: {
                              approved: true,
                              id: engineApprovalId("tool-call-save"),
                              needsApproval: true,
                            },
                            arguments: JSON.stringify(input),
                            id: "tool-call-save",
                            input,
                            name: "save_playbook",
                            output: {
                              error: '{"error":{"code":"validation_error"}}',
                            },
                            state: "error",
                            type: "tool-call",
                          },
                        ],
                        role: "assistant",
                      },
                    ]}
                    onAskUserSubmit={() => {}}
                    onCreateDocumentResolve={() => {}}
                    onOpenCreatedDocument={() => {}}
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
  // The card's mark names the failure and the answer's footer says the
  // turn did not finish; the raw error waits for the technical details.
  await view.findByText(messages.chat.answerNotFinished);
  expect(
    view.getByRole("img", { name: messages.chat.toolCall.failed }),
  ).toBeDefined();
  expect(view.queryByText(messages.common.showDetails)).toBeNull();
  expect(view.queryByLabelText(messages.chat.approval.allowed)).toBeNull();
  expect(view.queryByLabelText(messages.chat.approval.denied)).toBeNull();
  queryClient.clear();
});
