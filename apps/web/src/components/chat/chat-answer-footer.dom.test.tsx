import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { createTestState } from "@stll/test-state";

import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";
import type { ChatUIMessage } from "@/components/chat/chat-ui-tools";
import messages from "@/i18n/langs/en.json";
import type { ChatSourceDocument } from "@/lib/api-contract";

GlobalRegistrator.register({ url: "https://app.example.test" });
const state = createTestState({ file: import.meta.path, config: {} });
state.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
const { act } = await import("react");
const { cleanup, render } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { ChatApprovalContext } =
  await import("@/components/chat/chat-approval-context");
const { ChatEditorProvider } =
  await import("@/components/chat-editor-provider");
const { ChatMattersContext } =
  await import("@/components/chat/chat-matters-context");
const { ChatThreadMessages } =
  await import("@/components/chat/chat-thread-messages");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");

const queryClients: InstanceType<typeof QueryClient>[] = [];
afterEach(async () => {
  await act(async () => {
    cleanup();
    for (const queryClient of queryClients) {
      queryClient.clear();
    }
    queryClients.length = 0;
  });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const renderWithProviders = (children: ReactNode) => {
  const queryClient = new QueryClient();
  queryClients.push(queryClient);
  return render(
    <ChatThreadTestRouter>
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <ChatMattersContext
              value={{ createDocumentMattersView: { type: "empty" } }}
            >
              <ChatApprovalContext value={testChatApprovalContextValue}>
                <ChatEditorProvider>{children}</ChatEditorProvider>
              </ChatApprovalContext>
            </ChatMattersContext>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </ChatThreadTestRouter>,
  );
};

const renderMessage = (...items: ChatUIMessage[]) =>
  renderWithProviders(
    <ChatThreadMessages
      threadAnonymization={{ status: "unknown" }}
      activitySession={{ reportedUnknownActivityTypes: new Set<string>() }}
      messages={items}
      onResend={() => {}}
      onAskUserSubmit={() => {}}
      onCreateDocumentResolve={() => {}}
      onOpenCreatedDocument={() => {}}
      streamdownComponents={{
        a: ({ children, ...props }) => <a {...props}>{children}</a>,
      }}
    />,
  );

const renderAssistant = (sourceDocuments?: readonly ChatSourceDocument[]) =>
  renderMessage({
    id: "assistant-answer",
    role: "assistant",
    parts: [{ type: "text", content: "Answer text" }],
    ...(sourceDocuments === undefined
      ? {}
      : { metadata: { sourceDocuments: [...sourceDocuments] } }),
  });

/** What each direct child of the footer row is. */
const footerItems = (footer: Element) =>
  [...footer.children].map((child) => {
    if (!(child instanceof HTMLElement)) {
      return "unexpected";
    }
    if (Object.hasOwn(child.dataset, "chatAnswerActions")) {
      return "actions";
    }
    if (Object.hasOwn(child.dataset, "chatTurnDuration")) {
      return "duration";
    }
    if (Object.hasOwn(child.dataset, "chatAnswerCitations")) {
      return "citations";
    }
    return "unexpected";
  });

test("assistant footer places an unlinked source after the actions", async () => {
  const view = renderAssistant([
    {
      entityId: "decision-1",
      kind: "decision",
      mimeType: null,
      title: "Pl.ÚS 38/06",
      workspaceId: "workspace-1",
    },
  ]);
  await act(async () => {});
  const footer = view.container.querySelector("[data-chat-answer-footer]");
  if (footer === null) {
    throw new Error("Expected an assistant answer footer");
  }
  expect(footer.classList.contains("flex-wrap")).toBe(true);
  expect(footerItems(footer)).toEqual(["actions", "citations"]);
  const citations = footer.querySelector("[data-chat-answer-citations]");
  expect(citations?.classList.contains("contents")).toBe(true);
  expect(
    view
      .getByText("Pl.ÚS 38/06")
      .closest("button")
      ?.classList.contains("max-w-full"),
  ).toBe(true);
  expect(
    view.getByRole("button", { name: messages.common.regenerate }),
  ).toBeTruthy();
});

test("the footer keeps consulted sources with actions and leaves duration to More", async () => {
  const view = renderMessage({
    id: "assistant-answer",
    role: "assistant",
    parts: [{ type: "text", content: "Answer text" }],
    metadata: {
      sourceDocuments: [
        {
          entityId: "decision-1",
          kind: "decision",
          mimeType: null,
          title: "Pl.ÚS 38/06",
          workspaceId: "workspace-1",
        },
      ],
      turnTiming: { status: "finished", durationMs: 19_000 },
    },
  });
  await act(async () => {});
  const footer = view.container.querySelector("[data-chat-answer-footer]");
  if (footer === null) {
    throw new Error("Expected an assistant answer footer");
  }
  expect(footerItems(footer)).toEqual(["actions", "citations"]);
  expect(footer.textContent).not.toContain("Processing time: 19s");

  // The disclosure's root leaves its trigger in the row; a wrapper with a box
  // would take the row's items and break the line.
  const trigger = view.getByRole("button", { name: "+1 more consulted" });
  const citations = footer.querySelector("[data-chat-answer-citations]");
  expect(citations?.classList.contains("contents")).toBe(true);
  expect(trigger.closest("[data-chat-answer-citations]")).toBe(citations);
  expect(
    citations
      ?.querySelector('[data-slot="collapsible"]')
      ?.classList.contains("contents"),
  ).toBe(true);
  // The divider leads the row's "Sources" group, so it never ends a wrapped
  // line.
  expect(
    view.getByText("Sources:").closest("[data-chat-answer-citations-divider]"),
  ).toBeTruthy();
});

test("assistant footer omits the divider when there are no citations", async () => {
  const view = renderAssistant();
  await act(async () => {});
  expect(
    view.container.querySelector("[data-chat-answer-citations-divider]"),
  ).toBeNull();
  expect(
    view.container.querySelector("[data-chat-answer-citations]"),
  ).toBeNull();
});

test("a following question leaves the last answer visible without offering Retry", () => {
  const view = renderMessage(
    {
      id: "answer",
      role: "assistant",
      parts: [{ type: "text", content: "Answer text" }],
    },
    {
      id: "next",
      role: "user",
      parts: [{ type: "text", content: "Next question" }],
    },
  );
  const controls = view.container.querySelector("[data-chat-answer-controls]");
  expect(controls).not.toBeNull();
  expect(controls?.classList.contains("pointer-fine:opacity-0")).toBe(false);
  expect(
    view.queryByRole("button", { name: messages.common.regenerate }),
  ).toBeNull();
});
