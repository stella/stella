import { useState } from "react";
import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({ url: "http://localhost:3000/opens" });

const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const {
  DeclineInspectorPaneContext,
  useDeclineInspectorPane,
  useRouteInspectorReservation,
} = await import("@/components/inspector/route-inspector-entry");
const { DefaultNotFoundComponent } =
  await import("@/components/route-components");
const { LinkedChatLoadFailed } =
  await import("@/routes/knowledge/-member/skill-build/linked-chat-load-failed");
const { ToolEntryNotFound } =
  await import("@/routes/knowledge/-tool-entry-not-found");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const OPEN_TAB = "Open a tab";
const CLOSE_TAB = "Close the tab";

const Frame = ({ children }: { children: ReactElement }) => {
  const [hasTabs, setHasTabs] = useState(false);
  const { decline, reserved } = useRouteInspectorReservation({ hasTabs });
  return (
    <DeclineInspectorPaneContext value={decline}>
      <output>{reserved ? "reserved" : "free"}</output>
      <button onClick={() => setHasTabs(true)} type="button">
        {OPEN_TAB}
      </button>
      <button onClick={() => setHasTabs(false)} type="button">
        {CLOSE_TAB}
      </button>
      {children}
    </DeclineInspectorPaneContext>
  );
};

const Unavailable = () => {
  useDeclineInspectorPane();
  return null;
};

/** One page that first fails, then shows what it is for. */
const Recovers = () => {
  const [failed, setFailed] = useState(true);
  return failed ? (
    <LinkedChatLoadFailed onRetry={() => setFailed(false)} />
  ) : null;
};

const SCREENS_WITHOUT_TAB = [
  { path: "/declines", component: Unavailable },
  { path: "/not-found", component: DefaultNotFoundComponent },
  { path: "/tool-not-found", component: ToolEntryNotFound },
  {
    path: "/chat-failed",
    component: () => <LinkedChatLoadFailed onRetry={() => undefined} />,
  },
];

const renderAt = async (path: string) => {
  const rootRoute = router.createRootRoute({
    component: () => (
      <Frame>
        <router.Outlet />
      </Frame>
    ),
  });
  const routes = [
    { path: "/opens", component: () => null },
    ...SCREENS_WITHOUT_TAB,
  ].map(({ component, path: routePath }) =>
    router.createRoute({
      getParentRoute: () => rootRoute,
      path: routePath,
      staticData: { inspector: "opens-page-tab" },
      component,
    }),
  );
  const plainRoute = router.createRoute({
    getParentRoute: () => rootRoute,
    path: "/plain",
    component: () => null,
  });
  const recoversRoute = router.createRoute({
    getParentRoute: () => rootRoute,
    path: "/recovers",
    staticData: { inspector: "opens-page-tab" },
    component: Recovers,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: [path] }),
    isServer: false,
    routeTree: rootRoute.addChildren([...routes, plainRoute, recoversRoute]),
  });
  await appRouter.load();
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <router.RouterProvider router={appRouter} />
    </IntlProvider>,
  );
  const go = async (href: string) => {
    await act(async () => {
      await appRouter.navigate({ href });
    });
  };
  return { go };
};

const reservation = () => screen.getByRole("status").textContent;
const press = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));

test("a page that opens the pane has it reserved, another page does not", async () => {
  const { go } = await renderAt("/opens");
  expect(reservation()).toBe("reserved");
  await go("/plain");
  expect(reservation()).toBe("free");
});

test.each(SCREENS_WITHOUT_TAB)(
  "$path frees the pane only while it is on screen",
  async ({ path }) => {
    const { go } = await renderAt(path);
    expect(reservation()).toBe("free");
    await go("/opens");
    expect(reservation()).toBe("reserved");
    await go(path);
    expect(reservation()).toBe("free");
  },
);

test("a retry that works reserves the pane again", async () => {
  await renderAt("/recovers");
  expect(reservation()).toBe("free");
  press(messages.common.tryAgain);
  expect(reservation()).toBe("reserved");
});

test("closing the last tab closes the pane until the page is entered again", async () => {
  const { go } = await renderAt("/opens");
  press(OPEN_TAB);
  press(CLOSE_TAB);
  expect(reservation()).toBe("free");
  await go("/plain");
  await go("/opens");
  expect(reservation()).toBe("reserved");
});
