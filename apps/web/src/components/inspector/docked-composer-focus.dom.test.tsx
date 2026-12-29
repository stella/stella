import { Suspense, useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { plugin } from "bun";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { CHAT_QUEUE_HOLD_REASON } from "@stll/api-contract/chat-queue";
import {
  drainReactScheduler,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import { aiAvailableResponse } from "@/__fixtures__/ai-availability";
import { EMPTY_CHAT_CONTEXT } from "@/__fixtures__/chat-context";
import type { ChatQueue } from "@/features/chat/chat-queue";
import type { WebApiRoutes } from "@/lib/api-contract";
import { toSafeId } from "@/lib/safe-id";

// The docked chat over a fake server that answers when a test says so, beside
// a page with a field of its own: whose the caret is depends on when it loads.

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
// Match Vite's worker asset import without replacing a surface or its runtime.
plugin({
  name: "worker-url",
  setup(build) {
    build.onLoad({ filter: /\?worker&url$/u }, () => ({
      contents: 'export default "/worker.js";',
      loader: "js",
    }));
  },
});
const previousFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: previousFetch.preconnect,
});

const testing = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { ToastProvider } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { ChatEditorProvider } =
  await import("@/components/chat-editor-provider");
const { AIAvailabilityProvider } = await import("@/components/require-ai-key");
const { roleOptions } = await import("@/lib/auth-queries");
const { markChatStartedHere } =
  await import("@/features/chat/chat-started-here");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");
const { workspacesNavigationOptions } =
  await import("@/lib/workspaces/queries");
const { __resetChatRequestStateForTests } =
  await import("@/features/chat/chat-runtime-registry");
const { ChatTabPanel } = await import("@/components/inspector/chat-tab-panel");
const { useInspectorCommandStore } =
  await import("@/components/inspector/inspector-command-store");
const { useHotkey } = await import("@tanstack/react-hotkeys");
const { CommandDialog, CommandDialogPopup } = await import("@stll/ui/command");
const { useEffectiveHotkey } = await import("@/lib/use-effective-shortcuts");
const { INSPECTOR_FOCUS_INTENT } =
  await import("@/components/inspector/inspector-store-types");
const { selectInspectorTab } =
  await import("@/components/inspector/inspector-tab-selection");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");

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
const THREAD_ID = toChatThreadId("00000000-0000-7000-8000-0000000000d1");

type ThreadResponse =
  WebApiRoutes["chat"]["threads"][":threadId"]["messages"]["get"]["response"][200];

const EMPTY_THREAD = {
  access: { type: "owner", sharing: "private" },
  authorship: { type: "owner" },
  activeSkill: null,
  activeTurnId: null,
  activeTurnSteering: "not_steerable",
  activeTurnApprovals: null,
  attachedFiles: { fileCount: 0, files: [] },
  context: EMPTY_CHAT_CONTEXT,
  contextMatterIds: [],
  forkProvenance: { type: "none" },
  lastActivityAt: null,
  messages: [],
  model: null,
  olderCursor: null,
  reasoningEffort: null,
  runTarget: { kind: "cloud", approvals: "ask" },
  runTargetSource: "available",
  threadExists: false,
  threadRevision: null,
  usedAnonymization: false,
  webSearchAvailable: false,
  webSearchEnabled: false,
} satisfies ThreadResponse;

const EMPTY_CHAT = {
  thread: EMPTY_THREAD,
  queue: { hold: null, items: [] },
} satisfies { thread: ThreadResponse; queue: ChatQueue };

const PAGE_BUTTON = "Page button";
const OPEN_SEARCH = "Open search";
const WAITING_MESSAGE = "Check the notice period";

const clients: InstanceType<typeof QueryClient>[] = [];

const actEnvironment: unknown = Reflect.get(
  globalThis,
  "IS_REACT_ACT_ENVIRONMENT",
);
beforeAll(() => {
  // The server answers on its own schedule, not inside a test's `act()`.
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", false);
});
afterEach(() => {
  testing.cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  __resetChatRequestStateForTests();
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
  useInspectorCommandStore.setState(
    useInspectorCommandStore.getInitialState(),
    true,
  );
  globalThis.fetch = previousFetch;
});
afterAll(async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", actEnvironment);
  await unregisterDomEnvironment();
});

const FrontTab = () => {
  const tab = useInspectorTabsStore(({ activeId, tabs }) =>
    tabs.find(({ id }) => id === activeId),
  );
  return tab?.type === "chat" ? (
    <Suspense fallback={null}>
      <ChatTabPanel
        onClose={() => undefined}
        onLabelContextMenu={() => undefined}
        tab={tab}
      />
    </Suspense>
  ) : null;
};

/** A page's own search dialog, whose action runs once it has closed. */
const SearchDialog = () => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)} type="button">
        {OPEN_SEARCH}
      </button>
      <CommandDialog
        onOpenChange={setOpen}
        onOpenChangeComplete={(isOpen) => {
          if (!isOpen) {
            openTab();
          }
        }}
        open={open}
      >
        <CommandDialogPopup aria-label="Commands">
          <input aria-label="Search" dir="ltr" />
        </CommandDialogPopup>
      </CommandDialog>
    </>
  );
};

const NewChatShortcut = () => {
  useHotkey(useEffectiveHotkey("newChat"), openTab);
  return null;
};

type ServedChat = { thread: ThreadResponse; queue: ChatQueue };

/** The page and its inspector; the conversation loads on `answer`. */
const openPage = async ({ queue, thread }: ServedChat = EMPTY_CHAT) => {
  if (!thread.threadExists) {
    markChatStartedHere(THREAD_ID);
  }
  const answered = Promise.withResolvers<null>();
  // The suggested skills stay under way behind the conversation.
  const skills = Promise.withResolvers<Response>();
  let skillReads = 0;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(new Request(input, init).url);
      if (pathname.endsWith(`/chat/threads/${THREAD_ID}/messages`)) {
        await answered.promise;
        return Response.json(thread);
      }
      if (pathname.endsWith(`/chat/threads/${THREAD_ID}/queue`)) {
        return Response.json(queue);
      }
      if (pathname.endsWith("/v1/skills")) {
        skillReads += 1;
        return await skills.promise;
      }
      if (pathname.endsWith("/organization-settings/ai-availability")) {
        return Response.json(aiAvailableResponse());
      }
      // What the panel reads beside the chat is not what this suite is about.
      return Response.json({ message: "Not served" }, { status: 503 });
    },
    { preconnect: previousFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, "member");
  client.setQueryData(
    workspacesNavigationOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    { workspaces: [], features: { timeBilling: false } },
  );
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user }),
    component: router.Outlet,
  });
  const page = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/chat",
    component: () => (
      <ChatEditorProvider>
        <textarea aria-label="Page field" dir="ltr" />
        <button type="button">{PAGE_BUTTON}</button>
        <SearchDialog />
        <NewChatShortcut />
        <FrontTab />
      </ChatEditorProvider>
    ),
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([protectedRoute.addChildren([page])]),
    history: router.createMemoryHistory({ initialEntries: ["/chat"] }),
    isServer: false,
  });
  await appRouter.load();
  testing.render(
    <AnalyticsContext value={noopAnalytics}>
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={user}>
              <AIAvailabilityProvider>
                <router.RouterProvider router={appRouter} />
              </AIAvailabilityProvider>
              <ToastProvider closeLabel="Close notification" />
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </AnalyticsContext>,
  );
  return {
    answer: () => answered.resolve(null),
    skillReads: () => skillReads,
    button: await testing.screen.findByRole("button", { name: PAGE_BUTTON }),
    field: await testing.screen.findByLabelText("Page field"),
  };
};

/** The tab as a reload, or another window, leaves it: there, nobody asked. */
const restoreTab = () => {
  useInspectorTabsStore.setState({
    activeId: THREAD_ID,
    minimized: false,
    tabs: [
      { type: "chat", id: THREAD_ID, label: "Notes", contextMatterIds: [] },
    ],
  });
};

const openTab = () => {
  useInspectorTabsStore
    .getState()
    .openChat({ id: THREAD_ID, focus: INSPECTOR_FOCUS_INTENT.claim });
};

/** What holds the focus, by name: a failure prints a word, not a document. */
const focused = () => {
  const active = document.activeElement;
  if (active?.matches(".ProseMirror")) {
    return "docked composer";
  }
  return active?.getAttribute("aria-label") ?? active?.textContent;
};

const dockedComposerSettled = async () => {
  await testing.waitFor(() =>
    expect(
      document.querySelector('.ProseMirror[contenteditable="true"]') === null,
    ).toBe(false),
  );
  // A composer that takes the focus does it on a later task than its mount.
  await drainReactScheduler();
};

test("a restored chat that loads leaves the focus where it is", async () => {
  restoreTab();
  const { answer, button } = await openPage();
  button.focus();
  answer();
  await dockedComposerSettled();

  expect(focused()).toBe(PAGE_BUTTON);
});

test("a chat that loads keeps the read of the suggested skills its shell began", async () => {
  restoreTab();
  const { answer, skillReads } = await openPage();
  await testing.waitFor(() => expect(skillReads()).toBe(1));
  answer();
  await dockedComposerSettled();

  expect(skillReads()).toBe(1);
});

test("a restored chat that loads while the person types leaves their caret", async () => {
  restoreTab();
  const { answer, field } = await openPage();
  field.focus();
  answer();
  await dockedComposerSettled();

  expect(focused()).toBe("Page field");
});

test("a chat the person opened takes the caret once", async () => {
  const { answer, button } = await openPage();
  button.focus();
  openTab();
  answer();
  await testing.waitFor(() => expect(focused()).toBe("docked composer"));

  button.focus();
  useInspectorTabsStore.setState(({ tabs }) => ({
    tabs: tabs.map((tab) => ({ ...tab, label: "Renamed" })),
  }));
  await dockedComposerSettled();
  expect(focused()).toBe(PAGE_BUTTON);
});

test("a chat whose only message still waits is renamed without a suggested title", async () => {
  restoreTab();
  const { answer } = await openPage({
    thread: { ...EMPTY_THREAD, threadExists: true },
    queue: {
      hold: {
        reason: CHAT_QUEUE_HOLD_REASON.computerAway,
        queuedMessageId: null,
        refusalCode: null,
        turnId: null,
      },
      items: [
        {
          attachmentCount: 0,
          createdAt: "2026-01-01T00:00:20.000Z",
          id: toSafeId<"chatMessage">("00000000-0000-7000-8000-0000000000c9"),
          position: 1,
          preview: WAITING_MESSAGE,
          refusalCode: null,
          revision: 0,
          runTarget: null,
          senderUserId: user.id,
          sendMode: CHAT_SEND_MODE.rawOverride,
        },
      ],
    },
  });
  answer();
  await testing.screen.findByText(WAITING_MESSAGE);

  useInspectorCommandStore.getState().requestRename(THREAD_ID);

  const suggest = await testing.screen.findByRole("button", {
    name: messages.chat.renameUnavailableEmptyThread,
  });
  expect(suggest.matches(":disabled, [aria-disabled='true']")).toBe(true);
});

test("a chat the person picked on the rail takes the caret", async () => {
  restoreTab();
  const { answer, button } = await openPage();
  answer();
  await dockedComposerSettled();
  button.focus();
  selectInspectorTab(THREAD_ID);

  await testing.waitFor(() => expect(focused()).toBe("docked composer"));
});

/** `Mod` is Control or Command by platform; only the platform's own matches. */
const pressNewChat = (target: HTMLElement) => {
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
    testing.fireEvent.keyDown(target, {
      ...modifier,
      code: "KeyJ",
      key: "J",
      shiftKey: true,
    });
  }
};

/** A press in the field and a character in it, as a browser reports them. */
const typeIn = (field: HTMLElement) => {
  testing.fireEvent.pointerDown(field);
  field.focus();
  field.dispatchEvent(
    new InputEvent("beforeinput", { bubbles: true, data: "a" }),
  );
};

test("the new-chat shortcut pressed in a field takes the caret out of it", async () => {
  const { answer, field } = await openPage();
  answer();
  field.focus();
  pressNewChat(field);

  await testing.waitFor(() => expect(focused()).toBe("docked composer"));
});

test("a chat that loads after the person typed elsewhere leaves their caret", async () => {
  const { answer, button, field } = await openPage();
  field.focus();
  pressNewChat(field);
  typeIn(field);
  answer();
  await dockedComposerSettled();
  expect(focused()).toBe("Page field");

  // The request is spent: leaving the field does not bring it back.
  button.focus();
  await dockedComposerSettled();
  expect(focused()).toBe(PAGE_BUTTON);
});

test("a chat that loads after the person tabbed into a field leaves their caret", async () => {
  const { answer, button, field } = await openPage();
  button.focus();
  openTab();
  testing.fireEvent.keyDown(button, { key: "Tab" });
  field.focus();
  answer();
  await dockedComposerSettled();

  expect(focused()).toBe("Page field");
});

const STARTS_OF_A_CHARACTER = [
  {
    start: "an accent",
    begin: (field: HTMLElement) =>
      testing.fireEvent.keyDown(field, { code: "Equal", key: "Dead" }),
  },
  {
    start: "an accent typed with AltGraph",
    begin: (field: HTMLElement) =>
      testing.fireEvent.keyDown(field, {
        altKey: true,
        code: "Digit2",
        ctrlKey: true,
        key: "Dead",
      }),
  },
  {
    start: "a key an input method takes",
    begin: (field: HTMLElement) =>
      testing.fireEvent.keyDown(field, { code: "KeyN", key: "Process" }),
  },
  {
    start: "a composition",
    begin: (field: HTMLElement) => testing.fireEvent.compositionStart(field),
  },
] as const;

for (const { begin, start } of STARTS_OF_A_CHARACTER) {
  test(`a chat that loads after ${start} was begun in the same field leaves the caret`, async () => {
    const { answer, field } = await openPage();
    field.focus();
    pressNewChat(field);
    begin(field);
    answer();
    await dockedComposerSettled();

    expect(focused()).toBe("Page field");
  });
}

test("a shortcut on an accent key is not writing: the chat takes the caret", async () => {
  const { answer, field } = await openPage();
  field.focus();
  pressNewChat(field);
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
    for (const key of ["Dead", "Process"]) {
      testing.fireEvent.keyDown(field, { ...modifier, code: "Equal", key });
    }
  }
  answer();

  await testing.waitFor(() => expect(focused()).toBe("docked composer"));
});

test("an accent key that opens the chat, held down, still gives it the caret", async () => {
  const { answer, field } = await openPage();
  field.addEventListener("keydown", openTab, { once: true });
  field.focus();
  const accent = { code: "Equal", key: "Dead" };
  testing.fireEvent.keyDown(field, accent);
  testing.fireEvent.keyDown(field, { ...accent, repeat: true });
  answer();

  await testing.waitFor(() => expect(focused()).toBe("docked composer"));
});

test("a dialog that hands the focus back to a field does not keep the caret there", async () => {
  const { answer, field } = await openPage();
  field.focus();
  testing.fireEvent.click(testing.screen.getByText(OPEN_SEARCH));
  const search = await testing.screen.findByLabelText("Search");
  await testing.waitFor(() => expect(focused()).toBe("Search"));
  testing.fireEvent.keyDown(search, { key: "Escape" });
  await testing.waitFor(() =>
    expect(testing.screen.queryByLabelText("Search") === null).toBe(true),
  );
  // The dialog's action ran once it had closed, and asked for the chat.
  expect(useInspectorTabsStore.getState().activeId).toBe(THREAD_ID);
  await testing.waitFor(() => expect(focused()).toBe("Page field"));
  answer();

  await testing.waitFor(() => expect(focused()).toBe("docked composer"));
});
