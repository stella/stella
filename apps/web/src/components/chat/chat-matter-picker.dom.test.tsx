import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "https://app.example.test" });
Object.assign(import.meta.env, { VITE_API_URL: "https://api.example.test" });
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { cleanup, fireEvent, render, screen, waitFor } =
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
const { COMPOSER_LIST_VIEWPORT_CLASS_NAME } =
  await import("./composer-submenu-search");
const { ChatMatterPicker } = await import("./chat-matter-picker");

afterEach(cleanup);
afterAll(async () => {
  cleanup();
  await unregisterDomEnvironment();
});

const ORGANIZATION_ID = "org-matter-picker";
const USER = {
  activeOrganizationId: ORGANIZATION_ID,
  email: "member@example.test",
  id: "user-matter-picker",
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
const firstMatter = workspaces.at(0);
if (firstMatter === undefined) {
  throw new Error("Expected the first matter fixture");
}
const firstMatterHref = `/workspaces/${firstMatter.id}`;

/** Every selection the picker reported, in order. */
const changes: unknown[] = [];
afterEach(() => {
  changes.length = 0;
});

// The rows link to their matter through the router, so the picker mounts
// inside one.
const renderPicker = async () => {
  const client = new QueryClient();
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
    expect(item.getAttribute("aria-keyshortcuts")).toBe(
      "Control+Enter Meta+Enter",
    );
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
