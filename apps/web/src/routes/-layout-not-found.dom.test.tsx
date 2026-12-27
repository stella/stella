import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const router = await import("@tanstack/react-router");
const { cleanup, render, within } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { WorkspaceShell } = await import("@stll/ui/workspace-shell");
const messages = (await import("@/i18n/langs/en.json")).default;
const { DefaultNotFoundComponent, PageNotFound } =
  await import("@/components/route-components");
const { Route: knowledgeRoute } = await import("@/routes/knowledge/route");
const { Route: protectedRoute } = await import("@/routes/_protected");
const { Route: lawRoute } = await import("@/routes/law/route");
const { Route: toolsRoute } = await import("@/routes/tools/route");
const { Route: toolRoute } = await import("@/routes/tools/$slug");
const { Route: entryRoute } = await import("@/routes/knowledge/tools_.$entry");
const { Route: skillRoute } =
  await import("@/routes/knowledge/tools_.skills.$skillId");
const { Route: skillChangesRoute } =
  await import("@/routes/knowledge/tools_.skills.$skillId_.changes");
const { Route: newSkillRoute } =
  await import("@/routes/knowledge/tools_.skills.new");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const NOT_FOUND = messages.routeError.notAvailable;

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
  ["the law pages", lawRoute],
  ["the tools pages", toolsRoute],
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

for (const [name, { options }] of [
  ["public tool", toolRoute],
  ["Knowledge tool", entryRoute],
  ["Knowledge skill", skillRoute],
  ["skill under review", skillChangesRoute],
  ["new skill", newSkillRoute],
] as const) {
  test(`an unknown ${name} stands in the one main landmark`, async () => {
    const view = await open("/layout/section/page", options.notFoundComponent);
    const message = await view.findByText(messages.publicTools.notFound);
    expect(view.getByRole("main").contains(message)).toBe(true);
  });
}

// A layout that is switched off refuses before its shell draws. Its own page
// has no landmark, so it names the root, whose page brings one.
test("a refused layout still has one main landmark", async () => {
  const root = router.createRootRoute({
    notFoundComponent: DefaultNotFoundComponent,
  });
  const layout = router.createRoute({
    beforeLoad: () => {
      router.notFound({ routeId: router.rootRouteId, throw: true });
    },
    getParentRoute: () => root,
    notFoundComponent: PageNotFound,
    path: "/layout",
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/layout"] }),
    isServer: false,
    routeTree: root.addChildren([layout]),
  });
  await appRouter.load();
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <router.RouterProvider router={appRouter} />
    </IntlProvider>,
  );
  await view.findByText(NOT_FOUND);
  expect(view.getAllByRole("main")).toHaveLength(1);
});
