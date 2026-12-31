import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { McpOAuthOutcome } from "@/lib/mcp-oauth-channel";

GlobalRegistrator.register({ url: "http://localhost:3000/mcp/oauth-callback" });
const { cleanup, render } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { McpOAuthOutcomeScreen } = await import("./-mcp-oauth-outcome");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

test.each<McpOAuthOutcome>([
  { status: "connected" },
  { status: "error", reason: "unexpected" },
])(
  "an ended sign-in tells its opener before it closes: %p",
  async (outcome) => {
    const steps: string[] = [];
    const close = spyOn(window, "close").mockImplementation(() => {
      steps.push("closed");
    });
    const client = new QueryClient();
    const root = router.createRootRoute({
      component: () => (
        <McpOAuthOutcomeScreen
          closeTab={{
            onBeforeClose: () => {
              steps.push("told");
            },
            onStillOpen: () => undefined,
          }}
          outcome={outcome}
          slug={undefined}
        />
      ),
    });
    const appRouter = router.createRouter({
      history: router.createMemoryHistory({ initialEntries: ["/"] }),
      isServer: false,
      routeTree: root,
    });
    try {
      await appRouter.load();
      const view = render(
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <router.RouterProvider router={appRouter} />
          </IntlProvider>
        </QueryClientProvider>,
      );
      await view.findByRole("heading", { level: 1 });
      expect(steps).toEqual(["told", "closed"]);
      // A tab that stays open after a failure still has its way on.
      expect(
        view.queryByRole("link", { name: messages.common.tryAgain }) !== null,
      ).toBe(outcome.status === "error");
    } finally {
      close.mockRestore();
      client.clear();
    }
  },
);
