import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { CHAT_THREAD_ACCESS_TYPE } from "@stll/api-contract/chat-thread-shares";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { getChatThreadKey, toChatThreadId } from "@/lib/chat-thread-ref";

GlobalRegistrator.register({ url: "http://localhost:3000/chat", width: 1280 });

const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");

const { setChatConsult, takeChatConsult } =
  await import("@/features/chat/chat-consult-store");
const { chatKeys } = await import("@/features/chat/chat-query-contract");
const { LeaveChatThreadDialog } =
  await import("@/features/chat/thread-shares/chat-thread-reader");
const { default: messages } = await import("@/i18n/langs/en.json");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { useChatDraftStore } = await import("@/lib/chat-draft-store");

const ORGANIZATION_ID = "00000000-0000-7000-8000-00000000e0a1";
const USER_ID = "00000000-0000-7000-8000-0000000000a2";
const THREAD_ID = toChatThreadId("00000000-0000-7000-8000-00000000c0a2");
const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

test("leaving a shared chat shows unsent words before confirming and cleans cached reads, consult state, and draft chips after server confirmation", async () => {
  let deleteCalls = 0;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method =
        (input instanceof Request ? input.method : init?.method) ?? "GET";
      if (
        method === "DELETE" &&
        url.pathname === `/v1/chat/threads/${THREAD_ID}/shares/me`
      ) {
        deleteCalls += 1;
        return Response.json({ left: true });
      }
      throw new TypeError(`Unexpected request: ${method} ${url.pathname}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  const threadRef = { scope: "global" as const, threadId: THREAD_ID };
  const threadKey = getChatThreadKey(threadRef);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const mainKey = chatKeys.thread(ORGANIZATION_ID, {
    ...threadRef,
    allowMissingThread: true,
    contextKind: "plain",
  });
  const recapKey = chatKeys.recap(ORGANIZATION_ID, threadRef, "m-1");
  const titleKey = chatKeys.threadTitle(ORGANIZATION_ID, {
    threadId: THREAD_ID,
  });

  queryClient.setQueryData(mainKey, {
    access: { type: CHAT_THREAD_ACCESS_TYPE.participant, role: "view" },
    threadExists: true,
    messages: [{ id: "m-1" }],
  });
  queryClient.setQueryData(recapKey, { summary: "Confidential recap" });
  queryClient.setQueryData(titleKey, { title: "Board strategy" });
  setChatConsult(threadRef, { workers: [] });
  useChatDraftStore.getState().setDraft(threadKey, {
    attachments: [
      {
        type: "file",
        id: "att-leave-1",
        file: new File(["x"], "settlement.docx"),
        filename: "settlement.docx",
        mimeType:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      },
    ],
    doc: {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "My own follow-up about " },
            {
              type: "mention",
              attrs: {
                id: "ent-secret-9",
                label: "Settlement Draft.docx",
                kind: "entity",
              },
            },
          ],
        },
      ],
    },
    updatedAt: 10,
  });

  let leftCalled = false;
  const view = render(
    <QueryClientProvider client={queryClient}>
      <AuthenticatedUserProvider
        user={{
          activeOrganizationId: ORGANIZATION_ID,
          email: "tomas.benes@dvorak-advokati.cz",
          id: USER_ID,
          image: null,
          name: "Tomáš Beneš",
          preferredName: null,
          timezoneId: "UTC",
          wordEditShortcut: null,
        }}
      >
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <LeaveChatThreadDialog
            onLeft={() => {
              leftCalled = true;
            }}
            onOpenChange={() => undefined}
            open
            threadRef={threadRef}
          />
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );

  try {
    // Unsent plain text is shown (with mention chips omitted) before leaving.
    expect(view.getByText("My own follow-up about")).toBeDefined();
    expect(view.queryByText(/Settlement Draft\.docx/u)).toBeNull();

    fireEvent.click(
      view.getByRole("button", { name: messages.chat.share.leave }),
    );

    await waitFor(() => expect(leftCalled).toBe(true));
    expect(deleteCalls).toBe(1);
    expect(queryClient.getQueryData(mainKey)).toBeUndefined();
    expect(queryClient.getQueryData(recapKey)).toBeUndefined();
    expect(queryClient.getQueryData(titleKey)).toBeUndefined();
    expect(takeChatConsult(threadRef)).toBeNull();

    const preserved = useChatDraftStore.getState().getDraft(threadKey);
    // A file from this device is the member's own; mentions of the chat's go.
    expect(preserved?.attachments).toMatchObject([
      { filename: "settlement.docx" },
    ]);
    const serialized = JSON.stringify(preserved?.doc);
    expect(serialized).not.toContain("ent-secret-9");
    expect(serialized).not.toContain("Settlement Draft.docx");
    expect(serialized).toContain("My own follow-up about");
  } finally {
    setChatConsult(threadRef, null);
    useChatDraftStore.getState().clearDraft(threadKey);
    queryClient.clear();
  }
});
