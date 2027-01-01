import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test" });
Object.assign(import.meta.env, { VITE_API_URL: "https://api.example.test" });
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: en } = await import("@/i18n/langs/en.json");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { workspacesNavigationOptions } =
  await import("@/lib/workspaces/queries");
const { toSafeId } = await import("@/lib/safe-id");
const { captureSessionQueryOwner } =
  await import("@/lib/account/auth-query-owner");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { organizationResourceQueryActions, WORKSPACE_REALTIME_QUERY_ACTION } =
  await import("@/lib/workspace-realtime");
const { applyWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-sse");
const { COMPOSER_LIST_VIEWPORT_CLASS_NAME } =
  await import("./composer-submenu-search");
const { ChatMatterPicker } = await import("./chat-matter-picker");

afterAll(async () => {
  cleanup();
  await unregisterDomEnvironment();
});

const ORGANIZATION_ID = MEMBER_SESSION.session.activeOrganizationId;
const USER = {
  activeOrganizationId: ORGANIZATION_ID,
  email: "member@example.test",
  id: MEMBER_SESSION.user.id,
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

// Enough matters that the list is longer than any sensible popup.
const MATTER_COUNT = 40;
const workspaces = Array.from({ length: MATTER_COUNT }, (_, index) => ({
  client: null,
  clientId: null,
  color: null,
  defaultViewId: toSafeId<"workspaceView">(
    `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  ),
  id: toSafeId<"workspace">(
    `00000000-0000-4000-9000-${String(index).padStart(12, "0")}`,
  ),
  lastActivityAt: new Date("2026-07-30T12:00:00.000Z"),
  name: `Matter ${index}`,
  reference: `MAT-${index}`,
  status: "active" as const,
}));
const CLIENT_ID = toSafeId<"contact">("00000000-0000-4000-a000-000000000001");
const firstMatter = workspaces.at(0);
if (firstMatter === undefined) {
  throw new Error("Expected the first matter fixture");
}
const firstMatterHref = `/workspaces/${firstMatter.id}`;

/** Every selection the picker reported, in order. */
const changes: unknown[] = [];
afterEach(() => {
  cleanup();
  changes.length = 0;
});

// The rows link to their matter through the router, so the picker mounts
// inside one.
const renderPicker = async (client = new QueryClient()) => {
  client.setQueryData(
    workspacesNavigationOptions({
      organizationId: ORGANIZATION_ID,
      userId: USER.id,
    }).queryKey,
    { workspaces, features: { timeBilling: false } },
  );
  const rootRoute = router.createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={en} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={USER}>
              <ChatMatterPicker
                matterIds={[]}
                onChange={(ids) => {
                  changes.push(ids);
                }}
              />
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    ),
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
    routeTree: rootRoute,
  });
  await appRouter.load();
  render(<router.RouterProvider router={appRouter} />);
  await waitFor(() => screen.getByRole("button"));
};

const openPicker = async () => {
  await renderPicker();
  fireEvent.click(screen.getByRole("button"));
  return waitFor(() => {
    const menu = screen.getByRole("menu");
    expect(screen.getByText("Matter 0")).toBeTruthy();
    return menu;
  });
};

test("a long matter list scrolls inside a popup capped to the space around its trigger", async () => {
  await openPicker();
  const row = screen.getByText(`Matter ${MATTER_COUNT - 1}`);
  const viewport = row.closest(".overflow-y-auto");
  if (!(viewport instanceof HTMLElement)) {
    throw new TypeError(
      "Expected the rows to sit in the menu's scrolling list",
    );
  }
  // happy-dom has no layout, so the cap is checked where it is declared:
  // the shared composer list height, bounded by the available height.
  for (const className of COMPOSER_LIST_VIEWPORT_CLASS_NAME.split(" ")) {
    expect(viewport.classList.contains(className)).toBe(true);
  }
});

test("the title and search sit above the scrolling matters, never over them", async () => {
  await openPicker();
  const search = screen.getByPlaceholderText(
    en.inspector.matterPicker.searchPlaceholder,
  );
  const title = screen.getByText(en.inspector.matterPicker.title);
  const header = title.parentElement;
  const viewport = screen
    .getByText(`Matter ${MATTER_COUNT - 1}`)
    .closest(".overflow-y-auto");
  if (!header || !(viewport instanceof HTMLElement)) {
    throw new Error("Expected the picker header and its scrolling list");
  }
  expect(header.contains(search)).toBe(true);
  // The header is outside the scrolling list, so a row scrolled into view
  // while moving up with the keyboard can never end up hidden under it.
  expect(viewport.contains(header)).toBe(false);
  expect(header.nextElementSibling).toBe(viewport);
});

test("a matter is one menu item that toggles it, or opens it in a new tab with the command key, Enter with it, or a middle click", async () => {
  const opened: (string | URL | undefined)[] = [];
  const open = window.open;
  window.open = (url?: string | URL) => {
    opened.push(url);
    return null;
  };
  try {
    await openPicker();
    // One item per matter, beside the list's own select-all rows.
    expect(
      screen.getAllByRole("menuitemcheckbox", { name: /^Matter \d+$/u }),
    ).toHaveLength(MATTER_COUNT);
    expect(screen.queryAllByRole("menuitem")).toEqual([]);
    const item = screen.getByRole("menuitemcheckbox", { name: /Matter 0/u });
    expect(
      item.querySelector("a, button, [role=menuitem], [tabindex]"),
    ).toBeNull();
    // The shortcut is announced together with what it does.
    expect(item.getAttribute("aria-keyshortcuts")).toBe(
      "Control+Enter Meta+Enter",
    );
    expect(item.getAttribute("aria-description")).toBe("Open in new tab");
    // The shortcut is in sight on the highlighted row, not only announced,
    // and takes no width from the other rows' names.
    const shortcut = item.querySelector('[data-slot="menu-shortcut"]');
    expect(shortcut?.classList.contains("hidden")).toBe(true);
    expect(
      shortcut?.classList.contains(
        "group-has-data-highlighted/matter-row:inline-flex",
      ),
    ).toBe(true);

    fireEvent.click(item, { ctrlKey: true });
    fireEvent.click(item, { metaKey: true });
    fireEvent.keyDown(item, { key: "Enter", metaKey: true });
    fireEvent.keyDown(item, { key: "Enter", ctrlKey: true });
    fireEvent(item, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(opened).toEqual([
      firstMatterHref,
      firstMatterHref,
      firstMatterHref,
      firstMatterHref,
      firstMatterHref,
    ]);
    expect(changes).toEqual([]);

    fireEvent.click(item);
    expect(changes).toEqual([[firstMatter.id]]);
  } finally {
    window.open = open;
  }
});

test("a matter's link sits beside its item, a real link that is no arrow-key stop", async () => {
  await openPicker();
  const item = screen.getByRole("menuitemcheckbox", { name: /Matter 0/u });
  const link = item.parentElement?.querySelector("a");
  if (link === null || link === undefined) {
    throw new Error("Expected the matter's link beside its item");
  }
  expect(item.contains(link)).toBe(false);
  expect(link.getAttribute("href")).toBe(firstMatterHref);
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("tabindex")).toBe("-1");
  expect(link.getAttribute("aria-hidden")).toBe("true");
  // A press on it never moves focus onto an element hidden from assistive
  // tech.
  expect(fireEvent.mouseDown(link)).toBe(false);
});

test("a search that matches no matter offers Clear search as a menu item", async () => {
  await openPicker();
  const search = screen.getByPlaceholderText(
    en.inspector.matterPicker.searchPlaceholder,
  );
  fireEvent.change(search, { target: { value: "zzz-no-matter" } });
  await waitFor(() =>
    expect(
      screen.queryByText(
        en.search.noResults.replace("{query}", () => "zzz-no-matter"),
      ) === null,
    ).toBe(false),
  );
  // A menu item, so the menu's arrow keys reach it like any row.
  const clear = screen.getByRole("menuitem", { name: en.common.clearSearch });
  fireEvent.click(clear);
  await waitFor(() => expect(screen.getByText("Matter 0")).toBeTruthy());
  expect(search instanceof HTMLInputElement && search.value).toBe("");
  expect(document.activeElement === search).toBe(true);
});

test("ArrowDown moves from the search into the rows, and typing stays in the field", async () => {
  await openPicker();
  const search = screen.getByPlaceholderText(
    en.inspector.matterPicker.searchPlaceholder,
  );
  search.focus();
  // A letter is typing, not the menu's typeahead.
  fireEvent.keyDown(search, { key: "M" });
  expect(document.activeElement === search).toBe(true);

  fireEvent.keyDown(search, { key: "ArrowDown" });
  await waitFor(() =>
    expect(
      document.activeElement?.getAttribute("role")?.startsWith("menuitem"),
    ).toBe(true),
  );
});

test("ArrowDown from a missed search reaches Clear search, and Enter runs it", async () => {
  await openPicker();
  const search = screen.getByPlaceholderText(
    en.inspector.matterPicker.searchPlaceholder,
  );
  search.focus();
  fireEvent.change(search, { target: { value: "zzz-no-matter" } });
  const clear = await waitFor(() =>
    screen.getByRole("menuitem", { name: en.common.clearSearch }),
  );

  // The field, then "All matters", then the miss's Clear search.
  fireEvent.keyDown(search, { key: "ArrowDown" });
  await waitFor(() =>
    expect(document.activeElement?.textContent).toBe(
      en.inspector.matterPicker.allMatters,
    ),
  );
  fireEvent.keyDown(document.activeElement ?? search, { key: "ArrowDown" });
  await waitFor(() => expect(document.activeElement === clear).toBe(true));
  fireEvent.keyDown(clear, { key: "Enter" });

  await waitFor(() => expect(screen.getByText("Matter 0")).toBeTruthy());
  expect(search instanceof HTMLInputElement && search.value).toBe("");
  // Back in the field once the menu has settled on the cleared list.
  await waitFor(() => expect(document.activeElement === search).toBe(true));
  expect(screen.queryByRole("menu") === null).toBe(false);
});

test("a modified arrow, or one picking a composition candidate, stays with the field", async () => {
  await openPicker();
  const search = screen.getByPlaceholderText(
    en.inspector.matterPicker.searchPlaceholder,
  );
  search.focus();
  for (const init of [
    { key: "ArrowDown", shiftKey: true },
    { key: "ArrowUp", shiftKey: true },
    { key: "ArrowDown", altKey: true },
    { key: "ArrowDown", isComposing: true },
  ]) {
    fireEvent.keyDown(search, init);
    // A row would take focus on the next frame.
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        resolve();
      });
    });
    expect(document.activeElement === search).toBe(true);
  }
});

test("the matters stand under their client's new name once the contact is renamed", async () => {
  const named = (displayName: string) => ({
    ...firstMatter,
    client: { id: CLIENT_ID, displayName },
    clientId: CLIENT_ID,
  });
  const transport = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        const items = [named("Kovář & Beneš")];
        return Response.json({
          features: { timeBilling: false },
          items,
          limit: MATTER_COUNT,
          nextCursor: null,
          workspaces: items,
        });
      },
      { preconnect: () => undefined },
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  try {
    await renderPicker(client);
    act(() => {
      client.setQueryData(
        workspacesNavigationOptions({
          organizationId: ORGANIZATION_ID,
          userId: USER.id,
        }).queryKey,
        { workspaces: [named("Kovář")], features: { timeBilling: false } },
      );
    });
    fireEvent.click(screen.getByRole("button"));
    expect(await screen.findByText("Kovář")).toBeTruthy();
    await act(async () => {
      applyWorkspaceRealtimeQueryActions(
        client,
        organizationResourceQueryActions({
          queryClient: client,
          organizationId: ORGANIZATION_ID,
          resources: [RESOURCE_TYPE.CONTACT],
          owner: captureSessionQueryOwner(client),
        }).map((action) => ({
          type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
          ...action,
        })),
      );
    });
    expect(await screen.findByText("Kovář & Beneš")).toBeTruthy();
  } finally {
    transport.mockRestore();
    client.clear();
  }
});
