import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/opens" });

const { act, cleanup, render, screen } = await import("@testing-library/react");
const router = await import("@tanstack/react-router");
const {
  DeclineInspectorPaneContext,
  useDeclineInspectorPane,
  useRouteInspectorReservation,
} = await import("@/components/inspector/route-inspector-entry");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const Frame = ({ children }: { children: ReactElement }) => {
  const { decline, reserved } = useRouteInspectorReservation();
  return (
    <DeclineInspectorPaneContext value={decline}>
      <output>{reserved ? "reserved" : "free"}</output>
      {children}
    </DeclineInspectorPaneContext>
  );
};

const Unavailable = () => {
  useDeclineInspectorPane();
  return null;
};

const renderAt = async (path: string) => {
  const rootRoute = router.createRootRoute({
    component: () => (
      <Frame>
        <router.Outlet />
      </Frame>
    ),
  });
  const routes = [
    router.createRoute({
      getParentRoute: () => rootRoute,
      path: "/opens",
      staticData: { inspector: "opens-page-tab" },
      component: () => null,
    }),
    router.createRoute({
      getParentRoute: () => rootRoute,
      path: "/unavailable",
      staticData: { inspector: "opens-page-tab" },
      component: Unavailable,
    }),
    router.createRoute({
      getParentRoute: () => rootRoute,
      path: "/plain",
      component: () => null,
    }),
  ];
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: [path] }),
    isServer: false,
    routeTree: rootRoute.addChildren(routes),
  });
  await appRouter.load();
  render(<router.RouterProvider router={appRouter} />);
  return appRouter;
};

const reservation = () => screen.getByRole("status").textContent;

test("a page that opens the pane has it reserved, another page does not", async () => {
  await renderAt("/opens");
  expect(reservation()).toBe("reserved");
  cleanup();
  await renderAt("/plain");
  expect(reservation()).toBe("free");
});

test("a page that declines the pane frees it for itself only", async () => {
  const appRouter = await renderAt("/unavailable");
  expect(reservation()).toBe("free");
  await act(async () => {
    await appRouter.navigate({ href: "/opens" });
  });
  expect(reservation()).toBe("reserved");
});
