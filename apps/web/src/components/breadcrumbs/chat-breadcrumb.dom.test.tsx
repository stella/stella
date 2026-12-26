import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { ChatThreadFetched } from "@/features/chat/queries";
import type { WebApiRoutes } from "@/lib/api-contract";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
const previousFetch = globalThis.fetch;

const testing = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { Breadcrumb, BreadcrumbList } = await import("@stll/ui/breadcrumb");
const { chatThreadOptions, chatThreadTitleOptions, nextChatThreadTick } =
  await import("@/features/chat/queries");
const { groupedChatThreadsOptions } =
  await import("@/features/chat/grouped-threads-query");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");
const { ChatBreadcrumb } = await import("./chat-breadcrumb");

type ThreadsPage = WebApiRoutes["chat"]["threads"]["get"]["response"][200];
type ThreadSlice = ThreadsPage["global"][number];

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

const thread = (id: string, title: string, updatedAt: string): ThreadSlice => ({
  access: { type: "owner" as const, sharing: "private" as const },
  context: { fileCount: 0, files: [], matterCount: 0, matters: [] },
  createdAt: updatedAt,
  decision: null,
  id,
  hasSentMessages: true,
  origin: "original",
  pinState: "unpinned",
  readState: "read",
  title,
  updatedAt,
  usedAnonymization: false,
});

const CURRENT = thread(
  "00000000-0000-7000-8000-000000000001",
  "Limitation period for unpaid invoices",
  "2026-10-11T09:00:00.000Z",
);
const OTHER = thread(
  "00000000-0000-7000-8000-000000000002",
  "Termination notice for the lease",
  "2026-10-10T09:00:00.000Z",
);
const IN_MATTER = thread(
  "00000000-0000-7000-8000-000000000003",
  "Draft statement of claim",
  "2026-10-09T09:00:00.000Z",
);
const MATTER = {
  workspaceId: "00000000-0000-7000-8000-0000000000a1",
  workspaceName: "Novak v. Horak",
  workspaceColor: null,
};

const listRequests: URL[] = [];
const unexpected: string[] = [];

/** The member's chats as the history lists them, filtered by `search`. */
const serve = (older: ThreadSlice[] = []) => {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname.endsWith("/chat/threads") && request.method === "GET") {
        listRequests.push(url);
        const search = url.searchParams.get("search")?.toLowerCase() ?? "";
        const matches = (slice: ThreadSlice) =>
          slice.title.toLowerCase().includes(search);
        return Response.json({
          global: [CURRENT, OTHER, ...older].filter(matches),
          nextCursor: null,
          workspaces: [
            { ...MATTER, threads: [IN_MATTER].filter(matches) },
          ].filter(({ threads }) => threads.length > 0),
        } satisfies ThreadsPage);
      }
      if (url.pathname.endsWith("/workspaces/navigation")) {
        return Response.json({ workspaces: [], features: {} });
      }
      unexpected.push(`${request.method} ${url.pathname}`);
      return Response.json({ message: "unexpected" }, { status: 500 });
    },
    { preconnect: previousFetch.preconnect },
  );
};

const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  testing.cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  listRequests.length = 0;
  unexpected.length = 0;
  globalThis.fetch = previousFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const createClient = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  return client;
};

/** The chat crumb in the app trail, on one chat's route. */
const renderCrumb = async (
  client: InstanceType<typeof QueryClient>,
  openThreadId: string,
) => {
  const root = router.createRootRoute({ component: router.Outlet });
  const crumb = () => {
    const threadId = router.useParams({
      strict: false,
      select: (params) => params.threadId,
    });
    return (
      <Breadcrumb aria-label="Breadcrumb">
        <BreadcrumbList>
          <ChatBreadcrumb threadId={threadId ?? ""} />
        </BreadcrumbList>
      </Breadcrumb>
    );
  };
  const routes = [
    "/chat/$threadId",
    "/chat/history",
    "/chat/workspaces/$workspaceId/$threadId",
  ].map((path) =>
    router.createRoute({
      getParentRoute: () => root,
      path,
      component: crumb,
    }),
  );
  const appRouter = router.createRouter({
    routeTree: root.addChildren(routes),
    history: router.createMemoryHistory({
      initialEntries: [`/chat/${openThreadId}`],
    }),
    isServer: false,
  });
  await appRouter.load();
  const tree = (signedIn: typeof user) => (
    <AnalyticsContext value={noopAnalytics}>
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={signedIn}>
              <router.RouterProvider router={appRouter} />
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </AnalyticsContext>
  );
  const ui = testing.render(tree(user));
  const signInAs = async (next: typeof user) => {
    await testing.act(async () => {
      ui.rerender(tree(next));
    });
  };
  return { ui, appRouter, signInAs };
};

/** The crumb of the current chat, which the list holds. */
const openCrumb = async () => {
  const rendered = await renderCrumb(createClient(), CURRENT.id);
  await rendered.ui.findByText(CURRENT.title);
  return rendered;
};

const openSwitcher = async (ui: ReturnType<typeof testing.render>) => {
  const trigger = await ui.findByRole("button", {
    name: messages.chat.switcher.trigger,
  });
  await testing.act(async () => {
    testing.fireEvent.click(trigger);
  });
  await testing.waitFor(() =>
    expect(ui.queryAllByRole("option").length > 0).toBe(true),
  );
};

/** The switcher's rows by their text, in order. */
const optionTexts = (ui: ReturnType<typeof testing.render>) =>
  ui.queryAllByRole("option").map((option) => option.textContent);

test("the chat title is the trail's current page, in the foreground colour every last crumb has", async () => {
  serve();
  const { ui } = await openCrumb();

  const page = ui.getByText(CURRENT.title).closest("[aria-current='page']");
  if (!(page instanceof HTMLElement)) {
    throw new TypeError(
      "Expected the chat title inside the current page crumb",
    );
  }
  expect(page.dataset["slot"]).toBe("breadcrumb-page");
  expect(page.className.split(" ").includes("text-foreground")).toBe(true);
  expect(unexpected).toEqual([]);
});

test("the switcher lists the member's recent chats, the current one marked, then All chats", async () => {
  serve();
  const { ui } = await openCrumb();
  await openSwitcher(ui);

  const options = ui.getAllByRole("option");
  const namedOptions = [
    ui.getByRole("option", { name: CURRENT.title }),
    ui.getByRole("option", { name: OTHER.title }),
    ui.getByRole("option", {
      name: (name) =>
        name.startsWith(IN_MATTER.title) &&
        name.slice(IN_MATTER.title.length).trim() === MATTER.workspaceName,
    }),
    ui.getByRole("option", { name: messages.chat.switcher.allChats }),
  ];
  expect(options).toHaveLength(namedOptions.length);
  expect(namedOptions.map((option) => options.indexOf(option))).toEqual([
    0, 1, 2, 3,
  ]);
  const current = ui
    .getAllByRole("option")
    .find((option) => option.getAttribute("aria-current") === "page");
  expect(current?.textContent).toBe(CURRENT.title);
  // The same scope as the history: every chat of the member, unfiltered.
  expect(listRequests.at(-1)?.searchParams.get("pinState")).toBeNull();
  expect(unexpected).toEqual([]);
});

test("the switcher keeps to the most recent chats, so All chats stays in view", async () => {
  serve(
    Array.from({ length: 10 }, (_, index) =>
      thread(
        `00000000-0000-7000-8000-0000000001${String(index).padStart(2, "0")}`,
        `Older chat ${String(index + 1)}`,
        `2026-09-${String(20 - index).padStart(2, "0")}T09:00:00.000Z`,
      ),
    ),
  );
  const { ui } = await openCrumb();
  await openSwitcher(ui);

  const texts = optionTexts(ui);
  expect(texts).toHaveLength(9);
  expect(texts.slice(0, 2)).toEqual([CURRENT.title, OTHER.title]);
  expect(texts.at(-1)).toBe(messages.chat.switcher.allChats);
});

test("typing in the switcher searches the chats, and choosing one opens it", async () => {
  serve();
  const { ui, appRouter } = await openCrumb();
  await openSwitcher(ui);

  await testing.act(async () => {
    testing.fireEvent.change(
      ui.getByPlaceholderText(messages.chat.switcher.searchPlaceholder),
      {
        target: { value: "lease" },
      },
    );
  });
  await testing.waitFor(() =>
    expect(optionTexts(ui)).toEqual([
      OTHER.title,
      messages.chat.switcher.allChats,
    ]),
  );
  expect(listRequests.at(-1)?.searchParams.get("search")).toBe("lease");

  const other = ui
    .getAllByRole("option")
    .find((option) => option.textContent === OTHER.title);
  if (other === undefined) {
    throw new Error("Expected the searched chat in the switcher");
  }
  await testing.act(async () => {
    testing.fireEvent.click(other);
  });
  await testing.waitFor(() =>
    expect(appRouter.state.location.pathname).toBe(`/chat/${OTHER.id}`),
  );
  expect(unexpected).toEqual([]);
});

test("the keyboard walks the switcher and Enter opens the chat in its matter", async () => {
  serve();
  const { ui, appRouter } = await openCrumb();
  await openSwitcher(ui);

  const input = ui.getByPlaceholderText(
    messages.chat.switcher.searchPlaceholder,
  );
  for (const _ of [CURRENT, OTHER, IN_MATTER].slice(1)) {
    await testing.act(async () => {
      testing.fireEvent.keyDown(input, { key: "ArrowDown" });
    });
  }
  await testing.act(async () => {
    testing.fireEvent.keyDown(input, { key: "Enter" });
  });
  await testing.waitFor(() =>
    expect(appRouter.state.location.pathname).toBe(
      `/chat/workspaces/${MATTER.workspaceId}/${IN_MATTER.id}`,
    ),
  );
});

test("All chats opens the full chat history", async () => {
  serve();
  const { ui, appRouter } = await openCrumb();
  await openSwitcher(ui);

  const all = ui
    .getAllByRole("option")
    .find((option) => option.textContent === messages.chat.switcher.allChats);
  if (all === undefined) {
    throw new Error("Expected All chats in the switcher");
  }
  await testing.act(async () => {
    testing.fireEvent.click(all);
  });
  await testing.waitFor(() =>
    expect(appRouter.state.location.pathname).toBe("/chat/history"),
  );
});

/** Chats the list does not hold: their crumb reads the thread, then its title. */
const UNLISTED_ID = "00000000-0000-7000-8000-000000000004";
const UNLISTED_TITLE = "Notice period in the supply agreement";
const OTHER_UNLISTED_ID = "00000000-0000-7000-8000-000000000005";
const DRAFT_TITLE = "Supply agreement, notice";

const threadRead = (threadExists: boolean): ChatThreadFetched => ({
  activeTurnId: null,
  attachedFiles: { fileCount: 0, files: [] },
  forkProvenance: { type: "none" },
  // A stored chat holds the message that began it.
  messages: threadExists
    ? [
        {
          id: "00000000-0000-7000-8000-0000000000c1",
          role: "user",
          parts: [{ type: "text", content: "When does the lease end?" }],
        },
      ]
    : [],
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

const seedThread = (
  client: InstanceType<typeof QueryClient>,
  threadId: string,
  threadExists: boolean,
) => {
  client.setQueryData(
    chatThreadOptions({
      activeOrganizationId: user.activeOrganizationId,
      context: { allowMissingThread: true },
      key: { scope: "global", threadId: toChatThreadId(threadId) },
    }).queryKey,
    threadRead(threadExists),
  );
};

const seedList = (
  client: InstanceType<typeof QueryClient>,
  global: ThreadSlice[],
) => {
  client.setQueryData(
    groupedChatThreadsOptions({
      activeOrganizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    { pages: [{ global, nextCursor: null, workspaces: [] }], pageParams: [] },
  );
};

/** Holds every request until the test answers it, by the path's last part. */
const holdRequests = () => {
  const held: { path: string; answer: (response: Response) => void }[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      held.push({
        path: new URL(new Request(input, init).url).pathname,
        answer: resolve,
      });
      return await promise;
    },
    { preconnect: previousFetch.preconnect },
  );
  const asked = (pathEnd: string) =>
    held.some(({ path }) => path.endsWith(pathEnd));
  const answer = async (pathEnd: string, response: Response) => {
    await testing.waitFor(() => expect(asked(pathEnd)).toBe(true));
    const index = held.findIndex(({ path }) => path.endsWith(pathEnd));
    const [request] = held.splice(index, 1);
    await testing.act(async () => {
      request?.answer(response);
    });
  };
  return { answer, asked };
};

const failure = (status = 500) =>
  Response.json({ message: "Unavailable" }, { status });

const unlistedTitleKey = chatThreadTitleOptions({
  activeOrganizationId: user.activeOrganizationId,
  key: { threadId: UNLISTED_ID },
  persistedThread: undefined,
}).queryKey;

type CrumbUi = ReturnType<typeof testing.render>;

/** Opens the rename editor and types a draft the user has not committed. */
const typeDraft = async (ui: CrumbUi, shownTitle: string) => {
  await testing.act(async () => {
    testing.fireEvent.click(ui.getByRole("button", { name: shownTitle }));
  });
  const input = ui.getByRole("textbox");
  await testing.act(async () => {
    testing.fireEvent.change(input, { target: { value: DRAFT_TITLE } });
  });
  return {
    expectKept: () => {
      expect(ui.getByRole("textbox")).toBe(input);
      expect(ui.getByDisplayValue(DRAFT_TITLE)).toBe(input);
    },
    /** One trail item holds both: a phone shows only the last one. */
    expectBeside: (feedback: HTMLElement) => {
      const items = ui.getAllByRole("listitem");
      expect(items).toHaveLength(1);
      expect(items.at(-1)?.contains(feedback)).toBe(true);
      expect(items.at(-1)?.contains(input)).toBe(true);
    },
    cancel: async () => {
      await testing.act(async () => {
        testing.fireEvent.keyDown(input, { key: "Escape" });
      });
    },
  };
};

for (const hasSentMessages of [true, false]) {
  test(`a listed chat is renamed, and a title suggested only once a message was sent (sent: ${String(hasSentMessages)})`, async () => {
    const client = createClient();
    seedList(client, [{ ...CURRENT, hasSentMessages }]);
    const { ui } = await renderCrumb(client, CURRENT.id);
    await testing.act(async () => {
      testing.fireEvent.click(ui.getByRole("button", { name: CURRENT.title }));
    });
    expect(ui.getByRole("textbox")).toBeDefined();
    expect(
      ui.queryByRole("button", { name: messages.chat.suggestTitle }) !== null,
    ).toBe(hasSentMessages);
    expect(
      ui.queryByRole("button", {
        name: messages.chat.renameUnavailableEmptyThread,
      }) !== null,
    ).toBe(!hasSentMessages);
  });
}

test("a new chat's rename draft stays open while its first title loads and after it arrives", async () => {
  const { answer } = holdRequests();
  const client = createClient();
  seedList(client, []);
  seedThread(client, UNLISTED_ID, false);
  const { ui } = await renderCrumb(client, UNLISTED_ID);
  await ui.findByRole("button", { name: messages.chat.newChat });
  const draft = await typeDraft(ui, messages.chat.newChat);

  await testing.act(async () => {
    seedThread(client, UNLISTED_ID, true);
  });
  draft.expectBeside(await ui.findByRole("status"));
  draft.expectKept();

  await answer("/title", Response.json({ title: UNLISTED_TITLE }));
  await testing.waitFor(() =>
    expect(ui.queryByRole("status") === null).toBe(true),
  );
  draft.expectKept();

  await draft.cancel();
  expect(ui.getByRole("button", { name: UNLISTED_TITLE })).toBeDefined();
});

test("a new chat's rename draft stays open beside a failed title read and its retry", async () => {
  const { answer } = holdRequests();
  const client = createClient();
  seedList(client, []);
  seedThread(client, UNLISTED_ID, false);
  const { ui } = await renderCrumb(client, UNLISTED_ID);
  await ui.findByRole("button", { name: messages.chat.newChat });
  const draft = await typeDraft(ui, messages.chat.newChat);

  await testing.act(async () => {
    seedThread(client, UNLISTED_ID, true);
  });
  await answer("/title", failure());
  draft.expectBeside(await ui.findByRole("alert"));
  draft.expectKept();
  // The thread's own facts stay current: it has messages to suggest from.
  expect(
    ui.getByRole("button", { name: messages.chat.suggestTitle }),
  ).toBeDefined();

  const retry = ui.getByRole("button", { name: messages.common.retry });
  // The press leaves the focus in the editor, which commits on blur.
  expect(testing.fireEvent.mouseDown(retry)).toBe(false);
  await testing.act(async () => {
    testing.fireEvent.click(retry);
  });
  await answer("/title", Response.json({ title: UNLISTED_TITLE }));
  await testing.waitFor(() =>
    expect(ui.queryByRole("alert") === null).toBe(true),
  );
  draft.expectKept();
});

test("a rename draft stays open when its chat leaves the loaded list and every later read waits or fails", async () => {
  const { answer } = holdRequests();
  const client = createClient();
  seedList(client, [CURRENT]);
  const { ui } = await renderCrumb(client, CURRENT.id);
  await ui.findByRole("button", { name: CURRENT.title });
  const draft = await typeDraft(ui, CURRENT.title);

  await testing.act(async () => {
    seedList(client, [OTHER]);
  });
  await ui.findByRole("status");
  draft.expectKept();

  await answer("/messages", failure());
  await ui.findByRole("alert");
  draft.expectKept();

  // The title the list last gave still names the chat.
  await draft.cancel();
  expect(ui.getByRole("button", { name: CURRENT.title })).toBeDefined();
});

test("a rename draft stays open when the chat list itself is read from nothing again", async () => {
  const { answer } = holdRequests();
  const client = createClient();
  seedList(client, [CURRENT]);
  const { ui } = await renderCrumb(client, CURRENT.id);
  await ui.findByRole("button", { name: CURRENT.title });
  const draft = await typeDraft(ui, CURRENT.title);

  const { queryKey } = groupedChatThreadsOptions({
    activeOrganizationId: user.activeOrganizationId,
    userId: user.id,
  });
  const reset = client.resetQueries({ queryKey });
  await ui.findByRole("status");
  draft.expectKept();

  await answer("/threads", failure());
  await reset;
  await ui.findByRole("alert");
  draft.expectKept();
});

test("an older chat shows its loading state, never the new chat title, until its title arrives", async () => {
  const { answer } = holdRequests();
  const client = createClient();
  seedList(client, []);
  seedThread(client, UNLISTED_ID, true);
  const { ui } = await renderCrumb(client, UNLISTED_ID);

  await ui.findByRole("status");
  expect(ui.queryByText(messages.chat.newChat)).toBeNull();
  expect(ui.queryByRole("button")).toBeNull();

  await answer("/title", Response.json({ title: UNLISTED_TITLE }));
  expect(await ui.findByRole("button", { name: UNLISTED_TITLE })).toBeDefined();
  expect(ui.queryByRole("status")).toBeNull();
});

test("another chat starts from its own loading state, not from the title before it", async () => {
  holdRequests();
  const client = createClient();
  seedList(client, [CURRENT]);
  seedThread(client, OTHER_UNLISTED_ID, true);
  const { ui, appRouter } = await renderCrumb(client, CURRENT.id);
  await ui.findByRole("button", { name: CURRENT.title });

  await testing.act(async () => {
    await appRouter.navigate({
      to: "/chat/$threadId",
      params: { threadId: OTHER_UNLISTED_ID },
    });
  });
  await ui.findByRole("status");
  expect(ui.queryByText(CURRENT.title)).toBeNull();
  expect(ui.queryByText(messages.chat.newChat)).toBeNull();

  // Back on the first chat, now out of the list: its own read waits again.
  await testing.act(async () => {
    seedList(client, [OTHER]);
    await appRouter.navigate({
      to: "/chat/$threadId",
      params: { threadId: CURRENT.id },
    });
  });
  expect(ui.getByRole("status")).toBeDefined();
  expect(ui.queryByText(CURRENT.title)).toBeNull();
});

const otherAccounts = [
  {
    name: "organization",
    account: {
      ...user,
      activeOrganizationId: "00000000-0000-7000-8000-00000000eeee",
    },
  },
  {
    name: "member",
    account: { ...user, id: "00000000-0000-7000-8000-00000000eeef" },
  },
];

for (const { account, name } of otherAccounts) {
  test(`another ${name} on the same chat starts from its own loading state`, async () => {
    holdRequests();
    const client = createClient();
    seedList(client, [CURRENT]);
    const { signInAs, ui } = await renderCrumb(client, CURRENT.id);
    await ui.findByRole("button", { name: CURRENT.title });
    await typeDraft(ui, CURRENT.title);

    await signInAs(account);
    expect(ui.getByRole("status")).toBeDefined();
    expect(ui.queryByRole("textbox")).toBeNull();
    expect(ui.queryByText(CURRENT.title)).toBeNull();
  });
}

for (const status of [403, 404]) {
  test(`a first title read answered ${String(status)} clears the crumb of a chat already shown`, async () => {
    const { answer } = holdRequests();
    const client = createClient();
    seedList(client, []);
    seedThread(client, UNLISTED_ID, false);
    const { ui } = await renderCrumb(client, UNLISTED_ID);
    await ui.findByRole("button", { name: messages.chat.newChat });

    await testing.act(async () => {
      seedThread(client, UNLISTED_ID, true);
    });
    await ui.findByRole("status");
    await answer("/title", failure(status));
    await testing.waitFor(() =>
      expect(ui.queryAllByRole("listitem").length).toBe(0),
    );
  });

  test(`a title refresh answered ${String(status)} clears the crumb and leaves no title to show again`, async () => {
    const { answer } = holdRequests();
    const client = createClient();
    seedList(client, []);
    seedThread(client, UNLISTED_ID, true);
    client.setQueryData(unlistedTitleKey, UNLISTED_TITLE);
    const { ui } = await renderCrumb(client, UNLISTED_ID);
    await ui.findByRole("button", { name: UNLISTED_TITLE });

    const refresh = client.refetchQueries({ queryKey: unlistedTitleKey });
    await answer("/title", failure(status));
    await refresh;
    await testing.waitFor(() =>
      expect(ui.queryAllByRole("listitem").length).toBe(0),
    );

    const reset = client.resetQueries({ queryKey: unlistedTitleKey });
    await ui.findByRole("status");
    expect(ui.queryByText(UNLISTED_TITLE)).toBeNull();
    await answer("/title", Response.json({ title: UNLISTED_TITLE }));
    await reset;
    expect(
      await ui.findByRole("button", { name: UNLISTED_TITLE }),
    ).toBeDefined();
  });
}

test("a thread read answered 403 clears the crumb of a chat that left the list", async () => {
  const { answer } = holdRequests();
  const client = createClient();
  seedList(client, [CURRENT]);
  const { ui } = await renderCrumb(client, CURRENT.id);
  await ui.findByRole("button", { name: CURRENT.title });

  await testing.act(async () => {
    seedList(client, [OTHER]);
  });
  await ui.findByRole("status");
  await answer("/messages", failure(403));
  await testing.waitFor(() =>
    expect(ui.queryAllByRole("listitem").length).toBe(0),
  );
});

test("a saved chat asks for its title only once the list answers without it", async () => {
  const { answer, asked } = holdRequests();
  const client = createClient();
  seedThread(client, UNLISTED_ID, true);
  const { ui } = await renderCrumb(client, UNLISTED_ID);
  await testing.waitFor(() => expect(asked("/threads")).toBe(true));
  expect(asked("/title")).toBe(false);

  await answer(
    "/threads",
    Response.json({
      global: [OTHER],
      nextCursor: null,
      workspaces: [],
    } satisfies ThreadsPage),
  );
  await answer("/title", Response.json({ title: UNLISTED_TITLE }));
  expect(await ui.findByRole("button", { name: UNLISTED_TITLE })).toBeDefined();
});
