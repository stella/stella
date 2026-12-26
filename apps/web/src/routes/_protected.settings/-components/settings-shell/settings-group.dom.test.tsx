import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/security",
});
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const originalFetch = globalThis.fetch;

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { PendingTextIntlScope } = await import("@/components/pending-text");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const en = (await import("@/i18n/langs/en.json")).default;
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { AIGroupPage, MattersGroupPage, SecurityGroupPage } =
  await import("./settings-group.page");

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

/** Serves the session and what each path in `answers` says; the rest fail. */
const serve = (answers: Readonly<Record<string, unknown>>) => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/auth/get-session")) {
        return Response.json({
          session: {
            ...MEMBER_SESSION.session,
            userId: user.id,
            activeOrganizationId: user.activeOrganizationId,
          },
          user: { ...MEMBER_SESSION.user, ...user },
        });
      }
      if (pathname.endsWith("/organization/get-active-member-role")) {
        return Response.json({ role: "owner" });
      }
      const answer = answers[pathname];
      if (answer instanceof Response) {
        return answer.clone();
      }
      return pathname in answers
        ? Response.json(answer)
        : Response.json({ message: "Unavailable" }, { status: 503 });
    },
    { preconnect: () => undefined },
  );
};

const renderGroup = async (Page: typeof SecurityGroupPage) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  await client.query(sessionOptions);
  await client.query(roleOptions);
  const rootRoute = router.createRootRoute({ component: Page });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: ["/settings/organization/security"],
    }),
    isServer: false,
    routeTree: rootRoute.addChildren([
      router.createRoute({ getParentRoute: () => rootRoute, path: "$" }),
    ]),
  });
  await appRouter.load();
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={en} timeZone="UTC">
        <AuthenticatedUserProvider user={user}>
          <FormattingProvider locale="en" timeZone="UTC">
            <PendingTextIntlScope formattingLocale="en">
              <router.RouterProvider router={appRouter} />
            </PendingTextIntlScope>
          </FormattingProvider>
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const row = (title: string) =>
    view
      .getAllByRole("link")
      .find((link) => link.textContent.startsWith(title));
  return { client, row, view };
};

const renderSecurity = async () => await renderGroup(SecurityGroupPage);

const TWO_FACTOR = en.settings.organization.twoFactor.title;
const SSO = en.settings.organization.sso.title;

test("each row leads to its page and says what it is set to", async () => {
  serve({
    "/v1/organization-settings/two-factor": { requirement: "required" },
    "/v1/organization-settings/sso": { requirement: "optional", providers: [] },
  });
  const { row } = await renderSecurity();

  await waitFor(() =>
    expect(row(TWO_FACTOR)?.textContent).toBe(
      `${TWO_FACTOR}${en.settings.menu.requiredForEveryone}`,
    ),
  );
  await waitFor(() =>
    expect(row(SSO)?.textContent).toBe(`${SSO}${en.settings.menu.notSetUp}`),
  );
  expect(row(TWO_FACTOR)?.getAttribute("href")).toBe(
    "/settings/organization/two-factor",
  );
});

test("a value that could not be read says so, never what it may be", async () => {
  serve({
    "/v1/organization-settings/sso": { requirement: "optional", providers: [] },
  });
  const { row } = await renderSecurity();

  await waitFor(() =>
    expect(row(TWO_FACTOR)?.textContent).toBe(
      `${TWO_FACTOR}${en.common.loadFailed}`,
    ),
  );
  await waitFor(() =>
    expect(row(SSO)?.textContent).toBe(`${SSO}${en.settings.menu.notSetUp}`),
  );
});

const SHAREPOINT_READ = "/v1/sharepoint/connection";

const BUILT_IN_AI = {
  available: true,
  instanceProvisioned: true,
  orgConfigured: false,
  unavailableReason: null,
  providerConfiguration: "allowed",
  deferredServiceTierAvailable: false,
  mockAnswers: false,
  computer: { status: "none" },
  computerActionKinds: [],
} as const satisfies OrganizationAIAvailability;

test("whose models AI runs on is not named from an answer that failed to refresh", async () => {
  const { aiAvailabilityOptions, aiConfigOptions } =
    await import("@/lib/organization/ai-config-queries");
  const organizationId = user.activeOrganizationId;
  const availability = aiAvailabilityOptions({
    organizationId,
    userId: user.id,
  }).queryKey;
  const config = aiConfigOptions({ organizationId }).queryKey;
  const MODELS = en.admin.modelsAndProviders;
  const paths = {
    "/v1/organization-settings/ai-availability": BUILT_IN_AI,
    "/v1/organization-settings/ai-config": { configured: false },
  };
  for (const [failing, key] of [
    ["/v1/organization-settings/ai-availability", availability],
    ["/v1/organization-settings/ai-config", config],
  ] as const) {
    serve(paths);
    const { client, row, view } = await renderGroup(AIGroupPage);
    await waitFor(() =>
      expect(row(MODELS)?.textContent).toBe(
        `${MODELS}${en.catalogue.firstParty}`,
      ),
    );
    serve({
      ...paths,
      [failing]: Response.json({ message: "Unavailable" }, { status: 503 }),
    });
    await act(async () => await client.invalidateQueries({ queryKey: key }));
    await waitFor(() =>
      expect(row(MODELS)?.textContent).toBe(`${MODELS}${en.common.loadFailed}`),
    );
    view.unmount();
  }
});

test("SharePoint has no row where this deployment does not offer it", async () => {
  let asked = false;
  serve({
    get [SHAREPOINT_READ]() {
      asked = true;
      return Response.json({ message: "Not found" }, { status: 404 });
    },
  });
  const { row, view } = await renderGroup(MattersGroupPage);

  await waitFor(() =>
    expect(row(en.settings.organization.matterNumbering)).toBeDefined(),
  );
  await waitFor(() => expect(asked).toBe(true));
  // Every read has settled once the refused ones say so.
  await waitFor(() =>
    expect(
      row(en.settings.organization.documentTypes.title)?.textContent,
    ).toContain(en.common.loadFailed),
  );
  expect(row(en.sharepoint.title)).toBeUndefined();
  // One section left: the page's title names it.
  expect(view.queryAllByRole("heading", { level: 2 })).toHaveLength(0);
});

test("SharePoint's row says what it is set to, or that this could not be read", async () => {
  serve({
    [SHAREPOINT_READ]: Response.json({ message: "Off" }, { status: 403 }),
  });
  const off = await renderGroup(MattersGroupPage);
  await waitFor(() =>
    expect(off.row(en.sharepoint.title)?.textContent).toBe(
      `${en.sharepoint.title}${en.knowledge.mcp.off}`,
    ),
  );
  expect(
    off.view
      .getAllByRole("heading", { level: 2 })
      .map(({ textContent }) => textContent),
  ).toEqual([
    en.settings.menu.numbersAndTypes,
    en.settings.menu.whereFilesLive,
  ]);
  cleanup();

  let reads = 0;
  serve({
    get [SHAREPOINT_READ]() {
      reads += 1;
      return Response.json({ message: "Unavailable" }, { status: 503 });
    },
  });
  const failed = await renderGroup(MattersGroupPage);
  await waitFor(() =>
    expect(failed.row(en.sharepoint.title)?.textContent).toBe(
      `${en.sharepoint.title}${en.common.loadFailed}`,
    ),
  );
  // One read decides whether the row stands and what it says.
  await waitFor(() => expect(failed.client.isFetching()).toBe(0));
  expect(reads).toBe(1);
  expect(failed.row(en.sharepoint.title)).toBeDefined();
});

test("a SharePoint read that later fails takes no row away and says so", async () => {
  let read = Response.json({ message: "Off" }, { status: 403 });
  serve({
    get [SHAREPOINT_READ]() {
      return read;
    },
  });
  const { client, row } = await renderGroup(MattersGroupPage);
  await waitFor(() => expect(row(en.sharepoint.title)).toBeDefined());

  read = Response.json({ message: "Unavailable" }, { status: 503 });
  await act(async () => await client.refetchQueries());
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(row(en.sharepoint.title)).toBeDefined();
});
