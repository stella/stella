import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const router = await import("@tanstack/react-router");
const { cleanup, render, within } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { WorkspaceShell } = await import("@stll/ui/workspace-shell");
const messages = (await import("@/i18n/langs/en.json")).default;
const { DefaultNotFoundComponent } =
  await import("@/components/route-components");
const { Route: knowledgeRoute } = await import("@/routes/knowledge/route");
const { Route: protectedRoute } = await import("@/routes/_protected");
const { Route: toolRoute } = await import("@/routes/tools/$slug");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const NOT_FOUND = messages.errors.api.notFound;

/** Opens `path` where the layout's pages stand in the app frame's main part. */
const open = async (
  path: string,
  notFoundComponent: typeof knowledgeRoute.options.notFoundComponent,
) => {
  const root = router.createRootRoute({
    component: () => (
      <WorkspaceShell
        navigation={{ content: <nav />, mode: "responsive" }}
        topBar={() => <header />}
      >
        <router.Outlet />
      </WorkspaceShell>
    ),
    notFoundComponent: DefaultNotFoundComponent,
  });
  const layout = router.createRoute({
    getParentRoute: () => root,
    path: "/layout",
    ...(notFoundComponent === undefined ? {} : { notFoundComponent }),
  });
  const section = router.createRoute({
    getParentRoute: () => layout,
    path: "/section",
  });
  const page = router.createRoute({
    getParentRoute: () => section,
    loader: () => {
      router.notFound({ throw: true });
    },
    path: "/page",
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: [path] }),
    isServer: false,
    routeTree: root.addChildren([
      layout.addChildren([section.addChildren([page])]),
    ]),
  });
  await appRouter.load();
  return render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <router.RouterProvider router={appRouter} />
    </IntlProvider>,
  );
};

for (const [name, { options }] of [
  ["Knowledge", knowledgeRoute],
  ["the signed-in pages", protectedRoute],
] as const) {
  test.each([
    "/layout/missing",
    "/layout/section/missing",
    "/layout/section/page",
  ])(
    `a missing page inside ${name} stands in the one main landmark: %s`,
    async (path) => {
      const view = await open(path, options.notFoundComponent);
      await view.findByText(NOT_FOUND);
      const main = view.getByRole("main");
      expect(within(main).getByText(NOT_FOUND)).toBeDefined();
    },
  );
}

test("an unknown public tool stands in the one main landmark", async () => {
  const view = await open(
    "/layout/section/page",
    toolRoute.options.notFoundComponent,
  );
  await view.findByText(messages.publicTools.notFound);
  expect(view.getAllByRole("main")).toHaveLength(1);
});
