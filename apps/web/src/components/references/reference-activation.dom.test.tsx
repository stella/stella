import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const {
  createMatterViewTestRouter,
  EXPECTED_OTHER_TREE_REVEAL,
  seedTestMatterTrees,
  TEST_FOLDER_ID,
  TEST_MATTER_ID,
  TEST_OTHER_TREE_DOCUMENT_PATH,
} = await import("@/lib/workspaces/matter-view-test-router");
// Activation reads the entity it names; the fixture folder is the only one.
// Each test gets its own fetch spy, restored after it.
const mockReferenceFetch = (readViews?: () => Promise<Response>) => {
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(new Request(input, init).url);
        if (pathname.endsWith(`/${TEST_FOLDER_ID}`)) {
          return Response.json({
            kind: "folder",
            name: "Pleadings",
            fields: [],
          });
        }
        if (readViews && pathname.endsWith(`/views/${TEST_MATTER_ID}`)) {
          return await readViews();
        }
        throw new TypeError(`Unexpected reference request: ${pathname}`);
      },
      { preconnect: () => undefined },
    ),
  );
};
beforeEach(() => mockReferenceFetch());
const { isDisabledControl } = await import("@/__fixtures__/disabled-control");
const { Button } = await import("@stll/ui/button");
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { entityOptions } = await import("@/lib/workspaces/queries/entities");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { RouterProvider } = await import("@tanstack/react-router");
const {
  ReferenceChip,
  MarkdownReferenceChip,
  ReferenceRenderScope,
  contactReferenceId,
  useReferenceActivation,
} = await import("@/components/references/reference-chip");

afterEach(() => {
  cleanup();
  // After unmounting, so a request a component makes on its way out still
  // reaches the spy.
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** A control that lists references in its own shell and opens them as a
 * chip does. */
const folderReference = {
  type: "entity",
  entityId: TEST_FOLDER_ID,
  entityKind: "folder",
  label: "Pleadings",
  matterId: TEST_MATTER_ID,
  mimeType: null,
} as const;

const FolderReference = () => {
  const activate = useReferenceActivation(folderReference);
  return (
    <button onClick={activate} type="button">
      {folderReference.label}
    </button>
  );
};

test("an activated folder reference reveals the folder in the tree on screen, not the first tree", async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  seedTestMatterTrees(queryClient);
  const router = await createMatterViewTestRouter(
    TEST_OTHER_TREE_DOCUMENT_PATH,
    FolderReference,
  );
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  fireEvent.click(await screen.findByRole("button", { name: "Pleadings" }));

  await waitFor(() =>
    expect({
      pathname: router.state.location.pathname,
      search: router.state.location.search,
    }).toEqual(EXPECTED_OTHER_TREE_REVEAL),
  );
});

const renderFolderChip = async (readViews?: () => Promise<Response>) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (readViews) {
    mockReferenceFetch(readViews);
  } else {
    seedTestMatterTrees(queryClient);
  }
  const router = await createMatterViewTestRouter(
    TEST_OTHER_TREE_DOCUMENT_PATH,
    () => <ReferenceChip interactive reference={folderReference} />,
  );
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <RouterProvider router={router} />
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { router, queryClient };
};

test("a folder exposes only the final address when the tree loads late", async () => {
  const views = Promise.withResolvers<Response>();
  const fetchViews = mock(async () => await views.promise);
  const { queryClient } = await renderFolderChip(fetchViews);
  await waitFor(() => expect(fetchViews).toHaveBeenCalled());
  expect(screen.queryAllByRole("link")).toHaveLength(0);
  const trees = new QueryClient();
  seedTestMatterTrees(trees);
  const { viewsOptions } = await import("@/lib/workspaces/queries/views");
  const key = viewsOptions(TEST_MATTER_ID).queryKey;
  views.resolve(Response.json(trees.getQueryData(key)));
  const link = await screen.findByRole("link", { name: "Pleadings" });
  expect(link.getAttribute("href")).toBe(
    `${EXPECTED_OTHER_TREE_REVEAL.pathname}?reveal=${TEST_FOLDER_ID}`,
  );
  expect(queryClient.getQueryState(key)?.status).toBe("success");
});

test("a folder stops offering a stale tree during refresh and falls back on failure", async () => {
  const { queryClient } = await renderFolderChip();
  const original = await screen.findByRole("link", { name: "Pleadings" });
  original.focus();
  const { viewsOptions } = await import("@/lib/workspaces/queries/views");
  const views = Promise.withResolvers<Response>();
  mockReferenceFetch(async () => await views.promise);
  const refresh = queryClient.refetchQueries({
    queryKey: viewsOptions(TEST_MATTER_ID).queryKey,
  });
  await waitFor(() => expect(screen.queryAllByRole("link").length).toBe(0));
  expect(document.activeElement).toBe(original);
  expect(original.hasAttribute("href")).toBe(false);
  views.resolve(
    Response.json(
      { code: "unavailable", message: "Unavailable" },
      { status: 503 },
    ),
  );
  await refresh;
  const link = await screen.findByRole("link", { name: "Pleadings" });
  expect(link).toBe(original);
  expect(document.activeElement).toBe(link);
  expect(link.getAttribute("href")).toContain(`?folder=${TEST_FOLDER_ID}`);
});

test.each(["keyboard", "pointer"])(
  "a folder link opens its menu by %s",
  async (input) => {
    await renderFolderChip();
    const link = await screen.findByRole("link", { name: "Pleadings" });
    link.focus();
    if (input === "keyboard") {
      fireEvent.keyDown(link, { key: "F10", shiftKey: true });
    } else {
      fireEvent.contextMenu(link, { button: 2 });
    }
    await screen.findByRole("menu");
    expect(
      screen.getAllByRole("menuitem").map((item) => item.textContent.trim()),
    ).toEqual([messages.common.openInNewTab, messages.common.copyLink]);
  },
);

test("a folder that is no longer accessible has no link or menu", async () => {
  const { queryClient } = await renderFolderChip();
  await screen.findByRole("link", { name: "Pleadings" });
  spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json(
      { code: "not_found", message: "Unavailable" },
      { status: 404 },
    ),
  );
  await queryClient.refetchQueries({
    type: "active",
    queryKey: entityOptions(TEST_MATTER_ID, TEST_FOLDER_ID).queryKey,
  });
  await waitFor(() => expect(screen.queryAllByRole("link").length).toBe(0));
  fireEvent.contextMenu(screen.getByText("Pleadings"), { button: 2 });
  expect(screen.queryByRole("menu") === null).toBe(true);
});

test("a folder chip has the open tree's address and only handles ordinary clicks", async () => {
  const { router } = await renderFolderChip();
  const link = await screen.findByRole("link", { name: "Pleadings" });
  expect(link.getAttribute("href")).toBe(
    `${EXPECTED_OTHER_TREE_REVEAL.pathname}?reveal=${TEST_FOLDER_ID}`,
  );
  expect(fireEvent.click(link, { metaKey: true })).toBe(true);
  expect(router.state.location.href).toBe(TEST_OTHER_TREE_DOCUMENT_PATH);
  fireEvent.click(link);
  await waitFor(() =>
    expect(router.state.location.search).toEqual(
      EXPECTED_OTHER_TREE_REVEAL.search,
    ),
  );
});

test("only exact contact addresses on this site become contact chips", () => {
  const origin = "https://example.com";
  const path = `/contacts/${TEST_FOLDER_ID}`;
  expect(contactReferenceId(path, origin)).toBe(TEST_FOLDER_ID);
  expect(contactReferenceId(origin + path, origin)).toBe(TEST_FOLDER_ID);
  for (const href of [
    `https://other.example.com${path}`,
    "/contacts/not-an-id",
    `${path}/files`,
    `${path}?other`,
    `${path}#other`,
    `/members/${TEST_FOLDER_ID}`,
  ]) {
    expect(contactReferenceId(href, origin)).toBeNull();
  }
});

const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const user = {
  activeOrganizationId: TEST_MATTER_ID,
  email: "member@example.test",
  id: TEST_FOLDER_ID,
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
test("skill links share the Tools catalogue and leave removed skills as text", async () => {
  const requests: string[] = [];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(new Request(input, init).url);
        requests.push(pathname);
        if (pathname === "/v1/catalogue") {
          return Response.json({
            entries: [
              { kind: "skill", slug: "draft", installState: "installed" },
              { kind: "mcp", slug: "removed", installState: "installed" },
            ],
          });
        }
        throw new TypeError("Unexpected skill request");
      },
      { preconnect: () => undefined },
    ),
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = await createMatterViewTestRouter(
    TEST_OTHER_TREE_DOCUMENT_PATH,
    () => (
      <>
        <ReferenceChip
          interactive
          reference={{ type: "skill", slug: "draft", label: "Draft" }}
        />
        <ReferenceChip
          interactive
          reference={{ type: "skill", slug: "removed", label: "Removed" }}
        />
      </>
    ),
  );
  render(
    <QueryClientProvider client={queryClient}>
      <AuthenticatedUserProvider user={user}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <RouterProvider router={router} />
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  const link = await screen.findByRole("link", { name: "Draft" });
  expect(link.getAttribute("href")).toContain(
    "/knowledge/tools?kind=skill&slug=draft",
  );
  expect(screen.getByText("Removed").closest("a")).toBeNull();
  expect(requests).toEqual(["/v1/catalogue"]);
});

const renderMatterLinks = async (
  role: "owner" | "external" = "owner",
  seedArchive = true,
  stream = false,
) => {
  const { toSafeId } = await import("@/lib/safe-id");
  const { roleOptions } = await import("@/lib/auth-queries");
  const { workspacesNavigationOptions, workspacesWithArchivedOptions } =
    await import("@/lib/workspaces/queries");
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(roleOptions.queryKey, role);
  const matters = [
    { id: TEST_MATTER_ID, name: "Lease" },
    { id: TEST_FOLDER_ID, name: "Appeal" },
    { id: "019a0000-0000-7000-8000-000000000607", name: "Closed case" },
    { id: "019a0000-0000-7000-8000-000000000608", name: "Unavailable" },
  ];
  const caller = {
    organizationId: user.activeOrganizationId,
    userId: user.id,
  };
  const workspaces = matters.map(({ id, name }) => ({
    id: toSafeId<"workspace">(id),
    name,
    client: null,
    clientId: null,
    color: null,
    defaultViewId: null,
    reference: id.slice(-4),
    status:
      name === "Closed case" ? ("archived" as const) : ("active" as const),
    lastActivityAt: new Date("2026-01-01T12:00:00Z"),
  }));
  const all = workspaces.slice(0, 3);
  if (seedArchive) {
    queryClient.setQueryData(workspacesWithArchivedOptions(caller).queryKey, {
      workspaces: all,
    });
  }
  queryClient.setQueryData(workspacesNavigationOptions(caller).queryKey, {
    workspaces: workspaces.slice(0, 2),
    features: { timeBilling: false },
  });
  const { useState } = await import("react");
  const { ReferenceLinkMenu } = await import("./reference-link-menu");
  const Names = () => {
    const [replaced, setReplaced] = useState(false);
    if (stream) {
      return (
        <ReferenceRenderScope workspaceId={TEST_MATTER_ID}>
          {Array.from({ length: 50 }, (_, index) => (
            <MarkdownReferenceChip
              key={`mention-${index}`}
              interactive
              href={`#stella-workspace-ref=${TEST_MATTER_ID}`}
            >{`Lease ${index}`}</MarkdownReferenceChip>
          ))}
          {replaced && <span>{messages.common.done}</span>}
          <Button onClick={() => setReplaced(true)}>
            {messages.common.edit}
          </Button>
        </ReferenceRenderScope>
      );
    }
    return (
      <ReferenceRenderScope workspaceId={TEST_MATTER_ID}>
        <Button onClick={() => setReplaced(true)}>
          {messages.common.edit}
        </Button>
        <ReferenceLinkMenu href={TEST_OTHER_TREE_DOCUMENT_PATH}>
          <Button>{messages.common.open}</Button>
        </ReferenceLinkMenu>
        {matters.map(({ id, name }) => {
          const replace = replaced && name === "Closed case";
          return (
            <ReferenceChip
              key={id}
              interactive
              reference={{
                type: "matter",
                matterId: replace ? TEST_FOLDER_ID : id,
                label: replace ? "Replacement" : name,
              }}
            />
          );
        })}
      </ReferenceRenderScope>
    );
  };
  const router = await createMatterViewTestRouter(
    TEST_OTHER_TREE_DOCUMENT_PATH,
    Names,
  );
  render(
    <QueryClientProvider client={queryClient}>
      <AuthenticatedUserProvider user={user}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <RouterProvider router={router} />
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  return {
    link: await screen.findByRole("link", {
      name: stream ? "Lease 0" : "Lease",
    }),
    router,
    invalidateArchive: async () =>
      await queryClient.invalidateQueries({
        queryKey: workspacesWithArchivedOptions(caller).queryKey,
        refetchType: "none",
      }),
    archivePage: (both = false) => {
      const rows = both
        ? workspaces.map((item) => ({ ...item, status: "archived" }))
        : all;
      return Response.json({ items: rows, workspaces: rows });
    },
    unarchive: () =>
      queryClient.setQueryData(workspacesNavigationOptions(caller).queryKey, {
        workspaces: workspaces.map((item) => ({
          ...item,
          status: "active" as const,
        })),
        features: { timeBilling: false },
      }),
  };
};

test.each(["right click", "menu key", "touch contextmenu"])(
  "the first %s opens the matter menu and Escape returns focus",
  async (input) => {
    const { link } = await renderMatterLinks();
    link.focus();
    const bounds = spyOn(link, "getBoundingClientRect").mockReturnValue(
      new DOMRect(45, 50, 80, 20),
    );
    if (input === "menu key") {
      fireEvent.keyDown(link, { key: "ContextMenu" });
    } else {
      fireEvent(
        link,
        new PointerEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          pointerType: input === "right click" ? "mouse" : "touch",
          button: 2,
          clientX: 60,
          clientY: 55,
        }),
      );
    }
    const menu = await screen.findByRole("menu");
    expect(menu.textContent).toContain("Lease");
    if (input === "menu key") {
      await waitFor(() => expect(bounds).toHaveBeenCalled());
    }
    const action = screen.getByRole("menuitem", {
      name: messages.common.copyLink,
    });
    action.focus();
    expect(document.activeElement === action).toBe(true);
    fireEvent.keyDown(action, {
      key: "Escape",
    });
    await waitFor(() => expect(screen.queryAllByRole("menu").length).toBe(0));
    await waitFor(() => expect(document.activeElement === link).toBe(true));
  },
);

const watchArchive = () => {
  const page = Promise.withResolvers<Response>();
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => await page.promise, {
      preconnect: () => undefined,
    }),
  );
  return { page, fetch };
};

test("appending answer text renders none of the 50 finished matter names again", async () => {
  const pills = await import("@/components/inline-pill");
  const renders = spyOn(pills, "InlinePill");
  await renderMatterLinks("owner", true, true);
  expect(screen.getAllByRole("link")).toHaveLength(50);
  expect(renders.mock.calls.length).toBeGreaterThanOrEqual(50);
  renders.mockClear();
  fireEvent.click(screen.getByRole("button", { name: messages.common.edit }));
  await screen.findByText(messages.common.done);
  expect(renders).not.toHaveBeenCalled();
});

test("a name the reader cannot open stays plain with only its original text", async () => {
  const { page } = watchArchive();
  const { archivePage } = await renderMatterLinks("owner", false);
  const name = screen.getByRole("button", { name: "Unavailable" });
  name.focus();
  page.resolve(archivePage());
  await waitFor(() =>
    expect(name.closest("[aria-busy]")?.getAttribute("aria-busy")).toBe(
      "false",
    ),
  );
  expect(document.activeElement).toBe(name);
  name.blur();
  await waitFor(() => expect(name.isConnected).toBe(false));
  const label = screen.getByText("Unavailable");
  expect(
    label.closest(
      "a,button,[title],[aria-label],[href],[data-reference-type]",
    ) === null,
  ).toBe(true);
  expect(label.parentElement?.innerHTML).toBe("<bdi>Unavailable</bdi>");
  fireEvent.contextMenu(label);
  expect(screen.queryAllByRole("menu")).toHaveLength(0);
});

test("missing names share one lookup on focus and hover, keeping the focused button", async () => {
  const { page, fetch } = watchArchive();
  const { archivePage } = await renderMatterLinks("owner", false);
  expect(fetch).not.toHaveBeenCalled();
  const name = screen.getByRole("button", { name: "Closed case" });
  name.focus();
  await waitFor(() =>
    expect(name.closest("[aria-busy]")?.getAttribute("aria-busy")).toBe("true"),
  );
  fireEvent.pointerOver(screen.getByText("Unavailable"));
  expect(name.hasAttribute("href")).toBe(false);
  page.resolve(archivePage());
  await waitFor(() =>
    expect(name.closest("[aria-busy]")?.getAttribute("aria-busy")).toBe(
      "false",
    ),
  );
  expect(document.activeElement).toBe(name);
  expect(screen.getByRole("button", { name: "Closed case" })).toBe(name);
  name.blur();
  expect(screen.getByRole("button", { name: "Closed case" })).toBe(name);
  fireEvent.pointerOut(screen.getByText("Unavailable"));
  fireEvent.pointerOver(screen.getByText("Unavailable"));
  expect(screen.queryByRole("link", { name: "Unavailable" })).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});

test.each(["tap", "keyboard"])(
  "one %s activation opens the archived matter once",
  async (input) => {
    const { page, fetch } = watchArchive();
    const { router, archivePage } = await renderMatterLinks("owner", false);
    const name = screen.getByRole("button", { name: "Closed case" });
    const navigate = spyOn(router, "navigate");
    if (input === "tap") {
      fireEvent.pointerOver(name, { pointerType: "touch" });
      fireEvent.click(name);
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      page.resolve(archivePage());
    } else {
      name.focus();
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      page.resolve(archivePage());
      await waitFor(() =>
        expect(name.closest("[aria-busy]")?.getAttribute("aria-busy")).toBe(
          "false",
        ),
      );
      expect(document.activeElement).toBe(name);
      expect(name.tagName).toBe("BUTTON");
      // Native buttons dispatch a click for Enter.
      name.click();
    }
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/workspaces/019a0000-0000-7000-8000-000000000607",
      ),
    );
    expect(navigate).toHaveBeenCalledTimes(1);
  },
);

const { stellaToast } = await import("@stll/ui/toast");

test.each(["click", "menu key"])(
  "a failed archive read on %s reports once and the next attempt works",
  async (input) => {
    const add = spyOn(stellaToast, "add").mockReturnValue("archive-read");
    const { page, fetch } = watchArchive();
    const { archivePage, router } = await renderMatterLinks("owner", false);
    const navigate = spyOn(router, "navigate");
    const name = screen.getByRole("button", { name: "Closed case" });
    const attempt = () => {
      if (input === "click") {
        fireEvent.click(name);
      } else {
        name.focus();
        fireEvent.keyDown(name, { key: "ContextMenu" });
      }
    };
    attempt();
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    page.resolve(Response.json({ message: "Unavailable" }, { status: 503 }));
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryAllByRole("menu").length).toBe(0));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
    fetch.mockImplementation(
      Object.assign(async () => archivePage(), { preconnect: () => undefined }),
    );
    attempt();
    if (input === "click") {
      await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
    } else {
      await screen.findByText(messages.workspaces.unarchiveMatter);
      expect(navigate).not.toHaveBeenCalled();
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(add).toHaveBeenCalledTimes(1);
  },
);

test("a refused check waits for an explicit retry", async () => {
  const add = spyOn(stellaToast, "add").mockReturnValue("archive-hover");
  const { page, fetch } = watchArchive();
  const { archivePage, router } = await renderMatterLinks("owner", false);
  const name = screen.getByRole("button", { name: "Closed case" });
  fireEvent.pointerOver(name, { pointerType: "mouse" });
  await waitFor(() =>
    expect(name.closest("[aria-busy]")?.getAttribute("aria-busy")).toBe("true"),
  );
  page.resolve(Response.json({ message: "Unavailable" }, { status: 503 }));
  await waitFor(() =>
    expect(name.closest("[aria-busy]")?.getAttribute("aria-busy")).toBe(
      "false",
    ),
  );
  expect(name.hasAttribute("href")).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(add).not.toHaveBeenCalled();
  fetch.mockImplementation(
    Object.assign(async () => archivePage(), { preconnect: () => undefined }),
  );
  fireEvent.pointerOut(name);
  fireEvent.pointerOver(name, { pointerType: "mouse" });
  name.focus();
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.click(name);
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(
      "/workspaces/019a0000-0000-7000-8000-000000000607",
    ),
  );
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("only the last tap opens a matter across one shared archive read", async () => {
  const { page, fetch } = watchArchive();
  const { router, archivePage } = await renderMatterLinks("owner", false);
  const navigate = spyOn(router, "navigate");
  fireEvent.click(screen.getByRole("button", { name: "Closed case" }));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Unavailable" }));
  page.resolve(archivePage(true));
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(
      "/workspaces/019a0000-0000-7000-8000-000000000608",
    ),
  );
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test.each(["second tap", "other link", "dismissed menu"])(
  "only the current action reports a shared archive failure after %s",
  async (action) => {
    const add = spyOn(stellaToast, "add").mockReturnValue("archive-read");
    const { page, fetch } = watchArchive();
    const { router } = await renderMatterLinks("owner", false);
    const navigate = spyOn(router, "navigate");
    const first = screen.getByRole("button", { name: "Closed case" });
    if (action === "dismissed menu") {
      fireEvent.contextMenu(first);
      fireEvent.keyDown(await screen.findByRole("menu"), { key: "Escape" });
      await waitFor(() => expect(screen.queryAllByRole("menu").length).toBe(0));
    } else {
      fireEvent.click(first);
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      fireEvent.click(
        screen.getByRole("button", {
          name: action === "second tap" ? "Unavailable" : messages.common.open,
        }),
      );
    }
    await waitFor(() =>
      expect(first.closest("[aria-busy]")?.getAttribute("aria-busy")).toBe(
        "true",
      ),
    );
    page.resolve(Response.json({ message: "Unavailable" }, { status: 503 }));
    await waitFor(() =>
      expect(first.closest("[aria-busy]")?.getAttribute("aria-busy")).toBe(
        "false",
      ),
    );
    expect(add).toHaveBeenCalledTimes(action === "second tap" ? 1 : 0);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
  },
);

test("the first right click opens a menu and the checked matter supplies its actions", async () => {
  const { page, fetch } = watchArchive();
  const { archivePage } = await renderMatterLinks("owner", false);
  fireEvent.contextMenu(screen.getByRole("button", { name: "Closed case" }));
  const copy = await screen.findByRole("menuitem", {
    name: messages.common.copyLink,
  });
  expect(isDisabledControl(copy)).toBe(true);
  page.resolve(archivePage());
  await screen.findByText(messages.workspaces.unarchiveMatter);
  expect(
    isDisabledControl(
      screen.getByRole("menuitem", { name: messages.common.copyLink }),
    ),
  ).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("an invalidated name checks access again before opening", async () => {
  const { page, fetch } = watchArchive();
  const { invalidateArchive, router } = await renderMatterLinks();
  const navigate = spyOn(router, "navigate");
  const button = screen.getByRole("button", { name: "Closed case" });
  button.focus();
  await invalidateArchive();
  fireEvent.click(button);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  page.resolve(Response.json({ items: [], workspaces: [] }));
  await waitFor(() =>
    expect(button.closest("[aria-busy]")?.getAttribute("aria-busy")).toBe(
      "false",
    ),
  );
  expect(navigate).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(button);
});

test("another reference cancels an earlier archive visit", async () => {
  const { page, fetch } = watchArchive();
  const { archivePage, router } = await renderMatterLinks("owner", false);
  const navigate = spyOn(router, "navigate");
  const first = screen.getByRole("button", { name: "Closed case" });
  fireEvent.click(first);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: messages.common.open }));
  page.resolve(archivePage());
  await waitFor(() =>
    expect(first.closest("[aria-busy]")?.getAttribute("aria-busy")).toBe(
      "false",
    ),
  );
  expect(navigate).not.toHaveBeenCalled();
});

test("a delayed tap does not navigate after the same slot shows another matter", async () => {
  const { page, fetch } = watchArchive();
  const { archivePage, router } = await renderMatterLinks("owner", false);
  const navigate = spyOn(router, "navigate");
  fireEvent.click(screen.getByRole("button", { name: "Closed case" }));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: messages.common.edit }));
  expect(
    await screen.findByRole("link", { name: "Replacement" }),
  ).toBeDefined();
  page.resolve(archivePage());
  await waitFor(() =>
    expect(screen.getByText("Unavailable").closest("button") === null).toBe(
      true,
    ),
  );
  expect(navigate).not.toHaveBeenCalled();
});

test("unarchiving a matter makes it an active link", async () => {
  const { unarchive } = await renderMatterLinks();
  fireEvent.contextMenu(screen.getByRole("button", { name: "Closed case" }));
  await screen.findByText(messages.workspaces.unarchiveMatter);
  unarchive();
  await waitFor(() => expect(screen.queryByRole("menu") === null).toBe(true));
  expect(
    (await screen.findByRole("link", { name: "Closed case" })).getAttribute(
      "href",
    ),
  ).toBe("/workspaces/019a0000-0000-7000-8000-000000000607");
});

test("archived matters keep just the matter name in the heading", async () => {
  await renderMatterLinks();
  const link = screen.getByRole("button", { name: "Closed case" });
  fireEvent.contextMenu(link);
  await screen.findByText(messages.workspaces.unarchiveMatter);
  const menu = screen.getByRole("menu");
  expect(menu.textContent).toContain(messages.workspaces.unarchiveMatter);
  expect(menu.textContent).not.toContain(
    messages.workspaces.parties.personalLabel,
  );
});

test("only the chosen accessible matter owns a menu", async () => {
  const { link: first } = await renderMatterLinks();
  const second = screen.getByRole("link", { name: "Appeal" });
  fireEvent.contextMenu(screen.getByText("Unavailable"));
  await waitFor(() => expect(screen.queryAllByRole("menu").length).toBe(0));
  fireEvent.contextMenu(first);
  expect((await screen.findByRole("menu")).textContent).toContain("Lease");
  fireEvent.contextMenu(second);
  await waitFor(() =>
    expect(screen.getByRole("menu").textContent).toContain("Appeal"),
  );
  expect(screen.getAllByRole("menu")).toHaveLength(1);
  expect(screen.getByRole("menu").textContent).not.toContain("Lease");
});

test.each([
  ["owner", true],
  ["external", false],
] as const)("matter actions respect the %s role", async (role, mayArchive) => {
  const { link } = await renderMatterLinks(role);
  fireEvent.contextMenu(link);
  const menu = await screen.findByRole("menu");
  expect(menu.textContent).toContain(messages.common.copyLink);
  expect(menu.textContent.includes(messages.common.archive)).toBe(mayArchive);
});
