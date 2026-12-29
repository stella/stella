import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-fixture",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { notifyManager, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
// An answer is rendered before `act` ends, so "still absent" is a finding.
notifyManager.setScheduler((notify) => notify());
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { MatterHeaderMenu } = await import("./matter-header-menu");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "matter-fixture";
const LIST = `/v1/entities/${WORKSPACE_ID}/recovery-drafts`;
const SAVED_DRAFTS = messages.fileDetail.recoveryDrafts;
const DRAFT = {
  id: "019a0000-0000-7000-8000-000000000104",
  fileName: "Lease.docx",
  sizeBytes: 2048,
  checkpointedAt: "2026-04-04T12:15:00Z",
  expiresAt: "2026-05-04T13:15:00Z",
  startedFromVersion: null,
};

const mount = async (answer: () => Promise<Response>) => {
  const listed: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(new Request(input, init).url);
      if (pathname !== LIST) {
        return Response.json({});
      }
      listed.push(pathname);
      return await answer();
    },
    { preconnect: originalFetch.preconnect },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(roleOptions.queryKey, "member");
  const rootRoute = router.createRootRoute({
    component: () => (
      <MatterHeaderMenu
        matter={{
          id: WORKSPACE_ID,
          name: "Lease of the mill",
          color: null,
          client: null,
          isArchived: false,
        }}
        onOpenInfo={() => undefined}
      />
    ),
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: [`/workspaces/${WORKSPACE_ID}`],
    }),
    isServer: false,
    routeTree: rootRoute,
  });
  await appRouter.load();
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <AuthenticatedUserProvider
              user={{
                activeOrganizationId: "org-fixture",
                email: "ada@example.test",
                id: "member-fixture",
                image: null,
                name: "Ada Member",
                preferredName: null,
                timezoneId: "Europe/Rome",
                wordEditShortcut: null,
              }}
            >
              <router.RouterProvider router={appRouter} />
            </AuthenticatedUserProvider>
          </TooltipProvider>
        </QueryClientProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  const trigger = await screen.findByRole("button", {
    name: messages.workspaces.matterActions,
  });
  return {
    listed,
    reading: () => queryClient.isFetching() > 0,
    refresh: async () =>
      await act(async () => await queryClient.invalidateQueries()),
    open: async () => {
      fireEvent.click(trigger);
      await screen.findByRole("menuitem", { name: messages.common.delete });
    },
    items: () =>
      screen.getAllByRole("menuitem").map(({ textContent }) => textContent),
  };
};

test("the saved drafts are asked for when the menu opens and added below the rest", async () => {
  const answer = Promise.withResolvers<Response>();
  const menu = await mount(async () => await answer.promise);
  expect(menu.listed).toEqual([]);

  await menu.open();
  await waitFor(() => expect(menu.listed).toEqual([LIST]));
  const before = menu.items();
  expect(before).not.toContain(SAVED_DRAFTS);

  await act(async () => {
    answer.resolve(Response.json({ drafts: [DRAFT], nextCursor: null }));
    await answer.promise;
  });
  const item = await screen.findByRole("menuitem", { name: SAVED_DRAFTS });
  expect(item.getAttribute("href")).toBe(
    `/workspaces/${WORKSPACE_ID}/saved-drafts`,
  );
  expect(menu.items()).toEqual([...before, SAVED_DRAFTS]);
});

test.each([
  ["none", []],
  ["one", [DRAFT]],
])(
  "a refused refresh leaves no saved drafts in the open menu, after %s",
  async (_case, drafts) => {
    let refused = false;
    const menu = await mount(async () =>
      refused
        ? Response.json({ message: "Forbidden" }, { status: 403 })
        : Response.json({ drafts, nextCursor: null }),
    );
    await menu.open();
    await waitFor(() => expect(menu.reading()).toBe(false));
    expect(menu.items().includes(SAVED_DRAFTS)).toBe(drafts.length > 0);

    refused = true;
    await menu.refresh();
    expect(menu.listed).toEqual([LIST, LIST]);
    expect(menu.items()).not.toContain(SAVED_DRAFTS);
  },
);

test.each([
  ["there is none", () => Response.json({ drafts: [], nextCursor: null })],
  [
    "the list is refused",
    () => Response.json({ message: "Forbidden" }, { status: 403 }),
  ],
])("the menu names no saved drafts when %s", async (_case, reply) => {
  const answer = Promise.withResolvers<Response>();
  const menu = await mount(async () => await answer.promise);
  await menu.open();
  await waitFor(() => expect(menu.listed).toEqual([LIST]));
  const before = menu.items();
  answer.resolve(reply());
  await waitFor(() => expect(menu.reading()).toBe(false));
  expect(menu.items()).toEqual(before);
});
