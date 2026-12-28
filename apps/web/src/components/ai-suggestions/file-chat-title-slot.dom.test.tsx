import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { ChatThreadFetched } from "@/features/chat/queries";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const previousFetch = globalThis.fetch;

const testing = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { nextChatThreadTick } = await import("@/features/chat/queries");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");
const { FileChatTitleSlot } = await import("./file-chat-title-slot");

const THREAD_ID = toChatThreadId("00000000-0000-7000-8000-000000000001");
const TITLE = "Termination notice for the lease";
const DRAFT_TITLE = "Lease, notice to terminate";

const user = {
  activeOrganizationId: "00000000-0000-7000-8000-00000000ffff",
  id: "00000000-0000-7000-8000-00000000fffe",
  email: "reader@example.test",
  image: null,
  name: "Reader",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const threadRead = (threadExists: boolean): ChatThreadFetched => ({
  activeTurnId: null,
  attachedFiles: { fileCount: 0, files: [] },
  forkProvenance: { type: "none" },
  messages: [],
  olderCursor: null,
  contextMatterIds: [],
  lastActivityAt: null,
  readAt: nextChatThreadTick(),
  threadRevision: null,
  activeSkill: null,
  access: { type: "owner", sharing: "private" },
  authorship: { type: "owner" },
  threadExists,
  usedAnonymization: false,
  webSearchAvailable: false,
  webSearchEnabled: false,
  context: null,
  model: null,
  reasoningEffort: null,
  runTarget: { kind: "cloud", approvals: "ask" },
  runTargetSource: "chat",
});

afterEach(() => {
  testing.cleanup();
  globalThis.fetch = previousFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** The card's title over one title request the test answers. */
const openSlot = (threadExists: boolean) => {
  const title = Promise.withResolvers<Response>();
  globalThis.fetch = Object.assign(async () => await title.promise, {
    preconnect: previousFetch.preconnect,
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const slot = (persistedThread: ChatThreadFetched, signedIn = user) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        <AuthenticatedUserProvider user={signedIn}>
          <FileChatTitleSlot
            activeOrganizationId={signedIn.activeOrganizationId}
            hasSentMessages
            persistedThread={persistedThread}
            threadRef={{ scope: "global", threadId: THREAD_ID }}
            usedAnonymization={false}
          />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const ui = testing.render(slot(threadRead(threadExists)));
  return {
    ui,
    persist: () => {
      ui.rerender(slot(threadRead(true)));
    },
    persistFor: (signedIn: typeof user) => {
      ui.rerender(slot(threadRead(true), signedIn));
    },
    answerTitle: async (response: Response) => {
      await testing.act(async () => {
        title.resolve(response);
      });
    },
  };
};

const outcomes = [
  {
    name: "arrives",
    response: () => Response.json({ title: TITLE }),
    alerts: 0,
    shownTitle: TITLE,
  },
  {
    name: "fails",
    response: () => Response.json({ message: "Unavailable" }, { status: 500 }),
    alerts: 1,
    shownTitle: messages.chat.newChat,
  },
];

for (const { alerts, name, response, shownTitle } of outcomes) {
  test(`a rename draft on a new file chat stays open while its title loads and after it ${name}`, async () => {
    const { answerTitle, persist, ui } = openSlot(false);
    testing.fireEvent.click(
      ui.getByRole("button", { name: messages.chat.newChat }),
    );
    const input = ui.getByRole("textbox");
    testing.fireEvent.change(input, { target: { value: DRAFT_TITLE } });

    persist();
    await ui.findByRole("status");
    expect(ui.getByDisplayValue(DRAFT_TITLE)).toBe(input);

    await answerTitle(response());
    await testing.waitFor(() =>
      expect(ui.queryByRole("status") === null).toBe(true),
    );
    expect(ui.queryAllByRole("alert")).toHaveLength(alerts);
    expect(ui.getByDisplayValue(DRAFT_TITLE)).toBe(input);

    testing.fireEvent.keyDown(input, { key: "Escape" });
    expect(ui.getByRole("button", { name: shownTitle })).toBeDefined();
  });
}

for (const status of [403, 404]) {
  test(`a title read answered ${String(status)} ends a title and rename already shown`, async () => {
    const { answerTitle, persist, ui } = openSlot(false);
    persist();
    await ui.findByRole("status");
    expect(
      ui.getByRole("button", { name: messages.chat.newChat }),
    ).toBeDefined();

    await answerTitle(Response.json({ message: "Not found" }, { status }));
    expect(await ui.findByRole("alert")).toBeDefined();
    expect(
      ui.queryByRole("button", { name: messages.chat.newChat }),
    ).toBeNull();
  });
}

test("another organization on the same file chat starts from its own loading state", () => {
  const { persistFor, ui } = openSlot(false);
  testing.fireEvent.click(
    ui.getByRole("button", { name: messages.chat.newChat }),
  );
  persistFor({
    ...user,
    activeOrganizationId: "00000000-0000-7000-8000-00000000eeee",
  });
  expect(ui.getByRole("status")).toBeDefined();
  expect(ui.queryByRole("textbox")).toBeNull();
  expect(ui.queryByRole("button")).toBeNull();
});

test("a saved file chat shows its loading state until its title arrives", async () => {
  const { answerTitle, ui } = openSlot(true);
  expect(ui.getByRole("status")).toBeDefined();
  expect(ui.queryByRole("button")).toBeNull();

  await answerTitle(Response.json({ title: TITLE }));
  expect(await ui.findByRole("button", { name: TITLE })).toBeDefined();
});
