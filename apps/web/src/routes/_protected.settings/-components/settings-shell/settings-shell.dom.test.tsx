import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { createTestState } from "@stll/test-state";

import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import type { Role } from "@/lib/auth-client";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/general",
});
// Beta availability otherwise reads the request host through the server
// runtime; the deployment switch decides it here.
Object.assign(import.meta.env, {
  VITE_API_URL: "http://localhost:3001",
  VITE_BETA_FEATURES_ENABLED: "true",
  VITE_FEATURE_USAGE: "true",
});
const originalFetch = globalThis.fetch;

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const en = (await import("@/i18n/langs/en.json")).default;
const ar = (await import("@/i18n/langs/ar.json")).default;
const { env } = await import("@/env");
const { useKeyboardShortcutsDialogStore } =
  await import("@/lib/keyboard-shortcuts-dialog-store");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { supportedLanguages } = await import("@/i18n/i18n-store");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { Accordion, AccordionItem, AccordionPanel, AccordionTrigger } =
  await import("@stll/ui/accordion");
const { SettingsRow, SettingsSection } = await import("@stll/ui/settings");
const { Tabs, TabsList, TabsPanel, TabsTab } = await import("@stll/ui/tabs");
const { SettingsShell } = await import("./settings-shell");
const { usePageFilter } = await import("./use-page-filter");

const state = createTestState({ file: import.meta.path, config: env });

const user = {
  activeOrganizationId: "org-a",
  email: "admin@example.test",
  id: "admin-user",
  image: null,
  name: "Admin user",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
} satisfies AuthenticatedUser;

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const SETTINGS_READ = "/v1/organization-settings";

/** `held` paths answer once it resolves, with what it resolves to. */
const serve = (role: Role, held?: Promise<Response>) => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.endsWith("/auth/get-session")) {
        return Response.json({
          session: {
            ...MEMBER_SESSION.session,
            userId: user.id,
            activeOrganizationId: user.activeOrganizationId,
          },
          user: { ...MEMBER_SESSION.user, ...user },
        });
      }
      if (path.endsWith("/organization/get-active-member-role")) {
        return Response.json({ role });
      }
      if (path === "/v1/workspaces/navigation") {
        return Response.json({
          items: [],
          workspaces: [],
          limit: 100,
          nextCursor: null,
          features: { timeBilling: true },
        });
      }
      if (path === SETTINGS_READ && held !== undefined) {
        return await held;
      }
      return Response.json(
        { message: `Unexpected test request: ${path}` },
        { status: 500 },
      );
    },
    { preconnect: () => undefined },
  );
};

const renderShell = async (
  locale: "en" | "ar",
  role: Role,
  pathname = "/settings/organization/general",
  held?: Promise<Response>,
  content: ReactNode = null,
) => {
  serve(role, held);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  await client.query(sessionOptions);
  await client.query(roleOptions);
  const messages = locale === "en" ? en : ar;
  const rootRoute = router.createRootRoute({
    component: () => (
      <SettingsShell>
        <p data-testid="settings-content" />
        {content}
      </SettingsShell>
    ),
  });
  const pageRoute = router.createRoute({
    getParentRoute: () => rootRoute,
    path: "$",
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: [pathname],
    }),
    isServer: false,
    routeTree: rootRoute.addChildren([pageRoute]),
  });
  await appRouter.load();
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider user={user}>
          <router.RouterProvider router={appRouter} />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await view.findByTestId("settings-content");
  return { view, messages, appRouter };
};

const hrefs = (view: Awaited<ReturnType<typeof renderShell>>["view"]) =>
  view.getAllByRole("link").map((link) => link.getAttribute("href"));

test.each(
  supportedLanguages.filter((locale) => locale === "en" || locale === "ar"),
)(
  "account and organization share one translated navigation in %s",
  async (locale) => {
    const { view, messages } = await renderShell(locale, "owner");
    await waitFor(() =>
      expect(hrefs(view)).toContain("/settings/organization/billing"),
    );
    expect(hrefs(view)).toEqual([
      "/settings/account/profile",
      "/settings/account/notifications",
      "/settings/account/security",
      "/settings/account/connections",
      "/settings/organization/general",
      "/settings/organization/members",
      "/settings/organization/security",
      "/settings/organization/ai",
      "/settings/organization/matters",
      "/settings/organization/billing",
      "/settings/organization/usage",
    ]);
    expect(
      view
        .getByRole("link", { name: messages.settings.menu.mattersAndDocuments })
        .getAttribute("href"),
    ).toBe("/settings/organization/matters");
    expect(
      view
        .getByRole("link", { name: messages.admin.general })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(
      view
        .getByRole("link", { name: messages.common.members })
        .getAttribute("aria-current"),
    ).toBeNull();
  },
);

test("the menu waits for what decides its entries, then stands whole", async () => {
  const settings = Promise.withResolvers<Response>();
  const { view } = await renderShell(
    "en",
    "owner",
    "/settings/organization/general",
    settings.promise,
  );
  expect(view.queryAllByRole("link")).toHaveLength(0);
  // Neither the column nor the phone's button offers a menu that would grow.
  expect(view.queryByRole("navigation")).toBeNull();
  expect(view.queryByRole("button", { name: en.common.settings })).toBeNull();
  expect(
    view.getByRole("searchbox", { name: en.settings.menu.search }),
  ).not.toBeNull();

  settings.resolve(
    Response.json({
      declaredFeatureIds: ["ai-memory"],
      capabilities: { "ai-memory": { status: "enabled" } },
      deploymentFeatures: {},
      practiceJurisdictions: [],
    }),
  );
  await view.findByRole("navigation");
  expect(hrefs(view)).toContain("/settings/account/memory");
  expect(view.getByRole("button", { name: en.common.settings })).not.toBeNull();
});

test("members without management access see only their account", async () => {
  const { view } = await renderShell("en", "member");
  await waitFor(() =>
    expect(hrefs(view)).toContain("/settings/account/profile"),
  );
  expect(
    hrefs(view).filter((href) => href?.startsWith("/settings/organization")),
  ).toEqual([]);
});

test("usage settings stay hidden when the usage feature is disabled", async () => {
  state.setConfig("VITE_FEATURE_USAGE", false);
  const { view } = await renderShell("en", "owner");
  await waitFor(() =>
    expect(hrefs(view)).toContain("/settings/organization/general"),
  );
  expect(hrefs(view)).not.toContain("/settings/organization/usage");
});

test("a page behind a group marks the group's entry", async () => {
  const { view } = await renderShell(
    "en",
    "owner",
    "/settings/organization/sso",
  );
  const entry = await view.findByRole("link", {
    name: en.settings.account.security.title,
  });
  expect(entry.getAttribute("href")).toBe("/settings/organization/security");
  expect(entry.getAttribute("aria-current")).toBe("true");
});

const searchFor = async (
  view: Awaited<ReturnType<typeof renderShell>>["view"],
  query: string,
) => {
  const field = await view.findByRole("searchbox", {
    name: en.settings.menu.search,
  });
  fireEvent.change(field, { target: { value: query } });
  return field;
};

test("the search opens its best answer with Enter and gives the menu back", async () => {
  const { appRouter, view } = await renderShell("en", "owner");
  await waitFor(() =>
    expect(hrefs(view)).toContain("/settings/organization/billing"),
  );
  const field = await searchFor(view, "vat");
  expect(hrefs(view)).toEqual([
    "/settings/organization/billing#billing.vatRates.title",
    // Where a firm's own VAT number is.
    "/settings/organization/billing#billing.sellerProfiles.title",
  ]);

  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() =>
    expect(appRouter.state.location.hash).toBe("billing.vatRates.title"),
  );
  expect(appRouter.state.location.pathname).toBe(
    "/settings/organization/billing",
  );
  expect(hrefs(view)).toContain("/settings/account/profile");
});

test("the arrows walk the answers, and Escape clears the search", async () => {
  const { view } = await renderShell("en", "owner");
  await waitFor(() =>
    expect(hrefs(view)).toContain("/settings/organization/general"),
  );
  const field = await searchFor(view, "sign-in");
  const answers = view.getAllByRole("link");
  expect(answers.length).toBeGreaterThan(1);

  field.focus();
  fireEvent.keyDown(field, { key: "ArrowDown" });
  expect(document.activeElement).toBe(answers[0] ?? null);
  fireEvent.keyDown(document.activeElement ?? field, { key: "ArrowDown" });
  expect(document.activeElement).toBe(answers[1] ?? null);
  fireEvent.keyDown(document.activeElement ?? field, { key: "ArrowUp" });
  fireEvent.keyDown(document.activeElement ?? field, { key: "ArrowUp" });
  expect(document.activeElement).toBe(field);

  fireEvent.keyDown(field, { key: "ArrowDown" });
  fireEvent.keyDown(document.activeElement ?? field, { key: "Escape" });
  expect(document.activeElement).toBe(field);
  expect(hrefs(view)).toContain("/settings/account/profile");
});

test("the search opens the keyboard shortcuts, which have no row in the menu", async () => {
  const { appRouter, view } = await renderShell("en", "member");
  await waitFor(() =>
    expect(hrefs(view)).toContain("/settings/account/profile"),
  );
  const title = en.navigation.shortcutsDialog.title;
  expect(view.queryByText(title)).toBeNull();
  const field = await searchFor(view, "shortcuts");
  const answer = view.getByRole("button", { name: new RegExp(title, "u") });
  expect(answer.textContent).toContain(en.guides.help.title);

  const before = appRouter.state.location.pathname;
  fireEvent.keyDown(field, { key: "ArrowDown" });
  expect(document.activeElement).toBe(answer);
  expect(useKeyboardShortcutsDialogStore.getState().isOpen).toBe(false);
  fireEvent.click(answer);
  expect(useKeyboardShortcutsDialogStore.getState().isOpen).toBe(true);
  expect(appRouter.state.location.pathname).toBe(before);
  expect(hrefs(view)).toContain("/settings/account/profile");
  useKeyboardShortcutsDialogStore.getState().setOpen(false);
});

test("a member finds none of the organization's settings", async () => {
  const { view } = await renderShell("en", "member");
  await waitFor(() =>
    expect(hrefs(view)).toContain("/settings/account/profile"),
  );
  await searchFor(view, "two-factor");
  expect(
    view
      .queryAllByRole("link")
      .filter((link) =>
        link.getAttribute("href")?.startsWith("/settings/organization"),
      ),
  ).toEqual([]);
});

test("the search says how many it found and names its list", async () => {
  const { view } = await renderShell("en", "owner");
  await waitFor(() =>
    expect(hrefs(view)).toContain("/settings/organization/billing"),
  );
  const said = view.getByRole("status");
  expect(said.textContent).toBe("");
  const field = await searchFor(view, "vat rates");
  expect(view.getByRole("status")).toBe(said);
  expect(said.textContent).toBe("1 result");
  const list = field.getAttribute("aria-controls");
  expect(list).not.toBeNull();
  expect(
    view
      .getByRole("list", { name: en.settings.menu.search })
      .getAttribute("id"),
  ).toBe(list);

  await searchFor(view, "zzzz");
  expect(said.textContent).toBe("0 results");
});

test("the search says in a line where to find what is no setting here", async () => {
  const { view } = await renderShell("en", "member");
  await waitFor(() =>
    expect(hrefs(view)).toContain("/settings/account/profile"),
  );
  await searchFor(view, "dark mode");
  expect(view.getByText(en.settings.words.inUserMenu)).toBeDefined();
  expect(view.queryAllByRole("link")).toEqual([]);

  await searchFor(view, "password");
  expect(view.getByText(en.settings.words.noPassword)).toBeDefined();
  expect(hrefs(view)).toEqual([
    "/settings/account/security#settings.account.signInMethods.title",
  ]);

  await searchFor(view, "letterhead");
  expect(view.getByText(en.settings.words.inLibrary)).toBeDefined();
  expect(hrefs(view)).toEqual(["/knowledge/styles"]);
});

/** happy-dom lays nothing out, so a closed fold is what hides here. */
const layOutFolds = () => {
  const own = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "checkVisibility",
  );
  Object.defineProperty(HTMLElement.prototype, "checkVisibility", {
    configurable: true,
    value(this: HTMLElement) {
      return this.closest("[hidden]") === null;
    },
  });
  return () => {
    if (own === undefined) {
      Reflect.deleteProperty(HTMLElement.prototype, "checkVisibility");
      return;
    }
    Object.defineProperty(HTMLElement.prototype, "checkVisibility", own);
  };
};

const open = async (address: string, content: ReactNode) =>
  await renderShell("en", "owner", address, undefined, content);

describe("an address that points at a setting", () => {
  let restore: () => void;
  beforeEach(() => {
    restore = layOutFolds();
  });
  afterEach(() => restore());

  test("lands on its row, and again when it is chosen again", async () => {
    const title = en.billing.vatRates.title;
    const { appRouter, view } = await open(
      "/settings/organization/billing#billing.vatRates.title",
      <>
        <p>{title}</p>
        <SettingsSection title="Invoices">
          <SettingsRow title={title} />
        </SettingsSection>
      </>,
    );
    const row = view
      .getAllByText(title)
      .find(({ dataset }) => dataset["slot"] === "settings-row-title");
    expect(row).toBeDefined();
    await waitFor(() => expect(document.activeElement).toBe(row ?? null));

    const field = await searchFor(view, "vat");
    field.focus();
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(document.activeElement).toBe(row ?? null));
    expect(appRouter.state.location.hash).toBe("billing.vatRates.title");
  });

  test("clears what the page is filtered by, and leaves a later filter alone", async () => {
    const title = en.settings.connections.mcpTitle;
    const FilteredPage = () => {
      const [filter, setFilter] = usePageFilter();
      return (
        <>
          <input
            aria-label="Filter"
            dir="ltr"
            onChange={({ target }) => setFilter(target.value)}
            value={filter}
          />
          {filter === "" && <SettingsRow title={title} />}
        </>
      );
    };
    const { view } = await open(
      "/settings/account/connections",
      <FilteredPage />,
    );
    const typeFilter = (value: string) =>
      fireEvent.change(view.getByLabelText("Filter"), { target: { value } });
    const land = async () => {
      const field = await searchFor(view, title);
      field.focus();
      fireEvent.keyDown(field, { key: "Enter" });
      await waitFor(() =>
        expect(document.activeElement).toBe(
          view.container.querySelector("[data-slot=settings-row-title]"),
        ),
      );
    };

    typeFilter("drive");
    expect(view.container.querySelector("[data-slot=settings-row-title]")).toBe(
      null,
    );
    await land();
    typeFilter("mail");
    expect(view.getByLabelText("Filter")).toHaveProperty("value", "mail");
    // The same setting again: the filter typed since goes as well.
    await land();
  });

  test("opens the fold it is in", async () => {
    const title = en.settings.connections.mcpTitle;
    const { view } = await open(
      "/settings/account/connections#settings.connections.mcpTitle",
      <Accordion>
        <AccordionItem value="developer">
          <AccordionTrigger>
            {en.settings.connections.developerTitle}
          </AccordionTrigger>
          <AccordionPanel>
            <h2>{title}</h2>
          </AccordionPanel>
        </AccordionItem>
      </Accordion>,
    );
    const trigger = view.getByRole("button", {
      name: en.settings.connections.developerTitle,
    });
    await waitFor(() =>
      expect(trigger.getAttribute("aria-expanded")).toBe("true"),
    );
    expect(document.activeElement?.textContent).toBe(title);
  });

  test.each([
    { hash: "memory.tabs.mine", initial: "firm", name: en.common.you },
    {
      hash: "memory.tabs.firm",
      initial: "mine",
      name: en.settings.menu.yourFirm,
    },
  ])("opens the tab named by $hash", async ({ hash, initial, name }) => {
    const { view } = await open(
      `/settings/account/memory#${hash}`,
      <Tabs defaultValue={initial}>
        <TabsList>
          <TabsTab value="mine">{en.common.you}</TabsTab>
          <TabsTab value="firm">{en.settings.menu.yourFirm}</TabsTab>
        </TabsList>
        <TabsPanel value="mine">{en.common.you}</TabsPanel>
        <TabsPanel value="firm">{en.common.members}</TabsPanel>
      </Tabs>,
    );
    await waitFor(() =>
      expect(
        view.getByRole("tab", { name }).getAttribute("aria-selected"),
      ).toBe("true"),
    );
  });

  test("waits for the page, and leaves a reader who has moved on alone", async () => {
    const title = en.settings.account.beta;
    const address = "/settings/account/profile#settings.account.beta";
    const { view } = await open(address, <div data-testid="late" />);
    const add = () => {
      const heading = document.createElement("h2");
      heading.textContent = title;
      view.getByTestId("late").append(heading);
      return heading;
    };
    const first = add();
    await waitFor(() => expect(document.activeElement).toBe(first));

    first.remove();
    fireEvent.pointerDown(document.body);
    const second = add();
    await Promise.resolve();
    expect(document.activeElement).not.toBe(second);
  });
});
