import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  url: "http://localhost:3000/knowledge/tools/catalogue",
});
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} = await import("@tanstack/react-router");
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { KNOWLEDGE_CATALOGUE_PATHS } =
  await import("@/lib/knowledge/knowledge-catalogues");
const messages = (await import("@/i18n/langs/en.json")).default;
const { Route: toolRoute } = await import("@/routes/knowledge/tools_.$entry");

/** Narrows a route's loader to a callable taking the router's own object. */
const isLoader = (
  value: unknown,
): value is (args: Record<string, unknown>) => unknown =>
  typeof value === "function";

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const TOOL_LIST = "Every tool";

test("an unknown tool says it was not found and leads back to the list", async () => {
  const loader: unknown = toolRoute.options.loader;
  const { notFoundComponent } = toolRoute.options;
  if (!isLoader(loader) || notFoundComponent === undefined) {
    throw new TypeError(
      "The tool page must load a tool and say when it cannot",
    );
  }
  const root = createRootRoute();
  const router = createRouter({
    history: createMemoryHistory({
      initialEntries: ["/knowledge/tools/no-such-tool"],
    }),
    isServer: false,
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        loader: async ({ params }) => {
          await loader({ params });
        },
        notFoundComponent,
        path: "/knowledge/tools/$entry",
      }),
      createRoute({
        component: () => <p>{TOOL_LIST}</p>,
        getParentRoute: () => root,
        path: KNOWLEDGE_CATALOGUE_PATHS.tools,
      }),
    ]),
  });
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <RouterProvider router={router} />
    </IntlProvider>,
  );

  await view.findByText("Tool not found.");
  fireEvent.click(view.getByRole("link", { name: "Back" }));

  await view.findByText(TOOL_LIST);
});
