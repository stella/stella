import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/unsubscribe" });
const originalFetch = globalThis.fetch;
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { UnsubscribePage } = await import("./-unsubscribe.page");

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const EXPIRED_LINK = "expired-link";
const FRESH_LINK = "fresh-link";

test("a second link opened in the same tab asks again", async () => {
  const posted: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      posted.push(new URL(request.url).pathname);
      return Response.json({ status: "expired" });
    },
    { preconnect: originalFetch.preconnect },
  );
  const root = createRootRoute({ component: Outlet });
  const history = createMemoryHistory({
    initialEntries: [`/unsubscribe#${EXPIRED_LINK}`],
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "/unsubscribe",
        component: UnsubscribePage,
      }),
      createRoute({
        getParentRoute: () => root,
        path: "/settings/account/notifications",
      }),
    ]),
    history,
  });
  await router.load();
  const queryClient = new QueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <RouterProvider router={router} />
      </IntlProvider>
    </QueryClientProvider>,
  );

  const confirm = messages.emailUnsubscribe.confirmAction;
  fireEvent.click(await screen.findByRole("button", { name: confirm }));
  await screen.findByText(messages.emailUnsubscribe.expiredTitle);
  expect(posted).toHaveLength(1);
  expect(posted[0]).toContain(EXPIRED_LINK);

  await act(async () => {
    history.push(`/unsubscribe#${FRESH_LINK}`);
  });
  await waitFor(() => {
    expect(screen.getByRole("button", { name: confirm })).toBeDefined();
  });
  expect(screen.queryByText(messages.emailUnsubscribe.expiredTitle)).toBe(null);
  expect(posted).toHaveLength(1);
  queryClient.clear();
});
