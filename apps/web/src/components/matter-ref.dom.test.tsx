import type { ComponentProps, ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, expectTypeOf, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { MatterRef } = await import("./matter-ref");
const { TableGroupHeader } = await import("./workspaces/table/group-header");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

test("a matter reference requires a named matter and owns the link content", () => {
  type Props = ComponentProps<typeof MatterRef>;
  expectTypeOf<{
    matter: { id: string; color: string | null };
  }>().not.toExtend<Props>();
  expectTypeOf<{
    matter: Props["matter"];
    children: string;
  }>().not.toExtend<Props>();
});

test("the link exposes the full bidirectional name and hides its tile from assistive technology", async () => {
  const name = "“Čapek” تعاون";
  const view = await renderMatterSurface(
    <MatterRef matter={{ id: "matter-1", color: null, name }} />,
  );
  const link = await view.findByRole("link", { name });

  expect(link.getAttribute("href")).toBe("/workspaces/matter-1");
  expect(link.querySelector("bdi")?.getAttribute("dir")).toBe("auto");
  expect(
    link
      .querySelector("[data-slot='matter-tile']")
      ?.getAttribute("aria-hidden"),
  ).toBe("true");
});

test("a table matter group has independent link and collapse controls", async () => {
  const name = "Čapek filing";
  let toggles = 0;
  const view = await renderMatterSurface(
    <IntlProvider
      locale="en"
      messages={{
        workspaces: {
          emptyGroup: "Empty group",
          views: { groupItemCount: "{count} items" },
        },
      }}
    >
      <TableGroupHeader
        collapsed={false}
        empty={false}
        group={{ value: "matter-1", label: name }}
        loadedCount={2}
        loading={false}
        matter={{ id: "matter-1", color: "amber", name }}
        onToggle={() => {
          toggles += 1;
        }}
        totalCount={null}
      />
    </IntlProvider>,
  );

  const link = await view.findByRole("link", { name });
  const button = view.getByRole("button", { name, expanded: true });
  expect(button.contains(link)).toBe(false);
  expect(link.getAttribute("href")).toBe("/workspaces/matter-1");
  fireEvent.click(button);
  expect(toggles).toBe(1);
});

const renderMatterSurface = async (content: ReactNode) => {
  const rootRoute = router.createRootRoute({ component: router.Outlet });
  const indexRoute = router.createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => content,
  });
  const matterRoute = router.createRoute({
    getParentRoute: () => rootRoute,
    path: "/workspaces/$workspaceId",
    component: () => null,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
    routeTree: rootRoute.addChildren([indexRoute, matterRoute]),
  });
  await appRouter.load();
  return render(<router.RouterProvider router={appRouter} />);
};
