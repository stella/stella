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
  expect(screen.queryByRole("menu")).toBeNull();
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

const renderMatterLinks = async (role: "owner" | "external" = "owner") => {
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
  queryClient.setQueryData(workspacesWithArchivedOptions(caller).queryKey, {
    workspaces: workspaces.slice(0, 3),
  });
  queryClient.setQueryData(workspacesNavigationOptions(caller).queryKey, {
    workspaces: workspaces.slice(0, 2),
    features: { timeBilling: false },
  });
  const router = await createMatterViewTestRouter(
    TEST_OTHER_TREE_DOCUMENT_PATH,
    () => (
      <ReferenceRenderScope workspaceId={TEST_MATTER_ID}>
        {matters.map(({ id, name }) => (
          <ReferenceChip
            key={id}
            interactive
            reference={{ type: "matter", matterId: id, label: name }}
          />
        ))}
      </ReferenceRenderScope>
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
  return {
    link: await screen.findByRole("link", { name: "Lease" }),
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

test("unarchiving a matter keeps focus on its link", async () => {
  const { unarchive } = await renderMatterLinks();
  const link = await screen.findByRole("link", { name: "Closed case" });
  link.focus();
  unarchive();
  await screen.findByRole("link", { name: "Unavailable" });
  expect(screen.getByRole("link", { name: "Closed case" })).toBe(link);
  expect(document.activeElement).toBe(link);
});

test("archived matters remain links with just the matter name in the heading", async () => {
  await renderMatterLinks();
  const link = await screen.findByRole("link", { name: "Closed case" });
  fireEvent.contextMenu(link);
  const menu = await screen.findByRole("menu");
  expect(menu.textContent).toContain(messages.workspaces.unarchiveMatter);
  expect(menu.textContent).not.toContain(
    messages.workspaces.parties.personalLabel,
  );
});

test("only the chosen accessible matter owns a menu", async () => {
  const { link: first } = await renderMatterLinks();
  const second = screen.getByRole("link", { name: "Appeal" });
  fireEvent.contextMenu(screen.getByText("Unavailable"));
  expect(screen.queryAllByRole("menu")).toHaveLength(0);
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
